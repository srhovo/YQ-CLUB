/* ============================================================
   云陪玩 → D1 单向同步
   ------------------------------------------------------------
   为什么是单向：平台 11 个开放接口全部是查询类，没有任何写接口。
   所以平台是唯一账本，我们只做镜像，不存在"两边都能改、对不上账"的问题。

   同步什么：
     1) 会员余额   /member/list  全量（平台不支持按更新时间过滤）
     2) 充值单     /recharge/list 按创建时间窗口增量
     3) 订单       /order/list    按创建时间窗口增量
   不做的事：不按会员逐个拉（N 个老板 = 2N 次调用，配额撑不住）。
   全团队一次拉完，本地按 member_id / 昵称落库，调用次数与人数无关。

   配额：60 次/分钟、20000 次/天（平台口述）。
   每 10 分钟一轮，500 人规模约 7 次/轮 ≈ 1000 次/天，占 5%。
   sync_log 累计当日调用数，超过 DAILY_BUDGET 自动停手，保住手动操作额度。
   ============================================================ */

import {
  PATHS, pbCall, pbMembers, pbRecharges, pbOrders,
  toCents, ymd, ymdhms, daysAgo, bjNow
} from './peibanyun.js';

export const DAILY_BUDGET = 15000;   // 留 5000 次给手动同步与排查
export const FIRST_BACKFILL_DAYS = 180; // 首次接入回补半年，尽量把历史充值捞全（VIP 按累计算）
export const OVERLAP_DAYS = 2;        // 每轮往前重叠 2 天，防边界漏单

/* ---------- 时间窗切分：平台单次最多跨 31 天 ---------- */
function splitWindows(startYmd, endYmd, maxDays = 31) {
  const out = [];
  let s = new Date(startYmd + 'T00:00:00Z');
  const end = new Date(endYmd + 'T00:00:00Z');
  while (s <= end) {
    const e = new Date(Math.min(s.getTime() + (maxDays - 1) * 86400e3, end.getTime()));
    out.push([ymd(s), ymd(e)]);
    s = new Date(e.getTime() + 86400e3);
  }
  return out;
}

async function getState(env, k) {
  const r = await env.DB.prepare('SELECT v FROM sync_state WHERE k = ?').bind(k).first();
  return r?.v || null;
}
async function setState(env, k, v) {
  await env.DB.prepare(
    'INSERT INTO sync_state(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v = excluded.v'
  ).bind(k, String(v)).run();
}

export async function callsToday(env) {
  const r = await env.DB.prepare(
    `SELECT COALESCE(SUM(calls),0) AS n FROM sync_log WHERE substr(started_at,1,10) = ?`
  ).bind(ymd()).first();
  return Number(r?.n) || 0;
}

/* ---------- 会员全量 ---------- */
async function syncMembers(env, stat) {
  const r = await pbMembers(env, {}, { maxPages: 60, pageSize: 100 });
  stat.calls += r.calls;

  const now = ymdhms();
  const stmts = r.list.map(m => env.DB.prepare(
    `INSERT INTO platform_members
       (member_id, nickname, level, balance_cents, discount, responsible, status, remark, wx_bound, created_at, synced_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(member_id) DO UPDATE SET
       nickname=excluded.nickname, level=excluded.level, balance_cents=excluded.balance_cents,
       discount=excluded.discount, responsible=excluded.responsible, status=excluded.status,
       remark=excluded.remark, wx_bound=excluded.wx_bound, synced_at=excluded.synced_at`
  ).bind(
    Number(m.member_id), m.nickname ?? null, m.level ?? null, toCents(m.balance),
    m.discount ?? null, m.responsible ?? null, m.status ?? null, m.remark ?? null,
    Number(m.wx_bound) || 0, m.create_at ?? null, now
  ));

  for (let i = 0; i < stmts.length; i += 40) {
    await env.DB.batch(stmts.slice(i, i + 40));
  }
  stat.members = r.list.length;
  await setState(env, 'last_member_sync', now);
  return r.list.length;
}

