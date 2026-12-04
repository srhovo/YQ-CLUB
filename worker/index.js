/* ============================================================
   GW-CLUB API · Cloudflare Worker + D1
   ------------------------------------------------------------
   接口（所有响应均为 JSON）：
     POST /api/auth/login        { code }                    → { token, member }
     GET  /api/me                Bearer <token>              → { member, vip }
     GET  /api/me/tx             Bearer <token>?limit&before  → { items }
     POST /api/feedback          { type, target, content, contact }
     POST /api/admin/login       { user, password }          → { token }
     GET  /api/admin/members     Bearer <admin>?q            → { items }
     POST /api/admin/tx          Bearer <admin>{ memberId, amount, type, note }
     GET  /api/admin/feedback    Bearer <admin>?status       → { items }
     POST /api/admin/feedback/:id/status  Bearer <admin>{ status }
     GET  /api/tiers             档位表（公开，前端与管理端共用同一份规则）

   云陪玩镜像（平台只读，单向同步）：
     GET  /api/me/bill           Bearer <token>?limit   → 充值+划卡消费合并账单
     GET  /api/admin/pb/status   Bearer <admin>         → 配置/配额/最近同步
     GET  /api/admin/pb/search   Bearer <admin>?keyword → 实时搜平台会员（用于绑定）
     POST /api/admin/pb/link     Bearer <admin>{ memberId, platformMemberId }
     POST /api/admin/pb/unlink   Bearer <admin>{ memberId }
     POST /api/admin/pb/sync     Bearer <admin>{ backfillDays? }  立即同步
     GET  /api/admin/pb/logs     Bearer <admin>         → 最近同步记录
     GET  /api/admin/pb/overview Bearer <admin>?start&end → 平台统计总览
     POST /api/admin/pb/probe    { path, data }         透传一次调用，用来核对文档

   定时：Cron 每 10 分钟跑一轮增量（wrangler.toml 的 [triggers]）。

   环境变量（wrangler secret put）：
     ADMIN_USER   管理端账号
     ADMIN_PASS   管理端密码
     AUTH_SECRET  签名密钥（随便一串 32 位以上随机字符）
     IP_SALT      IP 哈希盐
     PB_APP_KEY   云陪玩 appkey（不配则对接功能关闭，其余功能不受影响）
     PB_APP_SECRET 云陪玩 appsecret
     PB_BASE      可选，默认 https://api.peibanyun.com/v1/open/gateway
   ============================================================ */

import { pbCall, pbMissing, PATHS, pbOverview, ymd, ymdhms, daysAgo } from './peibanyun.js';
import { runSync, memberBill, mirrorBalance, callsToday, DAILY_BUDGET } from './sync.js';

/* ---------- 预存档位（金额单位：分）----------
   档位按「累计实际预存」落档（不含赠送），赠送部分只进余额、不进累计。
   单笔预存命中哪一档，就按那一档给赠额与冠位；长期折扣取已达到的最高档。
   discount=100 表示不打折；coupon 是仅 520 档有的一次性折扣券，不是长期折扣。
   改这张表即可全站生效（前端展示、管理端提示都读它），不用改数据库。 */
export const VIP_TIERS = [
  { level: 0, name: '未预存',   min: 0,      discount: 100, gift: 0,   nest: false, group: 0, solo: 0, oxygen: 0   },
  { level: 1, name: '388 档',   min: 38800,  discount: 100, gift: 0,   nest: true,  group: 0, solo: 0, oxygen: 3   },
  { level: 2, name: '520 档',   min: 52000,  discount: 100, gift: 5,   nest: true,  group: 1, solo: 0, oxygen: 5,  coupon: '99折券' },
  { level: 3, name: '1314 档',  min: 131400, discount: 99,  gift: 13,  nest: true,  group: 2, solo: 1, oxygen: 10  },
  { level: 4, name: '3344 档',  min: 334400, discount: 98,  gift: 35,  nest: true,  group: 3, solo: 2, oxygen: 30  },
  { level: 5, name: '5200 档',  min: 520000, discount: 97,  gift: 54,  nest: true,  group: 4, solo: 3, oxygen: 52  },
  { level: 6, name: '8888 档',  min: 888800, discount: 96,  gift: 93,  nest: true,  group: 5, solo: 4, oxygen: 66  },
  { level: 7, name: '13140 档', min: 1314000, discount: 95, gift: 137, nest: true,  group: 6, solo: 5, oxygen: 128 },
  { level: 8, name: '33440 档', min: 3344000, discount: 93, gift: 350, nest: true,  group: 7, solo: 6, oxygen: 288 }
];

