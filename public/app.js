/**
 * ============================================================
 *  前端逻辑 · 原生 JS
 *  - SSE 流式渲染 + 打字机平滑
 *  - 历史只存 localStorage（仅用于界面展示，绝不回传给后端）
 *  - 设置抽屉：Account ID / API Token → POST /api/config
 * ============================================================
 */

const $ = (id) => document.getElementById(id);

const LS = {
  history: 'cfchat.history',
  model: 'cfchat.model',
  admin: 'cfchat.admin',
  context: 'cfchat.context', // 上下文轮数
};

// 0 = 无记忆；数值需与后端 MAX_CONTEXT_ROUNDS 上限配合（超出会被服务端压回）
const CTX_OPTIONS = [
  { v: 0, label: '关闭（无记忆）', hint: '每次请求完全独立，最省额度' },
  { v: 2, label: '2 轮', hint: '轻量，够接住上下文语气' },
  { v: 4, label: '4 轮', hint: '推荐，日常多轮对话' },
  { v: 6, label: '6 轮', hint: '需要连续追问时用' },
  { v: 8, label: '8 轮', hint: '长上下文，消耗更多 token' },
];

const state = {
  models: [],
  model: '',
  configured: false,
  history: [],
  streaming: false,
  controller: null,
  session: 0, // 用于丢弃"清空对话"之后才回来的旧请求结果
  contextRounds: 4,
  usage: null, // 今日额度（Neurons）：{ ok, percent_left, used, limit, ... } 或 { ok:false, error }
  neuronLimit: 10000, // 每日免费额度，服务端 /api/models 下发
};

const ICON_SEND = `<svg class="h-[18px] w-[18px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>`;
const ICON_STOP = `<svg class="h-[15px] w-[15px]" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="2.5"/></svg>`;

/* ============================ 工具 ============================ */

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function inlineMd(t) {
  return t
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])(https?:\/\/[^\s<)"']+)/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>');
}