/* ---------- 昵称 → 平台会员 ID 的解析缓存 ----------
   订单表只有 member 昵称，没有 member_id。同步时用当前会员表解析一次并落库，
   之后改名不影响已落库的历史订单归属。 */
async function nicknameMap(env) {
  const r = await env.DB.prepare('SELECT member_id, nickname FROM platform_members WHERE nickname IS NOT NULL').all();
  const map = new Map();
  for (const row of r.results || []) {
    const k = String(row.nickname).trim();
    // 同名只留第一个，避免张冠李戴
    if (!map.has(k)) map.set(k, Number(row.member_id));
  }
  return map;
}

/* ---------- 充值单增量 ---------- */
async function syncRecharges(env, startYmd, endYmd, stat) {
  const map = await nicknameMap(env);
  let n = 0;
  for (const [s, e] of splitWindows(startYmd, endYmd)) {
    const r = await pbRecharges(env, { start: s, end: e, sort: 'asc' }, { maxPages: 40, pageSize: 100 });
    stat.calls += r.calls;

    const now = ymdhms();
    const stmts = r.list.map(x => {
      const mid = x.member_id != null ? Number(x.member_id) : (map.get(String(x.member ?? '').trim()) ?? null);
      return env.DB.prepare(
        `INSERT INTO platform_recharges
           (recharge_id, member_id, member, responsible, amount_cents, gift_cents, discount, status, source, remarks, create_at, update_at, synced_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(recharge_id) DO UPDATE SET
           member_id=excluded.member_id, member=excluded.member, responsible=excluded.responsible,
           amount_cents=excluded.amount_cents, gift_cents=excluded.gift_cents, discount=excluded.discount,
           status=excluded.status, source=excluded.source, remarks=excluded.remarks,
           update_at=excluded.update_at, synced_at=excluded.synced_at`
      ).bind(
        Number(x.recharge_id), mid, x.member ?? null, x.responsible ?? null,
        toCents(x.amount), toCents(x.gift_amount), x.discount ?? null, x.status ?? null,
        x.source ?? null, x.remarks ?? null, x.create_at ?? null, x.update_at ?? null, now
      );
    });
    for (let i = 0; i < stmts.length; i += 40) await env.DB.batch(stmts.slice(i, i + 40));
    n += r.list.length;
  }
  return n;
}

/* ---------- 订单增量 ---------- */
async function syncOrders(env, startYmd, endYmd, stat) {
  const map = await nicknameMap(env);
  let n = 0;
  for (const [s, e] of splitWindows(startYmd, endYmd)) {
    const r = await pbOrders(env, { start: s, end: e, sort: 'asc' }, { maxPages: 40, pageSize: 100 });
    stat.calls += r.calls;

    const now = ymdhms();
    const stmts = r.list.map(x => env.DB.prepare(
      `INSERT INTO platform_orders
         (order_id, member_id, order_type, type, status, member, playmate, dispatch, receive, inviter,
          duration, total_cents, team_cents, is_card, remarks, create_at, update_at, synced_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(order_id) DO UPDATE SET
         member_id=excluded.member_id, status=excluded.status, member=excluded.member,
         playmate=excluded.playmate, dispatch=excluded.dispatch, receive=excluded.receive,
         inviter=excluded.inviter, duration=excluded.duration, total_cents=excluded.total_cents,
         team_cents=excluded.team_cents, is_card=excluded.is_card, remarks=excluded.remarks,
         update_at=excluded.update_at, synced_at=excluded.synced_at`
    ).bind(
      Number(x.order_id), map.get(String(x.member ?? '').trim()) ?? null,
      x.order_type ?? null, x.type ?? null, x.status ?? null, x.member ?? null,
      x.playmate ?? null, x.dispatch ?? null, x.receive ?? null, x.inviter ?? null,
      x.duration ?? null, toCents(x.total_price), toCents(x.team_share),
      x.is_card ?? null, x.remarks ?? null, x.create_at ?? null, x.update_at ?? null, now
    ));
    for (let i = 0; i < stmts.length; i += 40) await env.DB.batch(stmts.slice(i, i + 40));
    n += r.list.length;
  }
  return n;
}