/* 命中「这一笔预存金额」对应哪一档（用于算单笔赠送，不看历史） */
export function tierOfAmount(cents) {
  let hit = VIP_TIERS[0];
  for (const t of VIP_TIERS) if (cents >= t.min) hit = t;
  return hit;
}

export const perksOf = t => {
  if (!t) return [];
  const a = [];
  if (t.nest) a.push('小窝');
  if (t.group) a.push('群冠' + t.group);
  if (t.solo) a.push('个冠' + t.solo);
  if (t.oxygen) a.push('氧气值' + t.oxygen);
  if (t.gift) a.push('赠' + t.gift + '元余额');
  return a;
};
const perks = perksOf;

export function vipOf(totalCents) {
  let cur = VIP_TIERS[0], next = null;
  for (const t of VIP_TIERS) {
    if (totalCents >= t.min) cur = t;
    else { next = t; break; }
  }
  const span = next ? next.min - cur.min : 1;
  return {
    level: cur.level,
    name: cur.name,
    discount: cur.discount,
    coupon: cur.coupon || null,
    gift: cur.gift,
    nest: !!cur.nest,
    group: cur.group,
    solo: cur.solo,
    oxygen: cur.oxygen,
    perks: perks(cur),
    at: cur.min / 100,
    nextName: next ? next.name : null,
    nextAt: next ? next.min / 100 : null,
    nextDiscount: next ? next.discount : null,
    nextPerks: next ? perks(next) : [],
    gap: next ? (next.min - totalCents) / 100 : 0,
    progress: next ? Math.min(100, Math.round((totalCents - cur.min) / span * 100)) : 100
  };
}

/* ---------- 通用工具 ---------- */
const ok = (data, status = 200) => json(data, status);
const fail = (msg, status = 400) => json({ error: msg }, status);

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'authorization, content-type',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'cache-control': 'no-store'
    }
  });
}

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const randHex = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha256 = async (s) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));

async function hmac(payload, secret) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payload));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function ipOf(req) {
  return req.headers.get('cf-connecting-ip')
    || (req.headers.get('x-forwarded-for') || '').split(',')[0].trim()
    || '0.0.0.0';
}

/* 简单限流：同一 key 在 windowSec 内最多 max 次 */
async function limited(env, key, max, windowSec = 3600) {
  const w = Math.floor(Date.now() / 1000 / windowSec);
  const k = `${key}:${w}`;
  await env.DB.prepare(
    'INSERT INTO rate_limits(k, cnt, window_start) VALUES(?, 1, ?) ON CONFLICT(k) DO UPDATE SET cnt = cnt + 1'
  ).bind(k, w).run();
  const row = await env.DB.prepare('SELECT cnt FROM rate_limits WHERE k = ?').bind(k).first();
  return (row?.cnt || 0) > max;
}

async function memberByToken(req, env) {
  const auth = req.headers.get('authorization') || '';
  const token = auth.replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;
  return await env.DB.prepare('SELECT * FROM members WHERE token = ?').bind(token).first();
}

async function adminByToken(req, env) {
  const auth = req.headers.get('authorization') || '';
  const token = auth.replace(/^Bearer\s+/i, '').trim();
  if (!token || !env.AUTH_SECRET) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expect = await hmac(body, env.AUTH_SECRET);
  if (expect !== sig) return null;
  try {
    const p = JSON.parse(atob(body.replace(/-/g, '+').replace(/_/g, '/')));
    if (!p.exp || p.exp < Date.now()) return null;
    return p;
  } catch { return null; }
}

