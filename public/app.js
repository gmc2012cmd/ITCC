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
  health: {}, // { [modelId]: { ok, via, status, error } } 上次可用性探测结果
  user: null, // 已登录账号：/api/auth/me 返回的对象；null = 游客
  authInfo: null, // { has_owner, registration_open, guest_credentials }
};

const ICON_USER = `<svg class="h-[15px] w-[15px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="3.6"/><path d="M4.5 20.2a7.5 7.5 0 0 1 15 0"/></svg>`;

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

  // 注意：必须在代码块替换之后切分，占位符才能被正文循环识别
  const lines = s.split(/\r?\n/);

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

  for (let li = 0; li < lines.length; li++) {
    const raw = lines[li];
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

    // 表格：| a | b | 紧跟一行 | --- | --- |
    if (line.includes('|') && li + 1 < lines.length) {
      const sep = lines[li + 1].trim();
      if (/^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$/.test(sep)) {
        closeList();
        const cells = (row) =>
          row
            .replace(/^\s*\|/, '')
            .replace(/\|\s*$/, '')
            .split('|')
            .map((c) => c.trim());
        const head = cells(line);
        li += 1; // 跳过分隔行
        const body = [];
        while (li + 1 < lines.length && lines[li + 1].trim().includes('|')) {
          li += 1;
          body.push(cells(lines[li].trim()));
        }
        const th = head.map((c) => `<th>${inlineMd(c)}</th>`).join('');
        const trs = body
          .map(
            (r) =>
              `<tr>${head.map((_, ci) => `<td>${inlineMd(r[ci] || '')}</td>`).join('')}</tr>`,
          )
          .join('');
        out.push(`<table><thead><tr>${th}</tr></thead><tbody>${trs}</tbody></table>`);
        continue;
      }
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
    error: 'bg-rose-50 text-rose-800 ring-1 ring-rose-200/70',
    ok: 'bg-emerald-50 text-emerald-800 ring-1 ring-emerald-200/70',
    info: 'bg-surface text-ink shadow-composer',
  };
  const el = document.createElement('div');
  el.className = `pointer-events-auto max-w-md rounded-xl px-4 py-2.5 text-[12.5px] shadow-pop transition-all duration-300 ${tones[tone] || tones.info}`;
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

let lastScrollAt = 0;
function scrollToBottom(force = false) {
  const now = performance.now();
  // 读 offsetHeight / scrollHeight 会强制回流。流式输出时每次重绘都跟着滚一次，
  // 长回答会把主线程压满（表现就是打字一顿一顿）。自动跟随限到 8 次/秒足够。
  if (!force && now - lastScrollAt < 120) return;
  lastScrollAt = now;
  const nearBottom = window.innerHeight + window.scrollY >= document.body.offsetHeight - 220;
  if (force || nearBottom) {
    window.scrollTo({ top: document.body.scrollHeight, behavior: force ? 'smooth' : 'auto' });
  }
}

function setStatus(text) {
  $('statusText').textContent = text;
}

/** 忙碌态看门狗：任何情况下页面都不该永久卡在「生成中」 */
let streamWatchdog = null;

function setBusy(busy) {
  state.streaming = busy;
  const btn = $('btnSend');
  if (btn) btn.innerHTML = busy ? ICON_STOP : ICON_SEND;
  $('dot')?.classList.toggle('hidden', !busy);

  if (streamWatchdog) {
    clearTimeout(streamWatchdog);
    streamWatchdog = null;
  }

  if (busy) {
    // 兜底收口：上游彻底没反应、或者页面在后台被挂起，5 分钟强制结束这一轮。
    // 没有这个兜底，state.streaming 会一直是 true，按回车永远发不出去。
    streamWatchdog = setTimeout(() => {
      streamWatchdog = null;
      if (!state.streaming) return;
      try {
        state.controller?.abort();
      } catch {}
      state.streaming = false;
      setBusy(false);
      setStatus('就绪');
      toast('这一轮超时了，已强制结束，可以重新发送', 'warn');
    }, 5 * 60 * 1000);
  }
}

/* ============================ 消息渲染 ============================ */

function modelInfo(id) {
  return state.models.find((m) => m.id === id) || { label: shortModel(id), desc: '', badge: '' };
}

function clearEmpty() {
  $('emptyState').classList.add('hidden');
}

function restoreEmpty() {
  const has = state.history.length > 0;
  // 在辩论 / PK / 创作台 / Agent 里不该冒出空状态
  const inStage =
    mediaState.active ||
    agentState.active ||
    debateState.active ||
    !$('pkStage').classList.contains('hidden') ||
    !$('debateStage').classList.contains('hidden') ||
    !$('agentStage').classList.contains('hidden');
  $('emptyState').classList.toggle('hidden', has || inStage);
}

function renderUserMessage(text) {
  clearEmpty();
  const wrap = document.createElement('div');
  wrap.className = 'mb-6 flex justify-end';
  wrap.innerHTML = `<div class="max-w-[85%] whitespace-pre-wrap break-words rounded-3xl rounded-br-lg bg-surface-mute px-4 py-2.5 text-[15.5px] leading-[1.65] text-ink">${escapeHtml(text)}</div>`;
  $('chatList').appendChild(wrap);
  scrollToBottom(true);
  return wrap;
}

/**
 * 助手消息：返回一个带打字机缓冲的控制对象。
 * ChatGPT 式排版：无气泡、无头像，正文直接铺开。
 */
function createAssistantMessage(model) {
  clearEmpty();
  const wrap = document.createElement('div');
  wrap.className = 'mb-7';
  wrap.innerHTML = `
    <div class="min-w-0 flex-1">
      <div class="md text-ink"></div>
      <div class="meta mt-2 flex flex-wrap items-center gap-2 text-[11px] text-ink-mute"></div>
    </div>`;
  const body = wrap.querySelector('.md');
  const meta = wrap.querySelector('.meta');
  const col = wrap.querySelector('.flex-1');
  const mi = modelInfo(model);
  meta.innerHTML = `<span class="rounded-md bg-surface-soft px-1.5 py-0.5 font-medium text-ink-mute">${escapeHtml(mi.label)}</span>`;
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
    details.className = 'mb-3 rounded-xl bg-surface-soft px-3.5 py-2.5';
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
    if (!queue.length) {
      // 缓冲吐完就把表停掉。以前这里直接 return，定时器永远活着空转，
      // 聊得越久攒的空转越多，主线程被拖住，打字就开始卡。
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      return;
    }
    // 自适应速率：积压越多吐得越快，保持顺滑又不拖慢
    const step = Math.max(1, Math.ceil(queue.length / 8));
    content += queue.slice(0, step);
    queue = queue.slice(step);
    const now = performance.now();
    // 全量重排一遍 markdown 很贵（正文越长越贵），64ms 一次肉眼已经够顺。
    // 原来按 24ms 刷，长回答打到几万字时主线程基本被占满，输入框就没反应了。
    if (now - lastPaint > 64) {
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
        'msg-act rounded-md px-1.5 py-0.5 text-[11px] text-ink-mute transition hover:bg-surface-mute hover:text-ink';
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
          'msg-act rounded-md bg-surface-mute px-2 py-0.5 text-[11px] font-medium text-ink transition hover:bg-line';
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
        `<div class="mt-3 rounded-2xl bg-rose-50 p-3.5 ring-1 ring-rose-100">
          <div class="flex items-start gap-2.5">
            <svg class="mt-0.5 h-4 w-4 shrink-0 text-rose-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v4M12 16h.01"/></svg>
            <div class="min-w-0 flex-1">
              <div class="text-[12.5px] font-medium leading-relaxed text-rose-900">${escapeHtml(msg)}</div>
              <div class="mt-1 text-[11px] text-rose-600/80">错误码：${escapeHtml(code)}</div>
              ${e.detail ? `<details open class="mt-1.5"><summary class="cursor-pointer select-none text-[11px] text-rose-700/90">上游原始返回</summary><div class="mt-1 break-all rounded-lg bg-white/70 p-2 font-mono text-[10.5px] leading-relaxed text-rose-900/80">${escapeHtml(String(e.detail).slice(0, 600))}</div></details>` : ''}
              ${code === 'UPSTREAM_ERROR' ? `<div class="mt-1.5 text-[11px] text-rose-700/80">该模型可能不支持当前端点，点顶部模型名换一个；或到设置页点「测试可用性」一次看清哪些能用。</div>` : ''}
              ${needSetup ? `<button class="mt-2 rounded-lg bg-rose-600 px-2.5 py-1 text-[11.5px] font-medium text-white transition hover:bg-rose-700" data-open-settings>去设置</button>` : ''}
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
      class="flex w-full items-start gap-2 rounded-xl px-2.5 py-2 text-left transition hover:bg-surface-mute">
      <span class="mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full border ${active ? 'border-ink bg-ink' : 'border-line'}">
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
  $('ctxBtn').style.color = on ? '#0d0d0d' : '';
  $('ctxBtn').style.background = on ? '#f0f0f0' : '';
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

/**
 * 纯云端视图：只反映 /api/usage 返回的账号级真实数据，不做任何本机估算或补正。
 * 查不到就如实返回 ok:false，由界面展示原因，绝不编一个百分比。
 */
function usageView() {
  const u = state.usage;
  const limit = Number(u?.limit || state.neuronLimit || 10000) || 10000;
  const r1 = (x) => Math.round(x * 10) / 10;

  if (!u || u.ok !== true) {
    return {
      ok: false,
      limit,
      error: u?.error || { code: 'NO_DATA', message: '还没有云端用量数据，点开可手动刷新。' },
      diag: u?.diag || null,
    };
  }

  const used = r1(Number(u.used) || 0);
  const pctUsed = limit > 0 ? Math.min(999, (used / limit) * 100) : 0;
  const percentLeft = Math.max(0, r1(100 - pctUsed));

  return {
    ok: true,
    source: 'server',
    estimated: false,
    used,
    limit,
    remaining: Math.max(0, r1(limit - used)),
    percent_used: r1(pctUsed),
    percent_left: percentLeft,
    calls: u.calls,
    day: u.day,
    reset_hint: u.reset_hint,
    delay_hint: u.delay_hint,
    models: (u.models || []).map((m) => ({ model: m.model, neurons: m.neurons, calls: m.calls })),
    fetched_at: u.fetched_at,
    over_quota: u.over_quota,
    error: null,
  };
}

function quotaColor(left, ok) {
  if (!ok) return '#cbd5e1';
  return left > 50 ? '#10b981' : left > 20 ? '#f59e0b' : '#ef4444';
}

function renderUsage() {
  const v = usageView();

  // 未配置时额度胶囊没意义，藏起来（和"未配置"提示条职责分开）
  $('quotaBtn').classList.toggle('hidden', !state.configured);

  const left = v.ok ? Math.max(0, Math.min(100, v.percent_left)) : 0;
  const color = quotaColor(left, v.ok);

  const ring = $('quotaRing');
  ring.setAttribute('stroke-dashoffset', String(RING_C * (1 - left / 100)));
  ring.setAttribute('stroke', color);

  const shown = !v.ok ? null : left >= 100 ? 100 : Math.min(99, Math.round(left));
  $('quotaText').textContent = !v.ok ? '额度 --' : left <= 0 ? '已用尽' : `剩余 ${shown}%`;
  $('quotaBtn').title = v.ok
    ? `今日已用 ${fmtNum(v.used)} / ${fmtNum(v.limit)} Neurons · 剩余 ${left}%（云端数据）`
    : v.error?.message || '额度未知，点开看原因';

  if (!$('quotaPanel').classList.contains('hidden')) renderQuotaPanel(v);
}

function openQuotaPanel() {
  $('quotaPanel').classList.remove('hidden');
  $('quotaBtn').setAttribute('aria-expanded', 'true');
  // 模板里这个箭头可能不存在，别让一行 null 把整个面板卡死
  $('quotaChev')?.classList.add('rotate-180');
  renderQuotaPanel();
  loadUsage(true); // 展开时拉一次最新云端数据
}

function closeQuotaPanel() {
  const panel = $('quotaPanel');
  if (!panel || panel.classList.contains('hidden')) return;
  panel.classList.add('hidden');
  $('quotaBtn').setAttribute('aria-expanded', 'false');
  $('quotaChev')?.classList.remove('rotate-180');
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
    const diag = v.diag;

    // 诊断：Token 能看到的账号里，是否包含用户填的那个 Account ID
    let diagBlock = '';
    if (diag && Array.isArray(diag.visible_accounts)) {
      const visible = diag.visible_accounts;
      const requested = diag.requested_account;
      const matches = visible.some((a) => a.id === requested);
      const listErr = diag.accounts_list_error;

      if (matches) {
        // Token 能看到这个账号，但仍 not authorized → 确实是缺 Analytics 权限
        diagBlock = `
          <div class="mt-2 rounded-lg bg-amber-50 ring-1 ring-amber-200/70 px-2.5 py-2 leading-relaxed text-amber-800">
            Token 确实属于这个账号（Account ID 无误），但仍被拒绝 —— 说明是 <span class="font-semibold">缺少 Analytics 读取权限</span>。
            去重新生成 Token，在「账户」权限里勾上 <span class="font-mono">Account Analytics: Read</span>。
          </div>`;
      } else if (!visible.length) {
        // 列表为空：可能是账号不匹配，也可能是缺 Account Read 权限导致列表查不到
        if (listErr && /not authorized|permission|authz|denied/i.test(listErr)) {
          // 列表接口也回"没权限"→ 明确是 Token 权限不足，不是账号填错
          diagBlock = `
            <div class="mt-2 rounded-lg bg-amber-50 ring-1 ring-amber-200/70 px-2.5 py-2 leading-relaxed text-amber-800">
              连账号列表接口都被拒（缺 <span class="font-mono">Account Read</span> 权限），所以无法比对账号归属。
              但能正常对话说明 Token 对 AI 是有效的。<span class="font-semibold">请在 Token 权限里补勾「账户」的 <span class="font-mono">Account Analytics: Read</span>（以及 <span class="font-mono">Account Read</span>）后重试。</span>
            </div>`;
        } else {
          // 列表接口没报错却返回空 → 这个 Token 下确实没有任何账号，多半账号不匹配/Token 建错账号
          diagBlock = `
            <div class="mt-2 rounded-lg bg-rose-50 ring-1 ring-rose-200/70 px-2.5 py-2 leading-relaxed text-rose-800">
              这个 Token 看不到任何账号，但你填的 Account ID 是 <span class="font-mono">${escapeHtml(String(requested))}</span>。
              <span class="font-semibold">请确认 Account ID 是否填错，或这个 Token 是否建在了另一个 Cloudflare 账号下。</span>
            </div>`;
        }
      } else {
        // 能看到其他账号，但都不含所填 ID → 明确是账号不匹配
        const names = visible.map((a) => `${a.name} (…${String(a.id).slice(-6)})`).join('、');
        diagBlock = `
          <div class="mt-2 rounded-lg bg-rose-50 ring-1 ring-rose-200/70 px-2.5 py-2 leading-relaxed text-rose-800">
            这个 Token 能看到账号：${escapeHtml(names)}。<br>但你填的 Account ID 是 <span class="font-mono">${escapeHtml(String(requested))}</span>，两者对不上。
            <span class="font-semibold">请把 Account ID 改成上面列出的某个，或换成对应账号的 Token。</span>
          </div>`;
      }
    }

    panel.innerHTML = `
      <div class="rounded-2xl bg-surface p-3.5 text-[11.5px]">
        ${head('<span class="text-[10.5px] text-ink-mute">云端</span>')}
        <div class="mt-2 rounded-lg bg-amber-50 ring-1 ring-amber-200/70 px-2.5 py-2 leading-relaxed text-amber-800">${escapeHtml(e.message || '查不到用量')}</div>
        ${diagBlock}
        <p class="mt-2 text-[10.5px] leading-relaxed text-ink-mute">
          额度来自 Cloudflare GraphQL Analytics 的账号级真实用量。查不到通常是 Token 少了
          <span class="font-mono">Account Analytics: Read</span> 权限，或 Account ID 填错。
        </p>
        ${e.detail ? `<details class="mt-1.5"><summary class="cursor-pointer select-none text-[10.5px] text-ink-mute">查看详情</summary><div class="mt-1 break-all rounded-lg bg-surface-soft p-2 font-mono text-[10px] leading-relaxed text-ink-mute">${escapeHtml(String(e.detail).slice(0, 300))}</div></details>` : ''}
        <div class="mt-2.5 flex items-center justify-between border-t border-line pt-2">
          <button data-open-settings class="rounded-md px-1.5 py-0.5 text-[11px] text-ink transition hover:bg-surface-mute">去设置</button>
          <button data-refresh-usage class="rounded-md px-1.5 py-0.5 text-[11px] text-ink transition hover:bg-surface-mute">刷新</button>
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

  panel.innerHTML = `
    <div class="rounded-2xl bg-surface p-3.5 text-[11.5px]">
      ${head(`<span class="text-[10.5px] text-ink-mute">${escapeHtml(v.day || '')} · UTC</span>`)}
      <div class="mt-2 flex items-baseline gap-1">
        <span class="text-[19px] font-semibold leading-none tabular-nums" style="color:${color}">${left}%</span>
        <span class="text-ink-mute">剩余</span>
        <span class="ml-auto tabular-nums text-ink-soft">${fmtNum(v.used)} / ${fmtNum(v.limit)}</span>
      </div>
      <div class="mt-2 h-1.5 overflow-hidden rounded-full bg-line">
        <div class="h-full rounded-full transition-all" style="width:${v.percent_used > 0 && v.percent_used < 2 ? 2 : Math.min(100, v.percent_used)}%;background:${color}"></div>
      </div>
      <div class="mt-2.5 space-y-1 text-[10.5px] leading-relaxed text-ink-mute">
        <div>${fmtNum(v.calls)} 次调用 · ${escapeHtml(v.reset_hint)}</div>
        <div>${escapeHtml(v.delay_hint)}</div>
      </div>
      ${models ? `<div class="mt-2 border-t border-line pt-2 text-[10.5px] text-ink-mute"><div class="mb-1 font-medium text-ink-soft">消耗最多的模型</div><div class="space-y-1">${models}</div></div>` : ''}
      <p class="mt-2 border-t border-line pt-2 text-[10px] leading-relaxed text-ink-mute">以上为账号级真实用量，非估算。Paid 计划超额会继续计费，百分比停在 0。</p>
      <div class="mt-2 flex items-center justify-between">
        <button data-refresh-usage class="rounded-md px-1.5 py-0.5 text-[11px] text-ink transition hover:bg-surface-mute">刷新</button>
        <span class="text-[10px] text-ink-mute">${escapeHtml(v.fetched_at ? '更新于 ' + new Date(v.fetched_at).toLocaleTimeString('zh-CN') : '')}</span>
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

  // 上游可能「连着但不再发数据」（模型卡死、Worker 被掐、网关假活）。
  // 不设超时的话这个 await 永远不返回，外面的 finally 就复位不了忙碌态：
  // 之后按回车一直被 state.streaming 拦掉 —— 表现就是「打了字发不出去」。
  const IDLE_MS = 90000;
  let idleTimer = null;
  const readChunk = () =>
    new Promise((resolve, reject) => {
      idleTimer = setTimeout(() => {
        const err = new Error(`上游 ${IDLE_MS / 1000} 秒没有返回数据`);
        err.name = 'IdleTimeout';
        reject(err);
      }, IDLE_MS);
      reader.read().then(
        (v) => {
          clearTimeout(idleTimer);
          resolve(v);
        },
        (e) => {
          clearTimeout(idleTimer);
          reject(e);
        },
      );
    });

  try {
    while (true) {
      let chunk;
      try {
        chunk = await readChunk();
      } catch (e) {
        if (e?.name === 'AbortError') {
          out.aborted = true;
          break;
        }
        if (e?.name === 'IdleTimeout') {
          try {
            reader.cancel();
          } catch {}
          out.error = {
            code: 'IDLE_TIMEOUT',
            message: `上游超过 ${IDLE_MS / 1000} 秒没返回数据，已自动断开。可以重试，或换个模型。`,
          };
          bubble.fail(out.error);
          return out;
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
    if (idleTimer) clearTimeout(idleTimer);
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
    `<span class="msg-ctx rounded-md bg-surface-soft px-1.5 py-0.5 text-ink-mute" title="${escapeHtml(title)}">${escapeHtml(badge)}</span>`,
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
    inner += `<span class="rounded-md bg-amber-50 px-1.5 py-0.5 text-amber-700">${escapeHtml(out.notice)}</span>`;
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
  // 自愈：上一轮没收口（上游卡死、页面被挂起回来）时不能让人永远发不出去
  if (state.streaming) {
    if (state.controller) return;
    state.streaming = false;
    setBusy(false);
  }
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

  state.history.push({ role: 'user', content: text, ts: Date.now() });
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

    // 聊完顺手刷新云端额度（内部有 60s 节流，不会连点刷爆）
    if (out.usage) loadUsage();

    if (session !== state.session) return; // 用户已经点了"新对话"，丢弃本次结果

    if (out.answer.trim()) {
      state.history.push({ role: 'assistant', content: out.answer, model: state.model, ts: Date.now() });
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

    // 聊完顺手刷新云端额度（内部有 60s 节流，不会连点刷爆）
    if (out.usage) loadUsage();

    if (session !== state.session) return;

    const full = bubble.getContent();
    const last = state.history[state.history.length - 1];
    if (last && last.role === 'assistant') last.content = full;
    else state.history.push({ role: 'assistant', content: full, model: state.model, ts: Date.now() });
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

/**
 * 每个账号一份本地历史：登录后自动切到 cfchat.history.<网站ID>，
 * 游客仍用原来的 cfchat.history，老数据不会丢。
 */
function historyKey() {
  return state.user?.site_id ? `${LS.history}.${state.user.site_id}` : LS.history;
}

function persist() {
  try {
    const trimmed = state.history.slice(-60);
    localStorage.setItem(historyKey(), JSON.stringify(trimmed));
  } catch {}
}

function loadHistory() {
  state.history = [];
  try {
    const arr = JSON.parse(localStorage.getItem(historyKey()) || '[]');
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

/* ============================ 账号 · 登录 / 凭据 / 云备份 ============================ */

let authTab = 'login';

function fmtTime(s) {
  if (!s) return '';
  // D1 的 datetime('now') 是 UTC 'YYYY-MM-DD HH:MM:SS'
  const d = new Date(String(s).replace(' ', 'T') + (/[Z+]/.test(String(s)) ? '' : 'Z'));
  if (Number.isNaN(d.getTime())) return String(s);
  return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function setLine(el, text, kind = 'info') {
  if (!el) return;
  // 用内联色值，避免把 text-[11.5px] 这类布局类一起洗掉
  const tones = {
    info: ['#f9f9f9', '#5d5d5d', 'transparent'],
    ok: ['#ecfdf5', '#065f46', '#a7f3d0'],
    warn: ['#fffbeb', '#92400e', '#fde68a'],
    error: ['#fff1f2', '#9f1239', '#fecdd3'],
  };
  const [bg, fg, ring] = tones[kind] || tones.info;
  el.classList.remove('hidden');
  el.style.background = bg;
  el.style.color = fg;
  el.style.boxShadow = ring === 'transparent' ? 'none' : `inset 0 0 0 1px ${ring}`;
  el.textContent = text;
}

function openAccount() {
  $('accountModal').classList.remove('hidden');
  $('accountModal').classList.add('flex');
  renderAuthUI();
  if (state.user) {
    loadCloudList();
    loadAgentKeys();
  } else
    setTimeout(() => {
      // 弹窗可能已经被关掉了，别把焦点抢到隐藏元素上（那会让聊天框打不了字）
      if (!$('accountModal').classList.contains('hidden')) $('authSiteId')?.focus();
    }, 60);
}

function closeAccount() {
  $('accountModal').classList.add('hidden');
  $('accountModal').classList.remove('flex');
}

function setAuthTab(tab) {
  authTab = tab === 'register' ? 'register' : 'login';
  document.querySelectorAll('[data-auth-tab]').forEach((b) => {
    const on = b.getAttribute('data-auth-tab') === authTab;
    b.className = `flex-1 rounded-lg py-1.5 text-[12.5px] font-medium transition ${
      on ? 'bg-surface text-ink shadow-composer' : 'text-ink-mute hover:text-ink-soft'
    }`;
  });
  $('authConfirmWrap').classList.toggle('hidden', authTab !== 'register');
  $('btnAuthSubmit').textContent = authTab === 'register' ? '注册并登录' : '登录';
  $('authPassword').setAttribute('autocomplete', authTab === 'register' ? 'new-password' : 'current-password');
  $('authMsg').classList.add('hidden');
  $('authFoot').textContent =
    authTab === 'register'
      ? '第一个注册的账号会成为站点所有者；之后注册的都是成员。'
      : '不登录也能聊，只是记录只存在本机浏览器；登录后凭据跟着账号走，换设备也在。';
}

/** 同步所有跟登录态相关的界面 */
function renderAuthUI() {
  const u = state.user;
  const pill = $('acctPill');
  if (u) {
    pill.textContent = (u.site_id || 'U').slice(0, 1).toUpperCase();
    pill.className = 'grid h-[26px] w-[26px] place-items-center rounded-full bg-ink text-[11.5px] font-semibold text-white transition';
    $('btnAccount').title = `已登录：${u.site_id}`;
    $('drawerAcctDot').className = 'h-2 w-2 shrink-0 rounded-full bg-emerald-500';
    $('drawerAcctText').textContent = `已登录 · ${u.site_id}`;
    $('drawerAcctBtn').textContent = '账号';
  } else {
    pill.innerHTML = ICON_USER;
    pill.className = 'grid h-[26px] w-[26px] place-items-center rounded-full bg-surface-mute text-[11.5px] font-semibold text-ink-soft transition';
    $('btnAccount').title = '登录 / 注册';
    $('drawerAcctDot').className = 'h-2 w-2 shrink-0 rounded-full bg-line';
    $('drawerAcctText').textContent = '未登录 · 记录只存本机';
    $('drawerAcctBtn').textContent = '登录';
  }

  $('authGuest').classList.toggle('hidden', Boolean(u));
  $('authUser').classList.toggle('hidden', !u);

  if (u) {
    $('acctAvatar').textContent = (u.site_id || 'U').slice(0, 1).toUpperCase();
    $('acctName').textContent = u.site_id;
    const bits = [];
    if (u.created_at) bits.push(`注册于 ${fmtTime(u.created_at)}`);
    if (u.last_login_at) bits.push(`上次登录 ${fmtTime(u.last_login_at)}`);
    $('acctMeta').textContent = bits.join(' · ') || '—';
    $('acctRole').textContent = u.role === 'owner' ? '所有者' : '成员';
    $('acctAccountId').value = u.account_id || '';
    $('acctApiToken').value = '';
    $('acctApiToken').placeholder = u.token_masked ? `${u.token_masked}（留空不改）` : 'cfut_...';
    $('acctCredState').textContent = u.has_credentials ? '已保存' : '未保存';
    $('acctCredState').className = u.has_credentials ? 'text-[11px] text-emerald-600' : 'text-[11px] text-amber-600';
  }

  updateBanner();
}

/** 未配置提示条：区分「没登录」和「登录了但自己没填凭据」 */
function updateBanner() {
  if (state.configured) {
    $('banner').classList.add('hidden');
    return;
  }
  $('banner').classList.remove('hidden');
  const t = $('bannerText');
  if (!t) return;
  t.textContent = state.user
    ? `账号 ${state.user.site_id} 还没填自己的 Cloudflare 凭据，填完就能聊。`
    : '还没配置模型服务，填写 Account ID 与 API Token 后即可对话。';
}

async function loadAuthMe() {
  try {
    const res = await fetch('/api/auth/me', { credentials: 'same-origin' });
    const data = await res.json();
    state.authInfo = data;
    state.user = data?.user || null;
  } catch {
    state.authInfo = null;
    state.user = null;
  }
  renderAuthUI();
}

/** 登录/登出后：切历史、重读配置与额度 */
async function afterAuthChange() {
  if (state.streaming) stopStreaming();
  state.session += 1;
  $('chatList').innerHTML = '';
  loadHistory();
  renderHistory();
  configLoaded = false;
  await loadConfig();
  usageAt = 0;
  loadUsage(true);
  renderModelSelect();
  renderAuthUI();
  // 登录/退出后云备份列表要跟着刷新（openAccount 里那次可能还是游客状态）
  if (state.user) {
    loadCloudList();
    loadAgentKeys();
  } else {
    if ($('cloudList')) $('cloudList').innerHTML = '';
    if ($('agentKeyList')) $('agentKeyList').innerHTML = '';
  }
}

async function submitAuth(e) {
  e.preventDefault();
  const siteId = $('authSiteId').value.trim();
  const pw = $('authPassword').value;
  const btn = $('btnAuthSubmit');
  const isReg = authTab === 'register';

  if (!siteId) return setLine($('authMsg'), '请填写网站 ID。', 'error');
  if (pw.length < 8) return setLine($('authMsg'), '密码至少 8 位。', 'error');
  if (isReg && pw !== $('authPassword2').value) return setLine($('authMsg'), '两次输入的密码不一致。', 'error');

  btn.disabled = true;
  btn.textContent = isReg ? '注册中…' : '登录中…';
  try {
    const res = await fetch(`/api/auth/${isReg ? 'register' : 'login'}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ site_id: siteId, password: pw }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      setLine($('authMsg'), data?.error?.message || '操作失败，请稍后重试。', 'error');
      return;
    }
    state.user = data.user;
    $('authPassword').value = '';
    $('authPassword2').value = '';
    $('authMsg').classList.add('hidden');
    await afterAuthChange();
    toast(isReg ? `已注册并登录：${data.user.site_id}` : `欢迎回来，${data.user.site_id}`, 'ok');
    if (isReg && data.is_first) toast('你是第一个账号，已自动成为站点所有者', 'info');
  } catch (err) {
    setLine($('authMsg'), '网络异常：' + (err?.message || err), 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = isReg ? '注册并登录' : '登录';
  }
}

