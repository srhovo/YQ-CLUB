# 后端部署指南（余额 / 意见反馈 / 云陪玩同步 / 管理后台）

> 只做一次。全程约 25 分钟，不需要买服务器，Cloudflare 免费额度够几百位老板用。

## 0. 先理解三件事

1. **静态站还是原来的**：`index.html`、`data.js`、`assets/` 继续放 GitHub Pages，不用动。
2. **余额另起一个服务**：Cloudflare Worker + D1 数据库。前端通过 `window.GW_API_BASE` 找到它。
3. **平台是账本，我们只做镜像**：云陪玩的 11 个开放接口全部是查询类，没有任何写接口。
   所以同步永远是「平台 → 我们」单向，不会出现两边都能改、对不上账的情况。

线上会有两个地址：

| 用途 | 地址 |
|---|---|
| 网页 | `https://srhovo.github.io/GW-CLUB/` |
| 接口 | `https://gw-club-api.<你的子域>.workers.dev` |

**客户余额、查询码、密钥只存在 D1 和 Worker Secret，永远不要写进 `data.js` 或 `assets/`**——仓库是公开的。

---

## 1. 安装并登录 wrangler

```bash
npm i -g wrangler
wrangler login
```

## 2. 建数据库

```bash
cd worker
wrangler d1 create gw-club
```

把输出里的 `database_id = "xxxx-..."` 复制到 `worker/wrangler.toml`。

## 3. 建表

**全新部署**（一条就够，建表语句都是 `IF NOT EXISTS`，重复执行无害）：

```bash
wrangler d1 execute gw-club --remote --file=./schema.sql
```

**上一轮已经部署过、库里有数据**：先补一列，再建新表。

```bash
wrangler d1 execute gw-club --remote --file=./upgrade-2026-12.sql
wrangler d1 execute gw-club --remote --file=./schema.sql
```

第一条如果报 `duplicate column name`，说明列已存在，忽略继续。

## 4. 设置密钥

```bash
wrangler secret put ADMIN_USER     # 管理后台账号，比如 admin
wrangler secret put ADMIN_PASS     # 管理后台密码，自己定，别用 123456
wrangler secret put AUTH_SECRET    # 32 位以上随机串
wrangler secret put IP_SALT        # 随机串，用来给 IP 做哈希
```

云陪玩对接（不配也能用，只是没有自动余额）：

```bash
wrangler secret put PB_APP_KEY       # pk_ 开头
wrangler secret put PB_APP_SECRET    # sk_ 开头
```

生成随机串：

```bash
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
```

> **密钥已经泄露过一次**（在聊天里贴过明文）。如果这两串还没在平台后台重置，请先去重置，
> 再执行上面的命令。仓库是公开的，密钥进代码等于把整店会员数据送人。

密钥只存 Cloudflare，代码里通过 `env.PB_APP_KEY` 读取，`.dev.vars` 已在 `.gitignore`。

## 5. 部署

```bash
wrangler deploy
```

输出会给你 `https://gw-club-api.xxx.workers.dev`。

浏览器打开 `<地址>/api/health`，看到 `{"ok":true,...}` 就通了。

`wrangler.toml` 里已经配好定时任务：

```toml
[triggers]
crons = ["*/10 * * * *"]
```

部署后每 10 分钟自动同步一轮，不用额外操作。

## 6. 前端填地址

改两个文件顶部同一行：

```html
<script>window.GW_API_BASE = 'https://gw-club-api.xxx.workers.dev';</script>
```

- `index.html`
- `admin.html`

提交到 GitHub，等 1–2 分钟。

## 7. 导入老板名单

每位老板需要：昵称、6 位查询码、32 位 token、当前余额、累计实际预存（不含赠送）。

字段都是**分**为单位（1280 元 = `128000`）。

```bash
node -e "console.log(require('crypto').randomBytes(16).toString('hex'))"
```

```bash
wrangler d1 execute gw-club --remote --command "
INSERT INTO members(nickname, code, token, balance_cents, total_recharge_cents)
VALUES ('小鹿', '100001', '把生成的32位token填这里', 128000, 380000);
"
```

- `balance_cents` 当前余额
- `total_recharge_cents` 累计实际预存（决定档位，赠送不计入）

> 绑定平台之后，余额和累计预存都会改由平台数据自动计算，
> 这里的两个数字只在「还没绑定」时用于兜底展示。

## 8. 绑定平台账号（关键一步）

平台会员（`member_id` + 昵称）和我们的会员（查询码）是两套 ID，必须手动对应一次。

1. 打开 `admin.html` → 「会员余额」
2. 找到某位老板 → 点「绑定平台」
3. 输入他在**平台上**的昵称 → 搜索
4. 核对余额、等级无误 → 点「绑定」

绑定后会立刻跑一次 180 天回补，之后每 10 分钟增量同步。

**为什么必须手动绑**：昵称会改、会重名，自动按昵称匹配迟早绑错人。绑定是一次性动作，
绑完就不用管了。老板在平台改昵称也不影响——同步时按 `member_id` 认人。

**VIP 档位怎么算**：绑定后 = 平台上「已充值」充值单金额合计。
本地原来手工记的 `total_recharge_cents` 不再叠加（叠加会重复计算、把档位顶高）。
如果平台上线前有历史充值需要计入，可以手动给这位老板设一个基数：

```bash
wrangler d1 execute gw-club --remote --command "
UPDATE members SET baseline_recharge_cents = 500000 WHERE code = '100001';
"
```