/* 会员出参。extra 由 enrichMember 预先查好，避免这里再打库 */
function publicMember(m, extra) {
  const vipBase = extra?.vipBase ?? m.total_recharge_cents;
  const mirror = extra?.mirror || null;
  return {
    id: m.id,
    nickname: m.nickname,
    balance: m.balance_cents / 100,
    totalRecharge: vipBase / 100,
    vip: vipOf(vipBase),
    code: m.code,
    platform: mirror ? {
      bound: true,
      id: mirror.member_id,
      nickname: mirror.nickname,
      balance: mirror.balance_cents / 100,
      discount: mirror.discount,
      level: mirror.level,
      status: mirror.status,
      syncedAt: mirror.synced_at,
      rechargeSum: (extra.platformRecharge ?? 0) / 100
    } : { bound: false }
  };
}

/* 一次性把「平台镜像余额 + VIP 累计口径」算好
   VIP 累计口径：绑了平台 = 历史基数 + 平台已充值单合计（准确、自动）
                没绑平台 = 本地记账累计（沿用旧逻辑）
   批量版：列表页一次查完，避免 N+1 */
async function enrichMany(env, list) {
  const out = new Map();
  if (!list.length) return out;

  const ids = list.map(m => m.id);
  const ph = ids.map(() => '?').join(',');

  const links = await env.DB.prepare(
    `SELECT l.member_id AS local_id, l.platform_member_id, l.platform_nickname,
            p.nickname AS p_nick, p.balance_cents AS p_bal, p.discount AS p_disc,
            p.level AS p_lv, p.status AS p_st, p.synced_at AS p_syn
       FROM platform_links l
       LEFT JOIN platform_members p ON p.member_id = l.platform_member_id
      WHERE l.member_id IN (${ph})`
  ).bind(...ids).all();

  const linkRows = links.results || [];
  const pmap = new Map(linkRows.map(r => [Number(r.local_id), r]));

  /* 平台充值合计（按平台会员 ID 分组） */
  const pids = linkRows.map(r => Number(r.platform_member_id)).filter(Boolean);
  const sums = new Map();
  if (pids.length) {
    const r = await env.DB.prepare(
      `SELECT member_id, COALESCE(SUM(amount_cents),0) AS s, COUNT(*) AS c
         FROM platform_recharges
        WHERE status = '已充值' AND member_id IN (${pids.map(() => '?').join(',')})
        GROUP BY member_id`
    ).bind(...pids).all();
    for (const row of r.results || []) sums.set(Number(row.member_id), { s: Number(row.s) || 0, c: Number(row.c) || 0 });
  }

  for (const m of list) {
    const lr = pmap.get(m.id);
    if (!lr) {
      out.set(m.id, { mirror: null, vipBase: m.total_recharge_cents, platformRecharge: 0 });
      continue;
    }
    const agg = sums.get(Number(lr.platform_member_id)) || { s: 0, c: 0 };
    let vipBase = (m.baseline_recharge_cents || 0) + agg.s;
    if (!agg.c) vipBase = Math.max(vipBase, m.total_recharge_cents);

    out.set(m.id, {
      mirror: {
        member_id: lr.platform_member_id,
        nickname: lr.p_nick ?? lr.platform_nickname,
        balance_cents: Number(lr.p_bal) || 0,
        discount: lr.p_disc,
        level: lr.p_lv,
        status: lr.p_st,
        synced_at: lr.p_syn
      },
      vipBase,
      platformRecharge: agg.s
    });
  }
  return out;
}

async function enrichMember(env, m) {
  const map = await enrichMany(env, [m]);
  return map.get(m.id) || { mirror: null, vipBase: m.total_recharge_cents, platformRecharge: 0 };
}

/* ---------- 主入口 ---------- */
export default {
  async fetch(request, env, ctx) {
    return handle(request, env, ctx);
  },

  /* Cron：每 10 分钟一轮增量。失败只记日志，不影响下次触发 */
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      runSync(env, { kind: 'auto' }).catch(e => console.error('[pb-sync]', e.message))
    );
  }
};

