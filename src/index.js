/**
 * ============================================================
 *  Cloudflare Workers · AI Chat 后端
 *  路由：
 *    GET  /api/models   模型列表
 *    GET  /api/config   配置状态（Token 打码）
 *    POST /api/config   保存 Account ID + API Token 到 D1
 *    POST /api/chat     对话（可选携带最近 N 轮上下文），SSE 流式转发
 *    POST /api/debate   双模型辩论（单轮发言 / 裁判点评），SSE
 *    GET  /api/media/models  图片 / 视频生成模型清单
 *    POST /api/media         文生图 / 文生视频（不带上下文 → 0 对话 token）
 *  绑定：env.DB (D1) / env.ASSETS (静态资源)
 * ============================================================
 */

/* ------------------------------ 常量 ------------------------------ */

/**
 * Cloudflare Workers AI 免费额度内可用的对话模型清单。
 * 按用途分组，前端下拉用 optgroup 呈现。
 * rate 为官方 Neurons 单价（每百万 token），仅用于展示成本，不影响功能。
 * 只有确认存在的模型才写进来；不确定的交给「同步全部」从账号实时拉取。
 */
const MODELS = [
  /* —— 通用对话 —— */
  {
    id: '@cf/meta/llama-3.2-1b-instruct',
    label: 'Llama 3.2 1B',
    vendor: 'Meta',
    desc: '极速，最省 Neurons',
    group: '通用对话',
    rate: { in: 2730, out: 20170 },
  },
  {
    id: '@cf/meta/llama-3.2-3b-instruct',
    label: 'Llama 3.2 3B',
    vendor: 'Meta',
    desc: '轻快，日常问答',
    group: '通用对话',
    rate: { in: 5130, out: 34070 },
  },
  {
    id: '@cf/meta/llama-3.1-8b-instruct',
    label: 'Llama 3.1 8B',
    vendor: 'Meta',
    desc: '均衡，默认推荐',
    badge: '默认',
    group: '通用对话',
    rate: { in: 25608, out: 75147 },
  },
  {
    id: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    label: 'Llama 3.3 70B',
    vendor: 'Meta',
    desc: '强推理，适合复杂任务',
    badge: '强力',
    group: '通用对话',
    rate: { in: 26668, out: 204805 },
  },
  {
    id: '@cf/google/gemma-3-12b-it',
    label: 'Gemma 3 12B',
    vendor: 'Google',
    desc: '多语言表现好',
    group: '通用对话',
    rate: { in: 24500, out: 73000 },
  },
  {
    id: '@cf/mistralai/mistral-small-3.1-24b-instruct',
    label: 'Mistral Small 3.1',
    vendor: 'Mistral',
    desc: '指令跟随精准',
    group: '通用对话',
    rate: { in: 36800, out: 110000 },
  },
  {
    id: '@cf/ibm-granite/granite-3.1-8b-instruct',
    label: 'Granite 3.1 8B',
    vendor: 'IBM',
    desc: '企业级稳健输出',
    group: '通用对话',
    rate: { in: 22000, out: 64000 },
  },

  /* —— 推理模型 —— */
  {
    id: '@cf/openai/gpt-oss-20b',
    label: 'GPT-OSS 20B',
    vendor: 'OpenAI',
    desc: '中量级推理，推荐',
    badge: '推荐',
    group: '推理模型',
    reasoning: true,
    rate: { in: 18182, out: 27273 },
  },
  {
    id: '@cf/openai/gpt-oss-120b',
    label: 'GPT-OSS 120B',
    vendor: 'OpenAI',
    desc: '旗舰级推理，最聪明',
    badge: '最强',
    group: '推理模型',
    reasoning: true,
    rate: { in: 31386, out: 50106 },
  },
  {
    id: '@cf/qwen/qwq-32b',
    label: 'QwQ 32B',
    vendor: 'Qwen',
    desc: '深度思考，数学逻辑强',
    group: '推理模型',
    reasoning: true,
    rate: { in: 45000, out: 135000 },
  },
  {
    id: '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b',
    label: 'DeepSeek R1 32B',
    vendor: 'DeepSeek',
    desc: '长链推理，可展示思考',
    group: '推理模型',
    reasoning: true,
    rate: { in: 45000, out: 135000 },
  },

  /* —— 代码 —— */
  {
    id: '@cf/qwen/qwen2.5-coder-32b-instruct',
    label: 'Qwen2.5 Coder 32B',
    vendor: 'Qwen',
    desc: '专业编码，代码补全',
    badge: '代码',
    group: '代码',
    rate: { in: 45000, out: 135000 },
  },
  {
    id: '@cf/defog/sqlcoder-7b-2',
    label: 'SQLCoder 7B',
    vendor: 'Defog',
    desc: '自然语言转 SQL',
    group: '代码',
    rate: { in: 22000, out: 64000 },
  },

  /* —— 视觉 —— */
  {
    id: '@cf/meta/llama-3.2-11b-vision-instruct',
    label: 'Llama 3.2 11B Vision',
    vendor: 'Meta',
    desc: '看图问答，图像理解',
    badge: '视觉',
    group: '视觉',
    rate: { in: 32680, out: 92000 },
  },
  {
    id: '@cf/meta/llama-4-scout-17b-16e-instruct',
    label: 'Llama 4 Scout',
    vendor: 'Meta',
    desc: '原生多模态，长上下文',
    group: '视觉',
    rate: { in: 24500, out: 73000 },
  },
];

const DEFAULT_MODEL = '@cf/meta/llama-3.1-8b-instruct';
const MODEL_IDS = new Set(MODELS.map((m) => m.id));

// 系统提示恒为第一条；上下文轮数由 context_rounds 控制（0 = 无记忆）
const SYSTEM_PROMPT =
  '你是一个专业、简洁的中文 AI 助手。回答使用 Markdown 排版，代码放在带语言标注的代码块中。不确定的信息请直接说明不确定，不要编造。';

const DEFAULT_MAX_INPUT = 4000;
const DEFAULT_MAX_OUTPUT = 2048; // 普通模型：够一段完整回答
// 推理模型（gpt-oss）的思考 token 也算在 max_tokens 里，2048 常常"想完就没了"，
// 长代码题会被硬截断，所以单独给一档更大的预算
const DEFAULT_MAX_OUTPUT_REASONING = 4096;
const DEFAULT_MAX_ROUNDS = 8; // 最多回带几轮（1 轮 = 1 问 + 1 答），与前端选择器上限一致
const DEFAULT_MAX_CONTEXT_CHARS = 12000; // 历史消息总字数预算，超出就从最旧的开始丢
const DEFAULT_MAX_CONTEXT_MSG = 4000; // 单条历史消息上限（超长"保头保尾"截断）

// Workers AI 免费额度：每账号每天 1 万 Neurons（按 UTC 日结算）。
// 这是"参考值"而不是账单：Paid 计划超额后会继续计费，不会停在 100%。
const DEFAULT_NEURON_LIMIT = 10000;
const GRAPHQL_URL = 'https://api.cloudflare.com/client/v4/graphql';

/** 推理模型判定：这些模型的思考过程会计入输出上限 */
function isReasoningModel(model) {
  const known = MODELS.find((m) => m.id === model);
  if (known) return Boolean(known.reasoning);
  return /gpt-oss|qwq|deepseek-r1|o3|o4-mini|reason/i.test(String(model || ''));
}

/* ------------------------------ 入口 ------------------------------ */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // 预检（同源部署其实用不到，方便你前后端分离时复用）
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    if (!url.pathname.startsWith('/api/')) {
      // 交给静态资源（public 目录）
      // 注意：命中静态文件时请求不会进 Worker，所以 .user.js 的响应头要写在 public/_headers 里
      return env.ASSETS.fetch(request);
    }

    try {
      if (url.pathname === '/api/models' && request.method === 'GET') {
        return getModels(request, env);
      }
      if (url.pathname === '/api/models/health' && request.method === 'POST') {
        return modelHealth(request, env);
      }
      if (url.pathname === '/api/models/sync' && request.method === 'POST') {
        return syncModels(request, env);
      }
      if (url.pathname === '/api/usage' && request.method === 'GET') {
        return getUsage(request, env);
      }
      if (url.pathname === '/api/usage/diag' && request.method === 'GET') {
        return usageDiag(request, env);
      }
      if (url.pathname === '/api/config' && request.method === 'GET') {
        return getConfig(request, env);
      }
      if (url.pathname === '/api/config' && request.method === 'POST') {
        return saveConfig(request, env);
      }
      // ── 账号 ──
      if (url.pathname === '/api/auth/me' && request.method === 'GET') {
        return authMe(request, env);
      }
      if (url.pathname === '/api/auth/register' && request.method === 'POST') {
        return register(request, env);
      }
      if (url.pathname === '/api/auth/login' && request.method === 'POST') {
        return login(request, env);
      }
      if (url.pathname === '/api/auth/logout' && request.method === 'POST') {
        return logout(request, env);
      }
      if (url.pathname === '/api/auth/password' && request.method === 'POST') {
        return changePassword(request, env);
      }
      // ── 聊天记录（云端备份）──
      if (url.pathname === '/api/chatlog' && request.method === 'GET') {
        return listChatLog(request, env);
      }
      if (url.pathname === '/api/chatlog' && request.method === 'POST') {
        return saveChatLog(request, env);
      }
      if (url.pathname.startsWith('/api/chatlog/')) {
        const id = Number(url.pathname.slice('/api/chatlog/'.length));
        if (!Number.isInteger(id) || id <= 0) {
          return fail(request, 'BAD_ID', '记录编号不合法。', 400);
        }
        if (request.method === 'GET') return getChatLog(request, env, id);
        if (request.method === 'DELETE') return deleteChatLog(request, env, id);
      }
      // ── 浏览器 Agent ──
      if (url.pathname === '/api/agent/tools' && request.method === 'GET') {
        return agentManifest(request);
      }
      if (url.pathname === '/api/agent' && request.method === 'POST') {
        return agentStep(request, env);
      }
      if (url.pathname === '/api/agent/keys' && request.method === 'GET') {
        return listAgentKeys(request, env);
      }
      if (url.pathname === '/api/agent/keys' && request.method === 'POST') {
        return createAgentKey(request, env);
      }
      if (url.pathname.startsWith('/api/agent/keys/') && request.method === 'DELETE') {
        const id = Number(url.pathname.slice('/api/agent/keys/'.length));
        if (!Number.isInteger(id) || id <= 0) {
          return fail(request, 'BAD_ID', '密钥编号不合法。', 400);
        }
        return revokeAgentKey(request, env, id);
      }
      if (url.pathname === '/api/chat' && request.method === 'POST') {
        return chat(request, env);
      }
      if (url.pathname === '/api/debate' && request.method === 'POST') {
        return debate(request, env);
      }
      if (url.pathname === '/api/media/models' && request.method === 'GET') {
        return getMediaModels(request);
      }
      if (url.pathname === '/api/media' && request.method === 'POST') {
        return generateMedia(request, env);
      }
      return fail(request, 'NOT_FOUND', '接口不存在，请检查请求路径与方法。', 404);
    } catch (err) {
      // 兜底：任何时候都不要把原始堆栈直接抛给浏览器
      console.error('[worker] unhandled', err?.stack || err);
      return fail(
        request,
        'INTERNAL',
        '服务器内部错误，请稍后重试。如果持续出现，请查看 Worker 实时日志。',
        500,
        String(err?.message || err),
      );
    }
  },
};

/* --------------------------- 响应工具 --------------------------- */

function corsHeaders(request) {
  const origin = request.headers.get('Origin');
  return {
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,x-admin-token,Authorization',
    // 只有真的带了 Origin 才能配 credentials（否则 * + credentials 会被浏览器判非法）
    ...(origin ? { 'Access-Control-Allow-Credentials': 'true' } : {}),
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function json(request, body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders(request),
    },
  });
}

/** 统一错误信封：{ ok:false, error:{ code, message, detail } } */
function fail(request, code, message, status = 400, detail) {
  return json(request, { ok: false, error: { code, message, detail } }, status);
}

/* --------------------------- 配置读取 --------------------------- */

async function readConfig(env) {
  try {
    const row = await env.DB.prepare(
      'SELECT account_id, api_token, updated_at FROM sys_config WHERE id = 1',
    ).first();
    return row || null;
  } catch {
    // 老库还没建 sys_config 时不要让整个站点 500
    return null;
  }
}

function maskToken(token) {
  if (!token) return '';
  const t = String(token);
  if (t.length <= 12) return '••••••';
  return `${t.slice(0, 8)}••••${t.slice(-4)}`;
}

/* ============================ 账号体系（D1） ============================ */

/**
 * 设计取舍：
 *  - 密码只存 PBKDF2-SHA256 派生值，永远不回传、不打日志
 *  - API Token 落库前用 AES-GCM 加密（密钥来自 AUTH_SECRET），返回一律打码
 *  - 会话用随机 token，库里存它的 SHA-256，Cookie 为 HttpOnly + SameSite=Lax
 *  - 表用 CREATE TABLE IF NOT EXISTS 自建：老库升级不用手动跑 schema.sql
 */

const SESSION_COOKIE = 'cfchat_sid';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SITE_ID_RE = /^[A-Za-z0-9_.@-]{3,32}$/;
const MIN_PASSWORD = 8;
const MAX_PASSWORD = 128;

const AUTH_DDL = [
  `CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  site_id       TEXT NOT NULL COLLATE NOCASE UNIQUE,
  pw_hash       TEXT NOT NULL,
  cf_account_id TEXT,
  cf_api_token  TEXT,
  role          TEXT NOT NULL DEFAULT 'member',
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
  last_login_at TEXT
)`,
  `CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ua         TEXT
)`,
  'CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)',
  `CREATE TABLE IF NOT EXISTS chat_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL,
  title      TEXT NOT NULL DEFAULT '',
  payload    TEXT NOT NULL,
  msg_count  INTEGER NOT NULL DEFAULT 0,
  chars      INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`,
  'CREATE INDEX IF NOT EXISTS idx_chat_log_user ON chat_log(user_id, id DESC)',
  // Agent 密钥：给油猴脚本跨站调用 /api/agent 用（Cookie 跨站带不过去）
  `CREATE TABLE IF NOT EXISTS agent_keys (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL,
  name         TEXT NOT NULL DEFAULT '',
  key_hash     TEXT NOT NULL UNIQUE,
  prefix       TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT,
  revoked      INTEGER NOT NULL DEFAULT 0
)`,
  'CREATE INDEX IF NOT EXISTS idx_agent_keys_user ON agent_keys(user_id, id DESC)',
];

