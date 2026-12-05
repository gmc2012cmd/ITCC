/**
 * ============================================================
 *  Cloudflare Workers · AI Chat 后端
 *  路由：
 *    GET  /api/models   模型列表
 *    GET  /api/config   配置状态（Token 打码）
 *    POST /api/config   保存 Account ID + API Token 到 D1
 *    POST /api/chat     对话（可选携带最近 N 轮上下文），SSE 流式转发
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
      return env.ASSETS.fetch(request);
    }

    try {
      if (url.pathname === '/api/models' && request.method === 'GET') {
        return getModels(request, env);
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
      if (url.pathname === '/api/chat' && request.method === 'POST') {
        return chat(request, env);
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
  const origin = request.headers.get('Origin') || '*';
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,x-admin-token',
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
  const row = await env.DB.prepare(
    'SELECT account_id, api_token, updated_at FROM sys_config WHERE id = 1',
  ).first();
  return row || null;
}

function maskToken(token) {
  if (!token) return '';
  const t = String(token);
  if (t.length <= 12) return '••••••';
  return `${t.slice(0, 8)}••••${t.slice(-4)}`;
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

  return json(request, {
    ok: true,
    default: DEFAULT_MODEL,
    models: merged,
    neuron_daily_limit: limit,
    synced: cache ? { count: cache.count, at: cache.synced_at } : null,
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
  if (env.ADMIN_TOKEN) {
    const got = request.headers.get('x-admin-token') || '';
    if (got !== env.ADMIN_TOKEN) {
      return fail(request, 'ADMIN_REQUIRED', '管理员口令不正确，无法同步模型目录。', 401);
    }
  }

  const cfg = await readConfig(env);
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

async function getConfig(request, env) {
  const row = await readConfig(env);
  return json(request, {
    ok: true,
    configured: Boolean(row?.api_token && row?.account_id),
    account_id: row?.account_id || '',
    token_masked: maskToken(row?.api_token),
    updated_at: row?.updated_at || null,
    // 若设置了 ADMIN_TOKEN secret，前端需在保存时带上 x-admin-token
    admin_required: Boolean(env.ADMIN_TOKEN),
    endpoint_example: row?.account_id ? aiEndpoint(row.account_id) : '',
  });
}

async function saveConfig(request, env) {
  // 可选的管理口令：设置了 secret 才校验（防止配置页被陌生人改掉）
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
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return fail(request, 'BAD_JSON', '请求体不是合法的 JSON。', 400);
  }

  const accountId = String(body?.account_id || '').trim();
  const rawToken = String(body?.api_token || '').trim();

  if (!/^[0-9a-f]{32}$/i.test(accountId)) {
    return fail(
      request,
      'BAD_ACCOUNT_ID',
      'Account ID 格式不正确：应为 32 位十六进制字符（Cloudflare 控制台右侧栏可复制）。',
      400,
    );
  }

  const existing = await readConfig(env);
  // 允许只改 Account ID：Token 留空则沿用旧值
  let token = rawToken || existing?.api_token || '';
  if (!token) {
    return fail(request, 'BAD_TOKEN', '请填写 API Token（以 cfut_ 开头）。', 400);
  }

  let warning;
  if (!token.startsWith('cfut_')) {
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

  const cfg = await readConfig(env);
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
  const cfg = await readConfig(env);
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

function aiEndpoint(accountId) {
  return `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1/chat/completions`;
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
    rounds: kept.filter((m) => m.role === 'assistant').length,
    chars,
    trimmed,
  };
}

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
  const cfg = await readConfig(env);
  if (!cfg?.api_token || !cfg?.account_id) {
    return fail(
      request,
      'NOT_CONFIGURED',
      '尚未完成配置。请点击右上角"设置"，填写 Cloudflare Account ID 和 API Token。',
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

  /* 4. 上游报错 → 翻译成中文 */
  if (!upstream.ok) {
    const raw = await upstream.text();
    const info = translateUpstreamError(upstream.status, raw);
    console.error('[chat] upstream error', upstream.status, raw.slice(0, 400));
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