## 9. 同步机制与配额

| 项目 | 值 |
|---|---|
| 平台限制 | 60 次/分钟，20000 次/天 |
| 自动频率 | 每 10 分钟一轮 |
| 每轮调用 | 会员列表按每页 100 翻页（120 人 = 2 次）+ 充值 1–2 次 + 订单 1–2 次 |
| 500 人规模 | 约 7 次/轮 ≈ 1000 次/天，占配额 5% |
| 保护闸门 | 当日累计超过 15000 次自动停手，把额度留给手动操作 |

同步的内容：

| 数据 | 接口 | 用途 |
|---|---|---|
| 会员余额 | `/member/list` | 老板端显示的余额 |
| 充值单 | `/recharge/list` | 账单的「预存」行、VIP 累计 |
| 订单 | `/order/list` | 账单的「消费」行（只取 `is_card=Y` 且「已结单」） |

管理端「数据同步」页能看到今日调用量、最近一次同步结果、历史记录，也可以手动点「立即同步」。

**规模边界（重要）**：Cloudflare 免费版单次请求 CPU 上限 10ms。

| 会员数 | 建议 |
|---|---|
| < 500 | 免费版够用，每 10 分钟一轮没问题 |
| 500–2000 | 建议升级 Workers Paid（$5/月），或把 cron 改成每 30 分钟 |
| > 2000 | 必须用付费版，否则全量拉会员会超 CPU |

如果同步报 `Worker exceeded CPU time`，先把 `worker/sync.js` 的 `FIRST_BACKFILL_DAYS` 调小到 30，
再分几次点「回补」。

## 10. 上线自检

1. 手机打开 `https://srhovo.github.io/GW-CLUB/#me` → 显示「输入查询码」
2. 输入 `100001` → 出现余额、档位、账单
3. 打开 `admin.html` 登录 → 搜到这位老板
4. 点「绑定平台」→ 搜平台昵称 → 绑定
5. 回「我的」刷新 → 余额变成平台余额，下面多一行「数据来自云陪玩平台 · xx 更新」
6. 点「账单明细」→ 预存是绿色正数，消费是红色负数
7. 后台「数据同步」→ 今日调用数增加，同步记录里有一条「成功」

---

## 常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| 「我的」提示「余额服务还没接上」 | `GW_API_BASE` 没改 | 回到第 6 步 |
| 查询码提示「不存在」 | 库没这条，或 code 打错 | `wrangler d1 execute gw-club --remote --command "SELECT id,nickname,code FROM members"` |
| 后台登录 503 | 没设 `ADMIN_USER`/`ADMIN_PASS` | 回到第 4 步 |
| 绑定弹窗搜不到人 | 平台密钥没配 / 昵称不对 | 看「数据同步」页顶部是否显示「已连接」 |
| 同步报 401 | appkey 或 secret 错 | 平台后台核对，重新 `secret put` |
| 同步报 429 | 撞上 60 次/分钟 | 等一分钟再点；不要把自动同步改成每分钟 |
| 同步报 400 | 时间区间超过 31 天 | 代码已自动切窗口，若出现请把完整报错发我 |
| 老板余额显示 0 | 绑定了但还没同步到 | 后台点「立即同步」，或等 10 分钟 |
| 账单少了几笔 | 平台只回补了 180 天 | 后台点「回补 180 天」，或手动改大 `FIRST_BACKFILL_DAYS` |
| 上传后页面没变化 | Pages 还在构建 | 等 2 分钟，强刷 |

## 日常维护

| 要做的事 | 怎么做 |
|---|---|
| 加一位老板 | 第 7 步 INSERT + 第 8 步绑定 |
| 改余额 | **不要直接改数据库**。平台是账本，在云陪玩后台改，10 分钟后自动同步过来 |
| 老板忘了查询码 | 后台能看到，直接发给他 |
| 查询码泄露 | `UPDATE members SET code='新6位' WHERE id=?` |
| 换绑平台账号 | 「平台账号」→「解除绑定」→ 重新绑 |
| 备份 | `wrangler d1 export gw-club --remote --output=backup.sql`，每月一次 |
| 换管理密码 | `wrangler secret put ADMIN_PASS`，不用重新 deploy |

## 安全底线

- 查询码 6 位，每 IP 每小时 10 次限制；不要把同一位老板的查询码发群里
- 管理密码只发给需要改余额的人，离职就换
- `AUTH_SECRET` 泄露等于管理端 token 可伪造，怀疑泄露就换
- `PB_APP_KEY` / `PB_APP_SECRET` 泄露等于全店会员余额和流水泄露，**只能在 Cloudflare Secret 里**
- 本地 `dev/.dev.sqlite` 是测试数据，已在 `.gitignore`，不会上传

## 本地开发（可跳过）

```bash
node --experimental-sqlite dev/dev-server.mjs
```

打开 `http://127.0.0.1:8787`，自带 3 个测试老板（100001 / 100002 / 100003）和管理账号 `admin / gwclub2026`。

没配 `PB_APP_KEY` 时会自动启用本地 mock 网关（120 个平台会员、44 笔充值、72 笔订单），
可以把「绑定 → 同步 → 看余额和账单」整条链路走一遍，不消耗真实配额。

想连真平台：`PB_APP_KEY=xxx PB_APP_SECRET=xxx node --experimental-sqlite dev/dev-server.mjs`。

删掉 `dev/.dev.sqlite` 可重置演示数据。