let authReady = false;

/** 建表只跑一次（每个 isolate 一次），失败也不阻塞主流程 */
async function ensureAuthTables(env) {
  if (authReady) return;
  try {
    await env.DB.batch(AUTH_DDL.map((sql) => env.DB.prepare(sql)));
    authReady = true;
  } catch (e) {
    console.error('[auth] ddl failed', e?.message || e);
  }
}

const TE = new TextEncoder();
const TD = new TextDecoder();

function toHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(text) {
  return toHex(await crypto.subtle.digest('SHA-256', TE.encode(String(text))));
}

function randomHex(bytes = 32) {
  return toHex(crypto.getRandomValues(new Uint8Array(bytes)).buffer);
}

/** 等长比较，避免时序侧信道（这里同样长度的 hex，字符比较已足够） */
function constantEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hashPassword(env, password) {
  // 默认压到 1 万次：Workers 免费计划单请求 CPU 只有 10ms，迭代太高会直接 1102
  const iterations = toInt(env.PBKDF2_ITER, 10000, 1000, 300000);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', TE.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
  return `pbkdf2$${iterations}$${bytesToBase64(salt)}$${bytesToBase64(new Uint8Array(bits))}`;
}

async function verifyPassword(env, password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = toInt(parts[1], 10000, 1000, 300000);
  const salt = base64ToBytes(parts[2]);
  if (!salt) return false;
  const key = await crypto.subtle.importKey('raw', TE.encode(String(password)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
  return constantEq(bytesToBase64(new Uint8Array(bits)), parts[3]);
}

/* ------- 凭据加密：AUTH_SECRET → SHA-256 → AES-256-GCM ------- */

let cachedKey = null;

async function masterKey(env) {
  // 没配 secret 时退到 ADMIN_TOKEN，再退到固定串（仅保证能跑，生产请配 AUTH_SECRET）
  const secret = String(env.AUTH_SECRET || env.ADMIN_TOKEN || 'cfchat-local-fallback-secret');
  if (cachedKey && cachedKey.secret === secret) return cachedKey.key;
  const digest = await crypto.subtle.digest('SHA-256', TE.encode(`cfchat:v1:${secret}`));
  const key = await crypto.subtle.importKey('raw', digest, 'AES-GCM', false, ['encrypt', 'decrypt']);
  cachedKey = { secret, key };
  return key;
}

async function encryptText(env, plain) {
  if (!plain) return '';
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await masterKey(env);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, TE.encode(String(plain)));
  return `v1.${bytesToBase64(iv)}.${bytesToBase64(new Uint8Array(ct))}`;
}

async function decryptText(env, blob) {
  const s = String(blob || '');
  if (!s.startsWith('v1.')) return '';
  const [, ivB64, ctB64] = s.split('.');
  const iv = base64ToBytes(ivB64);
  const ct = base64ToBytes(ctB64);
  if (!iv || !ct) return '';
  try {
    const key = await masterKey(env);
    const out = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
    return TD.decode(out);
  } catch {
    // 换过 AUTH_SECRET：老密文解不开，让用户重填一次即可
    return '';
  }
}

/* ------- Cookie / 会话 ------- */

function cookieValue(request, name) {
  const raw = request.headers.get('Cookie') || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}

function sessionCookie(request, token, maxAgeSec) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`;
}

function requestToken(request) {
  const auth = request.headers.get('Authorization') || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return cookieValue(request, SESSION_COOKIE);
}

async function createSession(request, env, userId) {
  const token = randomHex(32);
  const hash = await sha256Hex(token);
  const now = Date.now();
  await env.DB.prepare(
    'INSERT INTO sessions (token_hash, user_id, created_at, expires_at, ua) VALUES (?, ?, ?, ?, ?)',
  )
    .bind(hash, userId, now, now + SESSION_TTL_MS, String(request.headers.get('User-Agent') || '').slice(0, 200))
    .run();
  // 顺手清过期会话，表不会越积越长
  try {
    await env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now).run();
  } catch {}
  return token;
}

async function userBySession(token, env) {
  if (!token || token.startsWith(AGENT_KEY_PREFIX)) return null;
  await ensureAuthTables(env);
  const hash = await sha256Hex(token);
  let row = null;
  try {
    row = await env.DB.prepare(
      `SELECT u.id, u.site_id, u.cf_account_id, u.cf_api_token, u.role,
              u.created_at, u.updated_at, u.last_login_at, s.expires_at
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ? LIMIT 1`,
    )
      .bind(hash)
      .first();
  } catch {
    return null;
  }
  if (!row) return null;
  if (Number(row.expires_at) < Date.now()) {
    try {
      await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(hash).run();
    } catch {}
    return null;
  }
  return row;
}

/** Agent 密钥（cfag_ 开头）→ 对应用户；撤销后立刻失效 */
async function userByAgentKey(request, env) {
  const key = agentKeyFromRequest(request);
  if (!key) return null;
  await ensureAuthTables(env);
  const hash = await sha256Hex(key);
  let row = null;
  try {
    row = await env.DB.prepare(
      `SELECT u.id, u.site_id, u.cf_account_id, u.cf_api_token, u.role,
              u.created_at, u.updated_at, u.last_login_at, k.id AS key_id
         FROM agent_keys k JOIN users u ON u.id = k.user_id
        WHERE k.key_hash = ? AND k.revoked = 0 LIMIT 1`,
    )
      .bind(hash)
      .first();
  } catch {
    return null;
  }
  if (!row) return null;
  try {
    await env.DB.prepare('UPDATE agent_keys SET last_used_at = datetime(\'now\') WHERE id = ?')
      .bind(row.key_id)
      .run();
  } catch {}
  return row;
}

async function currentUser(request, env) {
  const raw = requestToken(request);
  if (raw && !raw.startsWith(AGENT_KEY_PREFIX)) {
    const row = await userBySession(raw, env);
    if (row) return row;
  }
  return userByAgentKey(request, env);
}

/** 对外公开的账号信息：Token 一律只给打码版 */
async function authPayload(user, env) {
  if (!user) return null;
  const token = await decryptText(env, user.cf_api_token);
  return {
    site_id: user.site_id,
    role: user.role || 'member',
    created_at: user.created_at || null,
    last_login_at: user.last_login_at || null,
    updated_at: user.updated_at || null,
    account_id: user.cf_account_id || '',
    token_masked: maskToken(token),
    has_credentials: Boolean(user.cf_account_id && token),
  };
}

/* ------- 登录失败节流（内存级，冷启动重置；够挡住脚本撞库）------- */

const loginGuard = new Map();
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILS = 10;

function guardKey(request, siteId) {
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  return `${ip}|${String(siteId).toLowerCase()}`;
}

function guardBlocked(request, siteId) {
  const rec = loginGuard.get(guardKey(request, siteId));
  if (!rec) return 0;
  if (Date.now() > rec.until) {
    loginGuard.delete(guardKey(request, siteId));
    return 0;
  }
  return rec.fails >= LOGIN_MAX_FAILS ? Math.ceil((rec.until - Date.now()) / 1000) : 0;
}

function guardFail(request, siteId) {
  const key = guardKey(request, siteId);
  const rec = loginGuard.get(key);
  const now = Date.now();
  if (!rec || now > rec.until) loginGuard.set(key, { fails: 1, until: now + LOGIN_WINDOW_MS });
  else rec.fails += 1;
  if (loginGuard.size > 2000) loginGuard.clear();
}

function guardPass(request, siteId) {
  loginGuard.delete(guardKey(request, siteId));
}

/* ------- 响应带 Set-Cookie ------- */

function jsonWith(request, body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders(request),
      ...extra,
    },
  });
}

/* ------- 路由实现：账号 ------- */

async function authMe(request, env) {
  await ensureAuthTables(env);
  const user = await currentUser(request, env);
  let hasOwner = false;
  try {
    const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'owner'").first();
    hasOwner = Number(row?.c || 0) > 0;
  } catch {}
  return json(request, {
    ok: true,
    enabled: true,
    user: await authPayload(user, env),
    has_owner: hasOwner,
    registration_open: String(env.REGISTRATION_OPEN ?? 'true') !== 'false',
    guest_credentials: String(env.ALLOW_GUEST_CREDENTIALS ?? 'true') !== 'false',
  });
}

async function register(request, env) {
  await ensureAuthTables(env);
  if (String(env.REGISTRATION_OPEN ?? 'true') === 'false') {
    return fail(request, 'REGISTER_CLOSED', '本站已关闭注册，请联系站长开通账号。', 403);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return fail(request, 'BAD_JSON', '请求体不是合法的 JSON。', 400);
  }

  const siteId = String(body?.site_id || '').trim();
  const password = String(body?.password || '');

  if (!SITE_ID_RE.test(siteId)) {
    return fail(request, 'BAD_SITE_ID', '网站 ID 需 3–32 位，只能包含字母、数字、下划线、点、@ 和短横线。', 400);
  }
  if (password.length < MIN_PASSWORD) {
    return fail(request, 'WEAK_PASSWORD', `密码至少 ${MIN_PASSWORD} 位。`, 400);
  }
  if (password.length > MAX_PASSWORD) {
    return fail(request, 'LONG_PASSWORD', `密码最多 ${MAX_PASSWORD} 位。`, 400);
  }

  const exists = await env.DB.prepare('SELECT id FROM users WHERE site_id = ?').bind(siteId).first();
  if (exists) {
    return fail(request, 'SITE_ID_TAKEN', '这个网站 ID 已被注册，换个名字或直接登录。', 409);
  }

  let role = 'member';
  try {
    const row = await env.DB.prepare('SELECT COUNT(*) AS c FROM users').first();
    if (Number(row?.c || 0) === 0) role = 'owner';
  } catch {}

  const hash = await hashPassword(env, password);
  let userId = 0;
  try {
    const res = await env.DB.prepare(
      `INSERT INTO users (site_id, pw_hash, role, created_at, updated_at, last_login_at)
       VALUES (?, ?, ?, datetime('now'), datetime('now'), datetime('now'))`,
    )
      .bind(siteId, hash, role)
      .run();
    userId = Number(res?.meta?.last_row_id || 0);
  } catch (e) {
    // 并发注册时唯一索引会兜底
    if (/unique|constraint/i.test(String(e?.message || e))) {
      return fail(request, 'SITE_ID_TAKEN', '这个网站 ID 已被注册，换个名字或直接登录。', 409);
    }
    throw e;
  }

  const token = await createSession(request, env, userId);
  const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first();
  return jsonWith(
    request,
    { ok: true, user: await authPayload(user, env), created: true, is_first: role === 'owner' },
    200,
    { 'Set-Cookie': sessionCookie(request, token, Math.floor(SESSION_TTL_MS / 1000)) },
  );
}

async function login(request, env) {
  await ensureAuthTables(env);

  let body;
  try {
    body = await request.json();
  } catch {
    return fail(request, 'BAD_JSON', '请求体不是合法的 JSON。', 400);
  }

  const siteId = String(body?.site_id || '').trim();
  const password = String(body?.password || '');
  if (!siteId || !password) {
    return fail(request, 'EMPTY_CREDENTIALS', '请填写网站 ID 和密码。', 400);
  }

  const blockedFor = guardBlocked(request, siteId);
  if (blockedFor) {
    return fail(request, 'TOO_MANY_TRIES', `尝试次数过多，请 ${Math.ceil(blockedFor / 60)} 分钟后再试。`, 429);
  }

  const user = await env.DB.prepare('SELECT * FROM users WHERE site_id = ? LIMIT 1').bind(siteId).first();
  // 无论账号存不存在都走一次哈希，避免用响应时间探测账号是否注册过
  const okPw = await verifyPassword(env, password, user?.pw_hash || 'pbkdf2$10000$AAAA$AAAA');
  if (!user || !okPw) {
    guardFail(request, siteId);
    return fail(request, 'BAD_CREDENTIALS', '网站 ID 或密码不正确。', 401);
  }

  guardPass(request, siteId);
  try {
    await env.DB.prepare("UPDATE users SET last_login_at = datetime('now') WHERE id = ?").bind(user.id).run();
  } catch {}

  const token = await createSession(request, env, user.id);
  const fresh = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first();
  return jsonWith(
    request,
    { ok: true, user: await authPayload(fresh, env) },
    200,
    { 'Set-Cookie': sessionCookie(request, token, Math.floor(SESSION_TTL_MS / 1000)) },
  );
}

async function logout(request, env) {
  const raw = requestToken(request);
  if (raw) {
    try {
      const hash = await sha256Hex(raw);
      await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(hash).run();
    } catch {}
  }
  return jsonWith(request, { ok: true }, 200, {
    'Set-Cookie': sessionCookie(request, '', 0),
  });
}

async function changePassword(request, env) {
  const user = await currentUser(request, env);
  if (!user) return fail(request, 'LOGIN_REQUIRED', '请先登录。', 401);

  let body;
  try {
    body = await request.json();
  } catch {
    return fail(request, 'BAD_JSON', '请求体不是合法的 JSON。', 400);
  }

  const oldPw = String(body?.old_password || '');
  const newPw = String(body?.new_password || '');
  if (newPw.length < MIN_PASSWORD) return fail(request, 'WEAK_PASSWORD', `新密码至少 ${MIN_PASSWORD} 位。`, 400);
  if (newPw.length > MAX_PASSWORD) return fail(request, 'LONG_PASSWORD', `新密码最多 ${MAX_PASSWORD} 位。`, 400);

  const okPw = await verifyPassword(env, oldPw, user.pw_hash || '');
  if (!okPw) return fail(request, 'BAD_CREDENTIALS', '当前密码不正确。', 401);

  const hash = await hashPassword(env, newPw);
  await env.DB.prepare("UPDATE users SET pw_hash = ?, updated_at = datetime('now') WHERE id = ?").bind(hash, user.id).run();
  // 改密后踢掉所有旧会话，再发一个新 Cookie 给当前设备
  try {
    await env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id).run();
  } catch {}
  const token = await createSession(request, env, user.id);
  return jsonWith(request, { ok: true }, 200, {
    'Set-Cookie': sessionCookie(request, token, Math.floor(SESSION_TTL_MS / 1000)),
  });
}

/* ------- 路由实现：聊天记录云备份 ------- */

const CLOUD_MAX_MSGS = 400;
const CLOUD_MAX_CHARS = 400_000;

async function listChatLog(request, env) {
  const user = await currentUser(request, env);
  if (!user) return fail(request, 'LOGIN_REQUIRED', '请先登录后再用云端备份。', 401);
  await ensureAuthTables(env);
  const { results } = await env.DB.prepare(
    'SELECT id, title, msg_count, chars, created_at FROM chat_log WHERE user_id = ? ORDER BY id DESC LIMIT 50',
  )
    .bind(user.id)
    .all();
  return json(request, { ok: true, items: results || [] });
}

async function saveChatLog(request, env) {
  const user = await currentUser(request, env);
  if (!user) return fail(request, 'LOGIN_REQUIRED', '请先登录后再用云端备份。', 401);
  await ensureAuthTables(env);

  let body;
  try {
    body = await request.json();
  } catch {
    return fail(request, 'BAD_JSON', '请求体不是合法的 JSON。', 400);
  }

  const messages = Array.isArray(body?.messages) ? body.messages : [];
  if (!messages.length) return fail(request, 'EMPTY_LOG', '当前没有可备份的聊天记录。', 400);
  if (messages.length > CLOUD_MAX_MSGS) {
    return fail(request, 'LOG_TOO_LONG', `一次最多备份 ${CLOUD_MAX_MSGS} 条消息。`, 400);
  }

  const clean = messages
    .filter((m) => m && typeof m.content === 'string')
    .map((m) => ({
      role: m.role === 'user' ? 'user' : 'assistant',
      content: m.content.slice(0, 20000),
      model: m.model ? String(m.model).slice(0, 80) : undefined,
      ts: m.ts || null,
    }));
  const chars = clean.reduce((n, m) => n + m.content.length, 0);
  if (chars > CLOUD_MAX_CHARS) {
    return fail(request, 'LOG_TOO_LARGE', '记录太大了（超过 40 万字），先导出成本地文件吧。', 413);
  }

  const firstUser = clean.find((m) => m.role === 'user');
  const title = String(body?.title || firstUser?.content || '未命名对话').replace(/\s+/g, ' ').slice(0, 60);
  const payload = JSON.stringify({ version: 1, model: body?.model || '', messages: clean });

  const res = await env.DB.prepare(
    'INSERT INTO chat_log (user_id, title, payload, msg_count, chars, created_at) VALUES (?, ?, ?, ?, ?, datetime(\'now\'))',
  )
    .bind(user.id, title, payload, clean.length, chars)
    .run();

  // 每人只留最近 20 份，防止无限膨胀
  try {
    await env.DB.prepare(
      `DELETE FROM chat_log WHERE user_id = ? AND id NOT IN (
         SELECT id FROM chat_log WHERE user_id = ? ORDER BY id DESC LIMIT 20
       )`,
    )
      .bind(user.id, user.id)
      .run();
  } catch {}

  return json(request, { ok: true, id: Number(res?.meta?.last_row_id || 0), title, msg_count: clean.length, chars });
}

async function getChatLog(request, env, id) {
  const user = await currentUser(request, env);
  if (!user) return fail(request, 'LOGIN_REQUIRED', '请先登录。', 401);
  await ensureAuthTables(env);
  const row = await env.DB.prepare('SELECT id, title, payload, msg_count, chars, created_at FROM chat_log WHERE id = ? AND user_id = ?')
    .bind(id, user.id)
    .first();
  if (!row) return fail(request, 'NOT_FOUND', '这份记录不存在，或不属于当前账号。', 404);
  let data = null;
  try {
    data = JSON.parse(row.payload);
  } catch {}
  return json(request, {
    ok: true,
    item: {
      id: row.id,
      title: row.title,
      msg_count: row.msg_count,
      chars: row.chars,
      created_at: row.created_at,
      messages: data?.messages || [],
      model: data?.model || '',
    },
  });
}

async function deleteChatLog(request, env, id) {
  const user = await currentUser(request, env);
  if (!user) return fail(request, 'LOGIN_REQUIRED', '请先登录。', 401);
  await ensureAuthTables(env);
  await env.DB.prepare('DELETE FROM chat_log WHERE id = ? AND user_id = ?').bind(id, user.id).run();
  return json(request, { ok: true });
}

/* ------- 凭据来源：登录用户优先，其次站点默认配置 ------- */

/**
 * 所有需要调用 Cloudflare 的接口都走这里，保证：
 *  - 登录用户用自己的 Account ID / Token
 *  - 未登录（或本人还没填）时回落到 sys_config，站点不至于变砖
 *  - ALLOW_GUEST_CREDENTIALS=false 时，登录用户不借用站点默认额度
 */
async function resolveConfig(request, env) {
  const user = await currentUser(request, env);
  if (user) {
    const token = await decryptText(env, user.cf_api_token);
    if (user.cf_account_id && token) {
      return { account_id: user.cf_account_id, api_token: token, scope: 'user', user, updated_at: user.updated_at };
    }
  }
  const allowGuest = String(env.ALLOW_GUEST_CREDENTIALS ?? 'true') !== 'false';
  if (!user || allowGuest) {
    const row = await readConfig(env);
    if (row?.api_token && row?.account_id) {
      return { ...row, scope: 'global', user: user || null };
    }
  }
  return null;
}

/* ======================= 浏览器 Agent（工具协议） ======================= */

const AGENT_KEY_PREFIX = 'cfag_';
const DEFAULT_AGENT_STEP_TOKENS = 700; // 一步只输出一个小 JSON，给多了纯浪费
const DEFAULT_AGENT_STEPS = 10; // 一轮任务最多几步
const AGENT_MAX_STEPS = 16; // 硬上限：防止死循环把钱烧完
const AGENT_TRACE_KEEP = 5; // 只带最近 5 步，越早的越没用
const AGENT_RESULT_CHARS = 600; // 单步结果回灌上限
const AGENT_OBS_CHARS = 3000; // read_page 返回正文上限

/**
 * 工具清单是「前后端 + 油猴」三方共用的契约。
 * 名字一旦改了，public/agent-core.js 和 public/cf-agent.user.js 必须同步。
 */
const AGENT_TOOLS = [
  { name: 'read_page', args: { max: 'int?' }, desc: '读当前页标题 + 可见文字（按钮、链接、正文都在里面）' },
  { name: 'find', args: { text: 'str?', selector: 'str?', limit: 'int?' }, desc: '找元素，返回序号 i、标签、文字、是否可点；后面 click/type 用 i' },
  { name: 'click', args: { i: 'int?', text: 'str?', selector: 'str?' }, desc: '点击元素（按序号或文字匹配）' },
  { name: 'type', args: { i: 'int?', selector: 'str?', text: 'str', submit: 'bool?' }, desc: '往输入框/文本域填字，submit=1 时顺带回车' },
  { name: 'press', args: { key: 'str' }, desc: '按一个键：Enter / Escape / Tab / ArrowDown' },
  { name: 'scroll', args: { to: 'str', amount: 'int?' }, desc: '滚动：top / bottom / up / down' },
  { name: 'goto', args: { url: 'str' }, desc: '跳转到新网址（会重新加载页面）' },
  { name: 'wait', args: { ms: 'int?', selector: 'str?' }, desc: '等一会儿，或等某元素出现（最多 8 秒）' },
];

const AGENT_TOOL_DOC = AGENT_TOOLS.map((t) => `${t.name}{${Object.entries(t.args).map(([k, v]) => `${k}:${v}`).join(',')}} = ${t.desc}`).join('\n');

const AGENT_SYSTEM = `你是浏览器操作员。每一步只输出一个 JSON 对象，除此之外不要输出任何字符。

可用工具（args 里的 ? 表示可省略）：
${AGENT_TOOL_DOC}

输出格式：
{"thought":"一句话说明为什么这么做","tool":"工具名","args":{...}}
任务完成时输出：
{"thought":"...","done":true,"answer":"给用户的中文结论"}

硬性规则：
1. 只能输出 JSON，不要 markdown、不要代码块、不要额外解释。
2. 不知道元素在哪，就先 find 按文字找；拿到 i 再用 click / type 的 i 字段，别猜 CSS 选择器。
3. 一次只做一个动作，等结果回来再决定下一步。
4. 页面信息已经够回答目标，立刻 done —— 不要为了多走几步而乱点。
5. 碰到登录、验证码、支付、实名，直接 done 并说明需要人工处理。
6. 不点「删除 / 支付 / 下单 / 注销 / 退订」这类破坏性按钮，除非目标明确要求。
7. find 同一个词最多试两次。两次都没有，就认定这个页面没有你要的元素：改用 read_page 看全页，或者直接 done，在 answer 里说清这页缺什么、建议用户去哪。
8. 「搜索框 / 输入框」不一定叫 input：也可能是 textarea 或 contenteditable。按文字找不到时，用 selector 直接试 textarea、input，而不是反复 find 同一个词。
9. 报告结果时只写页面里真实看到的内容，不要编造标题、数字或链接。
10. 【最重要】只围绕用户的「目标」做事，不要自己发明新目标。比如目标是「总结这篇文章」，就不要去找什么「评论」「点赞数」，直接 read_page 拿到正文就 done。
11. 同一个动作连续做了 2 次都没进展，就停止重复：read_page 已经读到了正文，就把它整理成答案 done，不要再回头 find。宁可早一步 done 给出「已读到的内容」，也不要空转把步数烧完。
12. done 的 answer 必须是给用户的完整中文结论，直接复述/总结你已经从 read_page 拿到的正文；没有拿到任何内容时才说明「没读到」。`;

function agentKeyFromRequest(request) {
  const auth = request.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) return '';
  const key = auth.slice(7).trim();
  return key.startsWith(AGENT_KEY_PREFIX) ? key : '';
}

function agentManifest(request) {
  return json(request, {
    ok: true,
    version: 1,
    tools: AGENT_TOOLS,
    limits: {
      steps: DEFAULT_AGENT_STEPS,
      max_steps: AGENT_MAX_STEPS,
      step_tokens: DEFAULT_AGENT_STEP_TOKENS,
      goal_chars: 600,
      observation_chars: AGENT_OBS_CHARS,
      trace_keep: AGENT_TRACE_KEEP,
    },
    // 油猴脚本据此判断「当前页面是不是本站」；用请求本身的域名，换域名/多域名自动正确
    site: new URL(request.url).origin,
  });
}

/** 收敛前端回传的执行轨迹：只认已知工具，单条结果截断 */
function normalizeAgentSteps(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const s of input.slice(-AGENT_MAX_STEPS)) {
    if (!s || typeof s.tool !== 'string') continue;
    const tool = AGENT_TOOLS.some((t) => t.name === s.tool) ? s.tool : String(s.tool).slice(0, 24);
    const args = s.args && typeof s.args === 'object' ? s.args : {};
    out.push({
      tool,
      args,
      result: String(s.result ?? '').slice(0, AGENT_RESULT_CHARS * 2),
    });
  }
  return out;
}

function agentTrace(steps) {
  if (!steps.length) return '（还没有执行任何动作）';
  return steps
    .slice(-AGENT_TRACE_KEEP)
    .map((s, i) => {
      let a = '';
      try {
        a = JSON.stringify(s.args || {});
      } catch {
        a = '{}';
      }
      return `${i + 1}. ${s.tool}(${a.slice(0, 160)}) → ${String(s.result || '').slice(0, AGENT_RESULT_CHARS) || '(空)'}`;
    })
    .join('\n');
}

/** 单步推理：给模型目标 + 页面信息 + 最近轨迹，让它决定下一个动作 */
async function agentStep(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return fail(request, 'BAD_JSON', '请求体不是合法的 JSON。', 400);
  }

  const goal = String(body?.goal || '').trim();
  if (!goal) return fail(request, 'EMPTY_GOAL', '请先写清要让 Agent 做什么。', 400);
  if (goal.length > 600) return fail(request, 'TOO_LONG', `目标太长（${goal.length} 字），600 字以内即可。`, 400);

  const askedModel = String(body?.model || '');
  const model = MODEL_IDS.has(askedModel) || /^@cf\/[\w./-]+$/.test(askedModel) ? askedModel : DEFAULT_MODEL;

  const steps = normalizeAgentSteps(body?.steps);
  const maxSteps = toInt(body?.max_steps, DEFAULT_AGENT_STEPS, 1, AGENT_MAX_STEPS);
  const n = steps.length + 1;

  const cfg = await resolveConfig(request, env);

  // 带了 cfag_ 密钥就必须真有效：无效时不能静默回落到站点默认额度
  if (agentKeyFromRequest(request) && !cfg?.user) {
    return fail(
      request,
      'BAD_AGENT_KEY',
      'Agent 密钥无效或已撤销。去站点「账号 → Agent 接入」重新生成一枚。',
      401,
    );
  }

  if (!cfg?.api_token || !cfg?.account_id) {
    return fail(
      request,
      'NOT_CONFIGURED',
      '还没有可用的 Cloudflare 凭据。先登录，在「账号」里填 Account ID 与 API Token。',
      412,
    );
  }

  const page = body?.page && typeof body.page === 'object' ? body.page : {};
  const pageLine = `${String(page.title || '(无标题)').slice(0, 120)} — ${String(page.url || '').slice(0, 300)}`;

  const ask = `目标：${goal}

当前页面：${pageLine}

最近的动作：
${agentTrace(steps)}

这是第 ${n} 步（最多 ${maxSteps} 步）。请输出下一个动作的 JSON。`;

  const reasoning = isReasoningModel(model);
  const stepTokens = toInt(env.AGENT_STEP_TOKENS, DEFAULT_AGENT_STEP_TOKENS, 200, 4000);
  // 推理模型的思维链也算在 max_tokens 里，给它留够，否则正文空
  const maxOut = reasoning ? Math.max(stepTokens, 1600) : stepTokens;

  const payload = {
    model,
    messages: [
      { role: 'system', content: AGENT_SYSTEM },
      { role: 'user', content: ask },
    ],
    stream: true,
    temperature: 0.3,
    max_tokens: maxOut,
  };
  const effort = String(env.REASONING_EFFORT ?? 'low').trim();
  if (effort && reasoning) payload.reasoning_effort = effort;

  return streamChatUpstream(
    cfg,
    payload,
    { agent: { step: n, max_steps: maxSteps, tools: AGENT_TOOLS.length }, limits: { max_output: maxOut, reasoning } },
    request,
  );
}

/* ------- Agent 密钥管理（登录后可用）------- */

async function listAgentKeys(request, env) {
  const user = await currentUser(request, env);
  if (!user) return fail(request, 'LOGIN_REQUIRED', '请先登录后再管理 Agent 密钥。', 401);

  let rows = [];
  try {
    const res = await env.DB.prepare(
      'SELECT id, name, prefix, created_at, last_used_at, revoked FROM agent_keys WHERE user_id = ? ORDER BY id DESC LIMIT 20',
    )
      .bind(user.id)
      .all();
    rows = res?.results || [];
  } catch {
    rows = [];
  }
  return json(request, {
    ok: true,
    keys: rows.map((r) => ({
      id: r.id,
      name: r.name || '未命名',
      prefix: r.prefix || '',
      created_at: r.created_at || null,
      last_used_at: r.last_used_at || null,
      revoked: Boolean(r.revoked),
    })),
  });
}

async function createAgentKey(request, env) {
  const user = await currentUser(request, env);
  if (!user) return fail(request, 'LOGIN_REQUIRED', '请先登录后再生成 Agent 密钥。', 401);

  let body = {};
  try {
    body = (await request.json()) || {};
  } catch {}
  const name = String(body?.name || '浏览器插件').trim().slice(0, 32) || '浏览器插件';

  // 一个人最多 10 个有效密钥，够用了，也防刷
  let count = 0;
  try {
    const row = await env.DB.prepare(
      'SELECT COUNT(*) AS c FROM agent_keys WHERE user_id = ? AND revoked = 0',
    )
      .bind(user.id)
      .first();
    count = Number(row?.c) || 0;
  } catch {}
  if (count >= 10) {
    return fail(request, 'TOO_MANY_KEYS', '有效密钥已有 10 个，先撤销几个再生成。', 400);
  }

  const key = AGENT_KEY_PREFIX + randomHex(20);
  const hash = await sha256Hex(key);
  const prefix = `${key.slice(0, 11)}…${key.slice(-4)}`;
  let id = 0;
  try {
    const r = await env.DB.prepare(
      'INSERT INTO agent_keys (user_id, name, key_hash, prefix) VALUES (?, ?, ?, ?)',
    )
      .bind(user.id, name, hash, prefix)
      .run();
    id = Number(r?.meta?.last_row_id) || 0;
  } catch (e) {
    return fail(request, 'KEY_FAILED', '密钥生成失败，请稍后重试。', 500, String(e?.message || e));
  }

  // 明文只在这里返回一次，之后库里只有哈希
  return json(request, { ok: true, id, name, prefix, key, site: new URL(request.url).origin });
}

async function revokeAgentKey(request, env, id) {
  const user = await currentUser(request, env);
  if (!user) return fail(request, 'LOGIN_REQUIRED', '请先登录。', 401);
  try {
    await env.DB.prepare('UPDATE agent_keys SET revoked = 1 WHERE id = ? AND user_id = ?')
      .bind(id, user.id)
      .run();
  } catch (e) {
    return fail(request, 'KEY_FAILED', '撤销失败，请稍后重试。', 500, String(e?.message || e));
  }
  return json(request, { ok: true });
}

/* ---------------------------- 路由实现 ---------------------------- */


const MODEL_CACHE_DDL = `CREATE TABLE IF NOT EXISTS ai_models_cache (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  payload     TEXT NOT NULL,
  count       INTEGER NOT NULL DEFAULT 0,
  synced_at   TEXT NOT NULL DEFAULT (datetime('now'))
)`;

/** 确保缓存表存在（老库升级上来时省得手动跑 schema.sql） */
async function ensureModelCacheTable(env) {
  try {
    await env.DB.prepare(MODEL_CACHE_DDL).run();
  } catch {}
}

/** 读取同步来的模型缓存（表可能还没建，静默失败） */
async function readModelCache(env) {
  try {
    const row = await env.DB.prepare(
      'SELECT payload, count, synced_at FROM ai_models_cache WHERE id = 1',
    ).first();
    if (!row?.payload) return null;
    const list = JSON.parse(row.payload);
    if (!Array.isArray(list) || !list.length) return null;
    return { list, count: row.count || list.length, synced_at: row.synced_at };
  } catch {
    return null;
  }
}

async function getModels(request, env) {
  const limit = toInt(env?.NEURON_DAILY_LIMIT, DEFAULT_NEURON_LIMIT, 1, 100000000);
  const cache = await readModelCache(env);

  // 内置清单 + 远端同步结果，按 id 去重（内置的 label/desc 更友好，优先保留）
  const builtin = new Map(MODELS.map((m) => [m.id, m]));
  const merged = [...MODELS];
  if (cache) {
    for (const m of cache.list) {
      if (!m?.id || builtin.has(m.id)) continue;
      merged.push(m);
    }
  }

  // 上次探测结果：前端用来把「确定调不通」的模型标灰，避免再踩同一个坑
  const health = await readModelHealth(env);

  return json(request, {
    ok: true,
    default: DEFAULT_MODEL,
    models: merged,
    neuron_daily_limit: limit,
    synced: cache ? { count: cache.count, at: cache.synced_at } : null,
    health: health ? { map: health.map, checked_at: health.checked_at } : null,
    total: merged.length,
  });
}

/**
 * POST /api/models/sync —— 从 Cloudflare 拉取该账号所有可用模型，筛出对话类，存进 D1。
 *
 * 走 /ai/models/search：返回账号真实可用的模型全集（含免费额度内的全部模型），
 * 比硬编码清单可靠。筛掉 embedding / 语音 / 图像生成等非对话任务。
 */
async function syncModels(request, env) {
  // 有账号体系后：登录用户用自己凭据同步自己的模型目录；纯游客仍按管理口令校验
  const user = await currentUser(request, env);
  if (env.ADMIN_TOKEN && !user) {
    const got = request.headers.get('x-admin-token') || '';
    if (got !== env.ADMIN_TOKEN) {
      return fail(request, 'ADMIN_REQUIRED', '管理员口令不正确，无法同步模型目录。', 401);
    }
  }

  const cfg = await resolveConfig(request, env);
  if (!cfg?.api_token || !cfg?.account_id) {
    return fail(request, 'NOT_CONFIGURED', '尚未完成配置，无法同步模型目录。', 412);
  }

  let res;
  try {
    // 不带 task 过滤：不同账号/版本对 task 参数支持不一致，拉全量再本地筛选更稳
    res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${cfg.account_id}/ai/models/search?per_page=200`,
      {
        headers: { Authorization: `Bearer ${cfg.api_token}` },
        signal: AbortSignal.timeout(12000),
      },
    );
  } catch (e) {
    return json(request, {
      ok: false,
      error: { code: 'SYNC_FAILED', message: '拉取模型列表超时，请稍后重试。', detail: String(e?.message || e).slice(0, 200) },
    });
  }

  const body = await res.json().catch(() => null);

  if (res.status === 401 || res.status === 403 || body?.success === false) {
    const detail = (body?.errors || []).map((x) => x?.message || '').filter(Boolean).join('; ');
    return json(request, {
      ok: false,
      error: {
        code: 'AUTH_FAILED',
        message: 'Token 权限不足，无法读取模型目录（需要 Workers AI 权限）。',
        detail: detail.slice(0, 300),
      },
    });
  }

  // 兼容不同版本的返回结构：数组 / {models:[]}
  const raw = Array.isArray(body?.result)
    ? body.result
    : Array.isArray(body?.result?.models)
      ? body.result.models
      : Array.isArray(body?.models)
        ? body.models
        : [];
  const list = [];
  for (const m of raw) {
    const name = String(m?.name || m?.id || '');
    if (!/^@cf\//.test(name)) continue;

    const taskName = String(m?.task?.name || m?.task || '').toLowerCase();
    // 只要对话/文本生成类；视觉模型也允许（能走 chat completions）
    const isChat =
      /text generation|text-generation|chat|conversational/.test(taskName) ||
      /vision|multimodal/.test(taskName);
    if (!isChat) continue;
    // 明确排除非对话任务
    if (/embedding|rerank|automatic speech|text-to-speech|speech-to-text|translation|image-to-text|summarization|classification/.test(taskName)) continue;

    list.push({
      id: name,
      label: prettyModelLabel(name),
      desc: String(m?.description || '').slice(0, 60) || '来自 Cloudflare 目录',
      group: /vision|multimodal/.test(taskName) ? '视觉' : '通用对话',
    });
  }

  list.sort((a, b) => a.label.localeCompare(b.label, 'en'));

  if (!list.length) {
    return json(request, {
      ok: false,
      error: {
        code: 'EMPTY',
        message: '没拉到对话类模型，可能是 Token 权限不足或该账号未开通 Workers AI。',
        detail: JSON.stringify(body || {}).slice(0, 300),
      },
    });
  }

  try {
    await ensureModelCacheTable(env);
    await env.DB.prepare(
      `INSERT INTO ai_models_cache (id, payload, count, synced_at)
       VALUES (1, ?1, ?2, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET
         payload = excluded.payload,
         count = excluded.count,
         synced_at = excluded.synced_at`,
    )
      .bind(JSON.stringify(list), list.length)
      .run();
  } catch (e) {
    return json(request, {
      ok: false,
      error: {
        code: 'DB_ERROR',
        message: '模型列表已拉到，但写入缓存失败（可能数据库没建 ai_models_cache 表）。',
        detail: String(e?.message || e).slice(0, 200),
      },
    });
  }

  return json(request, {
    ok: true,
    count: list.length,
    models: list,
    message: `已同步 ${list.length} 个可用模型，顶部下拉已更新。`,
  });
}