/** 极简 Markdown（够用且不会 XSS：先转义再替换） */
function renderMarkdown(src, streaming = false) {
  let s = String(src ?? '');
  // 代码块可能还没闭合（流式中，或被 max_tokens 截断在代码中间）：
  // 补齐收尾的 ```，否则整段代码会退化成普通段落
  if ((s.match(/```/g) || []).length % 2 === 1) s += '\n```';

  const blocks = [];
  s = escapeHtml(s).replace(/```([\w+#.-]*)[ \t]*\r?\n([\s\S]*?)```/g, (_, lang, code) => {
    blocks.push(`<pre><code>${code.replace(/\s+$/, '')}</code></pre>`);
    return `\n\u0000B${blocks.length - 1}\u0000\n`;
  });

  const out = [];
  let list = null;
  let para = [];
  const flushPara = () => {
    if (para.length) {
      out.push(`<p>${para.map(inlineMd).join('<br>')}</p>`);
      para = [];
    }
  };
  const closeList = () => {
    flushPara();
    if (list) {
      out.push(`</${list}>`);
      list = null;
    }
  };

  for (const raw of s.split(/\r?\n/)) {
    const line = raw.trim();

    const ph = line.match(/^\u0000B(\d+)\u0000$/);
    if (ph) {
      closeList();
      out.push(blocks[Number(ph[1])] || '');
      continue;
    }
    if (!line) {
      closeList();
      continue;
    }

    const h = line.match(/^(#{1,5})\s+(.*)$/);
    if (h) {
      closeList();
      const lvl = Math.min(h[1].length + 1, 4);
      out.push(`<h${lvl}>${inlineMd(h[2])}</h${lvl}>`);
      continue;
    }

    const bq = line.match(/^&gt;\s?(.*)$/);
    if (bq) {
      closeList();
      out.push(`<blockquote>${inlineMd(bq[1])}</blockquote>`);
      continue;
    }

    const ul = line.match(/^[-*+]\s+(.*)$/);
    if (ul) {
      flushPara();
      if (list !== 'ul') {
        closeList();
        out.push('<ul>');
        list = 'ul';
      }
      out.push(`<li>${inlineMd(ul[1])}</li>`);
      continue;
    }

    const ol = line.match(/^\d+[.)]\s+(.*)$/);
    if (ol) {
      flushPara();
      if (list !== 'ol') {
        closeList();
        out.push('<ol>');
        list = 'ol';
      }
      out.push(`<li>${inlineMd(ol[1])}</li>`);
      continue;
    }

    if (list) closeList();
    para.push(line);
  }
  closeList();
  flushPara();
  return out.join('');
}

function toast(message, tone = 'error') {
  const tones = {
    error: 'border-rose-200 bg-rose-50 text-rose-800',
    ok: 'border-emerald-200 bg-emerald-50 text-emerald-800',
    info: 'border-slate-200 bg-white text-ink',
  };
  const el = document.createElement('div');
  el.className = `pointer-events-auto max-w-md rounded-xl border px-4 py-2.5 text-[12.5px] shadow-card transition-all duration-300 ${tones[tone] || tones.info}`;
  el.style.opacity = '0';
  el.style.transform = 'translateY(-6px)';
  el.textContent = message;
  $('toastWrap').appendChild(el);
  requestAnimationFrame(() => {
    el.style.opacity = '1';
    el.style.transform = 'translateY(0)';
  });
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(-6px)';
    setTimeout(() => el.remove(), 300);
  }, 4200);
}

function scrollToBottom(force = false) {
  const sc = $('scroller');
  const nearBottom = window.innerHeight + window.scrollY >= document.body.offsetHeight - 220;
  if (force || nearBottom) {
    window.scrollTo({ top: document.body.scrollHeight, behavior: force ? 'smooth' : 'auto' });
  }
}

function setStatus(text) {
  $('statusText').textContent = text;
}

function setBusy(busy) {
  state.streaming = busy;
  const btn = $('btnSend');
  btn.innerHTML = busy ? ICON_STOP : ICON_SEND;
  btn.classList.toggle('bg-slate-700', busy);
  btn.classList.toggle('hover:bg-slate-800', busy);
  btn.classList.toggle('bg-brand-600', !busy);
  btn.classList.toggle('hover:bg-brand-700', !busy);
  $('dot').classList.toggle('hidden', !busy);
}

/* ============================ 消息渲染 ============================ */

function modelInfo(id) {
  return state.models.find((m) => m.id === id) || { label: id, desc: '', tag: '' };
}

function clearEmpty() {
  $('emptyState').classList.add('hidden');
}

function restoreEmpty() {
  const has = state.history.length > 0;
  $('emptyState').classList.toggle('hidden', has);
}

function renderUserMessage(text) {
  clearEmpty();
  const wrap = document.createElement('div');
  wrap.className = 'mb-5 flex justify-end';
  wrap.innerHTML = `<div class="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-brand-600 px-4 py-2.5 text-[14px] leading-relaxed text-white shadow-sm">${escapeHtml(text)}</div>`;
  $('chatList').appendChild(wrap);
  scrollToBottom(true);
  return wrap;
}

/**
 * 助手消息：返回一个带打字机缓冲的控制对象
 */
function createAssistantMessage(model) {
  clearEmpty();
  const wrap = document.createElement('div');
  wrap.className = 'mb-6 flex gap-3';
  wrap.innerHTML = `
    <div class="mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-gradient-to-br from-brand-500 to-brand-700 text-white shadow-sm">
      <svg class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.7 4.3L18 9l-4.3 1.7L12 15l-1.7-4.3L6 9l4.3-1.7L12 3Z"/></svg>
    </div>
    <div class="min-w-0 flex-1">
      <div class="md text-[14.5px] leading-[1.75] text-ink"></div>
      <div class="meta mt-1.5 flex flex-wrap items-center gap-2 text-[11px] text-ink-mute"></div>
    </div>`;
  const body = wrap.querySelector('.md');
  const meta = wrap.querySelector('.meta');
  const col = wrap.querySelector('.flex-1');
  meta.innerHTML = `<span class="rounded bg-slate-100 px-1.5 py-0.5 font-medium text-ink-soft">${escapeHtml(modelInfo(model).label)}</span>`;
  $('chatList').appendChild(wrap);
  scrollToBottom(true);

  let content = '';
  let queue = '';
  let timer = null;
  let finished = false;
  let lastPaint = 0;

  // 思考过程（gpt-oss 的 reasoning_content）单独放一个可折叠块
  let think = null;
  function ensureThink() {
    if (think) return think;
    const details = document.createElement('details');
    details.open = true;
    details.className = 'mb-2.5 rounded-xl border border-slate-200 bg-slate-50/80 px-3 py-2';
    const summary = document.createElement('summary');
    summary.className = 'cursor-pointer select-none text-[11.5px] font-medium text-ink-mute';
    summary.textContent = '思考中…';
    const box = document.createElement('div');
    box.className =
      'mt-1.5 max-h-52 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[11.5px] leading-relaxed text-ink-mute';
    details.append(summary, box);
    col.insertBefore(details, body);
    think = { details, summary, box };
    return think;
  }

  const paint = (streaming) => {
    body.innerHTML = renderMarkdown(content, streaming);
    body.classList.toggle('caret', Boolean(streaming));
    scrollToBottom();
  };

  const tick = () => {
    if (!queue.length) return;
    // 自适应速率：积压越多吐得越快，保持顺滑又不拖慢
    const step = Math.max(1, Math.ceil(queue.length / 8));
    content += queue.slice(0, step);
    queue = queue.slice(step);
    const now = performance.now();
    if (now - lastPaint > 24) {
      lastPaint = now;
      paint(!finished || queue.length > 0);
    }
  };

  const api = {
    el: wrap,
    push(text) {
      if (!text) return;
      queue += text;
      if (!timer) timer = setInterval(tick, 20);
    },
    /** 思考增量：直接追加，不做打字机平滑（它本来就是"过程"，不该拖慢） */
    pushReasoning(text) {
      if (!text) return;
      const t = ensureThink();
      t.box.textContent += text;
      t.summary.textContent = `思考中… ${t.box.textContent.length} 字`;
      t.box.scrollTop = t.box.scrollHeight;
      scrollToBottom();
    },
    hasReasoning() {
      return Boolean(think && think.box.textContent.length);
    },
    /** 当前完整正文（含还没吐完的缓冲） */
    getContent() {
      return content + queue;
    },
    /** 续写：重新打开这个气泡，接着往下写，而不是新起一条 */
    resume() {
      finished = false;
      body.classList.add('caret');
      meta.querySelectorAll('.msg-act').forEach((el) => el.remove());
      scrollToBottom();
    },
    /** 加一条小标签；同一个 cls 的旧标签会先删掉，续写时不会越堆越多 */
    setMeta(html, cls) {
      if (cls) meta.querySelectorAll(`.${cls}`).forEach((el) => el.remove());
      meta.insertAdjacentHTML('beforeend', html);
    },
    /** 结束：把剩余缓冲一次性吐完 */
    finish(extra = '', opts = {}) {
      finished = true;
      if (extra) queue += extra;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      content += queue;
      queue = '';
      body.innerHTML = renderMarkdown(content, false);
      body.classList.remove('caret');

      // 思考块收口：有正文就折叠，没正文就自动展开（否则就是个空气泡）
      if (think) {
        const n = think.box.textContent.length;
        think.summary.textContent = `思考过程 · ${n} 字（点击${content.trim() ? '展开' : '收起'}）`;
        think.details.open = !content.trim();
      }

      // 续写会反复走 finish，旧按钮先清掉，避免叠一堆
      meta.querySelectorAll('.msg-act').forEach((el) => el.remove());

      scrollToBottom();
      if (!content.trim()) return content;

      const copy = document.createElement('button');
      copy.className =
        'msg-act rounded-md px-1.5 py-0.5 text-[11px] text-ink-mute transition hover:bg-slate-100 hover:text-ink';
      copy.textContent = '复制';
      copy.onclick = () => {
        navigator.clipboard?.writeText(content).then(
          () => {
            copy.textContent = '已复制';
            setTimeout(() => (copy.textContent = '复制'), 1600);
          },
          () => toast('复制失败，请手动选择文本', 'error'),
        );
      };
      meta.appendChild(copy);

      // 被输出上限截断：给一个"接着写"的入口，比让用户自己发"继续"顺得多
      if (opts.truncated) {
        const more = document.createElement('button');
        more.className =
          'msg-act rounded-md border border-brand-200 bg-brand-50 px-2 py-0.5 text-[11px] font-medium text-brand-700 transition hover:bg-brand-100';
        more.textContent = '继续生成';
        more.onclick = () => continueGeneration(api);
        meta.appendChild(more);
      }
      return content;
    },
    fail(error) {
      finished = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      const e = error || {};
      const code = e.code || 'UNKNOWN';
      const msg = e.message || '请求失败，请稍后重试。';
      const needSetup = ['NOT_CONFIGURED', 'AUTH_FAILED', 'BAD_ACCOUNT', 'ADMIN_REQUIRED'].includes(code);
      body.classList.remove('caret');
      wrap.querySelector('.flex-1').insertAdjacentHTML(
        'beforeend',
        `<div class="mt-2 rounded-xl border border-rose-200 bg-rose-50/80 p-3">
          <div class="flex items-start gap-2">
            <svg class="mt-0.5 h-4 w-4 shrink-0 text-rose-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v4M12 16h.01"/></svg>
            <div class="min-w-0 flex-1">
              <div class="text-[12.5px] font-medium text-rose-900">${escapeHtml(msg)}</div>
              <div class="mt-1 text-[11px] text-rose-700/80">错误码：${escapeHtml(code)}</div>
              ${e.detail ? `<details class="mt-1.5"><summary class="cursor-pointer text-[11px] text-rose-700/90 select-none">查看上游详情</summary><div class="mt-1 break-all rounded-md bg-white/70 p-2 font-mono text-[10.5px] leading-relaxed text-rose-900/80">${escapeHtml(String(e.detail).slice(0, 600))}</div></details>` : ''}
              ${needSetup ? `<button class="mt-2 rounded-lg bg-rose-600 px-2.5 py-1 text-[11.5px] font-medium text-white hover:bg-rose-700" data-open-settings>去设置</button>` : ''}
            </div>
          </div>
        </div>`,
      );
      wrap.querySelector('[data-open-settings]')?.addEventListener('click', openSettings);
      scrollToBottom();
    },
  };

  return api;
}

/* ============================ 上下文控制 ============================ */

/** 取最近 N 轮历史（1 轮 = 1 问 + 1 答），并保证从 user 开始 */
function buildContextPayload(rounds) {
  if (!rounds) return [];
  const msgs = state.history.slice(-(rounds * 2));
  while (msgs.length && msgs[0].role !== 'user') msgs.shift();
  return msgs
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content)
    .map((m) => ({ role: m.role, content: m.content }));
}

function ctxLabelText() {
  return state.contextRounds > 0 ? `上下文 ${state.contextRounds} 轮` : '无记忆';
}

function renderContextMenu() {
  const menu = $('ctxMenu');
  menu.innerHTML = CTX_OPTIONS.map((o) => {
    const active = state.contextRounds === o.v;
    return `<button type="button" data-ctx="${o.v}"
      class="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-slate-50">
      <span class="mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full border ${active ? 'border-brand-600 bg-brand-600' : 'border-slate-300'}">
        ${active ? '<svg class="h-2.5 w-2.5 text-white" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"><path d="m5 13 4 4L19 7"/></svg>' : ''}
      </span>
      <span class="min-w-0">
        <span class="block text-[12px] font-medium text-ink">${o.label}</span>
        <span class="block text-[10.5px] text-ink-mute">${o.hint}</span>
      </span>
    </button>`;
  }).join('');

  menu.querySelectorAll('[data-ctx]').forEach((btn) =>
    btn.addEventListener('click', () => {
      state.contextRounds = Number(btn.dataset.ctx);
      localStorage.setItem(LS.context, String(state.contextRounds));
      updateContextUI();
      menu.classList.add('hidden');
      toast(
        state.contextRounds > 0
          ? `已开启：每次携带最近 ${state.contextRounds} 轮对话`
          : '已切换为无记忆模式（每次请求独立）',
        'info',
      );
    }),
  );
}

function updateContextUI() {
  const on = state.contextRounds > 0;
  $('ctxLabel').textContent = ctxLabelText();
  // 用内联样式，避免 Tailwind 类名覆盖顺序不确定
  $('ctxBtn').style.color = on ? '#4338ca' : '';
  $('ctxBtn').style.borderColor = on ? '#c7d2fe' : '';
  $('ctxBtn').style.background = on ? '#eef2ff' : '';
  $('ctxHint').textContent = on
    ? `每次请求附带最近 ${state.contextRounds} 轮对话`
    : '关闭后每次请求互不影响';
  renderContextMenu();
}

/* ============================ 剩余额度（Neurons） ============================ */

const RING_C = 94.25; // 2πr，r = 15
let usageLoading = false;
let usageAt = 0;

const fmtNum = (n) => Number(n || 0).toLocaleString('zh-CN', { maximumFractionDigits: 1 });
const shortModel = (id) => String(id || '').replace(/^@cf\//, '');

/* Cloudflare 官方 Neurons 单价（每百万 token），取自 Workers AI Pricing 页。
   服务端 /api/models 会下发同一份数据，这里只是兜底。 */
const NEURON_RATES = {
  '@cf/meta/llama-3.1-8b-instruct': { in: 25608, out: 75147 },
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast': { in: 26668, out: 204805 },
  '@cf/openai/gpt-oss-20b': { in: 18182, out: 27273 },
};
const FALLBACK_RATE = { in: 30000, out: 60000 }; // 未知模型按偏高档估，宁可高估
const LS_USAGE = 'cfchat.usage.v1';

/** 免费额度按 UTC 日重置，本机记账也必须按 UTC 切日 */
const utcDay = () => new Date().toISOString().slice(0, 10);

function rateOf(model) {
  const hit = state.models.find((m) => m?.id === model)?.rate;
  if (hit?.in && hit?.out) return hit;
  return NEURON_RATES[model] || FALLBACK_RATE;
}

function blankLocal() {
  return { day: utcDay(), neurons: 0, prompt: 0, completion: 0, calls: 0, models: {} };
}

function readLocalUsage() {
  try {
    const o = JSON.parse(localStorage.getItem(LS_USAGE) || 'null');
    if (o && o.day === utcDay()) return { ...blankLocal(), ...o, models: o.models || {} };
  } catch {}
  return blankLocal();
}

/**
 * 记一笔本机用量：Neurons = 输入 token × 输入单价 + 输出 token × 输出单价。
 * 这是"实时本机账"——Analytics 有 5~15 分钟延迟，而且需要额外权限，
 * 没有它时全靠这份账把百分比撑起来。
 */
function recordLocalUsage(model, usage) {
  const p = Number(usage?.prompt_tokens) || 0;
  const c = Number(usage?.completion_tokens) || 0;
  if (!p && !c) return null;
  const r = rateOf(model);
  const n = (p / 1e6) * r.in + (c / 1e6) * r.out;
  const s = readLocalUsage();
  s.neurons += n;
  s.prompt += p;
  s.completion += c;
  s.calls += 1;
  const m = (s.models[model] = s.models[model] || { neurons: 0, calls: 0 });
  m.neurons += n;
  m.calls += 1;
  try {
    localStorage.setItem(LS_USAGE, JSON.stringify(s));
  } catch {}
  return s;
}

/**
 * 合并两个数据源，得到一个可直接渲染的视图。
 *   - 服务端（GraphQL Analytics）：账号级权威值，但有 5~15 分钟延迟
 *   - 本机记账：实时、精确到每次回复，但只覆盖这个浏览器
 * 取较大值，Analytics 还没同步的那部分由本机补上，避免"刚聊完却一点没动"。
 */
function usageView() {
  const u = state.usage;
  const local = readLocalUsage();
  const limit = Number(u?.limit || state.neuronLimit || 10000) || 10000;
  const exact = u?.ok === true;
  const serverUsed = exact ? Number(u.used) || 0 : 0;
  const used = Math.max(serverUsed, local.neurons);

  if (!exact && local.calls === 0) {
    return {
      ok: false,
      limit,
      local,
      error: u?.error || { code: 'NO_DATA', message: '还没有用量数据，聊一句就有了。' },
    };
  }

  const r1 = (x) => Math.round(x * 10) / 10;
  const pctUsed = limit > 0 ? Math.min(999, (used / limit) * 100) : 0;
  const models = exact && u.models?.length
    ? u.models.map((m) => ({ model: m.model, neurons: m.neurons }))
    : Object.entries(local.models)
        .map(([model, v]) => ({ model, neurons: r1(v.neurons) }))
        .sort((a, b) => b.neurons - a.neurons)
        .slice(0, 3);

  return {
    ok: true,
    source: exact ? 'server' : 'local',
    // 有本机补正、或干脆没有服务端数据，就标「估算」
    estimated: !exact || local.neurons > serverUsed + 0.5,
    used: r1(used),
    serverUsed: r1(serverUsed),
    localUsed: r1(local.neurons),
    limit,
    remaining: Math.max(0, r1(limit - used)),
    percent_used: r1(pctUsed),
    percent_left: Math.max(0, r1(100 - pctUsed)),
    calls: exact ? u.calls : local.calls,
    day: u?.day || utcDay(),
    reset_hint: u?.reset_hint || '每日 UTC 00:00 重置（北京时间 08:00）',
    delay_hint: u?.delay_hint || 'Analytics 有 5~15 分钟延迟，本机会实时补上',
    models,
    error: u?.ok === false ? u.error : null,
  };
}

function quotaColor(left, ok) {
  if (!ok) return '#cbd5e1';
  return left > 50 ? '#10b981' : left > 20 ? '#f59e0b' : '#ef4444';
}

function renderUsage() {
  const v = usageView();

  // 还没配置时这条没意义，藏起来（别和"未配置"提示条重复）
  $('quotaBar').classList.toggle('hidden', !state.configured);

  const left = v.ok ? Math.max(0, Math.min(100, v.percent_left)) : 0;
  const color = quotaColor(left, v.ok);

  const ring = $('quotaRing');
  ring.setAttribute('stroke-dashoffset', String(RING_C * (1 - left / 100)));
  ring.setAttribute('stroke', color);

  // 已经用过一点就别显示「剩余 100%」，否则看起来像完全没扣额度
  const shown = !v.ok ? null : left >= 100 ? 100 : Math.min(99, Math.round(left));
  $('quotaText').textContent = !v.ok ? '额度未知' : left <= 0 ? '已用尽' : `剩余 ${shown}%`;
  $('quotaBtn').title = v.ok
    ? `今日已用 ${fmtNum(v.used)} / ${fmtNum(v.limit)} Neurons · 剩余 ${left}%`
    : v.error?.message || '额度未知，点开看原因';

  const tag = $('quotaTag');
  tag.textContent = v.source === 'local' ? '本机估算' : '估算';
  tag.classList.toggle('hidden', !v.ok || !v.estimated);

  const fill = $('quotaFill');
  const pct = v.ok ? Math.min(100, v.percent_used) : 0;
  // 用了一点点但比例极低时留 2%，否则看着像根本没扣
  fill.style.width = `${pct > 0 && pct < 2 ? 2 : pct}%`;
  fill.style.background = color;

  if (!$('quotaPanel').classList.contains('hidden')) renderQuotaPanel(v);
}

function openQuotaPanel() {
  $('quotaPanel').classList.remove('hidden');
  $('quotaBtn').setAttribute('aria-expanded', 'true');
  $('quotaChev').classList.add('rotate-180');
  renderQuotaPanel();
  loadUsage(true); // 展开时拉一次最新的，服务端值优先
}

function closeQuotaPanel() {
  const panel = $('quotaPanel');
  if (panel.classList.contains('hidden')) return;
  panel.classList.add('hidden');
  $('quotaBtn').setAttribute('aria-expanded', 'false');
  $('quotaChev').classList.remove('rotate-180');
}

function renderQuotaPanel(v = usageView()) {
  const panel = $('quotaPanel');
  const head = (right = '') => `
    <div class="flex items-center justify-between">
      <span class="text-[12px] font-medium text-ink">今日额度</span>
      ${right}
    </div>`;

  if (!v.ok) {
    const e = v.error || {};
    panel.innerHTML = `
      <div class="rounded-xl border border-slate-200 bg-white p-3.5 text-[11.5px] shadow-sm">
        ${head('<span class="text-[10.5px] text-ink-mute">UTC</span>')}
        <div class="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 leading-relaxed text-amber-800">${escapeHtml(e.message || '查不到用量')}</div>
        <p class="mt-2 text-[10.5px] leading-relaxed text-ink-mute">
          账号级用量来自 Cloudflare GraphQL Analytics，Token 需要勾选
          <span class="font-mono">Account Analytics: Read</span>。没有这个权限也能看：每次回复的 token 会按官方单价折算，聊一句这里就有数。
        </p>
        ${e.detail ? `<details class="mt-1.5"><summary class="cursor-pointer select-none text-[10.5px] text-ink-mute">查看详情</summary><div class="mt-1 break-all rounded-md bg-slate-50 p-2 font-mono text-[10px] leading-relaxed text-ink-mute">${escapeHtml(String(e.detail).slice(0, 300))}</div></details>` : ''}
        <div class="mt-2.5 flex items-center justify-between border-t border-slate-100 pt-2">
          <button data-open-settings class="rounded-md px-1.5 py-0.5 text-[11px] text-brand-700 transition hover:bg-brand-50">去设置</button>
          <button data-refresh-usage class="rounded-md px-1.5 py-0.5 text-[11px] text-brand-700 transition hover:bg-brand-50">刷新</button>
        </div>
      </div>`;
    return;
  }

  const left = Math.max(0, Math.min(100, v.percent_left));
  const color = quotaColor(left, true);
  const models = v.models
    .map(
      (m) =>
        `<div class="flex items-center justify-between gap-2"><span class="truncate">${escapeHtml(shortModel(m.model))}</span><span class="shrink-0 tabular-nums">${fmtNum(m.neurons)}</span></div>`,
    )
    .join('');

  const note =
    v.source === 'local'
      ? `本机记账：只统计这个浏览器（${fmtNum(v.localUsed)} Neurons）。给 Token 加上 <span class="font-mono">Account Analytics: Read</span> 可拿到账号级准确值。`
      : v.estimated
        ? `服务端已同步 ${fmtNum(v.serverUsed)}，本机另有 ${fmtNum(v.localUsed)} 待同步（Analytics 延迟 5~15 分钟）。`
        : '免费额度参考值：Paid 计划超额会继续计费，百分比停在 0。';

  panel.innerHTML = `
    <div class="rounded-xl border border-slate-200 bg-white p-3.5 text-[11.5px] shadow-sm">
      ${head(`<span class="text-[10.5px] text-ink-mute">${escapeHtml(v.day || '')} · UTC</span>`)}
      <div class="mt-2 flex items-baseline gap-1">
        <span class="text-[19px] font-semibold leading-none tabular-nums" style="color:${color}">${left}%</span>
        <span class="text-ink-mute">剩余</span>
        <span class="ml-auto tabular-nums text-ink-soft">${fmtNum(v.used)} / ${fmtNum(v.limit)}</span>
      </div>
      <div class="mt-2 h-1.5 overflow-hidden rounded-full bg-slate-100">
        <div class="h-full rounded-full transition-all" style="width:${v.percent_used > 0 && v.percent_used < 2 ? 2 : Math.min(100, v.percent_used)}%;background:${color}"></div>
      </div>
      <div class="mt-2.5 space-y-1 text-[10.5px] leading-relaxed text-ink-mute">
        <div>${fmtNum(v.calls)} 次调用 · ${escapeHtml(v.reset_hint)}</div>
        <div>${escapeHtml(v.delay_hint)}</div>
      </div>
      ${models ? `<div class="mt-2 border-t border-slate-100 pt-2 text-[10.5px] text-ink-mute"><div class="mb-1 font-medium text-ink-soft">消耗最多的模型</div><div class="space-y-1">${models}</div></div>` : ''}
      <p class="mt-2 border-t border-slate-100 pt-2 text-[10px] leading-relaxed text-ink-mute">${note}</p>
      <div class="mt-2 flex items-center justify-between">
        <button data-open-settings class="rounded-md px-1.5 py-0.5 text-[11px] text-brand-700 transition hover:bg-brand-50">配置 Token</button>
        <button data-refresh-usage class="rounded-md px-1.5 py-0.5 text-[11px] text-brand-700 transition hover:bg-brand-50">刷新</button>
      </div>
    </div>`;
}

async function loadUsage(force = false) {
  if (usageLoading) return;
  if (!force && usageAt && Date.now() - usageAt < 60000) return;

  if (!state.configured) {
    state.usage = { ok: false, error: { code: 'NOT_CONFIGURED', message: '尚未配置模型服务，查不到额度。' } };
    renderUsage();
    return;
  }

  usageLoading = true;
  try {
    const res = await fetch('/api/usage');
    const data = await res.json().catch(() => null);
    state.usage = data || { ok: false, error: { code: 'USAGE_UNAVAILABLE', message: '接口没有返回内容' } };
  } catch (e) {
    state.usage = {
      ok: false,
      error: { code: 'NETWORK', message: '查不到用量（网络异常）', detail: String(e?.message || e) },
    };
  } finally {
    usageLoading = false;
    usageAt = Date.now();
    renderUsage();
  }
}

/* ============================ 流式请求 ============================ */

const CONTINUE_PROMPT =
  '继续。请紧接着上面被截断的内容往下写：不要重复已输出的部分，不要重新开头或再说"好的"，直接从断点续写（如果正在写代码，就从断点继续把代码写完整）。';

/**
 * 发一次 /api/chat，把增量直接写进 bubble。
 * 返回 { answer, usage, notice, finishReason, context, limits, aborted, error }
 * 出错时错误已经渲染进气泡，调用方看到 error 直接收尾就行。
 */
async function runChat(bubble, payload, signal) {
  const out = {
    answer: '',
    usage: null,
    notice: '',
    finishReason: null,
    context: null,
    limits: null,
    aborted: false,
    error: null,
  };

  let res;
  try {
    res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });
  } catch (e) {
    if (e?.name === 'AbortError') {
      out.aborted = true;
      return out;
    }
    out.error = { code: 'NETWORK', message: '网络连接失败，请检查网络或稍后重试。', detail: String(e?.message || e) };
    bubble.fail(out.error);
    return out;
  }

  const ctype = res.headers.get('content-type') || '';

  // 非流式（配置/校验类错误都走 JSON）
  if (!res.ok || ctype.includes('application/json')) {
    const data = await res.json().catch(() => null);
    out.error = data?.error || { code: `HTTP_${res.status}`, message: '请求失败，请稍后重试。' };
    bubble.fail(out.error);
    return out;
  }
  if (!res.body) {
    out.error = { code: 'NO_BODY', message: '当前浏览器不支持流式响应，请更换 Chrome / Edge / Safari 新版本。' };
    bubble.fail(out.error);
    return out;
  }

  setStatus('生成中…');

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let thinking = false;

  try {
    while (true) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch (e) {
        if (e?.name === 'AbortError') {
          out.aborted = true;
          break;
        }
        throw e;
      }
      if (chunk.done) break;

      buffer += decoder.decode(chunk.value, { stream: true });

      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('data:')) continue;

        const raw = line.slice(5).trim();
        if (!raw || raw === '[DONE]') continue;

        let obj;
        try {
          obj = JSON.parse(raw);
        } catch {
          continue;
        }

        if (obj.error) {
          out.error = obj.error;
          bubble.fail(obj.error);
          return out;
        }
        if (obj.context) {
          out.context = obj.context;
          setContextBadge(bubble, obj.context);
          if (obj.context.enabled) setStatus(`生成中…（上下文 ${obj.context.rounds} 轮）`);
        }
        if (obj.limits) out.limits = obj.limits;
        if (obj.reasoning) {
          if (!thinking) {
            thinking = true;
            setStatus('思考中…');
          }
          bubble.pushReasoning(obj.reasoning);
        }
        if (obj.delta) {
          out.answer += obj.delta;
          bubble.push(obj.delta);
        }
        if (obj.usage) out.usage = obj.usage;
        if (obj.notice) out.notice = obj.notice;
        if (obj.finish_reason) out.finishReason = obj.finish_reason;
      }
    }
  } catch (e) {
    out.error = { code: 'NETWORK', message: '流式响应中断了，请重试。', detail: String(e?.message || e) };
    bubble.fail(out.error);
    return out;
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }

  return out;
}