async function doLogout() {
  try {
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
  } catch {}
  state.user = null;
  state.authInfo = null;
  closeAccount();
  await afterAuthChange();
  toast('已退出登录，回到游客模式', 'ok');
}

async function saveAcctCred() {
  const accountId = $('acctAccountId').value.trim();
  const token = $('acctApiToken').value.trim();
  const btn = $('btnAcctSaveCred');
  if (!/^[0-9a-f]{32}$/i.test(accountId)) {
    return setLine($('acctCredMsg'), 'Account ID 应为 32 位十六进制字符。', 'error');
  }
  if (!state.user?.has_credentials && !token) {
    return setLine($('acctCredMsg'), '第一次保存需要填 API Token。', 'error');
  }
  btn.disabled = true;
  btn.textContent = '保存中…';
  try {
    const res = await fetch('/api/config', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account_id: accountId, api_token: token, scope: 'user' }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      setLine($('acctCredMsg'), data?.error?.message || '保存失败，请稍后重试。', 'error');
      return;
    }
    state.user = {
      ...state.user,
      account_id: data.account_id,
      token_masked: data.token_masked,
      has_credentials: true,
    };
    $('acctApiToken').value = '';
    $('acctApiToken').placeholder = `${data.token_masked}（留空不改）`;
    $('acctCredState').textContent = '已保存';
    $('acctCredState').className = 'text-[11px] text-emerald-600';
    configLoaded = false;
    await loadConfig();
    usageAt = 0;
    loadUsage(true);
    setLine($('acctCredMsg'), data.warning || '已保存到你的账号，之后用这份凭据调用模型。', data.warning ? 'warn' : 'ok');
  } catch (err) {
    setLine($('acctCredMsg'), '网络异常：' + (err?.message || err), 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '保存到我的账号';
  }
}

async function changePw() {
  const oldPw = $('pwOld').value;
  const newPw = $('pwNew').value;
  const msg = $('pwMsg');
  if (newPw.length < 8) return setLine(msg, '新密码至少 8 位。', 'error');
  try {
    const res = await fetch('/api/auth/password', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ old_password: oldPw, new_password: newPw }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) return setLine(msg, data?.error?.message || '修改失败。', 'error');
    $('pwOld').value = '';
    $('pwNew').value = '';
    setLine(msg, '密码已更新，其它设备上的登录已失效。', 'ok');
    toast('密码已更新', 'ok');
  } catch (err) {
    setLine(msg, '网络异常：' + (err?.message || err), 'error');
  }
}

/* ---------- 聊天记录：导出 / 导入 ---------- */

// 这份结构就是以后接 Agent 的输入格式：messages + meta，不带任何 UI 状态
const EXPORT_SCHEMA = 1;

function buildTranscript() {
  return {
    app: 'cfchat',
    schema: EXPORT_SCHEMA,
    kind: 'chat-transcript',
    exported_at: new Date().toISOString(),
    user: state.user?.site_id || null,
    model: state.model,
    context_rounds: state.contextRounds,
    count: state.history.length,
    messages: state.history.map((m) => ({
      role: m.role,
      content: m.content,
      ...(m.model ? { model: m.model } : {}),
      ...(m.ts ? { ts: m.ts } : {}),
    })),
    // 给未来的 Agent 留位置：绑定工具、系统提示、运行参数
    agent: { status: 'unbound', tools: [], system: '', temperature: 0.7 },
  };
}

function stampName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