/** @cf/openai/gpt-oss-120b → GPT-OSS 120B */
function prettyModelLabel(id) {
  const bare = String(id).replace(/^@cf\//, '');
  const parts = bare.split('/');
  let name = parts.length > 1 ? parts.slice(1).join('/') : parts[0];
  name = name
    .replace(/-instruct.*$/i, '')
    .replace(/-fp8.*$/i, '')
    .replace(/[-_]+/g, ' ')
    .trim();
  name = name.replace(/(\d+)b\b/gi, '$1B');
  // 首字母大写，保留 3.1 / 120B 这类片段
  name = name.replace(/^[a-z]/g, (c) => c.toUpperCase());
  return name || bare;
}

/* --------------------- 模型可用性探测（选型用） --------------------- */

const HEALTH_DDL = `CREATE TABLE IF NOT EXISTS model_health (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  payload    TEXT NOT NULL,
  checked_at TEXT NOT NULL DEFAULT (datetime('now'))
)`;

async function readModelHealth(env) {
  try {
    const row = await env.DB.prepare('SELECT payload, checked_at FROM model_health WHERE id = 1').first();
    if (!row?.payload) return null;
    const map = JSON.parse(row.payload);
    if (!map || typeof map !== 'object' || Array.isArray(map)) return null;
    return { map, checked_at: row.checked_at };
  } catch {
    return null;
  }
}

async function writeModelHealth(env, map) {
  try {
    await env.DB.prepare(HEALTH_DDL).run();
    await env.DB.prepare(
      `INSERT INTO model_health (id, payload, checked_at)
       VALUES (1, ?1, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, checked_at = excluded.checked_at`,
    )
      .bind(JSON.stringify(map))
      .run();
  } catch {}
}

/** 从任意形态的上游错误体里抠出一句人话 */
function upstreamErrorText(raw) {
  let msg = '';
  try {
    const p = JSON.parse(raw);
    msg =
      p?.errors?.[0]?.message ||
      p?.error?.message ||
      p?.error?.detail ||
      p?.message ||
      (typeof p?.error === 'string' ? p.error : '') ||
      '';
  } catch {
    msg = raw || '';
  }
  return String(msg || raw || '')
    .replace(/\s+/g, ' ')
    .slice(0, 220);
}

/** 只读一小段流就掐断：能确认「上游真的在吐字」，又几乎不花额度 */
async function readSnippet(res, ms = 2500) {
  const reader = res?.body?.getReader();
  if (!reader) return '';
  const dec = new TextDecoder();
  let buf = '';
  const timer = setTimeout(() => {
    try {
      reader.cancel();
    } catch {}
  }, ms);
  try {
    while (buf.length < 400) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      if (/\{/.test(buf)) break;
    }
  } catch {}
  clearTimeout(timer);
  try {
    reader.cancel();
  } catch {}
  return buf;
}

/**
 * 探测单个模型：先走兼容端点（对话的默认路径），失败再试原生端点。
 * 只要求「有响应」而不要求回答完整，所以成本极低（max_tokens 8 + 提前掐断）。
 */
async function probeModel(cfg, m) {
  const id = typeof m === 'string' ? m : m.id;
  const label = typeof m === 'string' ? prettyModelLabel(m) : m.label || prettyModelLabel(id);
  const t0 = Date.now();
  const payload = {
    model: id,
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 8,
    stream: true,
  };

  let compatStatus = 0;
  let compatErr = '';
  try {
    const res = await callUpstream(cfg, payload);
    compatStatus = res.status;
    if (res.ok) {
      const sniff = await readSnippet(res);
      if (/\{/.test(sniff)) return { id, label, ok: true, via: 'compat', ms: Date.now() - t0 };
      // 200 却没吐任何分片（可能是超时/空流），继续往下用原生端点确认一次
      compatErr = '端点返回 200 但没有任何有效分片';
    } else {
      const raw = await res.text().catch(() => '');
      compatErr = upstreamErrorText(raw);
      // 鉴权 / 额度问题换端点也没用，直接收工
      if ([401, 402, 403].includes(res.status)) {
        return {
          id,
          label,
          ok: false,
          via: null,
          status: res.status,
          error: compatErr || `HTTP ${res.status}`,
          ms: Date.now() - t0,
        };
      }
    }
  } catch (e) {
    compatErr = String(e?.message || e).slice(0, 160);
  }

  // 兼容端点不行 → 试原生端点
  try {
    const res = await callUpstreamNative(cfg, {
      model: id,
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 8,
    });
    if (res.ok) {
      const sniff = await readSnippet(res);
      if (/\{/.test(sniff)) {
        return {
          id,
          label,
          ok: true,
          via: 'native',
          compat_status: compatStatus,
          compat_error: compatErr,
          note: '兼容端点不支持，已自动走原生端点',
          ms: Date.now() - t0,
        };
      }
    }
    const raw = await res.text().catch(() => '');
    const natErr = upstreamErrorText(raw);
    return {
      id,
      label,
      ok: false,
      via: null,
      status: res.status,
      error: natErr || compatErr || `HTTP ${res.status}`,
      compat_status: compatStatus,
      compat_error: compatErr,
      ms: Date.now() - t0,
    };
  } catch (e) {
    return {
      id,
      label,
      ok: false,
      via: null,
      status: 0,
      error: String(e?.message || e).slice(0, 160),
      compat_status: compatStatus,
      compat_error: compatErr,
      ms: Date.now() - t0,
    };
  }
}

/** 有限并发地跑一批探测（Workers 子请求上限 50，这里最多 2×N） */
async function probeModelList(cfg, models, concurrency = 6) {
  const out = new Array(models.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, models.length) }, async () => {
    while (cursor < models.length) {
      const i = cursor++;
      out[i] = await probeModel(cfg, models[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * POST /api/models/health —— 逐个探测模型是否真能出字，结果存 D1 供下次复用。
 * 用于「到底哪些模型能用」这个反复踩坑的问题，比猜 ID 快得多。
 */
async function modelHealth(request, env) {
  const cfg = await resolveConfig(request, env);
  if (!cfg?.api_token || !cfg?.account_id) {
    return fail(request, 'NOT_CONFIGURED', '尚未完成配置，无法探测模型。', 412);
  }

  let body = null;
  try {
    body = await request.json();
  } catch {}

  const cache = await readModelCache(env);
  const builtin = new Map(MODELS.map((m) => [m.id, m]));
  const all = [...MODELS];
  if (cache) for (const m of cache.list) if (m?.id && !builtin.has(m.id)) all.push(m);

  const only = Array.isArray(body?.ids) && body.ids.length ? new Set(body.ids.map(String)) : null;
  // 每个模型最多 2 次子请求，Workers 免费版上限 50 次/请求 → 这里封顶 20 个
  const targets = (only ? all.filter((m) => only.has(m.id)) : all).slice(0, 20);

  const results = await probeModelList(cfg, targets);

  const prev = (await readModelHealth(env))?.map || {};
  const map = { ...prev };
  for (const r of results) map[r.id] = { ok: r.ok, via: r.via, status: r.status || 0, error: r.error || '' };
  await writeModelHealth(env, map);

  const available = results.filter((r) => r.ok).length;
  return json(request, {
    ok: true,
    checked: results.length,
    available,
    unavailable: results.length - available,
    results,
    checked_at: new Date().toISOString(),
  });
}

async function getConfig(request, env) {
  const user = await currentUser(request, env);
  const cfg = await resolveConfig(request, env);
  const fallback = await readConfig(env);
  return json(request, {
    ok: true,
    configured: Boolean(cfg?.api_token && cfg?.account_id),
    account_id: cfg?.account_id || '',
    token_masked: maskToken(cfg?.api_token),
    updated_at: cfg?.updated_at || null,
    // scope=user 表示当前生效的是「你账号里保存的那份」；global 是站点默认
    scope: cfg?.scope || 'none',
    site_configured: Boolean(fallback?.api_token && fallback?.account_id),
    logged_in: Boolean(user),
    site_id: user?.site_id || '',
    // 若设置了 ADMIN_TOKEN secret，前端需在保存时带上 x-admin-token
    admin_required: Boolean(env.ADMIN_TOKEN),
    endpoint_example: cfg?.account_id ? aiEndpoint(cfg.account_id) : '',
  });
}

async function saveConfig(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return fail(request, 'BAD_JSON', '请求体不是合法的 JSON。', 400);
  }

  const accountId = String(body?.account_id || '').trim();
  const rawToken = String(body?.api_token || '').trim();
  const user = await currentUser(request, env);

  // 登录了就默认写自己的账号；显式传 scope 可以覆盖（站点默认配置用 global）
  const scope = body?.scope === 'global' ? 'global' : body?.scope === 'user' ? 'user' : user ? 'user' : 'global';

  if (!/^[0-9a-f]{32}$/i.test(accountId)) {
    return fail(
      request,
      'BAD_ACCOUNT_ID',
      'Account ID 格式不正确：应为 32 位十六进制字符（Cloudflare 控制台右侧栏可复制）。',
      400,
    );
  }

  let warning;

  /* ---------- 写进用户账号 ---------- */
  if (scope === 'user') {
    if (!user) {
      return fail(request, 'LOGIN_REQUIRED', '请先登录，再把这套凭据保存到你的账号。', 401);
    }
    // 允许只改 Account ID：Token 留空则沿用旧密文解出来的值
    const token = rawToken || (await decryptText(env, user.cf_api_token));
    if (!token) {
      return fail(request, 'BAD_TOKEN', '请填写 API Token（以 cfut_ 开头）。', 400);
    }
    if (!token.startsWith('cfut_')) {
      warning = 'Token 不是以 cfut_ 开头，已按原样保存，请确认该 Token 具备 Workers AI 权限。';
    }

    const encrypted = await encryptText(env, token);
    await env.DB.prepare(
      "UPDATE users SET cf_account_id = ?, cf_api_token = ?, updated_at = datetime('now') WHERE id = ?",
    )
      .bind(accountId, encrypted, user.id)
      .run();

    return json(request, {
      ok: true,
      scope: 'user',
      configured: true,
      account_id: accountId,
      token_masked: maskToken(token),
      endpoint: aiEndpoint(accountId),
      updated_at: '刚刚',
      warning,
    });
  }

  /* ---------- 写进站点默认配置 ---------- */
  if (env.ADMIN_TOKEN) {
    const got = request.headers.get('x-admin-token') || '';
    if (got !== env.ADMIN_TOKEN) {
      return fail(
        request,
        'ADMIN_REQUIRED',
        '管理员口令不正确，无法修改配置（在设置页"高级"里填写）。',
        401,
      );
    }
  } else {
    // 已经有账号之后，站点默认配置只允许所有者改，避免路人把全站配置覆盖掉
    await ensureAuthTables(env);
    let userCount = 0;
    try {
      const row = await env.DB.prepare('SELECT COUNT(*) AS c FROM users').first();
      userCount = Number(row?.c || 0);
    } catch {}
    if (userCount > 0 && (!user || user.role !== 'owner')) {
      return fail(
        request,
        'OWNER_REQUIRED',
        '站点默认配置只有所有者能改。你可以在「账号」里保存自己的 Cloudflare 凭据，不影响使用。',
        403,
      );
    }
  }

  const existing = await readConfig(env);
  // 允许只改 Account ID：Token 留空则沿用旧值
  const token = rawToken || existing?.api_token || '';
  if (!token) {
    return fail(request, 'BAD_TOKEN', '请填写 API Token（以 cfut_ 开头）。', 400);
  }

  if (!token.startsWith('cfut_') && !warning) {
    // 按需求校验前缀，但不硬拦：真实环境里 Token 形态可能不同
    warning = 'Token 不是以 cfut_ 开头，已按原样保存，请确认该 Token 具备 Workers AI 权限。';
  }

  await env.DB.prepare(
    `INSERT INTO sys_config (id, account_id, api_token, updated_at)
     VALUES (1, ?1, ?2, datetime('now'))
     ON CONFLICT(id) DO UPDATE SET
       account_id = excluded.account_id,
       api_token  = excluded.api_token,
       updated_at = excluded.updated_at`,
  )
    .bind(accountId, token)
    .run();

  return json(request, {
    ok: true,
    scope: 'global',
    configured: true,
    account_id: accountId,
    token_masked: maskToken(token),
    endpoint: aiEndpoint(accountId),
    warning,
  });
}

/* --------------------------- 剩余额度（Neurons）--------------------------- */

const round1 = (n) => Math.round(n * 10) / 10;

/**
 * GET /api/usage —— 查今天（UTC）用掉多少 Neurons，换算成剩余百分比。
 *
 * 数据源：GraphQL Analytics 的 aiInferenceAdaptiveGroups（dashboard 的
 * "Neurons used today" 就是这张表）。需要 Token 具备 Account Analytics: Read，
 * 没这个权限时 Cloudflare 会回 errors（HTTP 仍 200），这里翻译成 USAGE_UNAVAILABLE，
 * 绝不编一个 0 出来。
 */
async function getUsage(request, env) {
  // 即使查不到，也要把上限告诉前端：前端可以退回"本地 token 记账估算"
  const limit = toInt(env.NEURON_DAILY_LIMIT, DEFAULT_NEURON_LIMIT, 1, 100000000);

  const cfg = await resolveConfig(request, env);
  if (!cfg?.api_token || !cfg?.account_id) {
    return json(
      request,
      {
        ok: false,
        limit,
        error: { code: 'NOT_CONFIGURED', message: '尚未完成配置，无法查询额度。' },
      },
      412,
    );
  }

  // 统计口径是 UTC 当天（免费额度按 UTC 日重置）
  const now = new Date();
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
  const until = now.toISOString();

  // 直接内联字面量而不是 GraphQL 变量：Time 标量在不同 schema 版本里名字不稳，
  // account_id 又已经过 32 位十六进制校验，不存在注入面。
  const query =
    'query{viewer{accounts(filter:{accountTag:' +
    JSON.stringify(cfg.account_id) +
    '}){aiInferenceAdaptiveGroups(limit:100,filter:{datetime_geq:' +
    JSON.stringify(since) +
    ',datetime_leq:' +
    JSON.stringify(until) +
    '}){count sum{totalNeurons} dimensions{modelId}}}}}';

  let res;
  try {
    res = await fetch(GRAPHQL_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.api_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(8000),
    });
  } catch (err) {
    console.error('[usage] fetch failed', err?.message);
    return json(request, {
      ok: false,
      limit,
      error: {
        code: 'USAGE_UNAVAILABLE',
        message: '查询额度超时或网络异常，稍后重试。',
        detail: String(err?.message || err),
      },
    });
  }

  const raw = await res.text();
  let body = null;
  try {
    body = JSON.parse(raw);
  } catch {}

  if (res.status === 401 || res.status === 403) {
    return json(request, {
      ok: false,
      limit,
      error: {
        code: 'AUTH_FAILED',
        message: 'API Token 无效或权限不足，无法查询额度。',
        detail: raw.slice(0, 300),
      },
    });
  }

  // GraphQL 的"没权限"是 HTTP 200 + errors，必须单独认
  if (body?.errors?.length) {
    const detail = body.errors.map((e) => e?.message || '').filter(Boolean).join('; ');
    console.error('[usage] graphql errors', detail);

    // "not authorized for that account" 有多种根因，不能混为一谈：
    //  1. Token 缺 Account Analytics: Read 权限
    //  2. Account ID 填的不是 Token 所属账号（多账号混淆）
    //  3. Token 缺 Account Read 权限 → /accounts 列表为空，但 AI/Analytics 其实可用
    // 用同一个 Token 查它实际能访问的账号列表，据此给出精确指引。
    let diag = null;
    if (/not authorized|authz|does not have access/i.test(detail)) {
      try {
        const accRes = await fetch('https://api.cloudflare.com/client/v4/accounts?per_page=50', {
          headers: { Authorization: `Bearer ${cfg.api_token}` },
          signal: AbortSignal.timeout(6000),
        });
        const accBody = await accRes.json().catch(() => null);
        const list = accBody?.result || [];
        // accounts 列表接口要求 Account Read 权限；很多人建 Token 时没勾，
        // 于是列表恒为空——此时"看不到任何账号"不代表账号不匹配，反而是权限缺位。
        const listError = accBody?.errors?.length
          ? accBody.errors.map((e) => e?.message || '').filter(Boolean).join('; ').slice(0, 200)
          : '';
        diag = {
          visible_accounts: list.map((a) => ({ id: a.id, name: a.name })).slice(0, 10),
          requested_account: cfg.account_id,
          accounts_list_error: listError, // 列表接口本身报错（例如缺 Account Read）
        };
      } catch (e) {
        diag = { visible_accounts: [], requested_account: cfg.account_id, accounts_list_error: String(e?.message || e).slice(0, 200) };
      }
    }

    return json(request, {
      ok: false,
      limit,
      error: {
        code: 'USAGE_UNAVAILABLE',
        message: '当前 Token 没有 Analytics 读取权限，查不到额度。给 Token 加上「Account Analytics: Read」后重试。',
        detail: detail.slice(0, 300),
      },
      diag,
    });
  }

  const accounts = body?.data?.viewer?.accounts;
  if (!Array.isArray(accounts) || !accounts.length) {
    return json(request, {
      ok: false,
      limit,
      error: {
        code: 'BAD_ACCOUNT',
        message: '查不到这个 Account 的用量，Account ID 可能填错了。',
        detail: raw.slice(0, 300),
      },
    });
  }

  const groups = accounts[0]?.aiInferenceAdaptiveGroups || [];
  let used = 0;
  let calls = 0;
  const models = [];
  for (const g of groups) {
    const n = Number(g?.sum?.totalNeurons) || 0;
    const c = Number(g?.count) || 0;
    used += n;
    calls += c;
    if (n > 0) models.push({ model: g?.dimensions?.modelId || '未知模型', neurons: round1(n), calls: c });
  }
  used = round1(used);
  models.sort((a, b) => b.neurons - a.neurons);

  const percentUsed = limit > 0 ? Math.min(999, (used / limit) * 100) : 0;
  const percentLeft = Math.max(0, round1(100 - percentUsed));

  return json(request, {
    ok: true,
    day: since.slice(0, 10),
    used,
    limit,
    remaining: Math.max(0, round1(limit - used)),
    percent_used: round1(percentUsed),
    percent_left: percentLeft,
    calls,
    models: models.slice(0, 3),
    over_quota: used >= limit,
    // Analytics 有几分钟延迟，界面上要如实说明，别让用户以为"用了没算"
    delay_hint: 'Analytics 通常有 5~15 分钟延迟',
    reset_hint: '每日 UTC 00:00 重置（北京时间 08:00）',
    fetched_at: until,
  });
}

/**
 * GET /api/usage/diag —— 用当前已保存的 Token 逐个探测权限，明确告诉用户缺哪项。
 *
 * 依次检测：
 *   1. accounts 列表接口（Account Read 权限）
 *   2. GraphQL Analytics（Account Analytics: Read 权限）
 *   3. Workers AI 调用（Workers AI 权限）—— 用最小 cost 的 /ai/run 测一下是否可用
 * 每一项返回 { ok, code, detail }，前端据此渲染成表格，用户无需翻控制台。
 */
async function usageDiag(request, env) {
  const cfg = await resolveConfig(request, env);
  if (!cfg?.api_token || !cfg?.account_id) {
    return json(
      request,
      { ok: false, error: { code: 'NOT_CONFIGURED', message: '尚未完成配置，无法测试令牌权限。' } },
      412,
    );
  }

  const auth = { Authorization: `Bearer ${cfg.api_token}` };
  const checks = [];

  // 1) 账户读取（Account Read）
  try {
    const r = await fetch('https://api.cloudflare.com/client/v4/accounts?per_page=50', {
      headers: auth,
      signal: AbortSignal.timeout(6000),
    });
    const b = await r.json().catch(() => null);
    const list = b?.result || [];
    const hasErr = Array.isArray(b?.errors) && b.errors.length;
    checks.push({
      key: 'account_read',
      label: '账户读取（Account Read）',
      ok: r.ok && !hasErr,
      detail: hasErr
        ? (b.errors.map((e) => e?.message || '').filter(Boolean).join('; ') || '').slice(0, 200)
        : `可见账号 ${list.length} 个`,
      accounts: list.map((a) => ({ id: a.id, name: a.name })).slice(0, 10),
    });
  } catch (e) {
    checks.push({ key: 'account_read', label: '账户读取（Account Read）', ok: false, detail: String(e?.message || e).slice(0, 120) });
  }

  // 2) Analytics 读取（Account Analytics: Read）
  try {
    const now = new Date();
    const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
    const q =
      'query{viewer{accounts(filter:{accountTag:' +
      JSON.stringify(cfg.account_id) +
      '}){aiInferenceAdaptiveGroups(limit:1,filter:{datetime_geq:' +
      JSON.stringify(since) +
      ',datetime_leq:' +
      JSON.stringify(now.toISOString()) +
      '}){count sum{totalNeurons}}}}}';
    const r = await fetch(GRAPHQL_URL, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: q }),
      signal: AbortSignal.timeout(8000),
    });
    const b = await r.json().catch(() => null);
    const gerr = Array.isArray(b?.errors) && b.errors.length;
    checks.push({
      key: 'analytics',
      label: '额度分析（Account Analytics: Read）',
      ok: r.ok && !gerr,
      detail: gerr
        ? (b.errors.map((e) => e?.message || '').filter(Boolean).join('; ') || '').slice(0, 200)
        : '查询成功',
    });
  } catch (e) {
    checks.push({ key: 'analytics', label: '额度分析（Account Analytics: Read）', ok: false, detail: String(e?.message || e).slice(0, 120) });
  }

  // 3) Workers AI 调用（Workers AI）
  try {
    const r = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${cfg.account_id}/ai/run/@cf/meta/llama-3.1-8b-instruct`,
      {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 }),
        signal: AbortSignal.timeout(8000),
      },
    );
    const b = await r.json().catch(() => null);
    const hasErr = Array.isArray(b?.errors) && b.errors.length;
    checks.push({
      key: 'workers_ai',
      label: '模型调用（Workers AI）',
      ok: r.ok && !hasErr,
      detail: hasErr
        ? (b.errors.map((e) => e?.message || '').filter(Boolean).join('; ') || '').slice(0, 200)
        : '可正常调用模型',
    });
  } catch (e) {
    checks.push({ key: 'workers_ai', label: '模型调用（Workers AI）', ok: false, detail: String(e?.message || e).slice(0, 120) });
  }

  return json(request, {
    ok: true,
    account_id: cfg.account_id,
    checks,
    all_pass: checks.every((c) => c.ok),
  });
}

/* --------------------------- 核心：对话 --------------------------- */

/**
 * 上游调用 → 归一化 SSE 流（含「兼容端点失败自动回退原生端点」）。
 * chat 与 debate 共用同一套容错，避免两处逻辑走偏。
 */
async function streamChatUpstream(cfg, payload, meta, request) {
  let upstream = await callUpstream(cfg, payload);

  // 少数模型/端点不接受 max_tokens、reasoning_effort：去掉后重试一次
  if (upstream.status === 400) {
    const peek = await upstream.clone().text();
    let retry = false;
    if (/max_tokens|max_output_tokens/i.test(peek) && 'max_tokens' in payload) {
      delete payload.max_tokens;
      retry = true;
    }
    if (/reasoning_effort/i.test(peek) && 'reasoning_effort' in payload) {
      delete payload.reasoning_effort;
      retry = true;
    }
    if (retry) upstream = await callUpstream(cfg, payload);
  }

  /**
   * 兼容端点对部分模型（Llama 3.2 1B/3B、Gemma、Mistral、SQLCoder…）并不开放，
   * 会直接返回 4xx —— 但同一模型走原生 /ai/run 就一定通。
   * 所以「不是鉴权/额度/长度问题」的 4xx 一律回退原生端点重试一次。
   */
  let compatError = '';
  let nativeFail = ''; // 原生端点也失败时的「状态 + 原因」
  let triedNative = false;
  if (!upstream.ok) {
    compatError = await upstream.clone().text().catch(() => '');
    const hardStop = [401, 402, 403, 413, 429].includes(upstream.status);
    const softFail =
      !hardStop &&
      (upstream.status >= 400 ||
        /model|invalid|unsupported|not found|bad request|schema|input/i.test(compatError));
    if (softFail) {
      triedNative = true;
      try {
        const alt = await callUpstreamNative(cfg, payload);
        if (alt.ok) {
          upstream = alt;
          meta.via = 'native';
        } else {
          const altText = await alt.text().catch(() => '');
          // 小模型（1B/3B）原生端点的输出上限更小：max_tokens 被拒时降到 1024 再试一次
          if (/max_tokens|max_output_tokens/i.test(altText) && payload.max_tokens > 1024) {
            const smaller = { ...payload, max_tokens: 1024 };
            const alt2 = await callUpstreamNative(cfg, smaller);
            if (alt2.ok) {
              upstream = alt2;
              meta.via = 'native';
              meta.limits = { ...meta.limits, max_output: 1024 };
            } else {
              nativeFail = `${alt2.status} ${upstreamErrorText(await alt2.text().catch(() => ''))}`.trim();
            }
          } else {
            nativeFail = `${alt.status} ${upstreamErrorText(altText)}`.trim();
          }
        }
      } catch (e) {
        nativeFail = `异常 ${String(e?.message || e).slice(0, 120)}`;
      }
    }
  }

  /* 4. 上游报错 → 翻译成中文（把两边的原因都留在 detail 里，方便一眼定位） */
  if (!upstream.ok) {
    const raw = (await upstream.text().catch(() => '')) || compatError;
    const info = translateUpstreamError(upstream.status, raw);
    const parts = [String(info.detail || '')];
    if (compatError && (triedNative || compatError !== raw)) {
      parts.push(`兼容端点：${upstreamErrorText(compatError)}`);
    }
    if (nativeFail) parts.push(`原生端点：${nativeFail}`);
    info.detail = parts.filter(Boolean).join('｜');
    console.error('[chat] upstream error', upstream.status, String(raw).slice(0, 400));
    return json(request, { ok: false, error: info }, info.status);
  }

  /* 5. 归一化 SSE：前端只认 {context} / {delta} / {usage} / {done} / {error} */
  return new Response(pipeSSE(upstream.body, meta), {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...corsHeaders(request),
    },
  });
}


function aiEndpoint(accountId) {
  return `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1/chat/completions`;
}

/**
 * Workers AI 原生端点。
 * OpenAI 兼容端点只覆盖「部分」模型：Llama 3.2 1B/3B、Gemma、Mistral 等
 * 在新版上常常直接 400（这就是「换模型就报 UPSTREAM_ERROR」的根源）。
 * 原生 /ai/run 对这些模型必定可用，所以兼容端点失败时统一回退到它。
 */
function nativeEndpoint(accountId, model) {
  return `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`;
}

/** 按原生端点发一次请求（stream 默认开，SSE 走 {response:"..."} 格式） */
function callUpstreamNative(cfg, payload) {
  const body = { messages: payload.messages, stream: true };
  if (payload.max_tokens) body.max_tokens = payload.max_tokens;
  if (typeof payload.temperature === 'number') body.temperature = payload.temperature;
  return fetch(nativeEndpoint(cfg.account_id, payload.model), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.api_token}`,
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify(body),
  });
}

function toInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

/**
 * 裁剪历史上下文。
 * 规则：
 *   1. 只接受 user / assistant 两种角色（system、tool 一律丢弃，防止被注入提权）
 *   2. 必须从 user 开始，开头孤立的 assistant 会被去掉
 *   3. 先按轮数切最近 N 轮，再按字数预算从最新往前累加
 *   4. 最新一轮无条件保留；单条超长时"保头保尾"截断（续写代码要靠结尾那段）
 * 返回 { messages, rounds, chars, trimmed }
 */
function buildContext(history, maxRounds, budget, msgCap) {
  if (!Array.isArray(history) || maxRounds <= 0 || budget <= 0) {
    return { messages: [], rounds: 0, chars: 0, trimmed: false };
  }

  const cap = Math.max(200, Math.min(msgCap || DEFAULT_MAX_CONTEXT_MSG, budget));
  // 先按条数截断，避免用户传超大数组
  const raw = history.slice(-Math.min(history.length, maxRounds * 2 + 4));

  let trimmed = false;
  let arr = raw
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
    .map((m) => ({ role: m.role, content: String(m.content ?? '').trim() }))
    .filter((m) => m.content);

  // 单条超长：保头保尾，中间省略。只掐头会让"接着上一段代码写"彻底失效
  arr = arr.map((m) => {
    if (m.content.length <= cap) return m;
    trimmed = true;
    const head = Math.floor(cap * 0.45);
    const tail = cap - head;
    return {
      role: m.role,
      content:
        m.content.slice(0, head) +
        `\n\n……（此处省略 ${m.content.length - cap} 字）……\n\n` +
        m.content.slice(-tail),
    };
  });

  // 丢开头连续的 assistant（没有对应提问的回答没有意义）
  while (arr.length && arr[0].role !== 'user') {
    arr.shift();
    trimmed = true;
  }

  // 轮数上限
  const maxMsgs = maxRounds * 2;
  if (arr.length > maxMsgs) {
    arr = arr.slice(-maxMsgs);
    while (arr.length && arr[0].role !== 'user') arr.shift();
    trimmed = true;
  }

  // 字数预算：从最新往回累加；最新一轮（最多 2 条）无论超没超都留着
  let chars = 0;
  const kept = [];
  for (let i = arr.length - 1; i >= 0; i--) {
    const len = arr[i].content.length;
    if (kept.length >= 2 && chars + len > budget) {
      trimmed = true;
      break;
    }
    chars += len;
    kept.unshift(arr[i]);
  }
  while (kept.length && kept[0].role !== 'user') kept.shift();

  return {
    messages: kept,
    rounds: Math.floor(kept.length / 2),
    chars,
    trimmed,
  };
}

/* --------------------------- 对话接口 --------------------------- */

async function chat(request, env) {
  /* 1. 入参校验 */
  let body;
  try {
    body = await request.json();
  } catch {
    return fail(request, 'BAD_JSON', '请求体不是合法的 JSON。', 400);
  }

  const message = String(body?.message ?? '').trim();
  // 允许内置清单 + 同步来的远端模型（统一以 @cf/ 开头）
  const askedModel = String(body?.model || '');
  const model = MODEL_IDS.has(askedModel) || /^@cf\/[\w./-]+$/.test(askedModel) ? askedModel : DEFAULT_MODEL;
  const maxInput = Number(env.MAX_INPUT_CHARS) || DEFAULT_MAX_INPUT;

  if (!message) {
    return fail(request, 'EMPTY_MESSAGE', '请输入内容后再发送。', 400);
  }
  if (message.length > maxInput) {
    return fail(
      request,
      'TOO_LONG',
      `输入过长（${message.length} 字），单次最多 ${maxInput} 字。请分段提问。`,
      400,
    );
  }

  /* 2. 读配置 */
  const cfg = await resolveConfig(request, env);
  if (!cfg?.api_token || !cfg?.account_id) {
    return fail(
      request,
      'NOT_CONFIGURED',
      '还没有可用的 Cloudflare 凭据。点右上角头像登录，在「账号」里填 Account ID 与 API Token（未登录也可在设置里存站点默认配置）。',
      412,
    );
  }

  /* 3. 组装上游请求 —— 上下文可选，服务端负责裁剪 */
  const maxRounds = toInt(env.MAX_CONTEXT_ROUNDS, DEFAULT_MAX_ROUNDS, 0, 20);
  const budget = toInt(env.MAX_CONTEXT_CHARS, DEFAULT_MAX_CONTEXT_CHARS, 0, 32000);
  const msgCap = toInt(env.MAX_CONTEXT_MSG_CHARS, DEFAULT_MAX_CONTEXT_MSG, 200, 8000);
  // 前端可以"少带"，但不能超过服务端上限
  const askedRounds = toInt(body?.context_rounds, maxRounds, 0, maxRounds);

  const ctx = buildContext(body?.history, askedRounds, budget, msgCap);

  // 推理模型的思考也占 max_tokens，单独给更大预算，否则长代码题必被截断
  const reasoning = isReasoningModel(model);
  const baseOut = toInt(env.MAX_OUTPUT_TOKENS, DEFAULT_MAX_OUTPUT, 128, 16384);
  const maxOut = reasoning
    ? toInt(env.MAX_OUTPUT_TOKENS_REASONING, Math.max(baseOut, DEFAULT_MAX_OUTPUT_REASONING), 128, 16384)
    : baseOut;

  const payload = {
    model,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      ...ctx.messages,
      { role: 'user', content: message },
    ],
    stream: true,
    temperature: 0.7,
    max_tokens: maxOut,
  };

  // 推理模型（gpt-oss）默认把思考档位调低：
  // 否则小 max_tokens 会被思维链吃光，正文为空（界面表现为"空气泡"）
  const effort = String(env.REASONING_EFFORT ?? 'low').trim();
  if (effort && reasoning) payload.reasoning_effort = effort;

  // 回给前端的上下文信息（让界面能显示"已带 N 轮"）
  const meta = {
    context: {
      enabled: askedRounds > 0,
      rounds: ctx.rounds,
      chars: ctx.chars,
      trimmed: ctx.trimmed,
      limit_rounds: askedRounds,
    },
    limits: { max_output: maxOut, reasoning },
  };

  return streamChatUpstream(cfg, payload, meta, request);
}