export async function handle(req, env, ctx) {
  const url = new URL(req.url);
  const p = url.pathname;

  if (req.method === 'OPTIONS') return json({}, 204);

  try {
    if (p === '/api/health') return ok({ ok: true, at: new Date().toISOString() });

    /* ---- 档位表：前端与管理端都读这里，避免两处规则不一致 ---- */
    if (p === '/api/tiers' && req.method === 'GET') {
      return ok({ items: VIP_TIERS.map(t => ({
        level: t.level,
        name: t.name,
        amount: t.min / 100,
        discount: t.discount,
        coupon: t.coupon || null,
        gift: t.gift,
        nest: !!t.nest,
        group: t.group,
        solo: t.solo,
        oxygen: t.oxygen,
        perks: perksOf(t)
      })) });
    }

    /* ---- 老板登录：查询码换 token ---- */
    if (p === '/api/auth/login' && req.method === 'POST') {
      const ipHash = await sha256(ipOf(req) + (env.IP_SALT || 'gw'));
      if (await limited(env, `login:${ipHash}`, 10, 3600)) return fail('尝试次数过多，请 1 小时后再试', 429);

      const { code } = await req.json().catch(() => ({}));
      const c = String(code || '').trim();
      if (!/^\d{6}$/.test(c)) return fail('请输入 6 位数字查询码');

      const m = await env.DB.prepare('SELECT * FROM members WHERE code = ?').bind(c).first();
      if (!m) return fail('查询码不存在，请联系客服', 404);
      return ok({ token: m.token, member: publicMember(m, await enrichMember(env, m)) });
    }

    /* ---- 我的 ---- */
    if (p === '/api/me' && req.method === 'GET') {
      const m = await memberByToken(req, env);
      if (!m) return fail('登录已失效，请重新输入查询码', 401);
      return ok({ member: publicMember(m, await enrichMember(env, m)) });
    }

    /* ---- 我的账单：平台充值 + 划卡消费，按时间倒序 ---- */
    if (p === '/api/me/bill' && req.method === 'GET') {
      const m = await memberByToken(req, env);
      if (!m) return fail('登录已失效，请重新输入查询码', 401);

      const limit = Math.min(Number(url.searchParams.get('limit')) || 60, 200);
      const bill = await memberBill(env, m.id, m.nickname, limit);
      const mirror = await mirrorBalance(env, m.id);

      if (!bill) {
        /* 没绑平台：退回本地记账流水，前端无感 */
        const r = await env.DB.prepare(
          'SELECT * FROM transactions WHERE member_id = ? ORDER BY id DESC LIMIT ?'
        ).bind(m.id, limit).all();
        return ok({
          source: 'local',
          bound: false,
          items: (r.results || []).map(t => ({
            src: 'local',
            id: t.id,
            type: t.type,
            amount: t.amount_cents / 100,
            note: t.note,
            at: t.created_at
          })),
          syncedAt: null
        });
      }

      return ok({
        source: 'platform',
        bound: true,
        platformNickname: bill.platformNickname,
        syncedAt: mirror?.synced_at || null,
        items: bill.items.map(x => ({
          src: x.src,                                  // recharge / order
          id: x.rid,
          amount: x.amount_cents / 100,                // 充值为正，划卡为负
          gift: (x.gift_cents || 0) / 100,
          status: x.status,
          kind: x.kind,                                // 订单项目（王者荣耀等）
          playmate: x.playmate,
          note: x.note,
          at: x.create_at
        }))
      });
    }

    /* ---- 我的流水 ---- */
    if (p === '/api/me/tx' && req.method === 'GET') {
      const m = await memberByToken(req, env);
      if (!m) return fail('登录已失效，请重新输入查询码', 401);
      const limit = Math.min(Number(url.searchParams.get('limit')) || 20, 100);
      const before = Number(url.searchParams.get('before')) || 0;
      const sql = before
        ? 'SELECT * FROM transactions WHERE member_id = ? AND id < ? ORDER BY id DESC LIMIT ?'
        : 'SELECT * FROM transactions WHERE member_id = ? ORDER BY id DESC LIMIT ?';
      const stmt = before
        ? env.DB.prepare(sql).bind(m.id, before, limit)
        : env.DB.prepare(sql).bind(m.id, limit);
      const res = await stmt.all();
      return ok({ items: (res.results || []).map(t => ({
        id: t.id, type: t.type, amount: t.amount_cents / 100,
        balanceAfter: t.balance_after_cents / 100, note: t.note, at: t.created_at
      })) });
    }

    /* ---- 匿名意见 / 投诉 ---- */
    if (p === '/api/feedback' && req.method === 'POST') {
      const ipHash = await sha256(ipOf(req) + (env.IP_SALT || 'gw'));
      if (await limited(env, `fb:${ipHash}`, 5, 86400)) return fail('今天提交太多了，明天再来吧', 429);

      const b = await req.json().catch(() => ({}));
      const type = ['club', 'companion', 'other'].includes(b.type) ? b.type : 'other';
      const content = String(b.content || '').trim();
      if (content.length < 4) return fail('多写几个字吧，至少 4 个字');
      if (content.length > 1000) return fail('内容太长了，请控制在 1000 字内');

      await env.DB.prepare(
        'INSERT INTO feedback(type, target, content, contact, ip_hash) VALUES(?,?,?,?,?)'
      ).bind(type, String(b.target || '').slice(0, 40) || null, content, String(b.contact || '').slice(0, 60) || null, ipHash).run();
      return ok({ ok: true });
    }

    /* ---- 管理端登录 ---- */
    if (p === '/api/admin/login' && req.method === 'POST') {
      const { user, password } = await req.json().catch(() => ({}));
      if (!env.ADMIN_USER || !env.ADMIN_PASS) return fail('管理端尚未配置账号', 503);
      if (String(user) !== env.ADMIN_USER || String(password) !== env.ADMIN_PASS) return fail('账号或密码不对', 401);
      const body = btoa(JSON.stringify({ u: user, exp: Date.now() + 12 * 3600 * 1000 }))
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      const sig = await hmac(body, env.AUTH_SECRET);
      return ok({ token: `${body}.${sig}` });
    }

    /* ---- 管理端：会员列表 ---- */
    if (p === '/api/admin/members' && req.method === 'GET') {
      if (!(await adminByToken(req, env))) return fail('请重新登录', 401);
      const q = (url.searchParams.get('q') || '').trim();
      const res = q
        ? await env.DB.prepare('SELECT * FROM members WHERE nickname LIKE ? OR code LIKE ? ORDER BY id DESC LIMIT 50').bind(`%${q}%`, `%${q}%`).all()
        : await env.DB.prepare('SELECT * FROM members ORDER BY id DESC LIMIT 50').all();
      const list = res.results || [];
      const em = await enrichMany(env, list);
      return ok({ items: list.map(m => publicMember(m, em.get(m.id))) });
    }

    /* ---- 管理端：充值 / 扣减 ---- */
    if (p === '/api/admin/tx' && req.method === 'POST') {
      const admin = await adminByToken(req, env);
      if (!admin) return fail('请重新登录', 401);

      const b = await req.json().catch(() => ({}));
      const memberId = Number(b.memberId);
      const yuan = Number(b.amount);
      const type = ['recharge', 'consume', 'gift', 'adjust', 'refund'].includes(b.type) ? b.type : 'recharge';
      if (!memberId || !Number.isFinite(yuan) || yuan === 0) return fail('参数不完整');
      if (Math.abs(yuan) > 1000000) return fail('单笔金额超出范围');

      const amountCents = Math.round(Math.abs(yuan) * 100);
      const cents = amountCents * (type === 'consume' ? -1 : 1);
      const m = await env.DB.prepare('SELECT * FROM members WHERE id = ?').bind(memberId).first();
      if (!m) return fail('会员不存在', 404);

      /* 单笔预存命中档位时，按该档补一笔赠送。赠送单独一条流水，
         和本金分开记，老板对账时一眼能看出哪笔是送的 */
      const tier = type === 'recharge' ? tierOfAmount(amountCents) : null;
      const giftCents = (b.autoGift && tier && tier.gift > 0) ? tier.gift * 100 : 0;

      const next = m.balance_cents + cents;
      if (next < 0) return fail(`余额不足，当前仅剩 ¥${(m.balance_cents / 100).toFixed(2)}`);

      const finalBalance = next + giftCents;
      // 只有真实预存才计入档位；赠送只加余额，不推高累计（否则存 520 送 5 会被算成 525）
      const addRecharge = type === 'recharge' ? amountCents : 0;
      const stmts = [
        env.DB.prepare(
          'UPDATE members SET balance_cents = ?, total_recharge_cents = total_recharge_cents + ?, updated_at = datetime(\'now\') WHERE id = ? AND balance_cents = ?'
        ).bind(finalBalance, addRecharge, memberId, m.balance_cents),
        env.DB.prepare(
          'INSERT INTO transactions(member_id, type, amount_cents, balance_after_cents, note, operator) VALUES(?,?,?,?,?,?)'
        ).bind(memberId, type, cents, next, String(b.note || '').slice(0, 200) || null, admin.u)
      ];
      if (giftCents) {
        stmts.push(env.DB.prepare(
          'INSERT INTO transactions(member_id, type, amount_cents, balance_after_cents, note, operator) VALUES(?,?,?,?,?,?)'
        ).bind(memberId, 'gift', giftCents, finalBalance, tier.name + '预存福利', admin.u));
      }
      await env.DB.batch(stmts);

      const after = await env.DB.prepare('SELECT * FROM members WHERE id = ?').bind(memberId).first();
      const linked = await env.DB.prepare('SELECT platform_member_id FROM platform_links WHERE member_id = ?').bind(memberId).first();

      return ok({
        member: publicMember(after, await enrichMember(env, after)),
        giftCents,
        /* 已绑平台的会员，本地余额只是影子，改完会被同步覆盖，这里必须说清楚 */
        warning: linked
          ? '该会员已绑定云陪玩，余额以平台为准；这次改的是本地账，下次同步后会被平台数据覆盖'
          : undefined
      });
    }

    /* ---- 管理端：云陪玩对接状态 ---- */
    if (p === '/api/admin/pb/status' && req.method === 'GET') {
      if (!(await adminByToken(req, env))) return fail('请重新登录', 401);
      const missing = pbMissing(env);

      const [lastLog, linkCnt, memCnt, pmCnt, used] = await Promise.all([
        env.DB.prepare('SELECT * FROM sync_log ORDER BY id DESC LIMIT 1').first(),
        env.DB.prepare('SELECT COUNT(*) AS n FROM platform_links').first(),
        env.DB.prepare('SELECT COUNT(*) AS n FROM members').first(),
        env.DB.prepare('SELECT COUNT(*) AS n FROM platform_members').first(),
        callsToday(env)
      ]);

      return ok({
        configured: missing.length === 0,
        missing,
        base: env.PB_BASE || 'https://api.peibanyun.com/v1/open/gateway',
        paths: PATHS,
        quota: { usedToday: used, dailyBudget: DAILY_BUDGET, perMinute: 60, perDay: 20000 },
        stats: {
          localMembers: Number(memCnt?.n) || 0,
          bound: Number(linkCnt?.n) || 0,
          mirrored: Number(pmCnt?.n) || 0
        },
        lastSync: lastLog ? {
          at: lastLog.finished_at || lastLog.started_at,
          kind: lastLog.kind,
          ok: !!lastLog.ok,
          calls: lastLog.calls,
          members: lastLog.members,
          recharges: lastLog.recharges,
          orders: lastLog.orders,
          message: lastLog.message
        } : null
      });
    }

    /* ---- 管理端：实时搜平台会员（绑定用，每次只取 20 条省配额） ---- */
    if (p === '/api/admin/pb/search' && req.method === 'GET') {
      if (!(await adminByToken(req, env))) return fail('请重新登录', 401);
      const kw = (url.searchParams.get('keyword') || '').trim();
      if (!kw) return fail('请输入昵称关键词');

      const d = await pbCall(env, PATHS.memberList, { keyword: kw, page: 1, page_size: 20 });
      const linked = await env.DB.prepare(
        'SELECT platform_member_id, member_id FROM platform_links'
      ).all();
      const linkedMap = new Map((linked.results || []).map(r => [Number(r.platform_member_id), Number(r.member_id)]));

      return ok({
        items: (d?.list || []).map(x => ({
          memberId: Number(x.member_id),
          nickname: x.nickname,
          balance: (Number(x.balance) || 0),
          level: x.level,
          discount: x.discount,
          responsible: x.responsible,
          status: x.status,
          wxBound: !!Number(x.wx_bound),
          linkedTo: linkedMap.get(Number(x.member_id)) || null
        }))
      });
    }

    /* ---- 管理端：绑定本地会员 ↔ 平台会员 ---- */
    if (p === '/api/admin/pb/link' && req.method === 'POST') {
      const admin = await adminByToken(req, env);
      if (!admin) return fail('请重新登录', 401);

      const b = await req.json().catch(() => ({}));
      const memberId = Number(b.memberId);
      const pid = Number(b.platformMemberId);
      if (!memberId || !pid) return fail('参数不完整');

      const m = await env.DB.prepare('SELECT * FROM members WHERE id = ?').bind(memberId).first();
      if (!m) return fail('本地会员不存在', 404);

      const busy = await env.DB.prepare('SELECT * FROM platform_links WHERE platform_member_id = ?').bind(pid).first();
      if (busy && Number(busy.member_id) !== memberId) return fail('这个平台账号已经绑给别的会员了', 409);

      /* 平台侧还没同步到就先拉一次详情，保证绑上去的是真实存在的号 */
      let pm = await env.DB.prepare('SELECT * FROM platform_members WHERE member_id = ?').bind(pid).first();
      if (!pm) {
        const d = await pbCall(env, PATHS.memberDetail, { member_id: pid });
        if (!d) return fail('平台上找不到这个会员', 404);
        await env.DB.prepare(
          `INSERT INTO platform_members(member_id,nickname,level,balance_cents,discount,responsible,status,remark,wx_bound,created_at,synced_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,datetime('now'))
           ON CONFLICT(member_id) DO UPDATE SET nickname=excluded.nickname, balance_cents=excluded.balance_cents, synced_at=excluded.synced_at`
        ).bind(
          pid, d.nickname ?? null, d.level ?? null,
          Math.round((Number(d.balance) || 0) * 100), d.discount ?? null,
          d.responsible ?? null, d.status ?? null, d.remark ?? null, Number(d.wx_bound) || 0, d.create_at ?? null
        ).run();
        pm = await env.DB.prepare('SELECT * FROM platform_members WHERE member_id = ?').bind(pid).first();
      }

      /* 不写 baseline：绑定即切换到「平台账本」口径。
         平台上的充值记录就是老板真实付过的钱，再叠加本地手工累计会重复计算、
         把 VIP 顶到虚高档。只有当平台一笔充值都查不到时，enrichMany 才退回本地累计兜底。
         若确有平台上线前的历史需要计入，管理端可以手动填 baseline_recharge_cents。 */

      await env.DB.prepare(
        `INSERT INTO platform_links(member_id, platform_member_id, platform_nickname, linked_at, linked_by)
         VALUES(?,?,?,?,?)
         ON CONFLICT(member_id) DO UPDATE SET
           platform_member_id=excluded.platform_member_id,
           platform_nickname=excluded.platform_nickname,
           linked_at=excluded.linked_at, linked_by=excluded.linked_by`
      ).bind(memberId, pid, pm?.nickname ?? null, ymdhms(), admin.u).run();

      return ok({ ok: true, platformNickname: pm?.nickname || null });
    }

    /* ---- 管理端：解绑 ---- */
    if (p === '/api/admin/pb/unlink' && req.method === 'POST') {
      if (!(await adminByToken(req, env))) return fail('请重新登录', 401);
      const b = await req.json().catch(() => ({}));
      const memberId = Number(b.memberId);
      if (!memberId) return fail('参数不完整');
      await env.DB.prepare('DELETE FROM platform_links WHERE member_id = ?').bind(memberId).run();
      return ok({ ok: true });
    }

    /* ---- 管理端：立即同步 ---- */
    if (p === '/api/admin/pb/sync' && req.method === 'POST') {
      if (!(await adminByToken(req, env))) return fail('请重新登录', 401);
      const b = await req.json().catch(() => ({}));
      const days = Number(b.backfillDays);
      const backfillDays = Number.isFinite(days) && days > 0 ? Math.min(Math.floor(days), 180) : undefined;

      const r = await runSync(env, { kind: 'manual', backfillDays });
      return ok(r);
    }

    /* ---- 管理端：同步日志 ---- */
    if (p === '/api/admin/pb/logs' && req.method === 'GET') {
      if (!(await adminByToken(req, env))) return fail('请重新登录', 401);
      const r = await env.DB.prepare('SELECT * FROM sync_log ORDER BY id DESC LIMIT 30').all();
      return ok({ items: r.results || [] });
    }

    /* ---- 管理端：平台统计总览（实时，不落库） ---- */
    if (p === '/api/admin/pb/overview' && req.method === 'GET') {
      if (!(await adminByToken(req, env))) return fail('请重新登录', 401);
      const start = url.searchParams.get('start') || daysAgo(7);
      const end = url.searchParams.get('end') || ymd();
      const d = await pbOverview(env, { start, end });
      return ok({ start, end, data: d });
    }

    /* ---- 管理端：透传一次调用，用来核对文档里的 path 和字段 ---- */
    if (p === '/api/admin/pb/probe' && req.method === 'POST') {
      if (!(await adminByToken(req, env))) return fail('请重新登录', 401);
      const b = await req.json().catch(() => ({}));
      const path = String(b.path || '').slice(0, 200);
      const data = (b.data && typeof b.data === 'object' && !Array.isArray(b.data)) ? b.data : {};

      // 防止被当成任意地址的代理：只许调用配置好的那一个网关，且参数不能过大
      if (JSON.stringify(data).length > 4000) return fail('参数太大了');

      const r = await pbCall(env, path, data);
      return ok({ ok: true, data: r });
    }

    /* ---- 管理端：反馈列表 ---- */
    if (p === '/api/admin/feedback' && req.method === 'GET') {
      if (!(await adminByToken(req, env))) return fail('请重新登录', 401);
      const status = url.searchParams.get('status');
      const res = status && status !== 'all'
        ? await env.DB.prepare('SELECT * FROM feedback WHERE status = ? ORDER BY id DESC LIMIT 100').bind(status).all()
        : await env.DB.prepare('SELECT * FROM feedback ORDER BY id DESC LIMIT 100').all();
      return ok({ items: res.results || [] });
    }

    /* ---- 管理端：标记反馈状态 ---- */
    const mStatus = p.match(/^\/api\/admin\/feedback\/(\d+)\/status$/);
    if (mStatus && req.method === 'POST') {
      if (!(await adminByToken(req, env))) return fail('请重新登录', 401);
      const b = await req.json().catch(() => ({}));
      if (!['new', 'read', 'done'].includes(b.status)) return fail('状态不合法');
      await env.DB.prepare('UPDATE feedback SET status = ? WHERE id = ?').bind(b.status, Number(mStatus[1])).run();
      return ok({ ok: true });
    }

    return fail('接口不存在', 404);
  } catch (e) {
    /* 云陪玩客户端会带 status（429/502/504），透出去让前端文案更准 */
    return fail(e?.message || '服务异常', e?.status || 500);
  }
}