/** 上下文徽标：实际轮数少于要求时写成 1/6，别让人以为选了 6 轮却只带了 1 轮 */
function setContextBadge(bubble, ctx) {
  if (!ctx) return;
  const asked = Number(ctx.limit_rounds) || 0;
  let badge = ctx.enabled ? `上下文 ${ctx.rounds} 轮` : '无记忆';
  if (ctx.enabled && asked && ctx.rounds < asked) badge = `上下文 ${ctx.rounds}/${asked} 轮`;
  if (ctx.enabled && ctx.trimmed) badge += ' · 已裁剪';

  const title = ctx.enabled
    ? `本次实际携带 ${ctx.rounds} 轮 / 要求 ${asked} 轮，历史共 ${ctx.chars} 字`
    : '本次未携带任何历史';
  bubble.setMeta(
    `<span class="msg-ctx rounded bg-slate-100 px-1.5 py-0.5 text-ink-soft" title="${escapeHtml(title)}">${escapeHtml(badge)}</span>`,
    'msg-ctx',
  );
}

/** 用量 / 截断提示（续写时覆盖旧的，不叠加） */
function renderNotes(bubble, out) {
  const parts = [];
  if (out.usage) {
    const u = out.usage;
    if (u.prompt_tokens != null) parts.push(`输入 ${u.prompt_tokens}`);
    if (u.completion_tokens != null) parts.push(`输出 ${u.completion_tokens}`);
    if (u.total_tokens != null) parts.push(`共 ${u.total_tokens} tokens`);
    const rt = u.completion_tokens_details?.reasoning_tokens;
    if (rt) parts.push(`其中思考 ${rt}`);
  }

  let inner = '';
  if (parts.length) inner += `<span class="text-ink-mute">· ${escapeHtml(parts.join(' / '))}</span>`;
  if (out.notice) {
    inner += `<span class="rounded bg-amber-50 px-1.5 py-0.5 text-amber-700">${escapeHtml(out.notice)}</span>`;
  }
  if (inner) {
    bubble.setMeta(
      `<span class="msg-note inline-flex flex-wrap items-center gap-1.5">${inner}</span>`,
      'msg-note',
    );
  }
}