/* --------------------------- 双模型辩论 --------------------------- */

const DEFAULT_DEBATE_TOKENS = 640; // 一方单轮发言：够 200 字左右 + 一点余量
const DEFAULT_JUDGE_TOKENS = 900; // 裁判要列四五条，给宽一点
const DEBATE_REASONING_MIN = 1600; // 推理模型的思考也算在 max_tokens 里

function sideLabel(side) {
  return side === 'pro' ? '正方' : '反方';
}

/** 收敛前端传来的发言记录：只认 pro/con，单条封顶 2400 字 */
function normalizeTranscript(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const t of input.slice(-24)) {
    if (!t) continue;
    const side = t.side === 'con' ? 'con' : t.side === 'pro' ? 'pro' : null;
    if (!side) continue;
    const content = String(t.content ?? '').trim().slice(0, 2400);
    if (!content) continue;
    out.push({ side, round: toInt(t.round, 1, 1, 12), content });
  }
  return out;
}

function buildDebateMessages(topic, side, round, transcript) {
  const sys = `你是中文辩论赛的${sideLabel(side)}。

辩题：${topic}

你的立场：${side === 'pro' ? '支持' : '反对'}这个辩题。

规则：
1. 只为你这一方辩护，不得中立、不得承认对方正确、不得替对方补论据。
2. 每次发言 180-260 字，说人话；不要小标题、不要长清单、不要客套开场。
3. 第 1 轮先立论：一句话亮出核心判断，再给 2-3 条论据（举例 / 常识 / 类比 / 反例都行）。
4. 从第 2 轮起，必须先点出对方上一轮的具体漏洞（复述他半句话），再补强自己的论证。
5. 不要重复自己说过的话，每轮换一个新角度（换场景、换因果链、换代价分析）。
6. 结尾用一句话收束，语气坚定但礼貌。`;

  const ask =
    round <= 1
      ? `现在开始第 1 轮，你是${sideLabel(side)}，请立论。`
      : `现在轮到你（${sideLabel(side)}·第 ${round} 轮）发言。先指出对方上一轮的具体漏洞，再推进你的论证。`;

  // 会话记录全部塞进一条 user 消息：连续同角色会被部分模型的 schema 拒掉，
  // 一条消息 + 清晰标注对任何模型都安全，也更省 token。
  const lines = trimDebateLines(transcript, side);
  const user = lines.length
    ? `以下是目前的交锋记录（标「你」的是你之前说过的）：\n\n${lines.join('\n\n')}\n\n${ask}`
    : ask;

  return [
    { role: 'system', content: sys },
    { role: 'user', content: user },
  ];
}

