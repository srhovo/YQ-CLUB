# 后端部署指南（余额 / 意见反馈 / 管理后台）

> 只做一次。全程约 20 分钟，不需要买服务器，Cloudflare 免费额度够几十到几百位老板用。

## 0. 先理解两件事

1. **静态站还是原来的**：`index.html`、`data.js`、`assets/` 继续放 GitHub Pages，不用动。
2. **余额另起一个服务**：Cloudflare Worker + D1 数据库。前端通过 `window.GW_API_BASE` 找到它。

所以线上会有两个地址：

| 用途 | 地址 |
|---|---|
| 网页 | `https://srhovo.github.io/GW-CLUB/` |
| 接口 | `https://gw-club-api.<你的子域>.workers.dev` |

**客户余额、查询码、流水只存在 D1，永远不要写进 `data.js` 或 `assets/`**——仓库是公开的。

---

## 1. 安装并登录 wrangler

```bash
npm i -g wrangler
wrangler login
```

浏览器会弹授权页，点允许。

## 2. 建数据库

```bash
cd worker
wrangler d1 create gw-club
```

输出里有一行 `database_id = "xxxxxxxx-..."`，把它复制到 `worker/wrangler.toml` 的 `database_id`。

## 3. 建表

```bash
wrangler d1 execute gw-club --remote --file=./schema.sql
```

看到 `Executed ... commands` 就成功了。

## 4. 设置密钥

```bash
wrangler secret put ADMIN_USER     # 管理后台账号，比如 admin
wrangler secret put ADMIN_PASS     # 管理后台密码，自己定，别用 123456
wrangler secret put AUTH_SECRET    # 随便一串 32 位以上随机字符
wrangler secret put IP_SALT        # 随便一串，用来给 IP 做哈希
```

生成随机串可以在本地跑：

```bash
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
```

> `AUTH_SECRET` 和 `IP_SALT` 不用记，丢了重新设置一次即可（已登录的管理端会失效，重新登录就行）。

### 云陪玩对接（可选，不配也能正常用）

```bash
wrangler secret put PB_APP_KEY       # pk_ 开头那串
wrangler secret put PB_APP_SECRET    # sk_ 开头那串
```

**这两串绝对不能写进 `index.html`、`admin.html`、`data.js` 或任何会被提交的文件。**
这个仓库是公开的，写进去等于把整店会员数据送人。只能通过 `wrangler secret` 存，
代码里用 `env.PB_APP_KEY` 读。

配好之后打开 `<你的地址>/api/admin/pb/status`（带上管理端 token）能看到
`{"configured":true,...}`，说明密钥读到了。

**现在还差接口清单。** 网关只接受 `POST`，body 里用 `path` 指定具体接口，
鉴权走请求头 `X-App-Key` / `X-App-Secret`——这三点已经实测确认。但
「有哪些 path、返回什么字段」需要平台文档。拿到文档后：

```bash
# 在本地先试，不用部署。密钥放 .dev.vars（已 gitignore）或直接传环境变量
node dev/pb-probe.mjs /文档里写的接口path --page=1 --size=5
```

能返回正常数据，就把 path 填进 `worker/peibanyun.js` 的 `PATHS`，
再补几行字段映射即可。`pb-probe.mjs` 不会打印密钥。

## 5. 部署

```bash
wrangler deploy
```

输出会给你一个地址，形如 `https://gw-club-api.xxx.workers.dev`。

先用浏览器打开 `<地址>/api/health`，看到 `{"ok":true,...}` 就通了。

## 6. 前端填地址

改两个文件里同一行：

- `index.html` 顶部：`window.GW_API_BASE = window.GW_API_BASE || '';`
- `admin.html` 顶部：同上

把空字符串换成你的 Worker 地址：

```html
<script>window.GW_API_BASE = 'https://gw-club-api.xxx.workers.dev';</script>
```

提交到 GitHub，等 1～2 分钟。

## 7. 导入老板名单

每位老板需要：昵称、6 位查询码、成对 token、当前余额、累计实际预存（不含赠送）。

字段都是**分**为单位（1280 元 = `128000`）。

先生成一个 token：

```bash
node -e "console.log(require('crypto').randomBytes(16).toString('hex'))"
```

然后执行（把值换成你自己的）：

```bash
wrangler d1 execute gw-club --remote --command "
INSERT INTO members(nickname, code, token, balance_cents, total_recharge_cents)
VALUES ('小鹿', '100001', '把刚才生成的32位token填这里', 128000, 380000);
"
```

- `balance_cents` 当前余额
- `total_recharge_cents` 累计实际预存（决定预存档位，赠送金额不计入）

批量导入建议先在 Excel 里整理成上面的 `VALUES` 形式，再一次性执行多条。

## 8. 上线自检

按顺序点一遍，全过就说明部署完成：

1. 手机打开 `https://srhovo.github.io/GW-CLUB/#me` → 显示「输入查询码」
2. 输入 `100001` → 出现余额、等级、账单
3. 打开 `https://srhovo.github.io/GW-CLUB/admin.html` → 用第 4 步的账号密码登录
4. 搜到这位老板 → 调整 → 充值 1 元 → 提交
5. 回到手机刷新「我的」→ 余额多了 1 元，账单多一条

任何一步失败，对照下面的排查表。

---

## 常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| 「我的」页提示「余额服务还没接上」 | `GW_API_BASE` 没改 | 回到第 6 步 |
| 输入查询码提示「查询码不存在」 | 数据库没这条，或 code 打错 | `wrangler d1 execute gw-club --remote --command "SELECT id,nickname,code FROM members"` 查一下 |
| 后台登录报 503 | 没设 `ADMIN_USER` / `ADMIN_PASS` | 回到第 4 步 |
| 后台登录报 401 | 密码不对 | 重新 `wrangler secret put ADMIN_PASS` |
| 所有接口 500 | `AUTH_SECRET` 没设 | 回到第 4 步 |
| 上传后页面没变化 | GitHub Pages 还在构建 | 等 2 分钟，强刷（下拉刷新） |

## 日常维护

| 要做的事 | 怎么做 |
|---|---|
| 加一位老板 | 第 7 步的 INSERT，换昵称/查询码/token |
| 改余额 | 不要直接改数据库，用 `admin.html` 操作（会留流水和操作人） |
| 老板忘了查询码 | 后台能看到查询码，直接发给他 |
| 查询码泄露 | 改 code：`UPDATE members SET code='新6位' WHERE id=?` |
| 备份 | `wrangler d1 export gw-club --remote --output=backup.sql`，建议每月一次 |
| 换管理密码 | `wrangler secret put ADMIN_PASS`，重新 deploy 不需要 |

## 安全底线

- 查询码 6 位，已做每 IP 每小时 10 次限制；不要把同一位老板的查询码发到群里
- 管理密码只发给需要改余额的人，离职就换
- `AUTH_SECRET` 泄露等于管理端 token 可伪造，怀疑泄露就换一个
- 本地 `dev/.dev.sqlite` 是测试数据，已在 `.gitignore` 里，不会上传

## 本地开发（可跳过）

```bash
node --experimental-sqlite dev/dev-server.mjs
```

打开 `http://127.0.0.1:8787`，自带 3 个测试老板（查询码 100001 / 100002 / 100003）和管理账号 `admin / gwclub2026`。

删掉 `dev/.dev.sqlite` 可重置演示数据。