function exportChat() {
  if (!state.history.length) {
    toast('还没有聊天记录可以导出', 'info');
    return;
  }
  const blob = new Blob([JSON.stringify(buildTranscript(), null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `chat-${stampName()}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  toast(`已导出 ${state.history.length} 条消息`, 'ok');
}

/** 兼容多种来源：本站导出、纯数组、ChatGPT 风格 {messages:[...]}、旧字段 history */
function normalizeImport(raw) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return { error: '不是合法的 JSON 文件。' };
  }
  const list = Array.isArray(data)
    ? data
    : Array.isArray(data?.messages)
      ? data.messages
      : Array.isArray(data?.history)
        ? data.history
        : null;
  if (!list) return { error: '文件里找不到 messages / history 数组。' };

  const clean = list
    .filter((m) => m && typeof m.content === 'string' && (m.role === 'user' || m.role === 'assistant'))
    .map((m) => {
      const item = { role: m.role, content: m.content, ts: Number(m.ts) || Date.now() };
      if (typeof m.model === 'string' && m.model) item.model = m.model;
      return item;
    });
  if (!clean.length) return { error: '文件里没有可用的 user / assistant 消息。' };
  return { messages: clean, meta: Array.isArray(data) ? null : data };
}

async function importChatFile(file) {
  if (!file) return;
  let text = '';
  try {
    text = await file.text();
  } catch {
    toast('读取文件失败', 'error');
    return;
  }
  const out = normalizeImport(text);
  if (out.error) {
    toast(out.error, 'error');
    return;
  }
  const n = out.messages.length;
  if (!confirm(`导入 ${n} 条消息，会替换当前对话（当前 ${state.history.length} 条）。继续？`)) return;

  if (state.streaming) stopStreaming();
  state.session += 1;
  state.history = out.messages.slice(-60);
  persist();
  $('chatList').innerHTML = '';
  renderHistory();
  setStatus('就绪');

  const model = out.meta?.model;
  if (model && state.models.some((m) => m.id === model)) {
    state.model = model;
    localStorage.setItem(LS.model, model);
    renderModelSelect();
  }
  toast(`已导入 ${state.history.length} 条消息`, 'ok');
}

function pickImportFile() {
  const el = $('importFile');
  el.value = '';
  el.click();
}

/* ---------- 聊天记录：云端备份（D1） ---------- */

/* ------- Agent 密钥列表（账号弹窗里）------- */

async function loadAgentKeys() {
  const box = $('agentKeyList');
  if (!box) return;
  if (!state.user) {
    box.innerHTML = '';
    return;
  }
  try {
    const res = await fetch('/api/agent/keys');
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) return;
    renderAgentKeys(data.keys || []);
  } catch {}
}

function renderAgentKeys(keys) {
  const box = $('agentKeyList');
  if (!box) return;
  if (!keys.length) {
    box.innerHTML = '<div class="text-[11px] text-ink-mute">还没有密钥，点上面生成一枚</div>';
    return;
  }
  box.innerHTML = keys
    .map(
      (k) => `<div class="flex items-center gap-2 rounded-lg bg-surface px-2.5 py-1.5 text-[11px] ring-1 ring-line">
        <span class="min-w-0 flex-1 truncate">
          <span class="font-medium text-ink">${escapeHtml(k.name || '未命名')}</span>
          <span class="ml-1 font-mono text-[10.5px] text-ink-mute">${escapeHtml(k.prefix || '')}</span>
          ${k.revoked ? '<span class="ml-1 rounded bg-rose-50 px-1 text-[10px] text-rose-600">已撤销</span>' : ''}
        </span>
        ${k.revoked ? '' : `<button type="button" data-revoke-key="${k.id}" class="shrink-0 text-[10.5px] text-rose-600 hover:underline">撤销</button>`}
      </div>`,
    )
    .join('');
  box.querySelectorAll('[data-revoke-key]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!window.confirm('撤销后这枚密钥立刻失效，油猴脚本要换新的。确定？')) return;
      try {
        await fetch(`/api/agent/keys/${btn.dataset.revokeKey}`, { method: 'DELETE' });
        toast('已撤销', 'ok');
      } catch {
        toast('撤销失败，稍后再试', 'error');
      }
      loadAgentKeys();
    });
  });
}

async function loadCloudList() {
  const box = $('cloudList');
  if (!box) return;
  if (!state.user) {
    box.innerHTML = '<p class="text-[11px] text-ink-mute">登录后才能用云端备份。</p>';
    return;
  }
  box.innerHTML = '<p class="text-[11px] text-ink-mute">读取中…</p>';
  try {
    const res = await fetch('/api/chatlog', { credentials: 'same-origin' });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      box.innerHTML = `<p class="text-[11px] text-rose-600">${escapeHtml(data?.error?.message || '读取失败')}</p>`;
      return;
    }
    const items = data.items || [];
    if (!items.length) {
      box.innerHTML = '<p class="text-[11px] text-ink-mute">还没有云端备份。</p>';
      return;
    }
    box.innerHTML = items
      .map(
        (it) => `<div class="flex items-center gap-2 rounded-xl bg-surface-soft px-2.5 py-2">
          <div class="min-w-0 flex-1">
            <div class="truncate text-[11.5px] text-ink">${escapeHtml(it.title || '未命名对话')}</div>
            <div class="text-[10.5px] text-ink-mute">${it.msg_count} 条 · ${escapeHtml(fmtTime(it.created_at))}</div>
          </div>
          <button type="button" data-cloud-restore="${it.id}" class="shrink-0 rounded-md bg-surface px-1.5 py-0.5 text-[10.5px] font-medium text-ink transition hover:bg-surface-mute">恢复</button>
          <button type="button" data-cloud-del="${it.id}" class="shrink-0 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium text-rose-600 transition hover:bg-rose-50">删除</button>
        </div>`,
      )
      .join('');
  } catch (err) {
    box.innerHTML = `<p class="text-[11px] text-rose-600">${escapeHtml('网络异常：' + (err?.message || err))}</p>`;
  }
}

async function backupCurrent() {
  if (!state.user) {
    toast('先登录再用云端备份', 'info');
    return;
  }
  if (!state.history.length) {
    toast('当前没有对话可备份', 'info');
    return;
  }
  const btn = $('btnAcctBackup');
  btn.disabled = true;
  btn.textContent = '备份中…';
  try {
    const firstUser = state.history.find((m) => m.role === 'user');
    const res = await fetch('/api/chatlog', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: firstUser?.content?.slice(0, 60) || '未命名对话',
        model: state.model,
        messages: state.history,
      }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      toast(data?.error?.message || '备份失败', 'error');
      return;
    }
    toast(`已备份 ${data.msg_count} 条消息到云端`, 'ok');
    loadCloudList();
  } catch (err) {
    toast('网络异常：' + (err?.message || err), 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '备份当前对话';
  }
}

async function restoreCloud(id) {
  try {
    const res = await fetch(`/api/chatlog/${id}`, { credentials: 'same-origin' });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      toast(data?.error?.message || '读取失败', 'error');
      return;
    }
    const msgs = (data.item?.messages || []).filter((m) => m && typeof m.content === 'string');
    if (!msgs.length) return toast('这份备份是空的', 'info');
    if (!confirm(`恢复「${data.item.title || '未命名对话'}」（${msgs.length} 条），会替换当前对话。继续？`)) return;

    if (state.streaming) stopStreaming();
    state.session += 1;
    state.history = msgs.slice(-60).map((m) => ({ ...m, ts: m.ts || Date.now() }));
    persist();
    $('chatList').innerHTML = '';
    renderHistory();
    closeAccount();
    toast('已恢复这份对话', 'ok');
  } catch (err) {
    toast('网络异常：' + (err?.message || err), 'error');
  }
}

async function deleteCloud(id) {
  if (!confirm('删除这份云端备份？')) return;
  try {
    const res = await fetch(`/api/chatlog/${id}`, { method: 'DELETE', credentials: 'same-origin' });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) return toast(data?.error?.message || '删除失败', 'error');
    toast('已删除', 'ok');
    loadCloudList();
  } catch (err) {
    toast('网络异常：' + (err?.message || err), 'error');
  }
}

/* ============================ Agent · 浏览器操作 ============================ */

const LS_AGENT_RUN = 'cfchat.agent.run'; // 跳转前存现场，新页面 3 分钟内接上

const agentState = {
  active: false,
  running: false,
  steps: [],
  controller: null,
  goal: '',
  maxSteps: 6,
  safe: true,
};

/**
 * 跨站交接：把目标编码进 URL 的 hash 带走。
 * hash 不会发给服务器、也不进 Referer，是跨域时唯一靠得住的通道
 * （localStorage 必然按域隔离，油猴的 GM 存储也可能按域隔离）。
 */
function encodeAgentRun(goal) {
  try {
    const payload = { goal: String(goal || '').slice(0, 400), at: Date.now(), steps: [] };
    return btoa(unescape(encodeURIComponent(JSON.stringify(payload))));
  } catch {
    return '';
  }
}

/** 新标签页打开；用 <a target=_blank> 而不是 window.open，避免被弹窗拦截 */
function openAgentTab(url) {
  try {
    const a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    document.documentElement.appendChild(a);
    a.click();
    a.remove();
    return true;
  } catch {
    return false;
  }
}

/** 优先用油猴注入的桥接；没有就用页面内引擎（只作用于本站） */
function agentBridge() {  const b = window.__CF_AGENT_BRIDGE__;
  if (b && typeof b.call === 'function') {
    return { call: b.call.bind(b), info: b.info ? b.info.bind(b) : null, kind: 'userscript' };
  }
  if (window.CFAgentCore && typeof window.CFAgentCore.call === 'function') {
    const c = window.CFAgentCore;
    return { call: c.call.bind(c), info: c.info ? c.info.bind(c) : null, kind: 'page' };
  }
  return null;
}

function refreshAgentBridge() {
  const el = $('agentBridgeState');
  if (el) {
    const b = agentBridge();
    if (!b) {
      el.textContent = '引擎未加载';
      el.className = 'rounded bg-rose-50 px-1 py-0.5 font-mono text-[10px] font-semibold text-rose-700 ring-1 ring-rose-200';
    } else if (b.kind === 'userscript') {
      el.textContent = '油猴已接管';
      el.className = 'rounded bg-emerald-50 px-1 py-0.5 font-mono text-[10px] font-semibold text-emerald-700 ring-1 ring-emerald-200';
    } else {
      el.textContent = '仅本站页面';
      el.className = 'rounded bg-white px-1 py-0.5 font-mono text-[10px] font-semibold text-ink ring-1 ring-line';
    }
  }
  // 桥接一变，安装面板的「已安装」徽标也要跟着变
  refreshInstallState();
}

function renderAgentPresets() {
  const list = [
    '把这一页的标题和第一段总结成三句话',
    '如果这个页面有搜索框，搜「Cloudflare Workers」，把前三条结果标题抄下来；没有就直说',
    '把这一页所有按钮的文字列出来，标出哪个是主要操作',
    '滚动到底部，看有没有定价信息，有就抄下价格',
  ];
  $('agentPresets').innerHTML = list
    .map(
      (t, i) =>
        `<button type="button" data-agent-preset="${i}" class="rounded-full bg-surface-soft px-2.5 py-1 text-[11px] text-ink-soft transition hover:bg-surface-mute hover:text-ink">${escapeHtml(t)}</button>`,
    )
    .join('');
  $('agentPresets').querySelectorAll('[data-agent-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('agentGoal').value = list[Number(btn.dataset.agentPreset)];
      updateAgentTip();
    });
  });
}

function renderAgentModelSelect() {
  const sel = $('agentModel');
  if (!sel) return;
  const prefer = agentState.model || state.model || '';
  const groups = new Map();
  state.models.forEach((m) => {
    const g = m.group || '模型';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(m);
  });
  sel.innerHTML = [...groups.entries()]
    .map(
      ([g, arr]) =>
        `<optgroup label="${escapeHtml(g)}">${arr
          .map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.label || shortModel(m.id))}</option>`)
          .join('')}</optgroup>`,
    )
    .join('');
  sel.value = prefer;
  if (!sel.value && sel.options.length) sel.value = sel.options[0].value;
}

function updateAgentTip() {
  const chars = ($('agentGoal')?.value || '').length;
  const n = Number($('agentMaxSteps')?.value) || 6;
  $('agentTip').textContent = `目标 ${chars}/600 字 · 最多 ${n} 步 · 每步只带最近 5 步轨迹，1 步约 400-900 Neurons`;
}

async function openAgentStage() {
  if (state.streaming) stopStreaming();
  if (mediaState.active) exitMediaStage();
  if (debateState.active) exitDebate();
  if (!$('pkStage').classList.contains('hidden')) exitPK();

  agentState.active = true;
  $('emptyState').classList.add('hidden');
  $('chatList').classList.add('hidden');
  $('composerBar').classList.add('hidden');
  $('agentStage').classList.remove('hidden');

  const scroller = $('scroller');
  scroller.classList.remove('max-w-3xl');
  scroller.classList.add('max-w-4xl');

  renderAgentPresets();
  renderAgentModelSelect();
  refreshAgentBridge();
  updateAgentTip();
  $('agentGoal').focus();
}

function exitAgent() {
  if (agentState.running) stopAgent();
  agentState.active = false;
  agentState.steps = [];
  $('agentStage').classList.add('hidden');
  $('chatList').classList.remove('hidden');
  $('composerBar').classList.remove('hidden');
  const scroller = $('scroller');
  scroller.classList.remove('max-w-4xl');
  scroller.classList.add('max-w-3xl');
  restoreEmpty();
}

function setAgentBusy(busy) {
  agentState.running = Boolean(busy);
  const run = $('btnAgentRun');
  const stop = $('btnAgentStop');
  if (run) run.disabled = Boolean(busy);
  if (stop) stop.classList.toggle('hidden', !busy);
  ['agentGoal', 'agentModel', 'agentMaxSteps', 'btnAgentClear'].forEach((id) => {
    const el = $(id);
    if (el) {
      el.disabled = Boolean(busy);
      el.style.opacity = busy ? '0.55' : '';
    }
  });
}

function stopAgent() {
  if (agentState.controller) agentState.controller.abort();
}

/* ------- 解析模型输出：容错 ```json、前后废话、结尾多逗号 ------- */
function parseAgentDecision(text) {
  let s = String(text || '').trim();
  s = s.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  const body = s.slice(a, b + 1);
  for (const t of [body, body.replace(/,\s*([}\]])/g, '$1')]) {
    try {
      const o = JSON.parse(t);
      if (o && typeof o === 'object') return o;
    } catch {}
  }
  return null;
}

/** 一次单步推理：流式把 thought 打进卡片 */
async function agentStepRequest(payload, onDelta) {
  const res = await fetch('/api/agent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: agentState.controller ? agentState.controller.signal : undefined,
  });
  const ctype = res.headers.get('content-type') || '';
  if (!res.ok || ctype.includes('application/json')) {
    const data = await res.json().catch(() => null);
    throw new Error(data?.error?.message || `请求失败（HTTP ${res.status}）`);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let out = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const raw = line.slice(5).trim();
      if (!raw || raw === '[DONE]') continue;
      let o;
      try {
        o = JSON.parse(raw);
      } catch {
        continue;
      }
      if (o.error) throw new Error(o.error.message || '模型报错');
      if (o.delta) {
        out += o.delta;
        if (onDelta) onDelta(out);
      }
    }
  }
  return out;
}

/* ------- 步骤卡片 ------- */

function agentCard(n) {
  const el = document.createElement('div');
  el.className = 'rounded-xl bg-surface p-3 ring-1 ring-line';
  el.innerHTML = `
    <div class="flex items-center gap-2">
      <span class="grid h-5 w-5 shrink-0 place-items-center rounded-md bg-surface-mute text-[10.5px] font-semibold text-ink-soft">${n}</span>
      <span class="a-tool min-w-0 flex-1 truncate text-[12.5px] font-semibold text-ink">思考中…</span>
      <span class="a-tag shrink-0 rounded bg-surface-soft px-1.5 py-0.5 text-[10px] text-ink-mute">第 ${n} 步</span>
    </div>
    <div class="a-args mt-1 hidden truncate font-mono text-[11px] text-ink-mute"></div>
    <div class="a-thought mt-1 text-[11.5px] leading-relaxed text-ink-mute"></div>
    <div class="a-result mt-1.5 hidden text-[11.5px] leading-relaxed text-ink-soft"></div>`;
  $('agentLog').appendChild(el);
  return {
    el,
    tool: el.querySelector('.a-tool'),
    args: el.querySelector('.a-args'),
    thought: el.querySelector('.a-thought'),
    result: el.querySelector('.a-result'),
    setTool(name, argsObj, thought) {
      this.tool.textContent = name;
      if (argsObj && Object.keys(argsObj).length) {
        this.args.textContent = JSON.stringify(argsObj).slice(0, 220);
        this.args.classList.remove('hidden');
      }
      this.thought.textContent = String(thought || '');
    },
    setResult(res) {
      const ok = res && res.ok !== false;
      this.result.classList.remove('hidden');
      this.result.textContent = ok ? agentSummary(res) : `✗ ${res?.error || '执行失败'}`;
      if (!ok) {
        this.el.className = 'rounded-xl bg-rose-50/60 p-3 ring-1 ring-rose-200';
        this.tool.classList.add('text-rose-700');
      }
      this.el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    },
    setNote(text, tone) {
      this.thought.textContent = text;
      if (tone === 'ok') this.el.className = 'rounded-xl bg-emerald-50/50 p-3 ring-1 ring-emerald-200';
      if (tone === 'err') this.el.className = 'rounded-xl bg-rose-50/60 p-3 ring-1 ring-rose-200';
    },
  };
}

function agentSummary(r) {
  if (!r) return '完成';
  if (r.text != null) return `读了 ${r.chars || 0} 字 · ${String(r.text).slice(0, 90)}…`;
  if (r.items) return `找到 ${r.count || 0} 个 · ` + (r.items.slice(0, 3).map((x) => `${x.i}:${x.text.slice(0, 12)}`).join(' / ') || '无');
  if (r.clicked) return `点了「${String(r.clicked.text || '').slice(0, 24)}」`;
  if (r.filled != null) return `填了 ${r.filled} 字${r.submitted ? '，并回车' : ''}`;
  if (r.waited != null) return `等了 ${r.waited}ms`;
  if (r.found) return '元素已出现';
  if (r.y != null) return `滚到 ${r.y}`;
  if (r.key) return `按了 ${r.key}`;
  return JSON.stringify(r).slice(0, 120);
}