/* ============================ 发送流程 ============================ */

async function send(rawText) {
  if (state.streaming) return;
  const text = (rawText ?? $('input').value).trim();
  if (!text) return;

  if (!state.configured) {
    openSettings();
    toast('请先完成模型服务配置', 'info');
    return;
  }

  $('input').value = '';
  $('input').style.height = 'auto';

  // 先按当前轮数取好上下文，再把自己这句存进历史（否则会重复带上自己）
  const history = buildContextPayload(state.contextRounds);

  state.history.push({ role: 'user', content: text });
  persist();
  renderUserMessage(text);

  const bubble = createAssistantMessage(state.model);
  const controller = new AbortController();
  const session = state.session;
  state.controller = controller;
  setBusy(true);
  setStatus('思考中…');

  try {
    const out = await runChat(
      bubble,
      { message: text, model: state.model, history, context_rounds: state.contextRounds },
      controller.signal,
    );
    if (out.error) return; // 错误已经渲染在气泡里

    const truncated = !out.aborted && out.finishReason === 'length';
    bubble.finish(out.aborted ? '\n\n_(已手动停止)_' : '', { truncated });
    renderNotes(bubble, out);

    // 本机记账：Analytics 要等 5~15 分钟，这里让顶部额度条立刻动起来
    if (out.usage) {
      recordLocalUsage(state.model, out.usage);
      renderUsage();
    }

    if (session !== state.session) return; // 用户已经点了"新对话"，丢弃本次结果

    if (out.answer.trim()) {
      state.history.push({ role: 'assistant', content: out.answer, model: state.model });
      persist();
    }
  } finally {
    state.controller = null;
    setBusy(false);
    setStatus('就绪');
    restoreEmpty();
    loadUsage(); // 刚消耗完，顺手刷一下额度（内部有 60s 节流）
  }
}

