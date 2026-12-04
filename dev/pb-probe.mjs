#!/usr/bin/env node
/* ============================================================
   云陪玩网关 · 命令行探针
   ------------------------------------------------------------
   用途：拿到接口文档后，先在这里确认 path 和字段对不对，再写进代码。

   用法：
     PB_APP_KEY=你的key PB_APP_SECRET=你的secret node dev/pb-probe.mjs /接口path

     带参数：
     PB_APP_KEY=... PB_APP_SECRET=... node dev/pb-probe.mjs /接口path --page=1 --size=10

   也可以把密钥写进项目根目录的 .dev.vars（已在 .gitignore 里，不会提交）：
     PB_APP_KEY=xxx
     PB_APP_SECRET=xxx
   然后直接：
     node dev/pb-probe.mjs /接口path

   脚本不会打印密钥，只打印接口返回。
   ============================================================ */
import fs from 'node:fs';

const varsFile = process.env.PB_VARS || '.dev.vars';
if (fs.existsSync(varsFile)) {
  for (const line of fs.readFileSync(varsFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const argv = process.argv.slice(2);
const path = argv.find(a => !a.startsWith('--'));

if (!path) {
  console.log('用法: node dev/pb-probe.mjs /接口path [--key=value ...]');
  process.exit(1);
}

const key = process.env.PB_APP_KEY;
const secret = process.env.PB_APP_SECRET;
if (!key || !secret) {
  console.log('缺少 PB_APP_KEY / PB_APP_SECRET。可以写进 .dev.vars，或用环境变量传入。');
  process.exit(1);
}

const params = {};
for (const a of argv) {
  if (!a.startsWith('--')) continue;
  const i = a.indexOf('=');
  if (i < 0) params[a.slice(2)] = true;
  else params[a.slice(2, i)] = a.slice(i + 1);
}

const base = process.env.PB_BASE || 'https://api.peibanyun.com/v1/open/gateway';
/* 网关规定的格式就是 { path, data }，不是把参数平铺在顶层 */
const body = { path, data: params };

console.log('POST ' + base);
console.log('path = ' + path + (Object.keys(params).length ? '  参数 = ' + JSON.stringify(params) : ''));
console.log('---');

const t0 = Date.now();
try {
  const r = await fetch(base, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'X-App-Key': key,
      'X-App-Secret': secret
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000)
  });
  const text = await r.text();
  console.log('HTTP ' + r.status + '   ' + (Date.now() - t0) + 'ms');
  try {
    console.log(JSON.stringify(JSON.parse(text), null, 2));
  } catch {
    console.log(text.slice(0, 2000));
  }
} catch (e) {
  console.log('请求失败：' + (e.name === 'TimeoutError' ? '超时 15 秒' : e.message));
  process.exit(2);
}