function agentAnswer(text) {
  const el = document.createElement('div');
  el.className = 'rounded-2xl bg-ink px-4 py-3.5 text-white';
  el.innerHTML = `<div class="mb-1 text-[10.5px] font-semibold uppercase tracking-wide text-white/60">结论</div>
    <div class="whitespace-pre-wrap break-words text-[13.5px] leading-relaxed"></div>`;
  el.lastElementChild.textContent = text;
  $('agentLog').appendChild(el);
  el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

/* ------- 主循环 ------- */

const RISKY = /删除|移除|注销|退出登录|支付|付款|下单|购买|提交订单|充值|解绑|退订|取消订阅|清空|重置|确认支付/;

async function runAgent(resumeSteps = 0) {
  if (agentState.running) return;

  const goal = String($('agentGoal').value || '').trim();
  if (!goal) {
    toast('先写清楚要它做什么');
    $('agentGoal').focus();
    return;
  }
  if (!state.configured) {
    toast('还没有可用的 Cloudflare 凭据，先去账号里填', 'error');
    openAccount();
    return;
  }
  const bridge = agentBridge();
  if (!bridge) {
    toast('Agent 引擎没加载，刷新页面再试', 'error');
    return;
  }

  // 续跑：沿用上次已完成的轨迹，从下一步接着来
  if (!resumeSteps) agentState.steps = [];
  const startAt = agentState.steps.length;
  agentState.goal = goal;
  agentState.maxSteps = Math.max(Number($('agentMaxSteps').value) || 6, startAt + 1);
  agentState.safe = $('agentSafe') ? $('agentSafe').checked : true;
  agentState.controller = new AbortController();
  const model = $('agentModel').value || state.model;

  $('agentLog').innerHTML = '';
  $('agentFooter').innerHTML = '';
  if (startAt) {
    const note = document.createElement('div');
    note.className = 'rounded-xl bg-surface-soft px-3 py-2 text-[11.5px] leading-relaxed text-ink-soft';
    note.textContent = `接上上次任务：已完成 ${startAt} 步，从第 ${startAt + 1} 步继续。`;
    $('agentLog').appendChild(note);
  }
  setAgentBusy(true);
  setStatus('Agent 执行中…');

  let finished = false;
  let stall = 0; // 连续无进展步数：到阈值就强制收尾，别让模型空转烧 token
  let lastReadText = ''; // 最近一次 read_page 读到的正文，用来兜底产出结论
  try {
    for (let n = startAt + 1; n <= agentState.maxSteps; n++) {
      if (agentState.controller.signal.aborted) break;

      let page = { url: location.href, title: document.title };
      try {
        const info = await bridge.info?.();
        if (info?.url) page = { url: info.url, title: info.title || '' };
      } catch {}

      const card = agentCard(n);
      let raw = '';
      try {
        raw = await agentStepRequest(
          { goal, model, page, steps: agentState.steps, max_steps: agentState.maxSteps },
          (sofar) => {
            card.thought.textContent = sofar.slice(-180);
          },
        );
      } catch (e) {
        if (agentState.controller.signal.aborted) {
          card.setNote('已手动停止', 'err');
          break;
        }
        card.setNote(String(e.message || e), 'err');
        break;
      }
      if (agentState.controller.signal.aborted) break;

      const d = parseAgentDecision(raw);
      if (!d) {
        card.setNote('模型没按 JSON 格式输出，重试一次或换个更大的模型', 'err');
        card.args.textContent = raw.slice(0, 200);
        card.args.classList.remove('hidden');
        break;
      }

      if (d.done) {
        card.setNote(String(d.thought || '任务完成'), 'ok');
        card.tool.textContent = '完成';
        agentAnswer(String(d.answer || d.thought || '（没有给出结论）'));
        finished = true;
        break;
      }

      const tool = String(d.tool || '');
      const args = d.args && typeof d.args === 'object' ? d.args : {};
      card.setTool(tool, args, d.thought);

      // 破坏性动作先问人
      if (tool === 'click' && agentState.safe) {
        const label = String(args.text || '');
        if (label && RISKY.test(label) && !RISKY.test(goal)) {
          if (!window.confirm(`Agent 想点击「${label}」，允许吗？`)) {
            agentState.steps.push({ tool, args, result: '用户拒绝了这个动作' });
            card.setNote(`已阻止：${label}（用户点了取消）`, 'err');
            continue;
          }
        }
      }

      let result;
      try {
        result = await bridge.call(tool, args);
      } catch (e) {
        result = { ok: false, error: String(e.message || e) };
      }
      agentState.steps.push({ tool, args, result: JSON.stringify(result).slice(0, 1200) });
      card.setResult(result);

      // 无进展检测：区分「真在推进」和「原地空转」
      const isFind = tool === 'find';
      const isRead = tool === 'read_page';
      if (isRead && result && typeof result.text === 'string') lastReadText = result.text;
      const findFailed = isFind && (!result || result.ok === false || !result.count);
      const readEmpty = isRead && (!result || !result.text);
      if (findFailed || readEmpty) {
        stall++;
      } else {
        stall = 0;
      }

      // 连续空转 3 次：直接收尾，用已读到的内容兜底，不再等模型想通
      if (stall >= 3) {
        card.setNote('连续几次没进展，自动收尾', 'ok');
        const answer = lastReadText
          ? `已读到的页面内容如下，直接给你结论：\n\n${String(lastReadText).slice(0, 1500)}`
          : '页面里没找到可进一步操作的内容，任务到此为止。';
        agentAnswer(answer);
        finished = true;
        break;
      }

      if (result && result.navigating) {
        const url = String(result.url || '');
        let same = false;
        try {
          same = new URL(url, location.href).origin === location.origin;
        } catch {}

        if (same) {
          try {
            localStorage.setItem(
              LS_AGENT_RUN,
              JSON.stringify({ goal, model, steps: agentState.steps, at: Date.now() }),
            );
          } catch {}
          toast('页面要跳转，Agent 会在新页面接着跑', 'info');
          location.assign(url);
          return;
        }

        // 跨站（B 站、淘宝这种）：本站的引擎跟不过去。
        // 以前这里是 location.assign，一跳自己的界面就没了 —— 看起来就是「AI 消失了」。
        // 现在开新标签页，把任务编码进 #cfagent= 带走，油猴脚本在新页面自动接上。
        const code = encodeAgentRun(goal);
        const carried = code ? `${url.split('#')[0]}#cfagent=${code}` : url;
        try {
          localStorage.setItem(
            LS_AGENT_RUN,
            JSON.stringify({ goal, model, steps: [], at: Date.now() }),
          );
        } catch {}
        const opened = openAgentTab(carried);
        if (bridge.kind === 'userscript') {
          toast('已在新标签页打开，那边会自动接着跑', 'ok');
        } else {
          toast(
            opened
              ? '已开新标签页。跨站要靠油猴脚本接管，没装的话那个页面不会自己动'
              : '新标签页被浏览器拦了，请手动打开 Agent 给的网址再点开始',
            'warn',
          );
        }
        return;
      }
    }
  } finally {
    const aborted = Boolean(agentState.controller && agentState.controller.signal.aborted);
    setAgentBusy(false);
    agentState.controller = null;
    setStatus('就绪');
    renderAgentFooter(finished);
    if (!finished && !aborted && agentState.steps.length >= agentState.maxSteps) {
      toast(`到了 ${agentState.maxSteps} 步上限，可以调高上限再来`, 'info');
    }
  }
}

function renderAgentFooter(finished) {
  const f = $('agentFooter');
  if (!agentState.steps.length && !finished) {
    f.innerHTML = '';
    return;
  }
  f.innerHTML = `
    <button id="btnAgentAgain" type="button" class="rounded-xl bg-ink px-3.5 py-1.5 text-[12.5px] font-medium text-white transition hover:bg-ink/80">再来一次</button>
    <button id="btnAgentCopyTrace" type="button" class="rounded-xl bg-surface-mute px-3 py-1.5 text-[12.5px] font-medium text-ink transition hover:bg-line">复制轨迹</button>
    <button id="btnAgentExit" type="button" class="rounded-xl px-3 py-1.5 text-[12.5px] font-medium text-ink-soft transition hover:bg-surface-mute">回到对话</button>`;
  $('btnAgentAgain').addEventListener('click', () => {
    $('agentLog').innerHTML = '';
    $('agentFooter').innerHTML = '';
    runAgent();
  });
  $('btnAgentCopyTrace').addEventListener('click', copyAgentTrace);
  $('btnAgentExit').addEventListener('click', exitAgent);
}

function copyAgentTrace() {
  const lines = [`# 目标：${agentState.goal}`, ''];
  agentState.steps.forEach((s, i) => {
    lines.push(`${i + 1}. ${s.tool}(${JSON.stringify(s.args)})`);
    lines.push(`   → ${String(s.result).slice(0, 400)}`);
  });
  const text = lines.join('\n');
  navigator.clipboard
    ?.writeText(text)
    .then(() => toast('轨迹已复制', 'ok'))
    .catch(() => toast('复制失败，手动选中吧', 'error'));
}

/* ------- Agent 密钥 / 脚本安装 ------- */

async function genAgentKey() {
  const btn = $('btnAgentGenKey');
  btn.disabled = true;
  try {
    const res = await fetch('/api/agent/keys', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '油猴脚本' }),
    });
    const data = await res.json().catch(() => null);
    if (res.status === 401) {
      toast('要先登录账号，才能生成密钥', 'info');
      openAccount();
      return;
    }
    if (!res.ok || !data?.ok) {
      toast(data?.error?.message || '生成失败，稍后再试', 'error');
      return;
    }
    $('agentKeyBox').classList.remove('hidden');
    $('agentKeyText').textContent = data.key;
    toast('密钥已生成，只显示这一次', 'ok');
  } catch {
    toast('网络失败，稍后再试', 'error');
  } finally {
    btn.disabled = false;
  }
}

async function copyAgentScript() {
  try {
    const res = await fetch('./cf-agent.user.js');
    const text = await res.text();
    await navigator.clipboard.writeText(text);
    toast('脚本源码已复制，去油猴里新建脚本粘贴', 'ok');
  } catch {
    toast('复制失败，直接用「下载文件」', 'error');
  }
}

/**
 * 油猴脚本在当前页跑没跑。
 * 页面 JS 没有权限枚举浏览器扩展，唯一可靠的信号是脚本注入的桥接对象——
 * 所以这里的「未检测到」也可能是「装了但被停用 / 只在别的域生效」，文案上别说死。
 */
function hasUserscript() {
  const b = window.__CF_AGENT_BRIDGE__;
  return Boolean(b && typeof b.call === 'function');
}

/** 同步安装面板上的两个状态徽标 */
function refreshInstallState() {
  const installed = hasUserscript();
  const badge = $('agentInstallState');
  if (badge) {
    badge.textContent = installed ? '已安装' : '未安装';
    badge.className = installed
      ? 'shrink-0 rounded-full bg-emerald-50 px-2 py-0.5 text-[10.5px] font-medium text-emerald-700 ring-1 ring-emerald-200'
      : 'shrink-0 rounded-full bg-surface-mute px-2 py-0.5 text-[10.5px] font-medium text-ink-mute';
  }
  const state = $('scriptState');
  if (state) {
    state.textContent = installed ? '运行中' : '未检测到';
    state.className = installed
      ? 'rounded bg-emerald-50 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-700 ring-1 ring-emerald-200'
      : 'rounded bg-white px-1.5 py-0.5 font-mono text-[10px] font-semibold text-ink-mute ring-1 ring-line';
  }
  const hint = $('installHint');
  if (installed && hint) hint.classList.add('hidden');
}

/**
 * 一键安装：新标签页打开 .user.js，让油猴自己接管弹出安装页。
 * 关键是不能带 download 属性、也不能走 fetch——那样只会下载文件，扩展拦不到导航。
 */
function installAgentScript() {
  const hint = $('installHint');
  if (hint) hint.classList.add('hidden');
  const url = new URL('./cf-agent.user.js', location.href).href;
  const wasInstalled = hasUserscript();

  let win = null;
  try {
    // 别加 'noopener' 特性参数：部分浏览器会让它返回 null，害得下面误判成"被拦截"
    win = window.open(url, '_blank');
  } catch {}
  if (win) {
    // 打开后再断开引用，等价于 noopener
    try {
      win.opener = null;
    } catch {}
  }

  if (!win) {
    toast('新窗口被拦了，允许弹窗后再点一次，或用下面的链接', 'info');
    if (hint) hint.classList.remove('hidden');
    return;
  }

  toast(wasInstalled ? '已打开安装页，可在这里更新脚本' : '已打开安装页，点油猴弹窗里的「安装」', 'ok');

  // 脚本是 @run-at document-idle，装完也不会立刻生效；
  // 3 秒后还没桥接就多半是没装扩展，把引导亮出来
  setTimeout(refreshInstallState, 1200);
  setTimeout(() => {
    refreshInstallState();
    if (!hasUserscript() && hint) hint.classList.remove('hidden');
  }, 3200);
}

/* ------- 跨页续跑：goto 会让页面重载，现场存在 localStorage ------- */
function resumeAgentRun() {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(LS_AGENT_RUN) || 'null');
  } catch {}
  try {
    localStorage.removeItem(LS_AGENT_RUN);
  } catch {}
  if (!saved || !saved.goal) return;
  if (Date.now() - Number(saved.at || 0) > 180000) return;
  const steps = Array.isArray(saved.steps) ? saved.steps.slice(-15) : [];
  // 跨站交接过来的没有轨迹（换了站点，旧页面的元素序号也没意义），照样要跑
  if (steps.length >= 10) return;

  agentState.steps = steps;
  openAgentStage();
  $('agentGoal').value = saved.goal;
  $('agentMaxSteps').value = '10';
  if (saved.model) {
    agentState.model = saved.model;
    renderAgentModelSelect();
  }
  updateAgentTip();
  toast('接着上次的 Agent 任务继续', 'info');
  setTimeout(() => runAgent(steps.length), 300);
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
    const scopeTag =
      data?.scope === 'user'
        ? `<span class="rounded bg-surface-mute px-1 py-0.5 text-[10px] text-ink-soft">账号 ${escapeHtml(data.site_id || '')}</span>`
        : data?.scope === 'global'
          ? '<span class="rounded bg-surface-mute px-1 py-0.5 text-[10px] text-ink-soft">站点默认</span>'
          : '';
    txt.innerHTML = `已配置 ${scopeTag} · Token <span class="font-mono">${escapeHtml(data.token_masked || '')}</span>${data.updated_at ? ` · ${escapeHtml(data.updated_at)}` : ''}`;
  } else {
    dot.className = 'h-2 w-2 shrink-0 rounded-full bg-amber-400';
    txt.textContent = state.user
      ? `账号 ${state.user.site_id} 还没填自己的 Cloudflare 凭据`
      : '未配置：填写下方两项后保存即可开始对话';
  }

  updateEndpointPreview();
  $('tokenHint').innerHTML = data?.configured
    ? data?.scope === 'user'
      ? '这份凭据只属于你的账号，换浏览器登录同样生效。要改就填新的，留空保持不变。'
      : '这是站点默认凭据（未登录访客共用）。登录后保存会写进你自己的账号。'
    : '令牌需要两项权限：<span class="font-mono text-ink-soft">Workers AI</span>（对话）与 <span class="font-mono text-ink-soft">Account Analytics: Read</span>（看额度）。';

  updateBanner();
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
      credentials: 'same-origin',
      headers,
      // 登录后保存 = 写进自己的账号；未登录 = 写站点默认（仅所有者/管理口令可用）
      body: JSON.stringify({ account_id, api_token, scope: state.user ? 'user' : 'global' }),
    });
    const data = await res.json().catch(() => null);

    if (!res.ok || !data?.ok) {
      showSaveMsg(data?.error?.message || '保存失败，请稍后重试', false);
      if (data?.error?.code === 'ADMIN_REQUIRED') $('advWrap').classList.remove('hidden');
      if (data?.error?.code === 'OWNER_REQUIRED' || data?.error?.code === 'LOGIN_REQUIRED') {
        // 站点默认配置被保护起来了：引导去账号里存自己的凭据
        $('saveMsg').classList.remove('hidden');
        $('saveMsg').className = 'mb-2.5 rounded-xl px-3 py-2 text-[12px] bg-amber-50 ring-1 ring-amber-200/70 text-amber-800';
        $('saveMsg').textContent = `${data.error.message}（点顶部头像即可登录/注册）`;
      }
      return;
    }

    sessionStorage.setItem(LS.admin, admin);
    configLoaded = true;
    applyConfig({ ...data, configured: true, updated_at: '刚刚', site_id: state.user?.site_id || '' });
    if (data.scope === 'user' && state.user) {
      state.user = { ...state.user, account_id: data.account_id, token_masked: data.token_masked, has_credentials: true };
      renderAuthUI();
    }
    $('apiToken').value = '';
    usageAt = 0;
    loadUsage(true); // 换了 Token，额度查询权限可能也变了

    if (data.warning) {
      showSaveMsg(data.warning, 'warn');
      toast(data.warning, 'info');
    } else {
      showSaveMsg(data.scope === 'user' ? '已保存到你的账号，可以开始对话了' : '站点默认配置已保存到 D1', true);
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
      ? 'bg-amber-50 ring-1 ring-amber-200/70 text-amber-800'
      : ok
        ? 'bg-emerald-50 ring-1 ring-emerald-200/70 text-emerald-800'
        : 'bg-rose-50 ring-1 ring-rose-200/70 text-rose-800');
  msg.textContent = text;
}