/**
 * 被输出上限截断后「接着写」：把已生成的部分当上文，续写并拼回同一个气泡。
 * 不新增一轮对话（历史里那条 assistant 直接替换成拼接后的全文），否则上下文会被
 * "请继续"这种无意义的话占掉。
 */
async function continueGeneration(bubble) {
  if (state.streaming) return;

  if (!state.configured) {
    openSettings();
    toast('请先完成模型服务配置', 'info');
    return;
  }
  if (!state.contextRounds) {
    toast('续写需要模型看到前文，请先把左下角「上下文」调到 2 轮以上', 'info');
    return;
  }

  const prev = bubble.getContent();
  if (!prev.trim()) return;

  // 让上游看到"已经写到这里"：历史末尾就是这段没写完的回答
  const history = buildContextPayload(state.contextRounds);
  if (history.length && history[history.length - 1].role === 'assistant') {
    history[history.length - 1] = { role: 'assistant', content: prev };
  } else {
    history.push({ role: 'assistant', content: prev });
  }

  const controller = new AbortController();
  const session = state.session;
  state.controller = controller;
  bubble.resume();
  setBusy(true);
  setStatus('续写中…');

  try {
    const out = await runChat(
      bubble,
      { message: CONTINUE_PROMPT, model: state.model, history, context_rounds: state.contextRounds },
      controller.signal,
    );
    if (out.error) {
      bubble.finish(); // 收尾：清光标、恢复复制按钮
      return;
    }

    const truncated = !out.aborted && out.finishReason === 'length';
    bubble.finish(out.aborted ? '\n\n_(已手动停止)_' : '', { truncated });
    renderNotes(bubble, out);

    // 本机记账：Analytics 要等 5~15 分钟，这里让顶部额度条立刻动起来
    if (out.usage) {
      recordLocalUsage(state.model, out.usage);
      renderUsage();
    }

    if (session !== state.session) return;

    const full = bubble.getContent();
    const last = state.history[state.history.length - 1];
    if (last && last.role === 'assistant') last.content = full;
    else state.history.push({ role: 'assistant', content: full, model: state.model });
    persist();
  } finally {
    state.controller = null;
    setBusy(false);
    setStatus('就绪');
  }
}

