-- ============================================================
--  Cloudflare D1 建表脚本
--  执行方式（远程）：
--    npx wrangler d1 execute ai_chat_db --remote --file=./schema.sql
--  执行方式（本地 dev）：
--    npx wrangler d1 execute ai_chat_db --local  --file=./schema.sql
-- ============================================================

-- 全局配置表：只存一行（id = 1），避免多行歧义
CREATE TABLE IF NOT EXISTS sys_config (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  account_id  TEXT NOT NULL,              -- Cloudflare Account ID（32 位十六进制）
  api_token   TEXT NOT NULL,              -- Cloudflare API Token（cfut_ 开头）
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ------------------------------------------------------------
-- 模型目录缓存：从 Cloudflare 账号同步来的可用模型列表（单行 JSON）
-- 「同步全部」按钮触发刷新；未同步时后端用内置清单兜底
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ai_models_cache (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  payload     TEXT NOT NULL,              -- JSON: [{id,label,desc,group,task}]
  count       INTEGER NOT NULL DEFAULT 0,
  synced_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ------------------------------------------------------------
-- 模型可用性探测结果（单行 JSON）：{ "@cf/xxx": { ok, via, status, error } }
-- 「设置 → 测试可用性」后写入；/api/models 会带出来，把调不通的模型标灰
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS model_health (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  payload    TEXT NOT NULL,
  checked_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ------------------------------------------------------------
-- 可选：聊天落库日志（当前版本前端自行保存历史，后端不做记忆）
-- 如果以后想做"会话统计/额度看板"，取消下面注释即可
-- ------------------------------------------------------------
-- CREATE TABLE IF NOT EXISTS chat_log (
--   id         INTEGER PRIMARY KEY AUTOINCREMENT,
--   model      TEXT NOT NULL,
--   question   TEXT NOT NULL,
--   answer     TEXT,
--   ok         INTEGER NOT NULL DEFAULT 1,
--   err_code   TEXT,
--   created_at TEXT NOT NULL DEFAULT (datetime('now'))
-- );
-- CREATE INDEX IF NOT EXISTS idx_chat_log_created ON chat_log (created_at);

-- 自检：确认表结构
-- SELECT name, sql FROM sqlite_master WHERE type = 'table';
