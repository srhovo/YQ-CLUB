/* ============================================================
   云陪玩开放网关客户端
   ------------------------------------------------------------
   实测到的事实（2026-12）：
     · 地址只接受 POST，body 必须带 path 指定具体接口
     · 鉴权放在请求头 X-App-Key / X-App-Secret，没有签名步骤
     · 业务错误也返回 HTTP 200，要看 body 里的 code

   现在还缺「具体有哪些 path、字段叫什么」，所以这里只做通用调用 +
   排查工具，不做字段映射。拿到文档后，在下面 PATHS 里补上即可。

   密钥只从环境变量读，绝不写进代码、数据库或前端：
     npx wrangler secret put PB_APP_KEY
     npx wrangler secret put PB_APP_SECRET
   ============================================================ */

const DEFAULT_BASE = 'https://api.peibanyun.com/v1/open/gateway';
const TIMEOUT_MS = 12000;

/* 文档到手后在这里登记：逻辑名 → 网关 path */
export const PATHS = {
  // members:  '/v1/xxx/member/list',
  // balance:  '/v1/xxx/member/balance',
  // orders:   '/v1/xxx/order/list'
};

export function pbMissing(env) {
  const miss = [];
  if (!env.PB_APP_KEY) miss.push('PB_APP_KEY');
  if (!env.PB_APP_SECRET) miss.push('PB_APP_SECRET');
  return miss;
}

export async function pbCall(env, path, params = {}) {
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
      body: JSON.stringify({ path, ...params }),
      signal: ctrl.signal
    });

    const text = await r.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text.slice(0, 800) };
    }
    return { http: r.status, body: data };
  } catch (e) {
    if (e.name === 'AbortError') {
      const err = new Error('请求云陪玩超时（' + TIMEOUT_MS / 1000 + ' 秒），检查网络或白名单');
      err.status = 504;
      throw err;
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/* 结果是否业务成功：不同平台 code 有的是 0 有的是 200，这里都认 */
export function pbOk(body) {
  if (!body || typeof body !== 'object') return false;
  return body.code === 0 || body.code === 200 || body.success === true;
}