function stopStreaming() {
  state.controller?.abort();
}

/* ============================ 历史持久化 ============================ */

function persist() {
  try {
    const trimmed = state.history.slice(-60);
    localStorage.setItem(LS.history, JSON.stringify(trimmed));
  } catch {}
}

function loadHistory() {
  try {
    const arr = JSON.parse(localStorage.getItem(LS.history) || '[]');
    if (Array.isArray(arr)) state.history = arr.filter((m) => m && typeof m.content === 'string');
  } catch {
    state.history = [];
  }
}

function renderHistory() {
  if (!state.history.length) return restoreEmpty();
  for (const m of state.history) {
    if (m.role === 'user') renderUserMessage(m.content);
    else {
      const b = createAssistantMessage(m.model || state.model);
      b.push(m.content);
      b.finish();
    }
  }
  restoreEmpty();
  scrollToBottom(true);
}

/* ============================ 设置抽屉 ============================ */

let configLoaded = false;

const drawer = () => $('drawer');
const backdrop = () => $('backdrop');

function openSettings() {
  backdrop().classList.remove('hidden');
  requestAnimationFrame(() => {
    backdrop().style.opacity = '1';
    drawer().style.transform = 'translateX(0)';
  });
  if (!configLoaded) loadConfig();
}

function closeSettings() {
  backdrop().style.opacity = '0';
  drawer().style.transform = 'translateX(100%)';
  setTimeout(() => {
    backdrop().classList.add('hidden');
  }, 260);
}