/* ---------- 一轮完整同步 ---------- */
export async function runSync(env, { kind = 'auto', backfillDays } = {}) {
  const startedAt = ymdhms();
  const stat = { calls: 0, members: 0, recharges: 0, orders: 0 };

  const used = await callsToday(env);
  if (used >= DAILY_BUDGET) {
    await env.DB.prepare(
      `INSERT INTO sync_log(kind, started_at, finished_at, ok, calls, members, recharges, orders, message)
       VALUES (?,?,?,?,?,?,?,?,?)`
    ).bind(kind, startedAt, startedAt, 0, 0, 0, 0, 0, `今日调用已达 ${used} 次，为保护配额跳过自动同步`).run();
    return { ok: false, skipped: true, message: '今日调用配额接近上限，已跳过' };
  }

  let err = null;
  let from = null;
  let to = null;
  try {
    await syncMembers(env, stat);

    const first = !(await getState(env, 'last_cursor'));
    const back = backfillDays || (first ? FIRST_BACKFILL_DAYS : 0);
    from = back ? daysAgo(back) : daysAgo(OVERLAP_DAYS);
    to = ymd();

    stat.recharges = await syncRecharges(env, from, to, stat);
    stat.orders = await syncOrders(env, from, to, stat);

    await setState(env, 'last_cursor', ymdhms());
    await setState(env, 'last_full_sync', ymdhms());
  } catch (e) {
    err = e;
  }

  const doneAt = ymdhms();
  await env.DB.prepare(
    `INSERT INTO sync_log(kind, started_at, finished_at, ok, calls, members, recharges, orders, message)
     VALUES (?,?,?,?,?,?,?,?,?)`
  ).bind(
    kind, startedAt, doneAt, err ? 0 : 1, stat.calls,
    stat.members, stat.recharges, stat.orders,
    err ? String(err.message || err).slice(0, 300) : '成功'
  ).run();

  if (err) throw err;
  return { ok: true, ...stat, from, to };
}

/* ---------- 单个会员的账单：充值(正) + 划卡消费(负) ---------- */
export async function memberBill(env, memberId, nickname, limit = 60) {
  const link = await env.DB.prepare('SELECT * FROM platform_links WHERE member_id = ?').bind(memberId).first();
  if (!link) return null;

  const pid = link.platform_member_id;
  const nick = link.platform_nickname || nickname || '';

  const sql = `
    SELECT * FROM (
      SELECT 'recharge' AS src, recharge_id AS rid, amount_cents, gift_cents,
             status, NULL AS kind, NULL AS playmate, remarks AS note, create_at
        FROM platform_recharges
       WHERE member_id = ? AND status = '已充值'
      UNION ALL
      SELECT 'order' AS src, order_id AS rid, -total_cents AS amount_cents, 0 AS gift_cents,
             status, type AS kind, playmate, remarks AS note, create_at
        FROM platform_orders
       WHERE (member_id = ? OR member = ?) AND is_card = 'Y' AND status = '已结单'
    )
    ORDER BY create_at DESC, rid DESC
    LIMIT ?`;

  const r = await env.DB.prepare(sql).bind(pid, pid, nick, limit).all();
  return { items: r.results || [], platformMemberId: pid, platformNickname: nick };
}

export async function mirrorBalance(env, memberId) {
  const row = await env.DB.prepare(
    `SELECT p.member_id, p.nickname, p.balance_cents, p.discount, p.level, p.status, p.synced_at
       FROM platform_links l JOIN platform_members p ON p.member_id = l.platform_member_id
      WHERE l.member_id = ?`
  ).bind(memberId).first();
  return row || null;
}
