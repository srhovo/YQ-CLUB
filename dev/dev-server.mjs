/* ============================================================
   本地开发服务器（仅用于预览，不部署）
   - 用 Node 内置 sqlite 模拟 D1，接口与 Cloudflare D1 一致
   - 同时托管静态文件 + /api/*，前端无需跨域
   启动：node --experimental-sqlite dev/dev-server.mjs
   ============================================================ */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { handle } from '../worker/index.js';
import { gateway } from './pb-mock.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 8787);

/* ---------- D1 兼容层 ---------- */
class Stmt {
  constructor(db, sql) { this.db = db; this.sql = sql; this.args = []; }
  bind(...args) { this.args = args; return this; }
  async all() {
    const rows = this.db.prepare(this.sql).all(...this.args);
    return { results: rows, success: true, meta: {} };
  }
  async first() {
    return this.db.prepare(this.sql).get(...this.args) || null;
  }
  async run() {
    const r = this.db.prepare(this.sql).run(...this.args);
    return { success: true, meta: { changes: r.changes, last_row_id: r.lastInsertRowid } };
  }
}

class D1Mock {
  constructor(db) { this.db = db; }
  prepare(sql) { return new Stmt(this.db, sql); }
  async batch(stmts) {
    this.db.exec('BEGIN');
    try {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  async exec(sql) { this.db.exec(sql); return { count: 0, duration: 0 }; }
}

/* ---------- 建库 + 种子数据 ---------- */
const db = new DatabaseSync(path.join(__dirname, '.dev.sqlite'));
db.exec(fs.readFileSync(path.join(ROOT, 'worker', 'schema.sql'), 'utf8'));

/* 老库补列：schema.sql 的 CREATE TABLE IF NOT EXISTS 不会给已存在的表加字段 */
function ensureColumn(table, col, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
  if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}
ensureColumn('members', 'baseline_recharge_cents', 'baseline_recharge_cents INTEGER NOT NULL DEFAULT 0');

const seed = (nickname, code, token, balance, total, tx = []) => {
  const exists = db.prepare('SELECT id FROM members WHERE code = ?').get(code);
  if (exists) return exists.id;
  const r = db.prepare(
    'INSERT INTO members(nickname, code, token, balance_cents, total_recharge_cents) VALUES(?,?,?,?,?)'
  ).run(nickname, code, token, balance, total);
  const id = Number(r.lastInsertRowid);
  let running = 0;
  for (const t of tx) {
    running += t.cents;
    db.prepare(
      'INSERT INTO transactions(member_id, type, amount_cents, balance_after_cents, note, operator, created_at) VALUES(?,?,?,?,?,?,?)'
    ).run(id, t.type, t.cents, running, t.note, 'system', t.at);
  }
  return id;
};

seed('小鹿', '100001', 'dev_token_lux_xiaolu_000000000001', 128000, 380000, [
  { type: 'recharge', cents: 200000, at: '2026-10-02 13:20', note: '微信转账' },
  { type: 'consume', cents: -36000, at: '2026-10-12 21:40', note: '三角洲 3 局' },
  { type: 'consume', cents: -19800, at: '2026-10-28 20:15', note: '无畏契约 1 局' },
  { type: 'recharge', cents: 180000, at: '2026-11-15 19:05', note: '充 1800' },
  { type: 'consume', cents: -66600, at: '2026-11-20 22:30', note: '组排上分车' },
  { type: 'consume', cents: -79600, at: '2026-11-27 15:10', note: '生日卡定制' },
  { type: 'consume', cents: -50000, at: '2026-12-01 20:50', note: '手游 4 局' }
]);
seed('阿柚', '100002', 'dev_token_ayou_00000000000000002', 32050, 90000, [
  { type: 'recharge', cents: 50000, at: '2026-11-08 18:30', note: '首次充值' },
  { type: 'consume', cents: -19800, at: '2026-11-09 21:00', note: '无畏契约 1 局' },
  { type: 'recharge', cents: 40000, at: '2026-11-25 12:10', note: '充 400' },
  { type: 'consume', cents: -38150, at: '2026-12-02 19:40', note: '教学局 2 局' }
]);
seed('七月', '100003', 'dev_token_qiyue_00000000000000003', 0, 0, []);

db.prepare('INSERT OR REPLACE INTO settings(k, v) VALUES(?, ?)').run('seeded', '1');

/* 没配真实密钥时，走本地 mock 网关，保证整条链路可演示；
   一旦设置了 PB_APP_KEY，就自动切到真实云陪玩（PB_BASE 留空即官方地址） */
const useMock = !process.env.PB_APP_KEY;

const env = {
  DB: new D1Mock(db),
  ADMIN_USER: 'admin',
  ADMIN_PASS: 'gwclub2026',
  AUTH_SECRET: 'dev-only-secret-change-me-in-production',
  IP_SALT: 'dev-only-salt',
  PB_APP_KEY: process.env.PB_APP_KEY || (useMock ? 'mock_key' : ''),
  PB_APP_SECRET: process.env.PB_APP_SECRET || (useMock ? 'mock_secret' : ''),
  PB_BASE: process.env.PB_BASE || (useMock ? `http://127.0.0.1:${PORT}/mock-gateway` : '')
};

/* Worker 里的 waitUntil：本地直接吞掉 Promise，只打日志 */
const ctx = {
  waitUntil(p) { Promise.resolve(p).catch(e => console.error('[waitUntil]', e?.message || e)); },
  passThroughOnException() {}
};

/* ---------- 静态文件 ---------- */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8'
};

function serveStatic(req, res) {
  let rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (rel === '/') rel = '/index.html';
  const file = path.resolve(ROOT, '.' + rel);
  if (!file.startsWith(ROOT)) { res.writeHead(403).end('forbidden'); return; }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404).end('not found'); return; }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'content-length': st.size,
      'cache-control': 'no-store'
    });
    fs.createReadStream(file).pipe(res);
  });
}