function updateEndpointPreview() {
  const id = $('accountId').value.trim();
  const box = $('endpointPreview');
  if (/^[0-9a-f]{32}$/i.test(id)) {
    box.textContent = `https://api.cloudflare.com/client/v4/accounts/${id}/ai/v1/chat/completions`;
    box.classList.remove('text-ink-soft');
    box.classList.add('text-ink');
  } else {
    box.textContent = id
      ? `https://api.cloudflare.com/client/v4/accounts/${id}/ai/v1/chat/completions`
      : 'https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1/chat/completions';
    box.classList.add('text-ink-soft');
  }
  // 前端本地提示，避免用户白跑一次保存
  const hint = $('accountId');
  const bad = id.length > 0 && !/^[0-9a-f]{32}$/i.test(id);
  hint.classList.toggle('border-rose-300', bad);
  hint.classList.toggle('focus:ring-rose-100', bad);
}

async function loadConfig() {
  try {
    const res = await fetch('/api/config');
    const data = await res.json();
    configLoaded = true;
    applyConfig(data);
  } catch (e) {
    $('cfgText').textContent = '连不上后端接口（本地预览需先 npm run dev）';
    $('cfgDot').className = 'h-2 w-2 shrink-0 rounded-full bg-rose-400';
  }
}

function applyConfig(data) {
  state.configured = Boolean(data?.configured);

  $('accountId').value = data?.account_id || '';
  $('apiToken').value = '';
  $('apiToken').placeholder = data?.token_masked
    ? `${data.token_masked}（留空则不修改）`
    : 'cfut_...';

  if (data?.admin_required) $('advWrap').classList.remove('hidden');
  else $('advWrap').classList.add('hidden');

  $('adminToken').value = sessionStorage.getItem(LS.admin) || '';

  const dot = $('cfgDot');
  const txt = $('cfgText');
  if (state.configured) {
    dot.className = 'h-2 w-2 shrink-0 rounded-full bg-emerald-500';
    txt.innerHTML = `已配置 · Token <span class="font-mono">${escapeHtml(data.token_masked || '')}</span>${data.updated_at ? ` · ${escapeHtml(data.updated_at)}` : ''}`;
    $('banner').classList.add('hidden');
  } else {
    dot.className = 'h-2 w-2 shrink-0 rounded-full bg-amber-400';
    txt.textContent = '未配置：填写下方两项后保存即可开始对话';
    $('banner').classList.remove('hidden');
  }

  updateEndpointPreview();
  $('tokenHint').textContent = data?.configured
    ? '已保存过 Token。如需更换请直接填写新的；留空即保持不变。'
    : '建议创建仅含 "Workers AI: Read"（或 Edit）权限的 Token，泄漏风险最小。';
}

async function saveConfig(e) {
  e.preventDefault();
  const btn = $('btnSave');
  const msg = $('saveMsg');
  msg.classList.add('hidden');

  const account_id = $('accountId').value.trim();
  const api_token = $('apiToken').value.trim();
  const admin = $('adminToken').value.trim();

  if (!/^[0-9a-f]{32}$/i.test(account_id)) {
    showSaveMsg('Account ID 应为 32 位十六进制字符', false);
    $('accountId').focus();
    return;
  }
  if (!state.configured && !api_token) {
    showSaveMsg('请填写 API Token', false);
    $('apiToken').focus();
    return;
  }

  btn.disabled = true;
  btn.textContent = '保存中…';

  try {
    const headers = { 'Content-Type': 'application/json' };
    if (admin) headers['x-admin-token'] = admin;

    const res = await fetch('/api/config', {
      method: 'POST',
      headers,
      body: JSON.stringify({ account_id, api_token }),
    });
    const data = await res.json().catch(() => null);

    if (!res.ok || !data?.ok) {
      showSaveMsg(data?.error?.message || '保存失败，请稍后重试', false);
      if (data?.error?.code === 'ADMIN_REQUIRED') $('advWrap').classList.remove('hidden');
      return;
    }

    sessionStorage.setItem(LS.admin, admin);
    configLoaded = true;
    applyConfig({ ...data, configured: true, updated_at: '刚刚' });
    $('apiToken').value = '';
    usageAt = 0;
    loadUsage(true); // 换了 Token，额度查询权限可能也变了

    if (data.warning) {
      showSaveMsg(data.warning, 'warn');
      toast(data.warning, 'info');
    } else {
      showSaveMsg('配置已保存到 D1，可以开始对话了', true);
      toast('配置已保存', 'ok');
    }
  } catch (err) {
    showSaveMsg('网络异常，保存失败：' + (err?.message || err), false);
  } finally {
    btn.disabled = false;
    btn.textContent = '保存配置';
  }
}

