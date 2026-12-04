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

   环境变量（wrangler secret put）：
     ADMIN_USER   管理端账号
     ADMIN_PASS   管理端密码
     AUTH_SECRET  签名密钥（随便一串 32 位以上随机字符）
     IP_SALT      IP 哈希盐
   ============================================================ */

/* ---------- 等级规则：累计充值（分）---------- */
export const VIP_TIERS = [
  { level: 0, name: '新客', min: 0,       discount: 100 },
  { level: 1, name: '常客', min: 50000,   discount: 98  },
  { level: 2, name: '熟客', min: 150000,  discount: 95  },
  { level: 3, name: '贵宾', min: 400000,  discount: 92  },
  { level: 4, name: '黑金', min: 1000000, discount: 88  }
];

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
    curAt: cur.min,
    nextName: next ? next.name : null,
    nextAt: next ? next.min : null,
    gap: next ? next.min - totalCents : 0,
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

function publicMember(m) {
  return {
    id: m.id,
    nickname: m.nickname,
    balance: m.balance_cents / 100,
    totalRecharge: m.total_recharge_cents / 100,
    vip: vipOf(m.total_recharge_cents),
    code: m.code
  };
}

/* ---------- 主入口 ---------- */
export default {
  async fetch(request, env) {
    return handle(request, env);
  }
};

export async function handle(req, env) {
  const url = new URL(req.url);
  const p = url.pathname;

  if (req.method === 'OPTIONS') return json({}, 204);

  try {
    if (p === '/api/health') return ok({ ok: true, at: new Date().toISOString() });

    /* ---- 老板登录：查询码换 token ---- */
    if (p === '/api/auth/login' && req.method === 'POST') {
      const ipHash = await sha256(ipOf(req) + (env.IP_SALT || 'gw'));
      if (await limited(env, `login:${ipHash}`, 10, 3600)) return fail('尝试次数过多，请 1 小时后再试', 429);

      const { code } = await req.json().catch(() => ({}));
      const c = String(code || '').trim();
      if (!/^\d{6}$/.test(c)) return fail('请输入 6 位数字查询码');

      const m = await env.DB.prepare('SELECT * FROM members WHERE code = ?').bind(c).first();
      if (!m) return fail('查询码不存在，请联系客服', 404);
      return ok({ token: m.token, member: publicMember(m) });
    }

    /* ---- 我的 ---- */
    if (p === '/api/me' && req.method === 'GET') {
      const m = await memberByToken(req, env);
      if (!m) return fail('登录已失效，请重新输入查询码', 401);
      return ok({ member: publicMember(m) });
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
      return ok({ items: (res.results || []).map(publicMember) });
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

      const cents = Math.round(Math.abs(yuan) * 100) * (type === 'consume' ? -1 : 1);
      const m = await env.DB.prepare('SELECT * FROM members WHERE id = ?').bind(memberId).first();
      if (!m) return fail('会员不存在', 404);

      const next = m.balance_cents + cents;
      if (next < 0) return fail(`余额不足，当前仅剩 ¥${(m.balance_cents / 100).toFixed(2)}`);

      const addRecharge = (type === 'recharge' || type === 'gift') ? Math.abs(cents) : 0;
      await env.DB.batch([
        env.DB.prepare(
          'UPDATE members SET balance_cents = ?, total_recharge_cents = total_recharge_cents + ?, updated_at = datetime(\'now\') WHERE id = ? AND balance_cents = ?'
        ).bind(next, addRecharge, memberId, m.balance_cents),
        env.DB.prepare(
          'INSERT INTO transactions(member_id, type, amount_cents, balance_after_cents, note, operator) VALUES(?,?,?,?,?,?)'
        ).bind(memberId, type, cents, next, String(b.note || '').slice(0, 200) || null, admin.u)
      ]);

      const after = await env.DB.prepare('SELECT * FROM members WHERE id = ?').bind(memberId).first();
      return ok({ member: publicMember(after) });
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
    return fail(e?.message || '服务异常', 500);
  }
}
