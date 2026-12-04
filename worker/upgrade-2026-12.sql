-- ============================================================
-- 旧库升级（2026-12）
-- 上一轮已经建过库的，只需要补这一列；全新部署不用执行本文件。
--
--   npx wrangler d1 execute yq-club --remote --file=./upgrade-2026-12.sql
--
-- 如果报 "duplicate column name: baseline_recharge_cents"，
-- 说明这列已经有了，忽略即可。
-- 本文件只加列，不动任何数据。
-- ============================================================

ALTER TABLE members ADD COLUMN baseline_recharge_cents INTEGER NOT NULL DEFAULT 0;