function showSaveMsg(text, ok) {
  const msg = $('saveMsg');
  msg.classList.remove('hidden');
  msg.className = 'mb-2.5 rounded-lg px-3 py-2 text-[12px] ' +
    (ok === 'warn'
      ? 'border border-amber-200 bg-amber-50 text-amber-800'
      : ok
        ? 'border border-emerald-200 bg-emerald-50 text-emerald-800'
        : 'border border-rose-200 bg-rose-50 text-rose-800');
  msg.textContent = text;
}

/* ============================ 初始化 ============================ */

const SUGGESTIONS = [
  { t: '用三句话解释什么是 SSE 流式响应', i: '⚡' },
  { t: '帮我写一个 Cloudflare Worker 的 CORS 中间件', i: '🧩' },
  { t: 'D1 和 KV 该怎么选？给个对比表', i: '🗂️' },
  { t: '把这段需求拆成开发任务清单：做一个待办小程序', i: '📋' },
];

function renderSuggestions() {
  const box = $('suggestions');
  box.innerHTML = SUGGESTIONS.map(
    (s) => `<button class="group flex items-center gap-2.5 rounded-xl border border-slate-200 bg-white px-3.5 py-3 text-left text-[12.5px] text-ink-soft shadow-sm transition hover:border-brand-100 hover:bg-brand-50/40 hover:text-ink" data-q="${escapeHtml(s.t)}">
      <span class="text-[15px]">${s.i}</span><span class="flex-1">${escapeHtml(s.t)}</span>
    </button>`,
  ).join('');
  box.querySelectorAll('[data-q]').forEach((b) =>
    b.addEventListener('click', () => {
      const q = b.getAttribute('data-q');
      if (!state.configured) {
        $('input').value = q;
        openSettings();
        toast('请先完成配置，问题已帮你填好了', 'info');
        return;
      }
      send(q);
    }),
  );
}

function renderModelSelect() {
  const sel = $('modelSelect');
  sel.innerHTML = state.models
    .map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.label)} · ${escapeHtml(m.desc || '')}</option>`)
    .join('');
  sel.value = state.model;
  sel.addEventListener('change', () => {
    state.model = sel.value;
    localStorage.setItem(LS.model, state.model);
    toast(`已切换到 ${modelInfo(state.model).label}`, 'info');
  });
}

async function bootstrap() {
  renderSuggestions();
  loadHistory();

  // 上下文轮数偏好
  const savedCtx = localStorage.getItem(LS.context);
  const ctxNum = Number(savedCtx);
  state.contextRounds = savedCtx === null || !CTX_OPTIONS.some((o) => o.v === ctxNum) ? 4 : ctxNum;
  updateContextUI();

  // 模型列表
  try {
    const res = await fetch('/api/models');
    const data = await res.json();
    state.models = Array.isArray(data?.models) ? data.models : [];
    state.neuronLimit = Number(data?.neuron_daily_limit) || 10000;
    const saved = localStorage.getItem(LS.model);
    const fallback = data?.default || state.models[0]?.id || '@cf/meta/llama-3.1-8b-instruct';
    state.model = state.models.some((m) => m.id === saved) ? saved : fallback;
    renderModelSelect();
  } catch {
    state.models = [];
    state.model = '@cf/meta/llama-3.1-8b-instruct';
    $('modelSelect').innerHTML = `<option>${state.model}</option>`;
  }

  // 配置状态
  await loadConfig();
  renderHistory();
  loadUsage(); // 不阻塞首屏

  // 事件
  $('btnSettings').addEventListener('click', openSettings);
  $('bannerBtn').addEventListener('click', openSettings);
  $('btnCloseDrawer').addEventListener('click', closeSettings);
  backdrop().addEventListener('click', closeSettings);
  $('configForm').addEventListener('submit', saveConfig);
  $('accountId').addEventListener('input', updateEndpointPreview);

  // 上下文下拉
  $('ctxBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    $('ctxMenu').classList.toggle('hidden');
  });
  $('ctxMenu').addEventListener('click', (e) => e.stopPropagation());
  document.addEventListener('click', () => {
    $('ctxMenu').classList.add('hidden');
    closeQuotaPanel();
  });

  // 今日额度（聊天最顶部那条）
  $('quotaBtn').addEventListener('click', (e) => {
    e.stopPropagation(); // 别让 document 的"点外面关闭"立刻把它又关上
    if ($('quotaPanel').classList.contains('hidden')) openQuotaPanel();
    else closeQuotaPanel();
  });
  $('quotaPanel').addEventListener('click', (e) => {
    e.stopPropagation();
    if (e.target.closest('[data-refresh-usage]')) loadUsage(true);
    if (e.target.closest('[data-open-settings]')) openSettings();
  });

  $('btnEye').addEventListener('click', () => {
    const inp = $('apiToken');
    inp.type = inp.type === 'password' ? 'text' : 'password';
  });

  $('btnClear').addEventListener('click', () => {
    if (state.streaming) stopStreaming();
    state.session += 1;
    state.history = [];
    persist();
    $('chatList').innerHTML = '';
    restoreEmpty();
    setStatus('就绪');
    toast('已开启新对话', 'ok');
  });

  $('composer').addEventListener('submit', (e) => {
    e.preventDefault();
    if (state.streaming) return stopStreaming();
    send();
  });

  const input = $('input');
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (state.streaming) return;
      send();
    }
  });
  input.addEventListener('input', () => {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, window.innerHeight * 0.4) + 'px';
  });

  // 抽屉 / 上下文菜单 Esc 关闭
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeSettings();
      $('ctxMenu').classList.add('hidden');
    }
  });

  input.focus();
}

document.addEventListener('DOMContentLoaded', bootstrap);