/** 令牌权限自检：逐项探测，把结果渲染成表格 */
async function runTokenDiag() {
  const btn = $('btnDiag');
  const box = $('diagResult');
  btn.disabled = true;
  btn.textContent = '检测中…';
  box.classList.remove('hidden');
  box.innerHTML = `<div class="flex items-center gap-2 text-[11.5px] text-ink-mute"><span class="h-3.5 w-3.5 animate-spin rounded-full border-2 border-line border-t-ink"></span>正在探测三项权限…</div>`;

  try {
    const res = await fetch('/api/usage/diag');
    const data = await res.json().catch(() => null);

    if (!data?.ok) {
      box.innerHTML = `<div class="rounded-lg bg-rose-50 ring-1 ring-rose-200/70 px-2.5 py-2 text-[11.5px] text-rose-800">${escapeHtml(data?.error?.message || '检测失败，请先保存配置')}</div>`;
      return;
    }

    const checks = data.checks || [];
    const rows = checks
      .map((c) => {
        const ok = c.ok;
        const icon = ok ? '✓' : '✗';
        const color = ok
          ? 'bg-emerald-50 ring-1 ring-emerald-200/70 text-emerald-800'
          : 'bg-rose-50 ring-1 ring-rose-200/70 text-rose-800';
        const detail = c.detail
          ? `<div class="mt-0.5 break-all text-[10.5px] leading-relaxed ${ok ? 'text-emerald-700/80' : 'text-rose-700/90'}">${escapeHtml(String(c.detail))}</div>`
          : '';
        // 账户读取项附上可见账号列表，帮用户判断是否填错 Account ID
        let accounts = '';
        if (c.key === 'account_read' && Array.isArray(c.accounts) && c.accounts.length) {
          accounts = `<div class="mt-1 text-[10.5px] leading-relaxed text-ink-mute">${c.accounts
            .map((a) => `${escapeHtml(a.name)} · <span class="font-mono">…${escapeHtml(String(a.id).slice(-6))}</span>`)
            .join('<br>')}</div>`;
        }
        return `<div class="rounded-lg px-2.5 py-2 text-[11.5px] ${color}">
          <div class="flex items-center gap-1.5 font-medium">
            <span class="grid h-4 w-4 shrink-0 place-items-center rounded-full ${ok ? 'bg-emerald-500' : 'bg-rose-500'} text-[10px] font-bold text-white">${icon}</span>
            ${escapeHtml(c.label)}
          </div>
          ${detail}${accounts}
        </div>`;
      })
      .join('');

    const head = data.all_pass
      ? `<div class="rounded-lg bg-emerald-50 ring-1 ring-emerald-200/70 px-2.5 py-2 text-[11.5px] font-medium text-emerald-800">全部通过，额度应可正常查询。</div>`
      : `<div class="rounded-lg bg-amber-50 ring-1 ring-amber-200/70 px-2.5 py-2 text-[11.5px] leading-relaxed text-amber-800">有未通过的项：对照下表去 Cloudflare 控制台重新生成 Token，把缺的权限勾上即可。</div>`;

    box.innerHTML = head + rows;
  } catch (e) {
    box.innerHTML = `<div class="rounded-lg bg-rose-50 ring-1 ring-rose-200/70 px-2.5 py-2 text-[11.5px] text-rose-800">网络异常：${escapeHtml(String(e?.message || e))}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = '重新检测';
  }
}

/* ============================ 初始化 ============================ */

const SUGGESTIONS = [
  { t: '用三句话解释 SSE 流式响应', i: '⚡' },
  { t: '写一个 Worker 的 CORS 中间件', i: '🧩' },
  { t: 'D1 和 KV 怎么选？列个对比', i: '🗂️' },
  { t: '把需求拆成开发任务清单', i: '📋' },
];

function renderSuggestions() {
  const box = $('suggestions');
  box.innerHTML = SUGGESTIONS.map(
    (s) => `<button class="sug-card group flex items-center gap-2.5 rounded-2xl bg-surface-soft px-3.5 py-3 text-left text-[13px] leading-snug text-ink-soft ring-1 ring-transparent hover:bg-surface-mute hover:text-ink" data-q="${escapeHtml(s.t)}">
      <span class="text-[15px] opacity-80">${s.i}</span><span class="flex-1">${escapeHtml(s.t)}</span>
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

const MODEL_GROUP_ORDER = ['通用对话', '推理模型', '代码', '视觉', '其他模型'];

function renderModelSelect() {
  const sel = $('modelSelect');
  const groups = new Map();
  for (const m of state.models) {
    const g = m.group || '其他模型';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(m);
  }

  const keys = [...groups.keys()].sort((a, b) => {
    const ia = MODEL_GROUP_ORDER.indexOf(a);
    const ib = MODEL_GROUP_ORDER.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });

  sel.innerHTML = keys
    .map((k) => {
      const opts = groups
        .get(k)
        .map((m) => {
          const bad = state.health[m.id]?.ok === false;
          const tail = `${m.badge ? ` · ${escapeHtml(m.badge)}` : ''}${bad ? ' · 不可用' : ''}`;
          return `<option value="${escapeHtml(m.id)}"${bad ? ' disabled' : ''}>${escapeHtml(m.label)}${tail}</option>`;
        })
        .join('');
      return `<optgroup label="${escapeHtml(k)}">${opts}</optgroup>`;
    })
    .join('');

  sel.value = state.model;

  // 用 onchange 赋值而不是 addEventListener，重复调用（同步模型后）不会叠加监听
  sel.onchange = () => {
    state.model = sel.value;
    localStorage.setItem(LS.model, state.model);
    toast(`已切换到 ${modelInfo(state.model).label}`, 'info');
  };
}

/** 拉取模型清单（内置 + 已同步的远端目录），保持当前选中项不丢 */
async function loadModels() {
  const res = await fetch('/api/models');
  const data = await res.json();
  state.models = Array.isArray(data?.models) ? data.models : [];
  state.neuronLimit = Number(data?.neuron_daily_limit) || 10000;
  state.health = data?.health?.map && typeof data.health.map === 'object' ? data.health.map : {};

  const saved = localStorage.getItem(LS.model);
  const fallback = data?.default || state.models[0]?.id || '@cf/meta/llama-3.1-8b-instruct';
  const exists = (id) => id && state.models.some((m) => m.id === id);
  const usable = (id) => exists(id) && state.health[id]?.ok !== false;
  state.model = usable(saved)
    ? saved
    : usable(state.model)
      ? state.model
      : state.models.find((m) => state.health[m.id]?.ok !== false)?.id || fallback;

  renderModelSelect();
  return data;
}

/** 从 Cloudflare 账号同步全部可用模型 */
async function syncModelsFromCloud() {
  const btn = $('btnSyncModels');
  const box = $('syncResult');

  if (!state.configured) {
    toast('请先完成配置再同步模型', 'info');
    return;
  }

  btn.disabled = true;
  btn.textContent = '同步中…';
  box.classList.remove('hidden');
  box.innerHTML = `<div class="flex items-center gap-2 text-ink-mute"><span class="h-3.5 w-3.5 animate-spin rounded-full border-2 border-line border-t-ink"></span>正在从 Cloudflare 拉取模型目录…</div>`;

  try {
    const admin = sessionStorage.getItem(LS.admin) || '';
    const headers = {};
    if (admin) headers['x-admin-token'] = admin;

    const res = await fetch('/api/models/sync', { method: 'POST', headers });
    const data = await res.json().catch(() => null);

    if (!res.ok || !data?.ok) {
      box.innerHTML = `<div class="rounded-lg bg-rose-50 px-2.5 py-2 text-rose-800">${escapeHtml(data?.error?.message || '同步失败，请稍后重试')}${
        data?.error?.detail ? `<div class="mt-1 break-all font-mono text-[10px] text-rose-600/80">${escapeHtml(String(data.error.detail))}</div>` : ''
      }</div>`;
      return;
    }

    await loadModels();
    box.innerHTML = `<div class="rounded-lg bg-emerald-50 px-2.5 py-2 text-emerald-800">已同步 <span class="font-semibold">${data.count}</span> 个可用模型，顶部下拉已更新。</div>`;
    toast(`已同步 ${data.count} 个模型`, 'ok');
  } catch (e) {
    box.innerHTML = `<div class="rounded-lg bg-rose-50 px-2.5 py-2 text-rose-800">网络异常：${escapeHtml(String(e?.message || e))}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = '同步全部';
  }
}

/**
 * 逐个探测模型能不能真出字。
 * 这是「换模型就报 UPSTREAM_ERROR」的终极排查手段：
 * 一次性把每个模型打一遍，结果写回服务端缓存，顶部下拉里调不通的会标「不可用」。
 */
async function runModelHealth() {
  const btn = $('btnHealth');
  const box = $('healthResult');

  if (!state.configured) {
    toast('请先完成配置再测试模型', 'info');
    return;
  }

  btn.disabled = true;
  btn.textContent = '测试中…';
  box.classList.remove('hidden');
  box.innerHTML = `<div class="flex items-center gap-2 text-ink-mute"><span class="h-3.5 w-3.5 animate-spin rounded-full border-2 border-line border-t-ink"></span>正在逐个探测模型（每个只发 1 个 token，很快）…</div>`;

  try {
    const res = await fetch('/api/models/health', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const data = await res.json().catch(() => null);

    if (!res.ok || !data?.ok) {
      box.innerHTML = `<div class="rounded-lg bg-rose-50 px-2.5 py-2 text-rose-800">${escapeHtml(data?.error?.message || '探测失败，请稍后重试')}${
        data?.error?.detail ? `<div class="mt-1 break-all font-mono text-[10px] text-rose-600/80">${escapeHtml(String(data.error.detail))}</div>` : ''
      }</div>`;
      return;
    }

    const map = { ...state.health };
    for (const r of data.results || []) {
      map[r.id] = { ok: r.ok, via: r.via, status: r.status || 0, error: r.error || '' };
    }
    state.health = map;

    // 当前选的模型挂了 → 自动切到第一个能用的，省得用户再撞一次
    const short = (id) => String(id).replace(/^@cf\//, '');
    if (state.health[state.model]?.ok === false) {
      const best = state.models.find((m) => state.health[m.id]?.ok !== false);
      if (best) {
        state.model = best.id;
        localStorage.setItem(LS.model, state.model);
        toast(`当前模型不可用，已切到 ${best.label}`, 'info');
      }
    }
    renderModelSelect();

    const rows = (data.results || [])
      .map((r) => {
        const ok = r.ok;
        const dot = `<span class="grid h-3.5 w-3.5 shrink-0 place-items-center rounded-full ${ok ? 'bg-emerald-500' : 'bg-rose-500'} text-[9px] font-bold text-white">${ok ? '✓' : '✕'}</span>`;
        const right = ok
          ? `<span class="shrink-0 text-[10px] text-emerald-700">${r.via === 'native' ? '原生端点' : '兼容端点'}</span>`
          : `<span class="shrink-0 text-[10px] text-rose-600">HTTP ${r.status || '—'}</span>`;
        const detail = !ok && r.error ? `<div class="mt-0.5 break-all pl-5 font-mono text-[10px] leading-relaxed text-rose-600/80">${escapeHtml(String(r.error).slice(0, 160))}</div>` : '';
        return `<div class="rounded-lg bg-surface px-2 py-1.5"><div class="flex items-center gap-1.5"><span class="flex items-center gap-1.5 truncate font-medium text-ink">${dot}${escapeHtml(r.label || short(r.id))}</span><span class="flex-1"></span>${right}</div>${detail}</div>`;
      })
      .join('');

    const good = data.available || 0;
    const bad = data.unavailable || 0;
    box.innerHTML =
      `<div class="rounded-lg px-2 py-1.5 ${bad ? 'bg-amber-50 text-amber-800' : 'bg-emerald-50 text-emerald-800'}">` +
      `可用 <span class="font-semibold">${good}</span> 个${bad ? `，调不通 <span class="font-semibold">${bad}</span> 个（已在下拉里标灰）` : '，全部正常'}。` +
      `</div>` +
      rows;
    toast(bad ? `${good} 个可用，${bad} 个不可用` : `${good} 个模型全部可用`, bad ? 'info' : 'ok');
  } catch (e) {
    box.innerHTML = `<div class="rounded-lg bg-rose-50 px-2.5 py-2 text-rose-800">网络异常：${escapeHtml(String(e?.message || e))}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = '测试可用性';
  }
}

/* ============================ 双模型辩论 ============================ */

const DEBATE_PRESETS = [
  'AI 应该拥有法律人格吗？',
  '远程办公利大于弊吗？',
  '短视频对青少年利大于弊吗？',
  '人类应该主动移民火星吗？',
];

const debateState = {
  active: false,
  running: false,
  session: 0,
  abort: null,
  topic: '',
  rounds: 2,
  models: { pro: '', con: '' },
  transcript: [],
};

function dLabel(side) {
  return side === 'pro' ? '正方' : '反方';
}

function openDebateModal() {
  if (state.streaming) {
    toast('先等当前回答结束（或点停止）再开辩论', 'info');
    return;
  }
  renderDebateSelects();
  renderDebatePresets();
  updateDebateEstimate();
  $('debateModal').classList.remove('hidden');
  $('debateModal').classList.add('flex');
  setTimeout(() => $('debateTopic')?.focus(), 60);
}

function closeDebateModal() {
  $('debateModal').classList.add('hidden');
  $('debateModal').classList.remove('flex');
}

/** 只把「确定能用」的模型放进辩论下拉，避免开局就翻车 */
function debateModelList() {
  const ok = state.models.filter((m) => state.health[m.id]?.ok !== false);
  return ok.length ? ok : state.models;
}

function fillDebateSelect(sel, prefer) {
  const list = debateModelList();
  const groups = new Map();
  for (const m of list) {
    const g = m.group || '其他模型';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(m);
  }
  sel.innerHTML = [...groups.entries()]
    .map(
      ([g, arr]) =>
        `<optgroup label="${escapeHtml(g)}">${arr
          .map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.label)}</option>`)
          .join('')}</optgroup>`,
    )
    .join('');

  const has = (id) => id && list.some((m) => m.id === id);
  sel.value = has(prefer) ? prefer : list[0]?.id || '';
}

function renderDebateSelects() {
  // 默认正方用当前选中的模型，反方换一个不同的，避免自己跟自己辩
  const list = debateModelList();
  const pro = state.model && list.some((m) => m.id === state.model) ? state.model : list[0]?.id;
  const con = debateState.models.con && debateState.models.con !== pro
    ? debateState.models.con
    : list.find((m) => m.id !== pro)?.id || pro;

  fillDebateSelect($('debateProModel'), pro);
  fillDebateSelect($('debateConModel'), con);
}

function renderDebatePresets() {
  const box = $('debatePresets');
  box.innerHTML = DEBATE_PRESETS.map(
    (t) => `<button type="button" data-topic="${escapeHtml(t)}"
      class="rounded-lg bg-surface-soft px-2 py-1 text-[11.5px] text-ink-soft transition hover:bg-surface-mute hover:text-ink">${escapeHtml(t)}</button>`,
  ).join('');
  box.querySelectorAll('[data-topic]').forEach((b) => {
    b.onclick = () => {
      $('debateTopic').value = b.dataset.topic;
      updateDebateEstimate();
      $('debateTopic').focus();
    };
  });
}

function updateDebateEstimate() {
  const rounds = Number($('debateRounds').value) || 2;
  const n = rounds * 2 + 1;
  $('debateEstimate').textContent = `共 ${n} 次调用 · ${rounds * 2} 发言 + 1 点评`;
}

function addRoundHeader(round) {
  const el = document.createElement('div');
  el.className = 'flex items-center gap-3 pt-1';
  el.innerHTML = `<span class="text-[11px] font-medium tracking-wide text-ink-mute">第 ${round} 轮</span>
    <span class="h-px flex-1 bg-line"></span>`;
  $('debateRoundsBox').appendChild(el);
}

/** 一条发言卡片：带打字机效果，和聊天区观感一致 */
function createDebateCard(side, round, model, isJudge = false) {
  const wrap = document.createElement('div');
  wrap.className = 'debate-turn';
  const tag = isJudge
    ? 'rounded-md bg-ink px-1.5 py-0.5 text-[10.5px] font-semibold text-white'
    : side === 'pro'
      ? 'rounded-md bg-ink px-1.5 py-0.5 text-[10.5px] font-semibold text-white'
      : 'rounded-md bg-surface px-1.5 py-0.5 text-[10.5px] font-semibold text-ink ring-1 ring-line';
  const badge = isJudge ? '裁判' : dLabel(side);
  const skin = isJudge
    ? 'bg-surface-soft ring-1 ring-ink/15'
    : side === 'pro'
      ? 'bg-surface ring-1 ring-line'
      : 'bg-surface-soft ring-1 ring-line';

  wrap.innerHTML = `
    <div class="mb-1.5 flex items-center gap-2">
      <span class="${tag}">${badge}</span>
      <span class="truncate text-[11.5px] text-ink-mute">${escapeHtml(modelInfo(model).label)}</span>
      <span class="ml-auto shrink-0 text-[10.5px] tabular-nums text-ink-mute">${isJudge ? '终审' : `第 ${round} 轮`}</span>
    </div>
    <div class="body md rounded-2xl px-4 py-3 ${skin}"></div>`;

  $('debateRoundsBox').appendChild(wrap);

  const body = wrap.querySelector('.body');
  const col = wrap;
  let content = '';
  let queue = '';
  let timer = null;
  let finished = false;
  let lastPaint = 0;

  const paint = (streaming) => {
    body.innerHTML = renderMarkdown(content, streaming);
    body.classList.toggle('caret', Boolean(streaming));
    scrollToBottom();
  };

  const tick = () => {
    if (!queue.length) {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      return;
    }
    const step = Math.max(1, Math.ceil(queue.length / 8));
    content += queue.slice(0, step);
    queue = queue.slice(step);
    const now = performance.now();
    if (now - lastPaint > 64) {
      lastPaint = now;
      paint(!finished || queue.length > 0);
    }
  };

  const stopTimer = () => {
    if (timer) clearInterval(timer);
    timer = null;
  };

  return {
    el: wrap,
    push(text) {
      if (!text) return;
      queue += text;
      if (!timer) timer = setInterval(tick, 20);
    },
    pushReasoning(text) {
      if (!text) return;
      const box = wrap.querySelector('.think');
      if (box) {
        box.textContent += text;
        return;
      }
      const details = document.createElement('details');
      details.className = 'think mb-2 rounded-xl bg-surface-soft px-3 py-2 text-[11px] leading-relaxed text-ink-mute';
      details.open = false;
      details.innerHTML = `<summary class="cursor-pointer select-none">思考过程</summary><div class="mt-1 whitespace-pre-wrap font-mono text-[10.5px]">${escapeHtml(text)}</div>`;
      col.insertBefore(details, body);
    },
    finish() {
      finished = true;
      stopTimer();
      while (queue.length) tick();
      content += queue;
      queue = '';
      paint(false);
    },
    fail(msg, detail) {
      finished = true;
      stopTimer();
      paint(false);
      body.insertAdjacentHTML(
        'beforeend',
        `<div class="mt-2 rounded-xl bg-rose-50 px-3 py-2 text-[12px] leading-relaxed text-rose-800 ring-1 ring-rose-200/70">
          ${escapeHtml(msg)}${detail ? `<div class="mt-1 break-all font-mono text-[10px] text-rose-600/80">${escapeHtml(String(detail).slice(0, 300))}</div>` : ''}
        </div>`,
      );
      scrollToBottom();
    },
  };
}

/** 读辩论接口的 SSE，把增量喂给卡片 */
async function streamDebateRequest(payload, card) {
  const res = await fetch('/api/debate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: debateState.abort?.signal,
  });

  const ctype = res.headers.get('content-type') || '';
  if (!res.ok || ctype.includes('application/json')) {
    const data = await res.json().catch(() => null);
    throw data?.error || { code: `HTTP_${res.status}`, message: '请求失败，请稍后重试。' };
  }
  if (!res.body) throw { code: 'NO_BODY', message: '当前浏览器不支持流式响应。' };

  const reader = res.body.getReader();
  const dec = new TextDecoder('utf-8');
  let buf = '';
  let text = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const raw = line.slice(5).trim();
      if (!raw || raw === '[DONE]') continue;
      let obj;
      try {
        obj = JSON.parse(raw);
      } catch {
        continue;
      }
      if (obj.error) throw obj.error;
      if (obj.reasoning) card.pushReasoning(obj.reasoning);
      if (obj.delta) {
        text += obj.delta;
        card.push(obj.delta);
      }
    }
  }
  try {
    reader.releaseLock();
  } catch {}
  return { text };
}

async function speakTurn(side, round, session) {
  const model = debateState.models[side];
  const card = createDebateCard(side, round, model);
  setStatus(`${dLabel(side)}发言中…（第 ${round} 轮）`);

  try {
    const out = await streamDebateRequest(
      {
        mode: 'turn',
        topic: debateState.topic,
        side,
        round,
        model,
        transcript: debateState.transcript,
      },
      card,
    );
    if (session !== debateState.session) return;

    const text = String(out.text || '').trim();
    if (!text) {
      card.fail('模型没有返回内容，辩论已中断。', '可以换个模型再来一局');
      debateState.running = false;
      return;
    }
    debateState.transcript.push({ side, round, content: text });
    card.finish();
  } catch (e) {
    if (session !== debateState.session) return;
    if (e?.name === 'AbortError' || debateState.running === false) {
      card.fail('已停止', '');
      return;
    }
    card.fail(e?.message || '这一轮失败了', e?.detail || e?.code || '');
    debateState.running = false;
  }
}

/** 裁判优先用便宜但不弱的模型 */
function pickJudgeModel() {
  const list = debateModelList();
  const prefer = ['@cf/openai/gpt-oss-20b', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/meta/llama-3.1-8b-instruct'];
  for (const id of prefer) {
    if (list.some((m) => m.id === id)) return id;
  }
  return list[0]?.id || state.model;
}

async function judgeDebate(session) {
  if (debateState.transcript.length < 2) return;
  setStatus('裁判评估中…');
  const model = pickJudgeModel();
  const card = createDebateCard('pro', 0, model, true);
  try {
    const out = await streamDebateRequest(
      { mode: 'judge', topic: debateState.topic, model, transcript: debateState.transcript },
      card,
    );
    if (session !== debateState.session) return;
    if (!String(out.text || '').trim()) {
      card.fail('裁判没有给出结论。', '');
      return;
    }
    card.finish();
  } catch (e) {
    if (session !== debateState.session) return;
    if (e?.name === 'AbortError' || debateState.running === false) return;
    card.fail(e?.message || '点评失败了', e?.detail || '');
  }
}

function renderDebateFooter(done = false) {
  const box = $('debateFooter');
  const btn = (act, label, primary = false) =>
    `<button data-act="${act}" class="rounded-xl px-3 py-1.5 text-[12.5px] font-medium transition ${
      primary
        ? 'bg-ink text-white hover:bg-ink/80'
        : 'bg-surface-soft text-ink-soft hover:bg-surface-mute hover:text-ink'
    }">${label}</button>`;

  box.innerHTML = debateState.running
    ? btn('stop', '停止辩论')
    : `${btn('again', '再来一局', true)}${btn('copy', '复制全文')}${btn('back', '回到对话')}`;

  box.querySelectorAll('[data-act]').forEach((b) => {
    b.onclick = () => {
      const act = b.dataset.act;
      if (act === 'stop') stopDebate();
      if (act === 'again') openDebateModal();
      if (act === 'copy') copyDebate();
      if (act === 'back') exitDebate();
    };
  });

  if (!done && !debateState.running) return;
}

