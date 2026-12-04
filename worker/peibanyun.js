/* ============================================================
   云陪玩开放网关客户端（依 2026-12 Apifox 文档实现）
   ------------------------------------------------------------
   网关事实：
     · 单一入口 POST /v1/open/gateway，body 用 path 选择具体接口
     · 鉴权头 X-App-Key / X-App-Secret，无签名
     · HTTP 状态码恒为 200，业务结果看 body.code
     · code: 200 成功 / 400 参数错 / 401 密钥错 / 403 关闭或过期
             404 接口或记录不存在 / 429 超频 / 500 繁忙 / 503 未启用

   平台配额（运营方口述）：60 次/分钟，20000 次/天。
   本客户端不做本地限速，由调用方（sync.js）按轮次控量。

   密钥只从环境变量读，绝不落代码/数据库/前端：
     npx wrangler secret put PB_APP_KEY
     npx wrangler secret put PB_APP_SECRET
   ============================================================ */

const DEFAULT_BASE = 'https://api.peibanyun.com/v1/open/gateway';
const TIMEOUT_MS = 15000;

/* 文档里的全部接口。逻辑名 → 网关 path */
export const PATHS = {
  orderList:        '/order/list',        // 订单列表
  orderDetail:      '/order/detail',      // 订单详情
  rechargeList:     '/recharge/list',     // 充值单列表
  memberList:       '/member/list',       // 会员（老板）列表
  memberDetail:     '/member/detail',     // 会员详情
  userList:         '/user/list',         // 团员（陪玩/派单/接待）列表
  statsOverview:    '/stats/overview',    // 统计总览
  statsDaily:       '/stats/daily',       // 按日统计
  rankingPerf:      '/ranking/performance',
  rankingConsume:   '/ranking/consume',
  rankingRecharge:  '/ranking/recharge'
};

export const PB_ERRORS = {
  400: '参数不对（检查时间格式与区间是否超过 31 天）',
  401: 'appkey 或 secret 不对，请到平台后台核对',
  403: '开放接口已关闭，或团队已过期',
  404: '接口或记录不存在',
  429: '超过平台频率限制（60 次/分钟）',
  500: '平台服务器繁忙，稍后重试',
  503: '该接口未启用'
};

export function pbMissing(env) {
  const miss = [];
  if (!env.PB_APP_KEY) miss.push('PB_APP_KEY');
  if (!env.PB_APP_SECRET) miss.push('PB_APP_SECRET');
  return miss;
}

/* ---------- 时区工具：平台全部按北京时间 ---------- */
export function bjNow() {
  return new Date(Date.now() + 8 * 3600 * 1000);
}
export function ymd(d = bjNow()) {
  return d.toISOString().slice(0, 10);
}
export function ymdhms(d = bjNow()) {
  return d.toISOString().slice(0, 19).replace('T', ' ');
}
export function daysAgo(n) {
  return ymd(new Date(bjNow().getTime() - n * 86400 * 1000));
}

/* 金额字符串 "980.00" → 分。空值/异常一律 0，绝不产生 NaN */
export function toCents(v) {
  if (v === null || v === undefined || v === '') return 0;
  const n = Number(String(v).replace(/[^\d.-]/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

/* ---------- 底层调用 ---------- */
export async function pbCall(env, path, data = {}) {
  const miss = pbMissing(env);
  if (miss.length) {
    const e = new Error('云陪玩接口未配置：' + miss.join(' / '));
    e.status = 503;
    throw e;
  }
  if (!path) {
    const e = new Error('缺少 path 参数');
    e.status = 400;
    throw e;
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(env.PB_BASE || DEFAULT_BASE, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-App-Key': env.PB_APP_KEY,
        'X-App-Secret': env.PB_APP_SECRET
      },
      body: JSON.stringify({ path, data }),
      signal: ctrl.signal
    });

    const text = await r.text();
    let body;
    try { body = JSON.parse(text); } catch { body = { code: -1, message: text.slice(0, 300) || '返回不是 JSON' }; }

    if (!pbOk(body)) {
      const biz = Number(body.code);
      const msg = PB_ERRORS[biz] || body.message || ('平台返回异常（code ' + body.code + '）');
      const e = new Error(msg + (body.request_id ? ` ｜ request_id ${body.request_id}` : ''));
      e.status = biz === 401 ? 502 : biz === 429 ? 429 : 502;
      e.pbCode = biz;
      e.pbBody = body;
      throw e;
    }
    return body.data;
  } catch (e) {
    if (e.name === 'AbortError') {
      const err = new Error(`请求云陪玩超时（${TIMEOUT_MS / 1000} 秒）`);
      err.status = 504;
      throw err;
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

export function pbOk(body) {
  if (!body || typeof body !== 'object') return false;
  return body.code === 0 || body.code === 200 || body.success === true;
}

/* ---------- 翻页：最多 500 页（page×page_size ≤ 50000 是平台硬限制） ---------- */
export async function pbAll(env, path, data = {}, { maxPages = 50, pageSize = 100 } = {}) {
  const out = [];
  let page = 1;
  let total = Infinity;
  let calls = 0;

  while (page <= maxPages && out.length < total) {
    const d = await pbCall(env, path, { ...data, page, page_size: pageSize });
    calls++;
    const list = Array.isArray(d?.list) ? d.list : [];
    out.push(...list);
    total = Number(d?.total) || 0;
    if (list.length < pageSize) break;
    page++;
  }
  return { list: out, total, calls };
}

/* ---------- 语义封装 ---------- */
export async function pbMembers(env, { keyword, status } = {}, opts = {}) {
  const data = {};
  if (keyword) data.keyword = keyword;
  if (status) data.status = status;
  return pbAll(env, PATHS.memberList, data, opts);
}

export async function pbRecharges(env, { start, end, status, memberId, member, sort = 'asc' } = {}, opts = {}) {
  const data = { start_time: start, end_time: end, sort_order: sort };
  if (status) data.status = status;
  if (memberId) data.member_id = memberId;
  if (member) data.member = member;
  return pbAll(env, PATHS.rechargeList, data, opts);
}

export async function pbOrders(env, { start, end, status, member, orderType, sort = 'asc' } = {}, opts = {}) {
  const data = { start_time: start, end_time: end, sort_order: sort };
  if (status) data.status = status;
  if (member) data.member = member;
  if (orderType) data.order_type = orderType;
  return pbAll(env, PATHS.orderList, data, opts);
}

export async function pbOverview(env, { start, end, status, orderType } = {}) {
  const data = { start_date: start, end_date: end };
  if (status) data.status = status;
  if (orderType) data.order_type = orderType;
  return pbCall(env, PATHS.statsOverview, data);
}

export async function pbDaily(env, { start, end } = {}) {
  return pbCall(env, PATHS.statsDaily, { start_date: start, end_date: end });
}

/* 绑定前用昵称精确查一个平台会员，用来确认「点的是不是这个人」 */
export async function pbFindMember(env, nickname) {
  const r = await pbAll(env, PATHS.memberList, { keyword: nickname }, { maxPages: 3, pageSize: 100 });
  const exact = r.list.filter(m => String(m.nickname || '').trim() === String(nickname).trim());
  return exact[0] || r.list[0] || null;
}
