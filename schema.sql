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
-- 可选：逐条聊天落库日志（当前版本不做，前端历史 + 上面的 chat_log 备份已够用）
-- 如果以后想做"会话统计/额度看板"，取消下面注释即可
-- ------------------------------------------------------------
-- CREATE TABLE IF NOT EXISTS chat_trace (
--   id         INTEGER PRIMARY KEY AUTOINCREMENT,
--   model      TEXT NOT NULL,
--   question   TEXT NOT NULL,
--   answer     TEXT,
--   ok         INTEGER NOT NULL DEFAULT 1,
--   err_code   TEXT,
--   created_at TEXT NOT NULL DEFAULT (datetime('now'))
-- );
-- CREATE INDEX IF NOT EXISTS idx_chat_trace_created ON chat_trace (created_at);

-- ------------------------------------------------------------
-- 账号体系（Worker 首次请求会自动建表；这里也放一份方便手跑/查阅）
--   users.site_id   = 登录用的「网站 ID」
--   users.pw_hash   = PBKDF2-SHA256 派生值（pbkdf2$迭代$盐$哈希），从不回传
--   users.cf_*      = 该用户自己的 Cloudflare Account ID 与 API Token
--   cf_api_token    = AES-256-GCM 密文（v1.iv.ct），密钥来自 AUTH_SECRET
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  site_id       TEXT NOT NULL COLLATE NOCASE UNIQUE,
  pw_hash       TEXT NOT NULL,
  cf_account_id TEXT,
  cf_api_token  TEXT,
  role          TEXT NOT NULL DEFAULT 'member',   -- 第一个注册的人 = owner
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
  last_login_at TEXT
);

-- 会话：Cookie 里放原文 token，库里只存它的 SHA-256
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ua         TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

-- 聊天记录云备份：payload 是 { version, model, messages:[{role,content,model,ts}] }
-- 这份结构就是以后接 Agent 的输入格式，导出 JSON 可直接复用
CREATE TABLE IF NOT EXISTS chat_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL,
  title      TEXT NOT NULL DEFAULT '',
  payload    TEXT NOT NULL,
  msg_count  INTEGER NOT NULL DEFAULT 0,
  chars      INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_chat_log_user ON chat_log (user_id, id DESC);

-- 自检：确认表结构
-- SELECT name, sql FROM sqlite_master WHERE type = 'table';