/* ---------- 请求分发 ---------- */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

  /* ---- 本地 mock 网关：模拟云陪玩的单入口 + 密钥头 + code 语义 ---- */
  if (url.pathname === '/mock-gateway') {
    if (req.method !== 'POST') { res.writeHead(405).end('POST only'); return; }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    try {
      if (!req.headers['x-app-key'] || !req.headers['x-app-secret']) {
        res.end(JSON.stringify({ code: 401, message: '缺少密钥', request_id: 'mock', data: null }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      res.end(JSON.stringify(gateway(body.path, body.data || {})));
    } catch (e) {
      res.end(JSON.stringify({ code: 400, message: '请求体不是合法 JSON：' + e.message, request_id: 'mock', data: null }));
    }
    return;
  }

  if (!url.pathname.startsWith('/api/')) return serveStatic(req, res);

  try {
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (['host', 'connection', 'content-length', 'transfer-encoding'].includes(k)) continue;
      if (Array.isArray(v)) v.forEach(x => headers.append(k, x)); else headers.set(k, v);
    }
    let body;
    if (!['GET', 'HEAD'].includes(req.method)) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      body = Buffer.concat(chunks);
    }
    const request = new Request(url.href, { method: req.method, headers, body, duplex: 'half' });
    const response = await handle(request, env, ctx);
    const buf = Buffer.from(await response.arrayBuffer());
    const outHeaders = {};
    response.headers.forEach((v, k) => { outHeaders[k] = v; });
    res.writeHead(response.status, outHeaders);
    res.end(response.status === 204 ? undefined : buf);
  } catch (e) {
    console.error(e);
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: String(e?.message || e) }));
  }
});

server.listen(PORT, () => {
  console.log(`GW-CLUB dev  →  http://127.0.0.1:${PORT}`);
  console.log('测试账本：查询码 100001（小鹿，¥1280）/ 100002（阿柚，¥320.5）/ 100003（七月，新客）');
  console.log('管理端：admin / gwclub2026');
});
