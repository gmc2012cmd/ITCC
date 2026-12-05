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

const MODELS = [
  {
    id: '@cf/meta/llama-3.1-8b-instruct',
    label: 'Llama 3.1 8B',
    vendor: 'Meta',
    desc: '极速省额度',
    badge: '默认',
  },
  {
    id: '@cf/openai/gpt-oss-20b',
    label: 'GPT-OSS 20B',
    vendor: 'OpenAI',
    desc: '中等推理能力',
    badge: '推荐',
  },
  {
    id: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    label: 'Llama 3.3 70B',
    vendor: 'Meta',
    desc: '适合复杂任务',
    badge: '强力',
  },
];

const DEFAULT_MODEL = MODELS[0].id;

// 系统提示恒为第一条；上下文轮数由 context_rounds 控制（0 = 无记忆）
const SYSTEM_PROMPT =
  '你是一个专业、简洁的中文 AI 助手。回答使用 Markdown 排版，代码放在带语言标注的代码块中。不确定的信息请直接说明不确定，不要编造。';

const DEFAULT_MAX_INPUT = 4000;
const DEFAULT_MAX_OUTPUT = 2048; // 1024 对推理模型/代码生成太紧，容易只剩思考没有正文
const DEFAULT_MAX_ROUNDS = 8; // 最多回带几轮（1 轮 = 1 问 + 1 答），与前端选择器上限一致
const DEFAULT_MAX_CONTEXT_CHARS = 6000; // 历史消息总字数预算，超出就从最旧的开始丢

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

function getModels(request) {
  return json(request, { ok: true, default: DEFAULT_MODEL, models: MODELS });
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
 *   2. 必须从 user 开始，孤立的首尾 assistant 会被去掉
 *   3. 先按轮数切最近 N 轮，再按字数预算从最新往前累加
 *   4. 单条消息超长直接截断，避免一条就吃光预算
 * 返回 { messages, rounds, chars, trimmed }
 */
function buildContext(history, maxRounds, budget) {
  if (!Array.isArray(history) || maxRounds <= 0 || budget <= 0) {
    return { messages: [], rounds: 0, chars: 0, trimmed: false };
  }

  const perMsgCap = Math.min(2000, budget);
  // 先按条数截断，避免用户传超大数组
  const raw = history.slice(-Math.min(history.length, maxRounds * 2 + 4));

  let arr = raw
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
    .map((m) => ({ role: m.role, content: String(m.content ?? '').trim() }))
    .filter((m) => m.content)
    .map((m) => ({ role: m.role, content: m.content.slice(0, perMsgCap) }));

  // 丢开头连续的 assistant（没有对应提问的回答没有意义）
  while (arr.length && arr[0].role !== 'user') arr.shift();

  const countBeforeTrim = arr.length;
  let trimmed = false;

  // 轮数上限
  const maxMsgs = maxRounds * 2;
  if (arr.length > maxMsgs) {
    arr = arr.slice(-maxMsgs);
    while (arr.length && arr[0].role !== 'user') arr.shift();
    trimmed = true;
  }

  // 字数预算：从最新往回累加，保证"最近的对话"一定在
  let chars = 0;
  const kept = [];
  for (let i = arr.length - 1; i >= 0; i--) {
    const len = arr[i].content.length;
    if (chars + len > budget) break;
    chars += len;
    kept.unshift(arr[i]);
  }
  while (kept.length && kept[0].role !== 'user') kept.shift();

  if (kept.length < arr.length || countBeforeTrim > arr.length) trimmed = true;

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
  const model = MODELS.some((m) => m.id === body?.model) ? body.model : DEFAULT_MODEL;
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
  // 前端可以"少带"，但不能超过服务端上限
  const askedRounds = toInt(body?.context_rounds, maxRounds, 0, maxRounds);

  const ctx = buildContext(body?.history, askedRounds, budget);

  const payload = {
    model,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      ...ctx.messages,
      { role: 'user', content: message },
    ],
    stream: true,
    temperature: 0.7,
    max_tokens: Number(env.MAX_OUTPUT_TOKENS) || DEFAULT_MAX_OUTPUT,
  };

  // 推理模型（gpt-oss）默认把思考档位调低：
  // 否则小 max_tokens 会被思维链吃光，正文为空（界面表现为"空气泡"）
  const effort = String(env.REASONING_EFFORT ?? 'low').trim();
  if (effort && /gpt-oss/i.test(model)) payload.reasoning_effort = effort;

  // 回给前端的上下文信息（让界面能显示"已带 N 轮"）
  const meta = {
    context: {
      enabled: askedRounds > 0,
      rounds: ctx.rounds,
      chars: ctx.chars,
      trimmed: ctx.trimmed,
      limit_rounds: askedRounds,
    },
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
          notice = '回复达到长度上限被截断：可在 wrangler.toml 调大 MAX_OUTPUT_TOKENS，或让我分段输出。';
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