async function startDebate() {
  const topic = $('debateTopic').value.trim();
  const pro = $('debateProModel').value;
  const con = $('debateConModel').value;
  const rounds = Number($('debateRounds').value) || 2;

  if (!state.configured) {
    toast('先去设置里填 Account ID 和 Token', 'info');
    openSettings();
    return;
  }
  if (topic.length < 2) {
    toast('辩题太短了，写清楚一点', 'error');
    $('debateTopic').focus();
    return;
  }
  if (!pro || !con) {
    toast('请选择正方和反方模型', 'error');
    return;
  }

  closeDebateModal();

  debateState.active = true;
  debateState.running = true;
  debateState.session += 1;
  const session = debateState.session;
  debateState.topic = topic;
  debateState.rounds = rounds;
  debateState.models = { pro, con };
  debateState.transcript = [];
  debateState.abort = new AbortController();

  // 辩论内容不进聊天历史：退出后原来的对话原样还在
  $('emptyState').classList.add('hidden');
  $('chatList').classList.add('hidden');
  $('banner').classList.add('hidden');
  $('composerBar').classList.add('hidden');
  $('debateStage').classList.remove('hidden');
  $('debateTopicText').textContent = topic;
  $('debateMeta').innerHTML =
    `${rounds} 轮 · 正方 ${escapeHtml(modelInfo(pro).label)}` +
    `<span class="px-1.5 text-line">vs</span>反方 ${escapeHtml(modelInfo(con).label)}`;
  $('debateRoundsBox').innerHTML = '';
  renderDebateFooter();
  setStatus('辩论开始…');
  window.scrollTo({ top: 0, behavior: 'smooth' });

  try {
    for (let r = 1; r <= rounds; r++) {
      if (!debateState.running || session !== debateState.session) return;
      addRoundHeader(r);
      for (const side of ['pro', 'con']) {
        if (!debateState.running || session !== debateState.session) return;
        await speakTurn(side, r, session);
        if (!debateState.running) return;
      }
    }
    if (debateState.running && session === debateState.session) {
      await judgeDebate(session);
    }
  } finally {
    if (session === debateState.session) {
      debateState.running = false;
      setStatus('辩论结束');
      renderDebateFooter(true);
      loadUsage();
    }
  }
}

function stopDebate() {
  debateState.running = false;
  try {
    debateState.abort?.abort();
  } catch {}
  setStatus('已停止');
  renderDebateFooter(true);
  toast('辩论已停止', 'info');
}

function exitDebate() {
  if (debateState.running) stopDebate();
  debateState.active = false;
  debateState.session += 1;
  $('debateStage').classList.add('hidden');
  $('debateRoundsBox').innerHTML = '';
  $('debateFooter').innerHTML = '';
  $('composerBar').classList.remove('hidden');
  $('chatList').classList.remove('hidden');
  restoreEmpty();
  setStatus('就绪');
}

function copyDebate() {
  if (!debateState.transcript.length) {
    toast('还没有可复制的内容', 'info');
    return;
  }
  const lines = [`# 辩论：${debateState.topic}`, ''];
  lines.push(`正方：${modelInfo(debateState.models.pro).label}　反方：${modelInfo(debateState.models.con).label}`, '');
  for (const t of debateState.transcript) {
    lines.push(`## ${dLabel(t.side)} · 第 ${t.round} 轮`, '', t.content, '');
  }
  const text = lines.join('\n');
  navigator.clipboard?.writeText(text).then(
    () => toast('辩论全文已复制', 'ok'),
    () => toast('复制失败，请手动选择文本', 'error'),
  );
}

/* ============================ 模型 PK（同题对决） ============================ */

const PK_MAX = 4;
const PK_PRESETS = [
  '用 100 字解释什么是量子纠缠',
  '给一只猫写一首短诗，要有画面感',
  '一句话说清：天空为什么是蓝色的',
  '用三个比喻说明什么是递归',
  '如果时间能倒流，你想改变哪件事',
];

const pkState = {
  running: false,
  abort: null,
  session: 0,
  cols: [],
  timer: null,
  prompt: '',
  chosen: [],
};

function pkSelectable() {
  return state.models.filter((m) => state.health?.[m.id]?.ok !== false);
}

/** 自动选：优先每个分组各挑一个，凑不够再按顺序补 */
function pickPKModels(n) {
  const list = pkSelectable();
  const byGroup = new Map();
  for (const m of list) {
    const g = m.group || '其他';
    if (!byGroup.has(g)) byGroup.set(g, []);
    byGroup.get(g).push(m);
  }
  const picked = [];
  for (const arr of byGroup.values()) {
    if (picked.length >= n) break;
    picked.push(arr[0].id);
  }
  for (const m of list) {
    if (picked.length >= n) break;
    if (!picked.includes(m.id)) picked.push(m.id);
  }
  return picked.slice(0, n);
}

function openPKModal() {
  if (pkState.running) {
    toast('PK 正在跑，先等它结束或点「停止」', 'info');
    return;
  }
  if (!state.models.length) {
    toast('还没有可用模型，先去设置里同步一下', 'info');
    return;
  }
  if (!pkState.chosen?.length) pkState.chosen = pickPKModels(3);
  renderPKPresets();
  renderPKModels();
  $('pkModal').classList.remove('hidden');
  $('pkModal').classList.add('flex');
  setTimeout(() => $('pkPrompt').focus(), 60);
}

function closePKModal() {
  $('pkModal').classList.add('hidden');
  $('pkModal').classList.remove('flex');
}

function renderPKPresets() {
  const box = $('pkPresets');
  box.innerHTML = PK_PRESETS.map(
    (t) =>
      `<button type="button" data-pk-preset="${escapeHtml(t)}" class="rounded-full bg-surface-soft px-2.5 py-1 text-[11px] text-ink-soft transition hover:bg-surface-mute hover:text-ink">${escapeHtml(t)}</button>`,
  ).join('');
  box.querySelectorAll('[data-pk-preset]').forEach((b) => {
    b.addEventListener('click', () => {
      $('pkPrompt').value = b.getAttribute('data-pk-preset');
      $('pkPrompt').focus();
    });
  });
}

function renderPKModels() {
  const box = $('pkModels');
  const list = pkSelectable();
  if (!list.length) {
    box.innerHTML = '<span class="text-[11.5px] text-ink-mute">没有可用模型，先去设置里同步</span>';
    updatePKFooterInfo([]);
    return;
  }
  box.innerHTML = list
    .map((m) => {
      const on = pkState.chosen.includes(m.id);
      const cls = on
        ? 'bg-ink text-white'
        : 'bg-surface-soft text-ink-soft hover:bg-surface-mute';
      const off = state.health?.[m.id]?.ok === false;
      return `<button type="button" data-pk-model="${escapeHtml(m.id)}" title="${escapeHtml(m.id)}"
        class="rounded-full px-2.5 py-1 text-[11.5px] font-medium transition ${cls} ${off ? 'line-through opacity-50' : ''}">${escapeHtml(m.label)}</button>`;
    })
    .join('');
  box.querySelectorAll('[data-pk-model]').forEach((b) => {
    b.addEventListener('click', () => togglePKModel(b.getAttribute('data-pk-model')));
  });
  updatePKFooterInfo(pkState.chosen);
}

function togglePKModel(id) {
  const i = pkState.chosen.indexOf(id);
  if (i >= 0) {
    pkState.chosen.splice(i, 1);
  } else if (pkState.chosen.length >= PK_MAX) {
    toast(`最多同时 ${PK_MAX} 个模型`, 'info');
    return;
  } else {
    pkState.chosen.push(id);
  }
  renderPKModels();
}

function updatePKFooterInfo(chosen) {
  const n = (chosen || []).length;
  $('pkCount').textContent = `（已选 ${n} / ${PK_MAX}）`;
  $('pkEstimate').textContent =
    n < 2 ? '至少选 2 个模型' : `${n} 个模型同时作答 · 约 ${n * 150}-${n * 500} Neurons`;
}

async function startPK() {
  const prompt = ($('pkPrompt').value || '').trim();
  if (!prompt) {
    toast('先写个题目', 'error');
    return;
  }
  if (!state.configured) {
    openSettings();
    toast('请先完成模型服务配置', 'info');
    return;
  }
  const models = pkState.chosen.slice(0, PK_MAX);
  if (models.length < 2) {
    toast('至少选 2 个模型才能 PK', 'error');
    return;
  }

  closePKModal();
  pkState.session += 1;
  const session = pkState.session;
  pkState.prompt = prompt;
  pkState.running = true;
  pkState.abort = new AbortController();

  enterPKStage(prompt, models);
  startPKTimer();

  await Promise.allSettled(pkState.cols.map((col) => runPKOne(col, session)));
  if (session !== pkState.session) return;

  stopPKTimer();
  pkState.running = false;
  finishPK();
}