/** 交锋记录控总量：保最早一轮立论 + 最新若干条，避免小模型上下文爆掉 */
function trimDebateLines(transcript, side) {
  const fmt = (t) => {
    const mine = t.side === side;
    return `【${mine ? `你（${sideLabel(t.side)}）` : sideLabel(t.side)}·第${t.round}轮】${t.content}`;
  };
  const budget = 7000;
  const all = transcript.map(fmt);
  if (!all.length) return all;

  const head = all[0];
  const kept = [];
  let used = head.length;
  for (let i = all.length - 1; i >= 1; i--) {
    if (used + all[i].length > budget) break;
    used += all[i].length;
    kept.unshift(all[i]);
  }
  return kept.length === all.length - 1 ? all : [head, ...kept];
}

function buildJudgeMessages(topic, transcript) {
  const sys = `你是辩论赛评委，中立、严格、只看论证质量。
辩题：${topic}
评分看四点：论点是否清晰、论据是否站得住、反驳是否有效、表达是否干净。
不要因为某方字数多或语气强就给胜，也不要被立场影响。`;

  const lines = transcript.map((t) => `【${sideLabel(t.side)}·第${t.round}轮】${t.content}`).join('\n\n');
  const user = `${lines}

请给出评审。严格按下面格式输出 Markdown，不要寒暄、不要复述原文：

## 判定：正方胜 / 反方胜 / 平局
**一句话理由**
- 正方最强一击：…
- 反方最强一击：…
- 正方最大漏洞：…
- 反方最大漏洞：…
- 给双方各一条改进建议：…`;

  return [
    { role: 'system', content: sys },
    { role: 'user', content: user },
  ];
}

