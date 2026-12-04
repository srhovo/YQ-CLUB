-- ============================================================
-- YQ-CLUB 余额与反馈系统 · D1 表结构
-- 金额一律按「分」存整数，避免浮点误差
-- ============================================================

-- 老板（会员）表
CREATE TABLE IF NOT EXISTS members (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  nickname             TEXT    NOT NULL,
  code                 TEXT    NOT NULL UNIQUE,          -- 6 位查询码
  token                TEXT    NOT NULL UNIQUE,          -- 32 位专属凭证
  balance_cents        INTEGER NOT NULL DEFAULT 0,
  total_recharge_cents INTEGER NOT NULL DEFAULT 0,       -- 本地累计预存（未绑定平台时用于算 VIP）
  baseline_recharge_cents INTEGER NOT NULL DEFAULT 0,    -- 接入平台前的历史累计（绑定时写入，之后只读）
  note                 TEXT,
  created_at           TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at           TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_members_code  ON members(code);
CREATE INDEX IF NOT EXISTS idx_members_token ON members(token);

-- 流水表（只增不改）
CREATE TABLE IF NOT EXISTS transactions (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id           INTEGER NOT NULL,
  type                TEXT    NOT NULL,                  -- recharge / consume / gift / adjust / refund
  amount_cents        INTEGER NOT NULL,                  -- 正数入账，负数出账
  balance_after_cents INTEGER NOT NULL,
  note                TEXT,
  operator            TEXT,                              -- 操作人（管理端账号名）
  created_at          TEXT    NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (member_id) REFERENCES members(id)
);
CREATE INDEX IF NOT EXISTS idx_tx_member ON transactions(member_id, id DESC);

-- 意见 / 投诉（匿名提交，仅后台可见）
CREATE TABLE IF NOT EXISTS feedback (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  type       TEXT    NOT NULL,                           -- club / companion / other
  target     TEXT,                                       -- 涉及陪玩（选填）
  content    TEXT    NOT NULL,
  contact    TEXT,                                       -- 选填，方便回访
  ip_hash    TEXT,                                       -- 防滥用用，不存明文 IP
  status     TEXT    NOT NULL DEFAULT 'new',             -- new / read / done
  created_at TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_feedback_status ON feedback(status, id DESC);

-- 限流（登录爆破 / 反馈刷屏）
CREATE TABLE IF NOT EXISTS rate_limits (
  k            TEXT    PRIMARY KEY,                      -- action:ipHash:window
  cnt          INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL
);

-- 通用配置（管理端账号等）
CREATE TABLE IF NOT EXISTS settings (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

-- ============================================================
-- 云陪玩镜像（平台是唯一账本，这里只读不写回）
-- 平台 11 个开放接口全部为查询类，没有写接口，因此不存在双向冲突。
-- ============================================================

-- 平台会员余额快照
CREATE TABLE IF NOT EXISTS platform_members (
  member_id     INTEGER PRIMARY KEY,          -- 平台会员 ID
  nickname      TEXT,
  level         TEXT,
  balance_cents INTEGER NOT NULL DEFAULT 0,   -- 平台余额（分）
  discount      TEXT,
  responsible   TEXT,
  status        TEXT,                         -- Y 启用 / N 停用
  remark        TEXT,
  wx_bound      INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT,
  synced_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pm_nick ON platform_members(nickname);

-- 本地会员 ↔ 平台会员 绑定关系（一个本地会员只能绑一个平台号）
CREATE TABLE IF NOT EXISTS platform_links (
  member_id          INTEGER PRIMARY KEY,
  platform_member_id INTEGER NOT NULL UNIQUE,
  platform_nickname  TEXT,
  linked_at          TEXT NOT NULL,
  linked_by          TEXT
);

-- 充值单镜像
CREATE TABLE IF NOT EXISTS platform_recharges (
  recharge_id   INTEGER PRIMARY KEY,
  member_id     INTEGER,
  member        TEXT,
  responsible   TEXT,
  amount_cents  INTEGER NOT NULL DEFAULT 0,
  gift_cents    INTEGER NOT NULL DEFAULT 0,
  discount      TEXT,
  status        TEXT,                          -- 待审核/已审核/已充值（仅已充值计余额）
  source        TEXT,
  remarks       TEXT,
  create_at     TEXT,
  update_at     TEXT,
  synced_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pr_member ON platform_recharges(member_id, create_at DESC);
CREATE INDEX IF NOT EXISTS idx_pr_nick   ON platform_recharges(member, create_at DESC);

-- 订单镜像（is_card=Y 且 已结单 才是划卡消费）
CREATE TABLE IF NOT EXISTS platform_orders (
  order_id    INTEGER PRIMARY KEY,
  member_id   INTEGER,                          -- 同步时按昵称解析落库，之后改名不影响历史
  order_type  TEXT,                             -- project / gift
  type        TEXT,
  status      TEXT,
  member      TEXT,
  playmate    TEXT,
  dispatch    TEXT,
  receive     TEXT,
  inviter     TEXT,
  duration    TEXT,
  total_cents INTEGER NOT NULL DEFAULT 0,
  team_cents  INTEGER NOT NULL DEFAULT 0,
  is_card     TEXT,                             -- Y 划卡 / N 现金
  remarks     TEXT,
  create_at   TEXT,
  update_at   TEXT,
  synced_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_po_member ON platform_orders(member_id, create_at DESC);
CREATE INDEX IF NOT EXISTS idx_po_nick   ON platform_orders(member, create_at DESC);

-- 同步游标
CREATE TABLE IF NOT EXISTS sync_state (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

-- 同步日志（同时用于统计当日调用次数，保护平台配额）
CREATE TABLE IF NOT EXISTS sync_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL,                    -- auto / manual / backfill
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  ok          INTEGER NOT NULL DEFAULT 0,
  calls       INTEGER NOT NULL DEFAULT 0,
  members     INTEGER NOT NULL DEFAULT 0,
  recharges   INTEGER NOT NULL DEFAULT 0,
  orders      INTEGER NOT NULL DEFAULT 0,
  message     TEXT
);
CREATE INDEX IF NOT EXISTS idx_synclog_at ON sync_log(started_at);