function enterPKStage(prompt, models) {
  $('emptyState').classList.add('hidden');
  $('chatList').classList.add('hidden');
  $('composerBar').classList.add('hidden');
  $('pkStage').classList.remove('hidden');

  $('pkPromptText').textContent = prompt;
  $('pkMeta').textContent = `${models.length} 个模型 · 同时作答 · 互不影响（不带上下文）`;

  const board = $('pkBoard');
  board.innerHTML = '';
  // 按参赛数量分栏：2/4 个走两栏，3 个走三栏，窄屏一律单栏
  const n = models.length;
  board.className = 'grid items-stretch gap-3 grid-cols-1 ' + (n === 3 ? 'sm:grid-cols-3' : 'sm:grid-cols-2');

  // PK 要比对，临时放宽内容区
  const scroller = $('scroller');
  scroller.classList.remove('max-w-3xl');
  scroller.classList.add('max-w-5xl');

  pkState.cols = models.map((id, i) => createPKColumn(id, i));
  board.append(...pkState.cols.map((c) => c.el));

  $('pkFooter').innerHTML = `<button id="btnPKStop" type="button"
    class="rounded-xl bg-ink px-3.5 py-1.5 text-[12.5px] font-medium text-white transition hover:bg-ink/80">停止 PK</button>`;
  $('btnPKStop').addEventListener('click', stopPK);

  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function createPKColumn(modelId, index) {
  const info = modelInfo(modelId);
  const el = document.createElement('div');
  el.className = 'flex flex-col rounded-2xl bg-surface-soft/60 p-3.5 ring-1 ring-line';
  el.innerHTML = `
    <div class="mb-2 flex items-center gap-2">
      <span class="grid h-6 w-6 shrink-0 place-items-center rounded-lg bg-ink text-[11px] font-semibold text-white">${String.fromCharCode(65 + index)}</span>
      <div class="min-w-0 flex-1">
        <div class="truncate text-[13px] font-medium leading-snug text-ink">${escapeHtml(info.label)}</div>
        <div class="truncate text-[10.5px] leading-snug text-ink-mute">${escapeHtml(info.vendor || info.group || info.desc || '')}</div>
      </div>
      <span class="pk-badge shrink-0 rounded-md bg-white px-1.5 py-0.5 text-[10px] font-medium text-ink-mute ring-1 ring-line">排队中</span>
    </div>
    <div class="pk-reason hidden"></div>
    <div class="pk-body md min-h-[96px] text-[13.5px] leading-[1.72] text-ink"></div>
    <div class="pk-stat mt-2.5 border-t border-line pt-2 font-mono text-[10.5px] text-ink-mute">等待响应…</div>
  `;

  const col = {
    id: modelId,
    index,
    el,
    body: el.querySelector('.pk-body'),
    badge: el.querySelector('.pk-badge'),
    statEl: el.querySelector('.pk-stat'),
    reasonBox: el.querySelector('.pk-reason'),
    text: '',
    reasoning: '',
    t0: performance.now(),
    ttft: 0,
    totalMs: 0,
    state: 'queued',
    pending: false,
    failed: null,
  };

  col.paintReasoning = function () {
    if (!this.reasoning.trim()) return;
    if (this.reasonBox.dataset.on !== '1') {
      this.reasonBox.dataset.on = '1';
      this.reasonBox.classList.remove('hidden');
      this.reasonBox.innerHTML = `<details class="mb-2 rounded-lg bg-white/70 px-2.5 py-1.5 ring-1 ring-line">
        <summary class="cursor-pointer select-none text-[11px] text-ink-mute">思考过程</summary>
        <div class="pk-reason-text mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-ink-mute"></div>
      </details>`;
    }
    const box = this.reasonBox.querySelector('.pk-reason-text');
    if (box) box.textContent = this.reasoning;
  };

  col.paint = function () {
    this.paintReasoning();
    if (!this.text) return;
    this.body.innerHTML = renderMarkdown(this.text, this.state === 'run');
  };

  col.schedule = function () {
    if (this.pending) return;
    this.pending = true;
    const me = this;
    setTimeout(
      () => {
        me.pending = false;
        me.paint();
      },
      this.text.length > 4000 ? 180 : 70,
    );
  };

  return col;
}

async function runPKOne(col, session) {
  const adapter = {
    push(delta) {
      if (!col.ttft) col.ttft = (performance.now() - col.t0) / 1000;
      col.state = 'run';
      col.text += delta;
      col.schedule();
    },
    pushReasoning(r) {
      col.reasoning += r;
      col.schedule();
    },
    fail(err) {
      col.failed = err;
    },
    setMeta() {},
  };

  const markFail = (message) => {
    col.state = 'fail';
    col.badge.textContent = '失败';
    col.badge.className =
      'pk-badge shrink-0 rounded-md bg-rose-50 px-1.5 py-0.5 text-[10px] font-medium text-rose-700 ring-1 ring-rose-200/70';
    if (!col.text.trim()) {
      col.text = `（${message}）`;
      col.paint();
    }
    updatePKStat(col);
  };

  try {
    const out = await runChat(
      adapter,
      { message: pkState.prompt, model: col.id, history: [], context_rounds: 0 },
      pkState.abort.signal,
    );
    if (session !== pkState.session) return;

    if (out.aborted) {
      col.state = 'stop';
      col.badge.textContent = '已停止';
      col.badge.className =
        'pk-badge shrink-0 rounded-md bg-surface-mute px-1.5 py-0.5 text-[10px] font-medium text-ink-soft';
    } else if (out.error) {
      markFail(out.error.message || '调用失败');
      return;
    } else {
      col.state = 'done';
      col.text = out.answer || col.text;
      col.totalMs = performance.now() - col.t0;
      col.badge.textContent = '完成';
      col.badge.className =
        'pk-badge shrink-0 rounded-md bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 ring-1 ring-emerald-200/70';
      col.paint();
    }
  } catch (e) {
    if (session !== pkState.session) return;
    markFail(e?.message || '请求失败');
    return;
  }
  updatePKStat(col);
}

function updatePKStat(col) {
  const elapsed = (col.totalMs || performance.now() - col.t0) / 1000;
  const chars = col.text.length;
  const parts = [];
  if (col.ttft) parts.push(`首字 ${col.ttft.toFixed(1)}s`);

  if (col.state === 'done') {
    parts.push(`用时 ${elapsed.toFixed(1)}s`);
    if (chars) parts.push(`${chars} 字`);
    if (chars && elapsed > 0.3) parts.push(`${Math.round(chars / elapsed)} 字/秒`);
  } else if (col.state === 'run') {
    parts.push(`计时 ${elapsed.toFixed(1)}s`);
    parts.push(`${chars} 字`);
  } else if (col.state === 'fail') {
    parts.push(`失败于 ${elapsed.toFixed(1)}s`);
  } else if (col.state === 'stop') {
    parts.push(`停在 ${elapsed.toFixed(1)}s`);
  } else {
    parts.push('等待响应…');
  }
  col.statEl.textContent = parts.join(' · ');
}

function startPKTimer() {
  stopPKTimer();
  pkState.timer = setInterval(() => {
    for (const col of pkState.cols) {
      if (col.state === 'run' || col.state === 'queued') updatePKStat(col);
    }
  }, 150);
}

function stopPKTimer() {
  if (pkState.timer) clearInterval(pkState.timer);
  pkState.timer = null;
}

function markPKBadge(col, text, cls) {
  const tag = document.createElement('span');
  tag.className = `shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-medium ring-1 ${cls}`;
  tag.textContent = text;
  col.badge.after(tag);
}

function finishPK() {
  const cols = pkState.cols;
  cols.forEach(updatePKStat);

  const done = cols.filter((c) => c.state === 'done' && c.text.trim());
  if (done.length >= 2) {
    const fastest = done.reduce((a, b) => (a.totalMs <= b.totalMs ? a : b));
    const longest = done.reduce((a, b) => (a.text.length >= b.text.length ? a : b));
    const shortest = done.reduce((a, b) => (a.text.length <= b.text.length ? a : b));

    markPKBadge(fastest, '最快', 'bg-amber-50 text-amber-700 ring-amber-200/70');
    if (longest !== fastest) markPKBadge(longest, '最长', 'bg-surface-mute text-ink-soft ring-line');
    if (shortest !== fastest && shortest !== longest) {
      markPKBadge(shortest, '最简', 'bg-surface-mute text-ink-soft ring-line');
    }
    $('pkMeta').textContent = `最快：${modelInfo(fastest.id).label}（${(fastest.totalMs / 1000).toFixed(1)}s）· 字数最多：${modelInfo(longest.id).label}（${longest.text.length} 字）`;
  } else if (!done.length) {
    $('pkMeta').textContent = '这一轮没有拿到有效回答，换个模型再试一次';
  }

  $('pkFooter').innerHTML = `
    <button id="btnPKAgain" type="button" class="rounded-xl bg-ink px-3.5 py-1.5 text-[12.5px] font-medium text-white transition hover:bg-ink/80">再来一题</button>
    <button id="btnPKCopy" type="button" class="rounded-xl bg-surface-mute px-3 py-1.5 text-[12.5px] font-medium text-ink transition hover:bg-line">复制全部</button>
    <button id="btnPKExit" type="button" class="rounded-xl px-3 py-1.5 text-[12.5px] font-medium text-ink-soft transition hover:bg-surface-mute">回到对话</button>`;
  $('btnPKAgain').addEventListener('click', () => {
    exitPK();
    openPKModal();
  });
  $('btnPKCopy').addEventListener('click', copyPKAll);
  $('btnPKExit').addEventListener('click', exitPK);
}

function copyPKAll() {
  const lines = [`# 模型 PK · ${pkState.prompt}`, ''];
  for (const c of pkState.cols) {
    const t = c.text.trim();
    lines.push(`## ${modelInfo(c.id).label}`, t || '（无内容）', '');
  }
  const text = lines.join('\n');
  navigator.clipboard?.writeText(text).then(
    () => toast('已复制全部回答', 'ok'),
    () => toast('复制失败，请手动选择文本', 'error'),
  );
}

function stopPK() {
  pkState.abort?.abort();
  pkState.running = false;
  stopPKTimer();
}

function exitPK() {
  stopPK();
  pkState.session += 1;
  $('pkStage').classList.add('hidden');
  $('pkBoard').innerHTML = '';
  $('pkFooter').innerHTML = '';
  const scroller = $('scroller');
  scroller.classList.remove('max-w-5xl');
  scroller.classList.add('max-w-3xl');
  $('chatList').classList.remove('hidden');
  $('composerBar').classList.remove('hidden');
  restoreEmpty();
}

/* ============================ 创作台（图片 / 视频） ============================ */

/**
 * 全程 0 对话 token：
 *   - 请求只带一小段 prompt，后端不带 system、不带 history
 *   - 结果只存在浏览器里（data URL / blob），从不回写对话历史
 *   - 同提示词同参数再点一次，直接用上次结果（cache），连 Neurons 也不花
 */

const MEDIA_PRESETS = {
  image: [
    '黄昏的东京街头，霓虹倒映在湿漉漉的柏油路上，电影质感',
    '一只穿宇航服的橘猫漂浮在星云里，扁平插画风',
    '极简白色房间，一束光斜切过墙面，建筑摄影',
    'Chinese ink painting of misty mountains, minimal, lots of negative space',
  ],
  video: [
    '海浪拍打黑色礁石，慢镜头，晨雾',
    '云层在雪山上方流动，延时摄影',
    'neon rain in a cyberpunk alley, camera slowly pushes in',
  ],
};

// 本地扩写用的风格词：纯规则拼接，不调用任何模型
const MEDIA_STYLES = ['电影质感', '柔和自然光', '浅景深', '高细节', '35mm 胶片颗粒', '青橙色调'];

// 分镜节奏：把一句 prompt 拆成「开场→推进→特写→收尾」，看起来才像一段片子
const STORY_BEATS = {
  3: ['远景开场', '镜头缓慢推近主体', '拉远收尾'],
  4: ['远景开场', '镜头缓慢推近', '主体特写', '拉远收尾'],
  6: ['远景开场', '镜头缓慢推近', '主体入画', '细节特写', '视角缓缓抬升', '拉远收尾'],
  8: ['远景开场', '镜头缓慢推近', '主体入画', '细节特写', '光影变化', '视角缓缓抬升', '环绕主体', '拉远收尾'],
};

const SEC_PER_FRAME = 1.8; // 每张分镜停留时长，决定成片长度

const mediaState = {
  active: false,
  kind: 'image', // image | video
  models: [],
  model: '',
  size: '',
  steps: 0,
  count: 1,
  frames: 4,
  duration: 6,
  busy: false,
  aborted: false,
  abort: null,
  items: [],
  cache: new Map(), // 同提示词复用，省 Neurons
  seq: 0,
};

const fmtBytes = (n) =>
  n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`;

function currentMediaModel() {
  return mediaState.models.find((m) => m.id === mediaState.model) || null;
}

/* ---------------- 舞台进出 ---------------- */

async function openMediaStage() {
  if (state.streaming) stopStreaming();
  mediaState.active = true;
  $('emptyState').classList.add('hidden');
  $('chatList').classList.add('hidden');
  $('composerBar').classList.add('hidden');
  $('mediaStage').classList.remove('hidden');

  const scroller = $('scroller');
  scroller.classList.remove('max-w-3xl');
  scroller.classList.add('max-w-4xl');

  renderMediaPresets();
  await loadMediaModels();
  renderMediaControls();
  renderMediaGrid();
  renderMediaFooter();
  window.scrollTo({ top: 0, behavior: 'smooth' });
  setTimeout(() => $('mediaPrompt')?.focus(), 80);
}

function exitMediaStage() {
  if (!mediaState.active) return;
  if (mediaState.busy) stopMedia();
  mediaState.active = false;
  $('mediaStage').classList.add('hidden');
  const scroller = $('scroller');
  scroller.classList.remove('max-w-4xl');
  scroller.classList.add('max-w-3xl');
  $('chatList').classList.remove('hidden');
  $('composerBar').classList.remove('hidden');
  restoreEmpty();
}

async function loadMediaModels() {
  try {
    const r = await fetch('/api/media/models');
    const j = await r.json();
    if (j?.ok && Array.isArray(j.models) && j.models.length) {
      mediaState.models = j.models;
      return;
    }
  } catch {}
  // 接口不通也让界面能用（后端仍会兜底到默认模型）
  mediaState.models = [
    { id: '@cf/black-forest-labs/flux-1-schnell', label: 'FLUX.1 Schnell', kind: 'image', cost: '最省', desc: '' },
  ];
}

/* ---------------- 控件渲染 ---------------- */

function syncMediaTabs() {
  $('mediaKindTabs')
    .querySelectorAll('[data-kind]')
    .forEach((b) => {
      const on = b.dataset.kind === mediaState.kind;
      b.className =
        'flex-1 rounded-lg px-3 py-1.5 text-[12.5px] font-medium transition ' +
        (on ? 'bg-surface text-ink shadow-[0_1px_3px_rgba(0,0,0,.07)]' : 'text-ink-soft hover:text-ink');
    });
}

function renderMediaPresets() {
  const box = $('mediaPresets');
  box.innerHTML = '';
  (MEDIA_PRESETS[mediaState.kind] || []).forEach((p) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className =
      'max-w-full truncate rounded-full bg-surface-soft px-2.5 py-1 text-[11px] text-ink-soft transition hover:bg-surface-mute hover:text-ink';
    b.textContent = p;
    b.title = p;
    b.onclick = () => {
      $('mediaPrompt').value = p;
      updateMediaTip();
    };
    box.appendChild(b);
  });
}

function renderMediaControls() {
  syncMediaTabs();
  const isVideo = mediaState.kind === 'video';
  const list = mediaState.models.filter((m) => m.kind === mediaState.kind);

  // 模型
  const sel = $('mediaModel');
  const opts = isVideo
    ? [`<option value="storyboard">分镜动画 · 最省（浏览器合成）</option>`].concat(
        list.map((m) => `<option value="${m.id}">${escapeHtml(m.label)} · ${escapeHtml(m.cost || '')}</option>`),
      )
    : list.map((m) => `<option value="${m.id}">${escapeHtml(m.label)} · ${escapeHtml(m.cost || '')}</option>`);
  sel.innerHTML = opts.join('');
  if (![...sel.options].some((o) => o.value === mediaState.model)) {
    mediaState.model = sel.options[0]?.value || '';
  }
  sel.value = mediaState.model;

  const m = currentMediaModel();
  const storyboard = isVideo && mediaState.model === 'storyboard';
  const nativeVideo = isVideo && !storyboard;

  // 尺寸 / 画幅
  const sizeSel = $('mediaSize');
  if (storyboard) {
    const aspects = ['16:9', '9:16', '1:1'];
    sizeSel.innerHTML = aspects.map((a) => `<option value="${a}">画幅 ${a}</option>`).join('');
    if (!aspects.includes(mediaState.size)) mediaState.size = '16:9';
    sizeSel.value = mediaState.size;
    sizeSel.classList.remove('hidden');
  } else if (m?.sizes?.length) {
    sizeSel.innerHTML = m.sizes.map((s) => `<option value="${s}">${s.replace('x', ' × ')}</option>`).join('');
    if (!m.sizes.includes(mediaState.size)) mediaState.size = m.sizes[0];
    sizeSel.value = mediaState.size;
    sizeSel.classList.remove('hidden');
  } else {
    mediaState.size = '';
    sizeSel.classList.add('hidden');
  }

  // 步数（只对支持的模型显示）
  const stepSel = $('mediaSteps');
  if (m?.steps?.options?.length) {
    stepSel.innerHTML = m.steps.options.map((n) => `<option value="${n}">${n} 步</option>`).join('');
    if (!m.steps.options.includes(mediaState.steps)) mediaState.steps = m.steps.def;
    stepSel.value = String(mediaState.steps);
    stepSel.classList.remove('hidden');
  } else {
    mediaState.steps = 0;
    stepSel.classList.add('hidden');
  }

  // 第三格：张数 / 帧数 / 时长（同一位置，按模式切换语义，少一个控件少一分犹豫）
  const ex = $('mediaExtra');
  if (storyboard) {
    ex.innerHTML = [3, 4, 6, 8].map((n) => `<option value="${n}">${n} 帧</option>`).join('');
    if (![3, 4, 6, 8].includes(mediaState.frames)) mediaState.frames = 4;
    ex.value = String(mediaState.frames);
  } else if (nativeVideo) {
    const ds = m?.durations?.length ? m.durations : [6, 8];
    ex.innerHTML = ds.map((n) => `<option value="${n}">${n} 秒</option>`).join('');
    if (!ds.includes(mediaState.duration)) mediaState.duration = ds[0];
    ex.value = String(mediaState.duration);
  } else {
    ex.innerHTML = [1, 2, 4].map((n) => `<option value="${n}">出图 ${n} 张</option>`).join('');
    if (![1, 2, 4].includes(mediaState.count)) mediaState.count = 1;
    ex.value = String(mediaState.count);
  }
  ex.classList.remove('hidden');

  updateMediaTip();
}

function updateMediaTip() {
  const m = currentMediaModel();
  const isVideo = mediaState.kind === 'video';
  const storyboard = isVideo && mediaState.model === 'storyboard';
  let t = '';

  if (storyboard) {
    const n = mediaState.frames;
    t = `连出 ${n} 张同题分镜（= ${n} 次出图），在浏览器里合成约 ${Math.round(n * SEC_PER_FRAME)} 秒的 WebM。`;
  } else if (isVideo) {
    t = `${m?.desc || ''}第三方模型，按秒计费，多数免费账户跑不通；失败会自动提示改用分镜动画。`;
  } else if (m) {
    t = `${m.desc || ''}${m.sizes?.length ? '' : ' · 尺寸固定 1024×1024'}${m.steps ? ' · 步数越低越快越省' : ''}。`;
  }

  const chars = ($('mediaPrompt')?.value || '').length;
  $('mediaTip').innerHTML = `${escapeHtml(t)}提示词 ${chars}/600 字，只发这一小段，不带任何上下文。<span id="mediaProgress" class="ml-1 font-medium text-ink"></span>`;
}

/* ---------------- 结果卡片 ---------------- */

function mediaFileName(item) {
  const ext =
    item.kind === 'video'
      ? item.mime?.includes('mp4')
        ? 'mp4'
        : 'webm'
      : item.mime?.includes('jpeg')
        ? 'jpg'
        : item.mime?.includes('webp')
          ? 'webp'
          : 'png';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return `ai-${item.kind}-${stamp}.${ext}`;
}

function downloadMedia(item) {
  const a = document.createElement('a');
  a.href = item.src;
  a.download = mediaFileName(item);
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function renderMediaCard(item) {
  const fig = document.createElement('figure');
  fig.className = 'overflow-hidden rounded-2xl bg-surface ring-1 ring-line';

  const media =
    item.kind === 'video'
      ? `<video src="${item.src}" class="block w-full bg-black" controls loop muted playsinline preload="metadata"></video>`
      : `<img src="${item.src}" alt="" loading="lazy" decoding="async" class="block w-full">`;

  const strip = item.frames?.length
    ? `<div class="flex gap-1 overflow-x-auto border-t border-line p-1.5">${item.frames
        .map(
          (f, i) =>
            `<img src="${f}" alt="" loading="lazy" decoding="async" class="h-11 w-11 shrink-0 cursor-pointer rounded object-cover ring-1 ring-line" data-frame="${i}" title="第 ${i + 1} 帧">`,
        )
        .join('')}</div>`
    : '';

  fig.innerHTML = `${media}${strip}
    <figcaption class="space-y-1.5 px-3 py-2.5">
      <div class="line-clamp-2 text-[12px] leading-relaxed text-ink-soft">${escapeHtml(item.prompt || '')}</div>
      <div class="flex flex-wrap items-center gap-1.5 text-[10.5px] text-ink-mute">
        <span class="rounded bg-surface-soft px-1.5 py-0.5 font-medium text-ink-soft">${escapeHtml(item.label || '')}</span>
        <span class="rounded bg-surface-soft px-1.5 py-0.5 font-mono">0 token</span>
        ${item.ms ? `<span class="tabular-nums">${(item.ms / 1000).toFixed(1)}s</span>` : ''}
        ${item.bytes ? `<span class="tabular-nums">${fmtBytes(item.bytes)}</span>` : ''}
        ${item.note ? `<span>${escapeHtml(item.note)}</span>` : ''}
      </div>
      <div class="flex items-center gap-1.5 pt-0.5">
        <button type="button" data-act="dl"
          class="rounded-md bg-surface-mute px-2 py-1 text-[11px] font-medium text-ink transition hover:bg-line">下载</button>
        <button type="button" data-act="copy"
          class="rounded-md px-1.5 py-1 text-[11px] text-ink-mute transition hover:bg-surface-mute hover:text-ink">复制提示词</button>
        <button type="button" data-act="rm"
          class="ml-auto rounded-md px-1.5 py-1 text-[11px] text-ink-mute transition hover:bg-surface-mute hover:text-ink">删除</button>
      </div>
    </figcaption>`;

  fig.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (btn) {
      const act = btn.dataset.act;
      if (act === 'dl') downloadMedia(item);
      if (act === 'copy') {
        navigator.clipboard?.writeText(item.prompt || '').then(
          () => toast('提示词已复制', 'ok'),
          () => toast('复制失败，请手动选择', 'error'),
        );
      }
      if (act === 'rm') {
        mediaState.items = mediaState.items.filter((x) => x.id !== item.id);
        renderMediaGrid();
        renderMediaFooter();
      }
      return;
    }
    // 点分镜缩略图 → 单独下载那一帧
    const fr = e.target.closest('[data-frame]');
    if (fr) {
      const idx = Number(fr.dataset.frame);
      downloadMedia({ kind: 'image', mime: 'image/png', src: item.frames[idx] });
    }
  });

  return fig;
}

function renderMediaGrid() {
  const grid = $('mediaGrid');
  grid.innerHTML = '';
  mediaState.items.forEach((it) => grid.appendChild(renderMediaCard(it)));
}

function renderMediaFooter() {
  const box = $('mediaFooter');
  const n = mediaState.items.length;
  box.innerHTML = `
    <button id="btnMediaBack" type="button"
      class="rounded-xl bg-ink px-3.5 py-1.5 text-[12.5px] font-medium text-white transition hover:bg-ink/80">回到对话</button>
    ${
      n
        ? `<button id="btnMediaClear" type="button"
             class="rounded-xl px-3 py-1.5 text-[12.5px] font-medium text-ink-soft transition hover:bg-surface-mute">清空 ${n} 个结果</button>`
        : ''
    }
    <span class="ml-auto text-[11px] text-ink-mute">本次 ${n} 个 · 对话 token 消耗 0</span>`;

  $('btnMediaBack').onclick = exitMediaStage;
  const clr = $('btnMediaClear');
  if (clr) {
    clr.onclick = () => {
      mediaState.items.forEach((it) => {
        if (it.src?.startsWith('blob:')) URL.revokeObjectURL(it.src);
      });
      mediaState.items = [];
      renderMediaGrid();
      renderMediaFooter();
    };
  }
}

function addMediaItem(item) {
  item.id = `m${++mediaState.seq}`;
  mediaState.items.unshift(item);

  const grid = $('mediaGrid');
  if (grid) {
    // 增量插入，别整组重建：每张图都是 1~2MB 的 data URL，
    // 全量 innerHTML 拼接会把主线程按在地上，表现就是页面卡到打不了字。
    grid.prepend(renderMediaCard(item));
    // 结果里是整张图的 data URL，留太多会把内存吃满；只保留最近 12 个
    while (mediaState.items.length > 12) {
      const dropped = mediaState.items.pop();
      if (dropped?.src?.startsWith('blob:')) URL.revokeObjectURL(dropped.src);
      grid.lastElementChild?.remove();
    }
  } else {
    renderMediaGrid();
  }
  renderMediaFooter();
}

/** 复用缓存也设上限，避免把整场会话的图都攒在内存里 */
function rememberMedia(key, item) {
  mediaState.cache.set(key, item);
  if (mediaState.cache.size > 12) {
    const oldest = mediaState.cache.keys().next().value;
    mediaState.cache.delete(oldest);
  }
}

/* ---------------- 交互 ---------------- */

function setMediaBusy(busy, label) {
  mediaState.busy = Boolean(busy);
  const btn = $('btnMediaGen');
  if (btn) {
    // 忙时按钮固定显示「停止」：进度放在提示行，避免按钮宽度来回跳
    btn.textContent = busy ? '停止' : '生成';
    btn.className =
      'rounded-xl px-3.5 py-1.5 text-[12.5px] font-medium text-white transition ' +
      (busy ? 'bg-rose-600 hover:bg-rose-700' : 'bg-ink hover:bg-ink/80 disabled:cursor-not-allowed disabled:opacity-50');
  }
  const prog = $('mediaProgress');
  if (prog) prog.textContent = busy ? label || '处理中…' : '';
  ['mediaModel', 'mediaSize', 'mediaSteps', 'mediaExtra', 'btnMediaExpand', 'btnMediaBack'].forEach((id) => {
    const el = $(id);
    if (!el) return;
    el.disabled = Boolean(busy);
    // 用内联样式而不是 Tailwind 类：CDN 版按需生成，class 切换瞬间可能还没这条规则
    el.style.opacity = busy ? '0.5' : '';
  });
}

function stopMedia() {
  mediaState.aborted = true;
  mediaState.abort?.abort();
}

function switchMediaKind(kind) {
  if (mediaState.busy || mediaState.kind === kind) return;
  mediaState.kind = kind;
  mediaState.model = ''; // 让 renderMediaControls 挑该模式的默认项
  renderMediaPresets();
  renderMediaControls();
}

function expandMediaPrompt() {
  const ta = $('mediaPrompt');
  const base = ta.value.trim();
  if (!base) {
    ta.focus();
    toast('先写一句画面描述，再来扩写', 'error');
    return;
  }
  const pool = MEDIA_STYLES.filter((s) => !base.includes(s)).sort(() => Math.random() - 0.5);
  const add = pool.slice(0, 3);
  if (!add.length) {
    toast('风格词已经够全了', 'ok');
    return;
  }
  ta.value = `${base}，${add.join('，')}`.slice(0, 600);
  updateMediaTip();
  toast('已补 3 个风格词 · 本地规则，0 消耗', 'ok');
}

/* ---------------- 生成 ---------------- */

async function requestMedia(body) {
  const r = await fetch('/api/media', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: mediaState.abort?.signal,
  });
  const j = await r.json().catch(() => null);
  if (!j) throw Object.assign(new Error(`服务器返回异常（HTTP ${r.status}）`), { code: 'BAD_RESPONSE' });
  if (!j.ok) {
    throw Object.assign(new Error(j.error?.message || '生成失败，请稍后再试'), {
      code: j.error?.code || 'MEDIA_FAIL',
      detail: j.error?.detail || '',
    });
  }
  return j;
}

function handleMediaError(e) {
  if (e?.name === 'AbortError' || mediaState.aborted) {
    toast('已停止', 'ok');
    return;
  }
  toast(e?.message || '生成失败，稍后再试', 'error');
  if (e?.detail) console.warn('[media]', e.detail);
}

async function startMedia() {
  if (mediaState.busy) return;
  const prompt = $('mediaPrompt').value.trim();
  if (!prompt) {
    toast('先写一句画面描述', 'error');
    $('mediaPrompt').focus();
    return;
  }

  mediaState.aborted = false;
  mediaState.abort = new AbortController();

  if (mediaState.kind === 'video' && mediaState.model === 'storyboard') return genStoryboard(prompt);
  if (mediaState.kind === 'video') return genNativeVideo(prompt);
  return genImages(prompt);
}

async function genImages(prompt) {
  const n = mediaState.count;
  const key = ['image', mediaState.model, mediaState.size, mediaState.steps, prompt].join('|');

  // 同参数重复生成：直接复用，一次 Neurons 都不再花
  if (n === 1 && mediaState.cache.has(key)) {
    addMediaItem({ ...mediaState.cache.get(key), note: '复用上次结果 · 0 消耗' });
    toast('同提示词已生成过，直接复用 · 本次 0 消耗', 'ok');
    return;
  }

  try {
    for (let i = 0; i < n; i++) {
      if (mediaState.aborted) break;
      setMediaBusy(true, n > 1 ? `出图 ${i + 1}/${n}` : '出图中…');
      const j = await requestMedia({
        kind: 'image',
        model: mediaState.model,
        prompt,
        size: mediaState.size,
        steps: mediaState.steps,
      });
      const item = {
        kind: 'image',
        src: j.data_url || j.url,
        mime: j.mime,
        prompt: j.prompt,
        label: j.label,
        ms: j.ms,
        bytes: j.bytes,
      };
      if (n === 1) rememberMedia(key, item);
      addMediaItem(item);
    }
  } catch (e) {
    handleMediaError(e);
  } finally {
    setMediaBusy(false);
  }
}

async function genStoryboard(prompt) {
  const n = mediaState.frames;
  const beats = STORY_BEATS[n] || STORY_BEATS[4];
  const frames = [];

  try {
    for (let i = 0; i < n; i++) {
      if (mediaState.aborted) break;
      setMediaBusy(true, `分镜 ${i + 1}/${n}`);
      const j = await requestMedia({
        kind: 'image',
        model: '', // 用后端默认图片模型：最便宜那一档
        prompt: `${prompt}，${beats[i]}`,
        size: '',
        steps: 4,
      });
      frames.push(j.data_url || j.url);
    }
    if (!frames.length) return;

    setMediaBusy(true, '合成中…');
    let blob = null;
    try {
      blob = await stitchFramesToVideo(frames, mediaState.size, (p) =>
        setMediaBusy(true, `合成 ${Math.round(p * 100)}%`),
      );
    } catch (e) {
      // 浏览器不支持录制 → 至少把分镜留下，别让用户白花额度
      frames.forEach((src, i) =>
        addMediaItem({
          kind: 'image',
          src,
          mime: 'image/png',
          prompt,
          label: `分镜 ${i + 1}/${frames.length}`,
          ms: 0,
          bytes: 0,
          note: '浏览器不支持本地合成，已保留单帧',
        }),
      );
      toast('这个浏览器不支持本地合成视频，已保留分镜图', 'error');
      return;
    }

    addMediaItem({
      kind: 'video',
      src: URL.createObjectURL(blob),
      mime: blob.type || 'video/webm',
      prompt,
      label: `分镜动画 · ${frames.length} 帧`,
      ms: 0,
      bytes: blob.size,
      frames,
      note: `${frames.length} 张分镜合成 · 约 ${Math.round(frames.length * SEC_PER_FRAME)} 秒`,
    });
  } catch (e) {
    handleMediaError(e);
  } finally {
    setMediaBusy(false);
  }
}

async function genNativeVideo(prompt) {
  setMediaBusy(true, '视频生成中…');
  try {
    const j = await requestMedia({
      kind: 'video',
      model: mediaState.model,
      prompt,
      size: mediaState.size,
      duration: mediaState.duration,
    });
    addMediaItem({
      kind: j.kind || 'video',
      src: j.data_url || j.url,
      mime: j.mime,
      prompt: j.prompt,
      label: j.label,
      ms: j.ms,
      bytes: j.bytes,
      note: j.ms ? `${Math.round(j.ms / 1000)} 秒生成` : '',
    });
  } catch (e) {
    handleMediaError(e);
  } finally {
    setMediaBusy(false);
  }
}

/* ---------------- 浏览器端合成 WebM（分镜 → 视频） ---------------- */

function loadImageEl(src) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => res(img);
    img.onerror = () => rej(new Error('分镜图载入失败'));
    img.src = src;
  });
}

function pickRecorderMime() {
  if (!window.MediaRecorder) return '';
  const list = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4'];
  for (const t of list) {
    try {
      if (MediaRecorder.isTypeSupported(t)) return t;
    } catch {}
  }
  return '';
}

/** cover 裁剪 + 缓慢推拉，剪出来才有"镜头感"而不是幻灯片 */
function drawKenBurns(ctx, img, W, H, idx, u) {
  const zoom = idx % 2 === 0 ? 1.02 + 0.09 * u : 1.11 - 0.09 * u;
  const scale = Math.max(W / img.naturalWidth, H / img.naturalHeight) * zoom;
  const dw = img.naturalWidth * scale;
  const dh = img.naturalHeight * scale;
  const dx = (W - dw) / 2 + (idx % 2 ? -16 * u : 16 * u);
  const dy = (H - dh) / 2;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, W, H);
  ctx.drawImage(img, dx, dy, dw, dh);
}

async function stitchFramesToVideo(srcs, aspect, onProgress) {
  if (!window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream) {
    throw new Error('NO_RECORDER');
  }
  const imgs = await Promise.all(srcs.map(loadImageEl));
  const [aw, ah] = String(aspect || '16:9')
    .split(':')
    .map((n) => Number(n) || 16);
  const W = 1280;
  const H = Math.round((W * (ah || 9)) / (aw || 16) / 2) * 2;

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('NO_CANVAS');

  const stream = canvas.captureStream(30);
  const mime = pickRecorderMime();
  const rec = new MediaRecorder(
    stream,
    mime ? { mimeType: mime, videoBitsPerSecond: 4_500_000 } : { videoBitsPerSecond: 4_500_000 },
  );
  const chunks = [];
  rec.ondataavailable = (e) => {
    if (e.data && e.data.size) chunks.push(e.data);
  };
  const stopped = new Promise((res) => {
    rec.onstop = res;
  });
  rec.start(120);

  const per = SEC_PER_FRAME;
  const fade = 0.55;
  const total = imgs.length * per;
  const t0 = performance.now();

  await new Promise((resolve) => {
    const paint = () => {
      const t = (performance.now() - t0) / 1000;
      if (t >= total) {
        resolve();
        return;
      }
      const i = Math.min(imgs.length - 1, Math.floor(t / per));
      const u = (t - i * per) / per;
      drawKenBurns(ctx, imgs[i], W, H, i, u);

      // 末尾交叉淡入下一帧
      if (i + 1 < imgs.length && u > 1 - fade / per) {
        const a = Math.min(1, Math.max(0, (u - (1 - fade / per)) / (fade / per)));
        ctx.globalAlpha = a;
        drawKenBurns(ctx, imgs[i + 1], W, H, i + 1, 0);
        ctx.globalAlpha = 1;
      }

      onProgress?.(Math.min(1, t / total));
      requestAnimationFrame(paint);
    };
    requestAnimationFrame(paint);
  });

  rec.stop();
  await stopped;
  stream.getTracks().forEach((tr) => tr.stop());

  const blob = new Blob(chunks, { type: (mime || 'video/webm').split(';')[0] || 'video/webm' });
  if (!blob.size) throw new Error('EMPTY_RECORDING');
  return blob;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function bootstrap() {
  // 交互优先：先把按钮和输入框绑上，再去拉数据。
  // 以前是「所有网络请求 await 完才绑事件」——接口一慢或挂住，整页就哑了：
  // 输入框打不进字、回车发不出去、按钮全点不动，只能刷新/重启浏览器。
  // 命脉优先：聊天框的回车 / 发送 / 清空必须先活过来
  try {
    bindCoreControls();
  } catch (e) {
    console.error('[core] 绑定聊天框失败', e);
  }
  // 其余交互：某个元素缺失只会让那一块失效，不会连累整页
  try {
    bindEvents();
  } catch (e) {
    console.error('[bind] 部分交互未绑定', e);
  }
  try {
    renderSuggestions();
  } catch {}

  // 本地偏好不依赖网络，立刻生效
  const savedCtx = localStorage.getItem(LS.context);
  const ctxNum = Number(savedCtx);
  state.contextRounds = savedCtx === null || !CTX_OPTIONS.some((o) => o.v === ctxNum) ? 4 : ctxNum;
  updateContextUI();

  // 登录态最多等 2.5 秒；超时先按游客渲染，等它回来了再重排一次
  let meDone = false;
  const me = loadAuthMe()
    .then(() => (meDone = true))
    .catch(() => (meDone = true));
  await Promise.race([me, sleep(2500)]);
  loadHistory();

  if (!meDone) me.then(() => afterAuthChange()).catch(() => {});

  // 模型 / 配置并行拉，各自失败互不影响
  await Promise.allSettled([
    loadModels().catch(() => {
      state.models = [];
      state.model = '@cf/meta/llama-3.1-8b-instruct';
      $('modelSelect').innerHTML = `<option>${state.model}</option>`;
    }),
    loadConfig(),
  ]);

  renderHistory();
  loadUsage(); // 不阻塞首屏

  // Agent 跨页续跑（上次 goto 跳转中断的任务）
  try {
    resumeAgentRun();
  } catch {}

  setTimeout(() => {
    try {
      focusComposer();
    } catch {}
  }, 30);
}

/** 交互绑定集中在这里：必须在任何网络请求之前执行，否则接口一慢整页就废了 */
function bindEvents() {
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

  $('btnDiag').addEventListener('click', runTokenDiag);
  $('btnSyncModels').addEventListener('click', syncModelsFromCloud);
  $('btnHealth').addEventListener('click', runModelHealth);

  // 账号
  setAuthTab('login');
  $('btnAccount').addEventListener('click', openAccount);
  $('btnAcctClose').addEventListener('click', closeAccount);
  $('accountModal').addEventListener('click', (e) => {
    if (e.target === $('accountModal')) closeAccount();
  });
  document.querySelectorAll('[data-auth-tab]').forEach((b) => {
    b.addEventListener('click', () => setAuthTab(b.getAttribute('data-auth-tab')));
  });
  $('authForm').addEventListener('submit', submitAuth);
  $('btnAcctSaveCred').addEventListener('click', saveAcctCred);
  $('btnAcctBackup').addEventListener('click', backupCurrent);

  // Agent 密钥（账号弹窗）
  $('btnAcctGenKey').addEventListener('click', async () => {
    const btn = $('btnAcctGenKey');
    btn.disabled = true;
    btn.textContent = '生成中…';
    try {
      const res = await fetch('/api/agent/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '油猴脚本' }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        toast(data?.error?.message || '生成失败，稍后再试', 'error');
      } else {
        $('acctKeyBox').classList.remove('hidden');
        $('acctKeyText').textContent = data.key;
        toast('密钥已生成，只显示这一次', 'ok');
        loadAgentKeys();
      }
    } catch {
      toast('网络失败，稍后再试', 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '生成新密钥';
    }
  });
  $('btnAcctCopyKey').addEventListener('click', () => {
    navigator.clipboard
      ?.writeText($('acctKeyText').textContent)
      .then(() => toast('密钥已复制', 'ok'))
      .catch(() => toast('复制失败，手动选中', 'error'));
  });
  $('btnChangePw').addEventListener('click', changePw);
  $('btnLogout').addEventListener('click', doLogout);
  $('cloudList').addEventListener('click', (e) => {
    const r = e.target.closest('[data-cloud-restore]');
    const d = e.target.closest('[data-cloud-del]');
    if (r) restoreCloud(Number(r.dataset.cloudRestore));
    if (d) deleteCloud(Number(d.dataset.cloudDel));
  });
  $('drawerAcctBtn').addEventListener('click', openAccount);
  $('btnOpenAccount').addEventListener('click', () => {
    closeSettings();
    setTimeout(openAccount, 220);
  });
  $('btnExportChat').addEventListener('click', exportChat);
  $('btnImportChat').addEventListener('click', pickImportFile);
  $('importFile').addEventListener('change', (e) => importChatFile(e.target.files?.[0]));

  // 创作台（图片 / 视频）
  $('btnMedia').addEventListener('click', openMediaStage);
  $('btnMediaHint').addEventListener('click', openMediaStage);

  // ── Agent ──
  $('btnAgent').addEventListener('click', openAgentStage);
  $('btnAgentHint').addEventListener('click', openAgentStage);
  $('btnAgentRun').addEventListener('click', runAgent);
  $('btnAgentStop').addEventListener('click', stopAgent);
  $('btnAgentClear').addEventListener('click', () => {
    $('agentLog').innerHTML = '';
    $('agentFooter').innerHTML = '';
    agentState.steps = [];
    updateAgentTip();
  });
  $('agentMaxSteps').addEventListener('change', updateAgentTip);
  $('agentGoal').addEventListener('input', updateAgentTip);
  $('btnAgentInstall').addEventListener('click', () => {
    $('agentInstall').classList.toggle('hidden');
    refreshAgentBridge();
  });
  $('btnInstallScript')?.addEventListener('click', installAgentScript);
  $('btnCheckInstall')?.addEventListener('click', () => {
    refreshAgentBridge();
    const ok = hasUserscript();
    toast(ok ? '脚本已经在运行了，去右下角点「◈」' : '还没检测到脚本，先装扩展再回来装一次', ok ? 'ok' : 'info');
  });
  $('btnAgentGenKey').addEventListener('click', genAgentKey);
  $('btnAgentCopyScript').addEventListener('click', copyAgentScript);
  $('btnAgentCopyKey').addEventListener('click', () => {
    const t = $('agentKeyText').textContent;
    navigator.clipboard
      ?.writeText(t)
      .then(() => toast('密钥已复制', 'ok'))
      .catch(() => toast('复制失败，手动选中', 'error'));
  });
  // 油猴脚本可能比页面脚本晚注入，补一次状态
  window.addEventListener('cfagent:bridge-ready', refreshAgentBridge);
  setTimeout(refreshAgentBridge, 1200);
  $('btnMediaGen').addEventListener('click', () => (mediaState.busy ? stopMedia() : startMedia()));
  $('btnMediaExpand').addEventListener('click', expandMediaPrompt);
  $('mediaKindTabs').addEventListener('click', (e) => {
    const b = e.target.closest('[data-kind]');
    if (b) switchMediaKind(b.dataset.kind);
  });
  $('mediaModel').addEventListener('change', (e) => {
    mediaState.model = e.target.value;
    renderMediaControls();
  });
  $('mediaSize').addEventListener('change', (e) => {
    mediaState.size = e.target.value;
    updateMediaTip();
  });
  $('mediaSteps').addEventListener('change', (e) => {
    mediaState.steps = Number(e.target.value) || 0;
    updateMediaTip();
  });
  $('mediaExtra').addEventListener('change', (e) => {
    const v = Number(e.target.value) || 1;
    if (mediaState.kind === 'video' && mediaState.model === 'storyboard') mediaState.frames = v;
    else if (mediaState.kind === 'video') mediaState.duration = v;
    else mediaState.count = v;
    updateMediaTip();
  });
  $('mediaPrompt').addEventListener('input', updateMediaTip);
  $('mediaPrompt').addEventListener('keydown', (e) => {
    // Ctrl/Cmd + Enter 直接生成：切图要快
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      startMedia();
    }
  });

  // 辩论模式
  $('btnDebate').addEventListener('click', openDebateModal);
  $('btnDebateHint').addEventListener('click', openDebateModal);
  $('btnDebateClose').addEventListener('click', closeDebateModal);
  $('btnDebateCancel').addEventListener('click', closeDebateModal);
  $('btnDebateStart').addEventListener('click', startDebate);
  $('debateRounds').addEventListener('change', updateDebateEstimate);
  $('debateModal').addEventListener('click', (e) => {
    if (e.target === $('debateModal')) closeDebateModal();
  });
  $('debateTopic').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      startDebate();
    }
  });
  // 模型 PK
  $('btnPK').addEventListener('click', openPKModal);
  $('btnPKHint').addEventListener('click', openPKModal);
  $('btnPKClose').addEventListener('click', closePKModal);
  $('btnPKCancel').addEventListener('click', closePKModal);
  $('btnPKStart').addEventListener('click', startPK);
  $('btnPKAuto').addEventListener('click', () => {
    pkState.chosen = pickPKModels(3);
    renderPKModels();
  });
  $('pkModal').addEventListener('click', (e) => {
    if (e.target === $('pkModal')) closePKModal();
  });
  $('pkPrompt').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      startPK();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('pkModal').classList.contains('hidden')) closePKModal();
    else if (!$('debateModal').classList.contains('hidden')) closeDebateModal();
    else if (!$('accountModal').classList.contains('hidden')) closeAccount();
  });

  $('btnEye').addEventListener('click', () => {
    const inp = $('apiToken');
    inp.type = inp.type === 'password' ? 'text' : 'password';
  });

  // 抽屉 / 上下文菜单 Esc 关闭
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (agentState.active && !agentState.running) {
        exitAgent();
        return;
      }
      closeSettings();
      $('ctxMenu').classList.add('hidden');
    }
  });

  focusComposer();
}

/**
 * 聊天框本身的操作：发送、回车、清空、输入自适应。
 * 单独拎出来最先绑定、单独兜底 —— 别的绑定里任何一个元素缺失抛错，
 * 都不能连累到「打字 / 发送」这条命脉。
 */
function bindCoreControls() {
  const input = $('input');

  if (input) {
    input.addEventListener('keydown', (e) => {
      // 中文输入法组词时的回车（确认候选词）不能当成发送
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
  }

  $('composer')?.addEventListener('submit', (e) => {
    e.preventDefault();
    if (state.streaming) return stopStreaming();
    send();
  });

  $('btnClear')?.addEventListener('click', () => {
    if (mediaState.active) exitMediaStage();
    if (agentState.active) exitAgent();
    if (debateState.active) exitDebate();
    if (!$('pkStage').classList.contains('hidden')) exitPK();
    if (state.streaming) stopStreaming();
    state.session += 1;
    state.history = [];
    persist();
    $('chatList').innerHTML = '';
    restoreEmpty();
    setStatus('就绪');
    toast('已开启新对话', 'ok');
  });
}

/**
 * 把焦点还给聊天输入框。
 * 只在该框可见、且用户当前没停在别的输入控件里时才动手 ——
 * 以前无条件 focus()，弹窗里的隐藏元素也能把焦点抢走，表现就是「打不了字」。
 */
function focusComposer() {
  const input = $('input');
  if (!input || input.disabled || input.readOnly) return;
  if ($('composerBar')?.classList.contains('hidden')) return;
  const act = document.activeElement;
  if (act && act !== document.body && act !== input) {
    if (act.tagName === 'INPUT' || act.tagName === 'TEXTAREA' || act.isContentEditable) return;
  }
  input.focus();
}

document.addEventListener('DOMContentLoaded', bootstrap);