/**
 * POST /api/debate —— 双模型辩论的单轮发言 / 裁判点评。
 * 前端负责编排（谁先说、几轮、什么时候评审），后端只负责「给某一方生成一次发言」，
 * 这样两边的历史由前端逐轮累积，逻辑清楚也方便中途暂停。
 */
async function debate(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return fail(request, 'BAD_JSON', '请求体不是合法的 JSON。', 400);
  }

  const mode = body?.mode === 'judge' ? 'judge' : 'turn';
  const topic = String(body?.topic || '').trim();
  if (!topic) return fail(request, 'EMPTY_TOPIC', '请先填写辩题。', 400);
  if (topic.length > 160) {
    return fail(request, 'TOPIC_TOO_LONG', `辩题太长（${topic.length} 字），请控制在 160 字以内。`, 400);
  }

  const transcript = normalizeTranscript(body?.transcript);
  const side = body?.side === 'con' ? 'con' : 'pro';
  const round = toInt(body?.round, 1, 1, 12);

  if (mode === 'judge' && transcript.length < 2) {
    return fail(request, 'NO_CONTENT', '还没有足够的发言记录，无法评审。', 400);
  }

  const cfg = await resolveConfig(request, env);
  if (!cfg?.api_token || !cfg?.account_id) {
    return fail(request, 'NOT_CONFIGURED', '还没有可用的 Cloudflare 凭据。点右上角头像登录后，在「账号」里填 Account ID 与 API Token。', 412);
  }

  const askedModel = String(body?.model || '');
  const model = MODEL_IDS.has(askedModel) || /^@cf\/[\w./-]+$/.test(askedModel) ? askedModel : DEFAULT_MODEL;

  const reasoning = isReasoningModel(model);
  const wanted =
    mode === 'judge'
      ? toInt(env.MAX_JUDGE_TOKENS, DEFAULT_JUDGE_TOKENS, 128, 8192)
      : toInt(env.MAX_DEBATE_TOKENS, DEFAULT_DEBATE_TOKENS, 128, 8192);
  const maxOut = reasoning ? Math.max(wanted, DEBATE_REASONING_MIN) : wanted;

  const messages =
    mode === 'judge' ? buildJudgeMessages(topic, transcript) : buildDebateMessages(topic, side, round, transcript);

  const payload = {
    model,
    messages,
    stream: true,
    // 辩论要有点火气，裁判要冷静
    temperature: mode === 'judge' ? 0.3 : 0.85,
    max_tokens: maxOut,
  };
  const effort = String(env.REASONING_EFFORT ?? 'low').trim();
  if (effort && reasoning) payload.reasoning_effort = effort;

  return streamChatUpstream(cfg, payload, { debate: { mode, side, round } }, request);
}

