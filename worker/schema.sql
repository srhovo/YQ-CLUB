-- ============================================================
-- GW-CLUB 余额与反馈系统 · D1 表结构
-- 金额一律按「分」存整数，避免浮点误差
-- ============================================================

-- 老板（会员）表
CREATE TABLE IF NOT EXISTS members (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  nickname             TEXT    NOT NULL,
  code                 TEXT    NOT NULL UNIQUE,          -- 6 位查询码
  token                TEXT    NOT NULL UNIQUE,          -- 32 位专属凭证
  balance_cents        INTEGER NOT NULL DEFAULT 0,
  total_recharge_cents INTEGER NOT NULL DEFAULT 0,       -- 累计充值（含赠送，用于算 VIP）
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