/* ------------------------- 图像 / 视频生成 ------------------------- */

/**
 * 设计要点（"节 token"就落在这三点上）：
 *   1. 独立端点、零上下文：不读 history、不带 system prompt，只发一小段 prompt
 *      → 对话 token 消耗恒为 0，花的是 Workers AI 的 Neurons（按张/按秒算）
 *   2. prompt 硬上限 600 字：再长也不会更准，只是白烧额度
 *   3. 结果只存在于浏览器里（data URL / blob），绝不回写对话历史
 */
const MEDIA_MAX_PROMPT = 600;
const MEDIA_MAX_COUNT = 4;
const DEFAULT_MEDIA_IMAGE = '@cf/black-forest-labs/flux-1-schnell';
const DEFAULT_MEDIA_VIDEO = 'lightricks/ltx-2-5-fast';

const MEDIA_MODELS = [
  {
    id: '@cf/black-forest-labs/flux-1-schnell',
    label: 'FLUX.1 Schnell',
    vendor: 'Black Forest Labs',
    kind: 'image',
    desc: '最快最省，写实与插画都稳',
    badge: '推荐',
    cost: '最省',
    // 步数越多越慢越贵；4 步已经够用，8 步只在追细节时才值得
    steps: { min: 1, max: 8, def: 4, options: [2, 4, 6, 8] },
    sizes: null, // 固定 1024×1024，不给无谓的选项
  },
  {
    id: '@cf/bytedance/stable-diffusion-xl-lightning',
    label: 'SDXL Lightning',
    vendor: 'ByteDance',
    kind: 'image',
    desc: '少步数出 1024px，质感在线',
    cost: '省',
    steps: null,
    sizes: ['1024x1024', '768x1024', '1024x768'],
  },
  {
    id: '@cf/lykon/dreamshaper-8-lcm',
    label: 'DreamShaper 8 LCM',
    vendor: 'Lykon',
    kind: 'image',
    desc: '偏插画／二次元混合风格',
    cost: '省',
    steps: { min: 4, max: 12, def: 6, options: [4, 6, 8, 12] },
    sizes: ['1024x1024', '768x1024', '1024x768'],
  },
  {
    id: '@cf/stabilityai/stable-diffusion-xl-base-1.0',
    label: 'SDXL 1.0',
    vendor: 'Stability AI',
    kind: 'image',
    desc: '经典底模，风格可控性最好',
    cost: '中等',
    steps: { min: 8, max: 30, def: 20, options: [10, 20, 30] },
    sizes: ['1024x1024', '768x1024', '1024x768', '512x512'],
  },
  {
    id: DEFAULT_MEDIA_VIDEO,
    label: 'LTX-2.5 Fast',
    vendor: 'Lightricks',
    kind: 'video',
    unified: true, // 走统一 /ai/run（{model,input}），不是经典 /ai/run/<model>
    desc: '真·文生视频，自带音轨',
    badge: '实验',
    cost: '按秒计费',
    durations: [6, 8],
    resolutions: ['1280x720', '720x1280', '1920x1080'],
  },
];

function mediaModelInfo(id) {
  return MEDIA_MODELS.find((m) => m.id === id) || null;
}

/** 合并可选字段：不塞 undefined，也不会把对象拼成数组 */
function withOptional(base, extra) {
  return extra ? { ...base, ...extra } : { ...base };
}

/** 按模型挑参数：Cloudflare 每个模型的 schema 都不一样，多塞字段会直接 400 */
function buildMediaInput(model, opts) {
  const prompt = opts.prompt;
  const negative = opts.negative || '';
  const [w, h] = String(opts.size || '1024x1024')
    .split('x')
    .map((n) => Number(n) || 1024);

  switch (model.id) {
    case '@cf/black-forest-labs/flux-1-schnell':
      // 只吃 prompt + steps，尺寸是固定的
      return { prompt, steps: clampNum(opts.steps, 1, 8, 4) };
    case '@cf/stabilityai/stable-diffusion-xl-base-1.0':
      return withOptional(
        { prompt, num_steps: clampNum(opts.steps, 8, 30, 20), guidance: 7.5, width: w, height: h },
        negative ? { negative_prompt: negative } : null,
      );
    case '@cf/bytedance/stable-diffusion-xl-lightning':
      return withOptional({ prompt, width: w, height: h }, negative ? { negative_prompt: negative } : null);
    case '@cf/lykon/dreamshaper-8-lcm':
      return withOptional(
        { prompt, num_steps: clampNum(opts.steps, 4, 12, 6), guidance: 7.5 },
        negative ? { negative_prompt: negative } : null,
      );
    default:
      // 视频模型（统一接口）：时长/分辨率按秒计费，别给太贪
      if (model.kind === 'video') {
        return {
          prompt,
          duration: [6, 8, 10].includes(Number(opts.duration)) ? Number(opts.duration) : 6,
          resolution: model.resolutions.includes(opts.size) ? opts.size : '1280x720',
          fps: 24,
          generate_audio: true,
        };
      }
      return withOptional({ prompt }, negative ? { negative_prompt: negative } : null);
  }
}

function clampNum(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

/** 极简字节 → base64（Workers 里 btoa 只吃二进制字符串，得自己分块） */
function bytesToBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToBytes(s) {
  try {
    const clean = String(s || '')
      .replace(/^data:[^;]+;base64,/, '')
      .replace(/\s+/g, '');
    if (!clean || clean.length > 16 * 1024 * 1024) return null;
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** 认字节头比信 Content-Type 准：上游有时一律回 application/octet-stream */
function sniffMediaMime(bytes) {
  if (!bytes || bytes.length < 12) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57) return 'image/webp';
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return 'video/mp4';
  if (bytes[0] === 0x1a && bytes[1] === 0x45) return 'video/webm';
  if (bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x00 && bytes[5] === 0x66) return 'video/mp4';
  return null;
}

/**
 * 上游返回可能是三种形态之一，全部收敛成 { kind, mime?, data_url?, url? }：
 *   1. 纯二进制（SDXL / Lightning 直接回 PNG）
 *   2. JSON + base64（flux-1-schnell → result.image）
 *   3. JSON + 远程 URL（统一接口 → result.video）
 */
async function parseMediaResponse(res) {
  const ct = String(res.headers.get('content-type') || '').toLowerCase();

  if (/^(image|video)\//.test(ct) || /application\/octet-stream/.test(ct)) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (!bytes.length) return null;
    const mime = sniffMediaMime(bytes) || ct.split(';')[0] || 'image/png';
    return {
      kind: mime.startsWith('video') ? 'video' : 'image',
      mime,
      data_url: `data:${mime};base64,${bytesToBase64(bytes)}`,
      bytes: bytes.length,
    };
  }

  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!body || body.success === false) return null;
  if (Array.isArray(body.errors) && body.errors.length) return null;

  const r = body.result ?? body;
  const candidates = [
    r?.image,
    r?.video,
    r?.url,
    r?.b64_json,
    Array.isArray(r?.image) ? r.image[0] : null,
    typeof r === 'string' ? r : null,
    body.image,
    body.video,
    body.url,
  ];

  for (const c of candidates) {
    if (typeof c !== 'string' || !c) continue;
    if (/^https?:\/\//i.test(c)) {
      return { kind: /\.(mp4|webm|mov)(\?|$)/i.test(c) ? 'video' : 'image', url: c };
    }
    const bytes = base64ToBytes(c);
    if (!bytes) continue;
    const mime = sniffMediaMime(bytes) || 'image/png';
    return {
      kind: mime.startsWith('video') ? 'video' : 'image',
      mime,
      data_url: `data:${mime};base64,${bytesToBase64(bytes)}`,
      bytes: bytes.length,
    };
  }
  return null;
}

/** GET /api/media/models —— 创作台用；跟对话模型列表分开，互不干扰 */
function getMediaModels(request) {
  return json(request, {
    ok: true,
    models: MEDIA_MODELS.map((m) => ({
      id: m.id,
      label: m.label,
      vendor: m.vendor,
      kind: m.kind,
      desc: m.desc,
      badge: m.badge || '',
      cost: m.cost,
      steps: m.steps || null,
      sizes: m.sizes || m.resolutions || null,
      durations: m.durations || null,
    })),
    defaults: { image: DEFAULT_MEDIA_IMAGE, video: DEFAULT_MEDIA_VIDEO },
    limits: { prompt: MEDIA_MAX_PROMPT, count: MEDIA_MAX_COUNT, tokens: 0 },
  });
}

/** POST /api/media —— 一次调用生成一张图 / 一段视频 */
async function generateMedia(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return fail(request, 'BAD_JSON', '请求体不是合法的 JSON。', 400);
  }

  const cfg = await resolveConfig(request, env);
  if (!cfg?.api_token || !cfg?.account_id) {
    return fail(request, 'NOT_CONFIGURED', '还没有可用的 Cloudflare 凭据。点右上角头像登录后，在「账号」里填 Account ID 与 API Token。', 412);
  }

  const wantKind = body?.kind === 'video' ? 'video' : 'image';
  const known = mediaModelInfo(String(body?.model || ''));
  // 只允许清单内的模型：任意 @cf/ 字符串都放行会变成"随便烧额度"的口子
  const model = known && known.kind === wantKind ? known : mediaModelInfo(wantKind === 'video' ? DEFAULT_MEDIA_VIDEO : DEFAULT_MEDIA_IMAGE);

  const prompt = String(body?.prompt ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!prompt) return fail(request, 'EMPTY_PROMPT', '先写一句画面描述再生成。', 400);
  if (prompt.length > MEDIA_MAX_PROMPT) {
    return fail(request, 'PROMPT_TOO_LONG', `提示词太长（${prompt.length} 字），上限 ${MEDIA_MAX_PROMPT} 字。`, 400);
  }

  const input = buildMediaInput(model, {
    prompt,
    negative: String(body?.negative || '').slice(0, 240),
    size: String(body?.size || ''),
    steps: body?.steps,
    duration: body?.duration,
  });

  const base = `https://api.cloudflare.com/client/v4/accounts/${cfg.account_id}`;
  const headers = { Authorization: `Bearer ${cfg.api_token}`, 'Content-Type': 'application/json' };
  const timeout = model.kind === 'video' ? 180_000 : 60_000;

  const call = (payload, useUnified) =>
    fetch(useUnified ? `${base}/ai/run` : `${base}/ai/run/${model.id}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeout),
    });

  const t0 = Date.now();
  let upstream;
  try {
    upstream = await call(model.unified ? { model: model.id, input } : input, Boolean(model.unified));

    // 各模型 schema 差异大：被拒时退到「只发 prompt」再试一次，比让用户自己瞎猜强
    if (!upstream.ok && upstream.status === 400 && Object.keys(input).length > 1) {
      const peek = await upstream.clone().text().catch(() => '');
      if (/input|schema|unknown|unexpected|required|type|oneof/i.test(peek)) {
        const minimal = model.unified
          ? { model: model.id, input: { prompt } }
          : { prompt };
        upstream = await call(minimal, Boolean(model.unified));
      }
    }
  } catch (e) {
    const msg = String(e?.message || e);
    if (/abort|timeout/i.test(msg)) {
      return fail(
        request,
        'MEDIA_TIMEOUT',
        model.kind === 'video'
          ? '视频生成超时了（超过 3 分钟）。换短一点的描述、或把时长调到 6 秒再试。'
          : '出图超时了（超过 60 秒）。稍等几秒重试，或换成 FLUX.1 Schnell（最快）。',
        504,
      );
    }
    return fail(request, 'MEDIA_NETWORK', `连接上游失败：${msg.slice(0, 160)}`, 502);
  }

  if (!upstream.ok) {
    const raw = await upstream.text().catch(() => '');
    const info = translateUpstreamError(upstream.status, raw);
    console.error('[media] upstream error', upstream.status, String(raw).slice(0, 300));
    // 视频模型多是第三方、要走统一接口，失败原因和对话模型不一样，话术单独给
    if (model.kind === 'video') {
      return json(
        request,
        {
          ok: false,
          error: {
            code: 'VIDEO_MODEL_UNAVAILABLE',
            message:
              '这个原生视频模型在你的账号上跑不通（多数账号还没开通，且按秒计费）。用「分镜动画」吧：同一套图片模型连出几张分镜，在浏览器里合成 WebM，零额外开通成本。',
            detail: info.detail,
          },
        },
        400,
      );
    }
    return fail(request, info.code, info.message, info.status, info.detail);
  }

  const media = await parseMediaResponse(upstream);
  if (!media) {
    return fail(
      request,
      'MEDIA_EMPTY',
      '模型没有返回可用的图片／视频。换个模型或改写提示词再试。',
      502,
      '上游返回格式无法识别（既不是二进制图片，也没有 result.image / result.video 字段）',
    );
  }

  return json(request, {
    ok: true,
    kind: media.kind,
    model: model.id,
    label: model.label,
    prompt,
    prompt_chars: prompt.length,
    tokens: 0, // 明确回传：本次对话 token 消耗为 0
    mime: media.mime || '',
    data_url: media.data_url || '',
    url: media.url || '',
    bytes: media.bytes || 0,
    ms: Date.now() - t0,
  });
}

function callUpstream(cfg, payload) {
  return fetch(aiEndpoint(cfg.account_id), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.api_token}`,
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify(payload),
  });
}

/**
 * 把上游的 SSE（OpenAI 兼容格式 / Cloudflare 原生格式）统一成
 *   data: {"context":{...}}   本次携带的上下文概况（仅首帧）
 *   data: {"reasoning":"..."} 推理模型的思考增量（gpt-oss 的 reasoning_content）
 *   data: {"delta":"..."}     正文增量
 *   data: {"usage":{...}}     用量
 *   data: {"error":{...}}     流中错误
 *   data: {"done":true}       结束
 */
function pipeSSE(upstreamBody, meta) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  return new ReadableStream({
    async start(controller) {
      const send = (obj) =>
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));

      // 先把上下文概况推给前端，界面可以立刻显示"已带 N 轮"
      if (meta) send(meta);

      const reader = upstreamBody.getReader();
      let buffer = '';
      let finishReason = null;
      let contentChars = 0;
      let reasoningChars = 0;
      let sampleFrame = '';

      const handleLine = (rawLine) => {
        const line = rawLine.replace(/\r$/, '').trim();
        if (!line || line.startsWith(':')) return;

        const data = line.startsWith('data:')
          ? line.slice(5).trim()
          : line.startsWith('{')
            ? line // 有的上游直接吐裸 JSON
            : null;
        if (!data || data === '[DONE]') return;

        let obj;
        try {
          obj = JSON.parse(data);
        } catch {
          return;
        }
        if (!sampleFrame) sampleFrame = data.slice(0, 280);

        const err = pickStreamError(obj);
        if (err) {
          send({ error: translateUpstreamError(err.status || 500, JSON.stringify(obj)) });
          return;
        }

        const parts = pickParts(obj);
        if (parts.reasoning) {
          reasoningChars += parts.reasoning.length;
          send({ reasoning: parts.reasoning });
        }
        if (parts.content) {
          contentChars += parts.content.length;
          send({ delta: parts.content });
        }

        const fr = obj?.choices?.[0]?.finish_reason;
        if (fr) finishReason = fr;
        if (obj?.usage) send({ usage: obj.usage });
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            buffer += decoder.decode(); // 冲掉解码器残留
            if (buffer.trim()) handleLine(buffer);
            break;
          }

          buffer += decoder.decode(value, { stream: true });

          let idx;
          while ((idx = buffer.indexOf('\n')) !== -1) {
            handleLine(buffer.slice(0, idx));
            buffer = buffer.slice(idx + 1);
          }
        }

        let notice;
        const maxOut = meta?.limits?.max_output;
        if (!contentChars && reasoningChars) {
          // 推理模型最常见的问题：思考把 max_tokens 吃光，正文一个字都没剩
          notice = `模型把输出额度全用在思考上了（思考 ${reasoningChars} 字），没产出正式回答。已为你展开思考过程；建议调大 MAX_OUTPUT_TOKENS 或换用 Llama 3.3 70B。`;
        } else if (!contentChars && !reasoningChars) {
          send({
            error: {
              code: 'EMPTY_RESPONSE',
              message: '模型没有返回任何内容，请重试或切换其他模型。',
              detail: sampleFrame || '上游响应为空',
            },
          });
        } else if (finishReason === 'length') {
          notice = `回复达到输出上限${maxOut ? `（${maxOut} tokens）` : ''}被截断：点「继续生成」接着写，或在 wrangler.toml 调大 MAX_OUTPUT_TOKENS。`;
        }

        send({
          done: true,
          finish_reason: finishReason,
          notice,
          chars: contentChars,
          reasoning_chars: reasoningChars,
        });
      } catch (err) {
        console.error('[stream] broken', err?.message);
        send({
          error: {
            code: 'STREAM_BREAK',
            message: '流式连接中断了，请重试。',
            detail: String(err?.message || err),
          },
        });
      } finally {
        controller.close();
        try {
          reader.releaseLock();
        } catch {}
      }
    },
  });
}

/** 各种上游分片里的文本形态都收敛成字符串 */
function textOf(v) {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) {
    return v
      .map((p) => (typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : ''))
      .join('');
  }
  if (v && typeof v.text === 'string') return v.text;
  return '';
}

/**
 * 从各种上游分片里抠出「正文」和「思考」：
 *   1) OpenAI 兼容流：choices[0].delta.content / .reasoning_content（gpt-oss 走后者）
 *   2) content 可能是数组：[{type:'text', text:'...'}]
 *   3) Cloudflare 原生流：{ response: "..." }
 */
function pickParts(obj) {
  let content = '';
  let reasoning = '';

  const choice = obj?.choices?.[0];
  if (choice) {
    const d = choice.delta || choice.message || {};
    content = textOf(d.content ?? choice.text);
    reasoning = textOf(d.reasoning_content ?? d.reasoning ?? d.thinking);
  }

  if (!content && !reasoning) {
    // Cloudflare 原生 / {result:{response}}
    content = typeof obj?.response === 'string' ? obj.response : textOf(obj?.result?.response);
  }

  return { content, reasoning };
}


function pickStreamError(obj) {
  if (obj?.error) return { status: obj.error.status || 500 };
  if (Array.isArray(obj?.errors) && obj.errors.length) return { status: 500 };
  if (obj?.success === false) return { status: 500 };
  return null;
}

/* ------------------------- 错误翻译（中文） ------------------------- */

function translateUpstreamError(status, rawText) {
  let raw = rawText || '';
  let msg = '';
  try {
    const p = JSON.parse(raw);
    msg =
      p?.errors?.[0]?.message ||
      p?.error?.message ||
      p?.error?.detail ||
      p?.message ||
      (typeof p?.error === 'string' ? p.error : '') ||
      '';
    if (!msg && p?.errors) msg = JSON.stringify(p.errors);
  } catch {
    msg = raw.slice(0, 300);
  }

  const text = `${msg} ${raw}`.toLowerCase();
  const wrap = (code, message, httpStatus = status) => ({
    code,
    message,
    detail: `上游返回 ${status}：${msg || raw.slice(0, 200) || '无详细信息'}`,
    status: httpStatus,
  });

  // 上下文 / 输出长度超限
  if (/max_tokens|max_output_tokens|context_length|context window|too many tokens|prompt is too long/.test(text)) {
    return wrap(
      'MAX_TOKENS',
      '内容超出模型上限（MAX_TOKENS）。请缩短问题、把上下文轮数调小，或点"新对话"后重试。',
      413,
    );
  }
  // 额度 / 余额 / 免费额度用尽
  if (/insufficient|quota|balance|credit|payment|billing|exceeded.*(limit|quota)|neuron|free allocation|rate limit.*daily/.test(text)) {
    return wrap('QUOTA_EXCEEDED', '账户额度已用尽或超出免费配额。请到 Cloudflare 控制台检查 Workers AI 用量，或次日再试。', 402);
  }
  // Token 失效 / 权限
  if (status === 401 || status === 403 || /authentication|unauthorized|invalid.*(token|api key)|permission|not authorized|10000/.test(text)) {
    return wrap('AUTH_FAILED', 'API Token 无效或权限不足。请到"设置"重新填写具备 Workers AI 权限的 Token。', 401);
  }
  // 模型不可用
  if (/no such model|model.*not (found|exist|available)|invalid model|unsupported model|not supported/.test(text)) {
    return wrap('MODEL_UNAVAILABLE', '该模型当前不可用或你的账户未开通，请切换到其他模型。', 400);
  }
  // 模型 schema 不匹配：Cloudflare 每个模型的入参结构不同，兼容端点常直接拒
  if (/bad input|invalid input|type mismatch|oneof|schema|required properties|0 matches/.test(text)) {
    return wrap(
      'MODEL_INPUT_UNSUPPORTED',
      '这个模型不接受当前请求格式（Cloudflare 各模型入参 schema 不同，兼容端点常直接拒绝）。请换一个模型，或到设置页点「测试可用性」看清哪些能用。',
      status >= 400 ? status : 400,
    );
  }
  // 频率限制
  if (status === 429 || /rate limit|too many requests/.test(text)) {
    return wrap('RATE_LIMITED', '请求太频繁被限流了，等几秒再发一次。', 429);
  }
  // Account ID 错误
  if (/account|actor|not found/.test(text) && status === 404) {
    return wrap('BAD_ACCOUNT', 'Account ID 可能填错了，或该账户下没有 Workers AI 服务。请核对后重新保存。', 404);
  }
  // 上游故障
  if (status >= 500) {
    return wrap('UPSTREAM_ERROR', 'Cloudflare 上游服务暂时异常，请稍后重试。', 502);
  }
  return wrap('UPSTREAM_ERROR', '调用模型失败，请稍后重试或更换模型。', status >= 400 ? status : 502);
}
