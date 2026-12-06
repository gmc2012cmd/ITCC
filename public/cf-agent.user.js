// ==UserScript==
// @name         CF Chat Agent · 浏览器操作员
// @namespace    https://home.itcc.dpdns.org/
// @version      1.0.0
// @description  在任意网页上召唤一个能读页面、点按钮、填表单的 AI Agent（由你的 CF Chat 站点提供推理）
// @author       ITCC
// @match        http://*/*
// @match        https://*/*
// @exclude      *://*/chrome-extension/*
// @noframes
// @run-at       document-idle
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// @connect      home.itcc.dpdns.org
// ==/UserScript==

/**
 * 工作方式
 *  - 页面里常驻一个 window.__CF_AGENT_BRIDGE__，把工具调用映射到 DOM 操作
 *  - 非本站页面额外注入一个右下角悬浮面板：输目标 → 面板反复问站点 /api/agent → 执行动作 → 回灌结果
 *  - 跨站鉴权用「Agent 密钥」（站点 → 账号 → Agent 接入 里生成），Cookie 跨站带不过去
 *  - 每步只发「目标 + 页面信息 + 最近 5 步」，不带任何聊天记录，token 花得很省
 */
(function () {
  'use strict';

  /* ----------------------------- 配置 ----------------------------- */

  const SITE = 'https://home.itcc.dpdns.org'; // ← 换成你自己的域名时改这里
  const SITE_HOSTS = ['home.itcc.dpdns.org']; // 本站页面只装桥接、不弹面板
  const MODEL = '@cf/meta/llama-3.1-8b-instruct';
  const MAX_STEPS = 10;
  const MAX_TEXT = 3000;
  const RESUME_TTL = 180000; // goto 跳转后 3 分钟内自动接上
  const SKIP_UI = '[data-agent-ui],#cf-agent-root';

  const K = { key: 'cfagent.key', base: 'cfagent.base', run: 'cfagent.run' };
  const get = (k, d) => (typeof GM_getValue === 'function' ? GM_getValue(k, d) : localStorage.getItem(k) || d);
  // 对象要序列化：没有 GM_* 的环境（或降级到 localStorage）只存得下字符串
  const set = (k, v) => {
    const val = v && typeof v === 'object' ? JSON.stringify(v) : v;
    if (typeof GM_setValue === 'function') GM_setValue(k, val);
    else localStorage.setItem(k, val);
  };
  const del = (k) => (typeof GM_deleteValue === 'function' ? GM_deleteValue(k) : localStorage.removeItem(k));

  /* -------------------------- DOM 工具引擎 -------------------------- */

  function inOwnUI(el) {
    try {
      return Boolean(el && el.closest && el.closest(SKIP_UI));
    } catch {
      return false;
    }
  }

  function visible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && cs.opacity !== '0';
  }

  const sq = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();

  function textOf(el) {
    if (!el) return '';
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return sq(el.value || el.placeholder || '');
    if (tag === 'SELECT') {
      const o = el.selectedOptions && el.selectedOptions[0];
      return sq(o ? o.textContent : el.value);
    }
    return sq(el.innerText || el.textContent || '').slice(0, 120);
  }

  const INTERACTIVE =
    'a[href],button,input,textarea,select,summary,label,[role="button"],[role="link"],[role="tab"],[role="checkbox"],[contenteditable="true"],[onclick]';

  function collect(selector) {
    let list = [];
    try {
      list = selector ? Array.from(document.querySelectorAll(selector)) : Array.from(document.querySelectorAll(INTERACTIVE));
    } catch {
      list = [];
    }
    if (!selector && list.length < 3) {
      list = list.concat(Array.from(document.querySelectorAll('h1,h2,h3,h4,p,li,td,span')));
    }
    return list.filter((el) => el instanceof HTMLElement && !inOwnUI(el) && visible(el));
  }

  let lastFind = [];

  function shape(el, i) {
    const r = el.getBoundingClientRect();
    return {
      i,
      tag: el.tagName.toLowerCase(),
      text: textOf(el),
      id: el.id || '',
      name: el.getAttribute('name') || '',
      href: el.tagName === 'A' ? String(el.getAttribute('href') || '').slice(0, 90) : '',
      disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
      rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
    };
  }

  function find(args) {
    const text = sq(args.text || '').toLowerCase();
    const selector = sq(args.selector || '');
    const limit = Math.min(Math.max(Number(args.limit) || 12, 1), 30);
    let list = collect(selector);
    if (text) {
      const exact = list.filter((el) => textOf(el).toLowerCase() === text);
      const loose = list.filter((el) => textOf(el).toLowerCase().includes(text) && exact.indexOf(el) < 0);
      list = exact.concat(loose);
    }
    lastFind = list.slice(0, 40);
    const items = lastFind.slice(0, limit).map(shape);
    return { ok: items.length > 0, count: list.length, items, note: items.length ? '用 i 做 click / type' : '没找到' };
  }

  function pick(args) {
    if (Number.isInteger(args.i) && lastFind[args.i]) return lastFind[args.i];
    if (args.selector) {
      try {
        const el = document.querySelector(String(args.selector));
        if (el instanceof HTMLElement && !inOwnUI(el)) return el;
      } catch {}
    }
    if (args.text) {
      const t = sq(args.text).toLowerCase();
      const list = collect('');
      return list.find((el) => textOf(el).toLowerCase() === t) || list.find((el) => textOf(el).toLowerCase().includes(t)) || null;
    }
    return null;
  }

  function fireMouse(el, type) {
    const r = el.getBoundingClientRect();
    const opts = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: Math.round(r.left + r.width / 2),
      clientY: Math.round(r.top + r.height / 2),
      button: 0,
    };
    const Ctor = type.startsWith('pointer') && window.PointerEvent ? PointerEvent : MouseEvent;
    el.dispatchEvent(new Ctor(type, opts));
  }

  function click(args) {
    const el = pick(args);
    if (!el) return { ok: false, error: '没找到元素，先 find' };
    try {
      el.scrollIntoView({ block: 'center' });
    } catch {}
    if (el.disabled) return { ok: false, error: '元素 disabled，点不动' };
    fireMouse(el, 'pointerdown');
    fireMouse(el, 'mousedown');
    fireMouse(el, 'pointerup');
    fireMouse(el, 'mouseup');
    if (typeof el.click === 'function') el.click();
    else fireMouse(el, 'click');
    return { ok: true, clicked: shape(el, -1) };
  }

  function nativeSet(el, v) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const d = Object.getOwnPropertyDescriptor(proto, 'value');
    if (d && d.set) d.set.call(el, v);
    else el.value = v;
  }

  function fireKey(el, key) {
    const o = { key, code: key, bubbles: true, cancelable: true, composed: true };
    if (key === 'Enter') o.keyCode = 13;
    ['keydown', 'keypress', 'keyup'].forEach((t) => el.dispatchEvent(new KeyboardEvent(t, o)));
  }

  function type(args) {
    const el = pick(args);
    if (!el) return { ok: false, error: '没找到输入框，先 find' };
    const text = String(args.text == null ? '' : args.text);
    const tag = el.tagName;
    if (!/^(INPUT|TEXTAREA)$/.test(tag) && !el.isContentEditable) return { ok: false, error: `元素 ${tag.toLowerCase()} 不能输入` };
    try {
      el.focus();
    } catch {}
    if (el.isContentEditable) {
      el.textContent = text;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
    } else {
      if (tag === 'INPUT' && /^(checkbox|radio|file)$/i.test(el.type || '')) return { ok: false, error: '勾选框请用 click' };
      nativeSet(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    if (args.submit) {
      fireKey(el, 'Enter');
      const form = el.closest && el.closest('form');
      if (form && form.requestSubmit) {
        try {
          form.requestSubmit();
        } catch {}
      }
    }
    return { ok: true, field: shape(el, -1), filled: text.length, submitted: Boolean(args.submit) };
  }

  /** 读正文时把自己这块 UI 临时摘掉，否则会把 Agent 自己的日志读进来 */
  function bodyText(src) {
    const hidden = [];
    try {
      src.querySelectorAll(SKIP_UI).forEach((el) => {
        if (!el.parentNode) return;
        hidden.push([el, el.parentNode, el.nextSibling]);
        el.parentNode.removeChild(el);
      });
    } catch {}
    let text = '';
    try {
      text = String(src.innerText || src.textContent || '');
    } finally {
      hidden.reverse().forEach(([el, parent, next]) => {
        try {
          parent.insertBefore(el, next && next.parentNode === parent ? next : null);
        } catch {}
      });
    }
    return text;
  }

  function readPage(args) {
    const max = Math.min(Math.max(Number(args.max) || MAX_TEXT, 200), MAX_TEXT * 2);
    const main = document.querySelector('main,article,[role="main"]') || document.body;
    const text = bodyText(main)
      .replace(/\n{3,}/g, '\n\n')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
    return {
      ok: true,
      url: location.href,
      title: document.title,
      chars: text.length,
      truncated: text.length > max,
      text: text.slice(0, max),
      links: collect('a[href]')
        .slice(0, 12)
        .map((a) => `${textOf(a).slice(0, 40)} → ${String(a.getAttribute('href') || '').slice(0, 60)}`),
      inputs: collect('input,textarea,select')
        .slice(0, 12)
        .map((el) => `${el.tagName.toLowerCase()}${el.type ? '[' + el.type + ']' : ''} ${textOf(el).slice(0, 36)}`),
      scroll: [Math.round(window.scrollY), Math.round(document.body.scrollHeight)],
    };
  }

  function scrollTool(args) {
    const to = String(args.to || 'down');
    const amount = Math.max(80, Math.min(Number(args.amount) || 520, 4000));
    if (to === 'top') window.scrollTo({ top: 0 });
    else if (to === 'bottom') window.scrollTo({ top: document.body.scrollHeight });
    else window.scrollBy({ top: to === 'up' ? -amount : amount });
    return { ok: true, y: Math.round(window.scrollY), to };
  }

  async function waitTool(args) {
    const selector = sq(args.selector || '');
    const ms = Math.max(0, Math.min(Number(args.ms) || (selector ? 8000 : 600), 8000));
    if (!selector) {
      await new Promise((r) => setTimeout(r, ms));
      return { ok: true, waited: ms };
    }
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      let el = null;
      try {
        el = document.querySelector(selector);
      } catch {
        return { ok: false, error: '选择器不合法' };
      }
      if (el) return { ok: true, found: selector, ms: Date.now() - t0 };
      await new Promise((r) => setTimeout(r, 150));
    }
    return { ok: false, error: `等 ${ms}ms 没出现：${selector}` };
  }

  async function call(name, args) {
    const a = args && typeof args === 'object' ? args : {};
    switch (name) {
      case 'read_page':
        return readPage(a);
      case 'find':
        return find(a);
      case 'click':
        return click(a);
      case 'type':
        return type(a);
      case 'press': {
        const key = String(a.key || 'Enter');
        fireKey(document.activeElement || document.body, key);
        return { ok: true, key };
      }
      case 'scroll':
        return scrollTool(a);
      case 'wait':
        return waitTool(a);
      case 'goto': {
        const url = String(a.url || '');
        if (!/^https?:\/\//i.test(url)) return { ok: false, error: '只支持 http(s)' };
        return { ok: true, navigating: true, url };
      }
      default:
        return { ok: false, error: `未知工具：${name}` };
    }
  }

  function info() {
    return { ok: true, bridge: 'userscript', url: location.href, title: document.title, chars: String(document.body.innerText || '').length };
  }

  /* --------------------------- 桥接挂载 --------------------------- */

  window.__CF_AGENT_BRIDGE__ = { call, info, bridge: 'userscript' };
  window.dispatchEvent(new CustomEvent('cfagent:bridge-ready'));

  if (SITE_HOSTS.includes(location.hostname)) return; // 本站用站点自带的 Agent 面板

  /* --------------------------- 悬浮面板 --------------------------- */

  const destructive = /删除|移除|注销|退出登录|支付|付款|下单|购买|提交订单|充值|解绑|退订|取消订阅|清空|重置|同意并|确认支付/;

  let run = null; // { goal, steps, busy, controller }

  const host = document.createElement('div');
  host.id = 'cf-agent-root';
  host.setAttribute('data-agent-ui', '1');
  document.documentElement.appendChild(host);
  const root = host.attachShadow({ mode: 'open' });

  root.innerHTML = `
<style>
  :host { all: initial; }
  * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
  .fab {
    position: fixed; right: 18px; bottom: 18px; z-index: 2147483000;
    width: 44px; height: 44px; border-radius: 50%; border: none; cursor: pointer;
    background: #0d0d0d; color: #fff; font-size: 18px; line-height: 1;
    box-shadow: 0 6px 22px rgba(0,0,0,.28);
  }
  .fab:hover { transform: scale(1.06); }
  .panel {
    position: fixed; right: 18px; bottom: 72px; z-index: 2147483000;
    width: 344px; max-width: calc(100vw - 24px); max-height: min(74vh, 640px);
    display: flex; flex-direction: column; overflow: hidden;
    background: #fff; color: #0d0d0d; border-radius: 16px;
    box-shadow: 0 18px 50px rgba(0,0,0,.22), 0 0 0 1px rgba(0,0,0,.06);
  }
  .panel[hidden] { display: none; }
  .hd { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid #ececec; }
  .hd b { font-size: 13px; font-weight: 600; }
  .hd .sp { margin-left: auto; display: flex; gap: 6px; }
  .ico { width: 26px; height: 26px; border: none; background: transparent; border-radius: 7px; cursor: pointer; color: #6b6b6b; font-size: 14px; }
  .ico:hover { background: #f4f4f4; color: #0d0d0d; }
  .bd { padding: 10px 12px; overflow-y: auto; display: flex; flex-direction: column; gap: 8px; }
  textarea, input {
    width: 100%; border: 1px solid #e4e4e4; border-radius: 10px; padding: 8px 10px;
    font-size: 12.5px; color: #0d0d0d; outline: none; resize: vertical; background: #fafafa;
  }
  textarea:focus, input:focus { border-color: #bdbdbd; background: #fff; }
  textarea { min-height: 54px; line-height: 1.5; }
  .row { display: flex; gap: 8px; }
  .row > * { flex: 1; }
  .btn {
    border: none; border-radius: 9px; padding: 7px 12px; font-size: 12.5px; font-weight: 600;
    background: #0d0d0d; color: #fff; cursor: pointer;
  }
  .btn:disabled { opacity: .45; cursor: not-allowed; }
  .btn.ghost { background: #f2f2f2; color: #0d0d0d; font-weight: 500; }
  .step { border: 1px solid #ededed; border-radius: 10px; padding: 7px 9px; font-size: 11.5px; line-height: 1.5; }
  .step .t { font-weight: 600; color: #0d0d0d; }
  .step .a { font-family: ui-monospace, Menlo, Consolas, monospace; color: #7a7a7a; word-break: break-all; }
  .step .r { color: #4a4a4a; margin-top: 3px; word-break: break-word; max-height: 68px; overflow: hidden; }
  .step.err { border-color: #f6d4d4; background: #fff7f7; }
  .step.done { border-color: #cfe9d6; background: #f6fdf8; }
  .hint { font-size: 10.5px; color: #9a9a9a; line-height: 1.5; }
  .k { margin-top: 2px; }
  .won { font-size: 12px; color: #12813f; background: #f2fbf5; border: 1px solid #d3ecd9; border-radius: 10px; padding: 8px 10px; white-space: pre-wrap; }
</style>
<button class="fab" id="fab" title="召唤 Agent">◈</button>
<div class="panel" id="panel" hidden>
  <div class="hd">
    <b>Agent</b>
    <span class="hint" id="stat"></span>
    <div class="sp">
      <button class="ico" id="btnKey" title="设置密钥">⚙</button>
      <button class="ico" id="btnMin" title="收起">—</button>
    </div>
  </div>
  <div class="bd">
    <div id="setup" hidden>
      <input id="key" placeholder="粘贴 Agent 密钥 cfag_..." />
      <div class="hint" style="margin-top:6px">在站点 → 账号 →「Agent 接入」里生成。密钥只存在本机。</div>
    </div>
    <textarea id="goal" placeholder="要它做什么？例如：帮我在这个页面找到价格最低的套餐并记下来"></textarea>
    <div class="row">
      <button class="btn" id="go">开始</button>
      <button class="btn ghost" id="stop">停止</button>
    </div>
    <div class="hint">每步只发目标 + 当前页面摘要，最多 10 步。破坏性按钮会先问你。</div>
    <div id="log"></div>
  </div>
</div>`;

  const $q = (s) => root.querySelector(s);
  const elFab = $q('#fab');
  const elPanel = $q('#panel');
  const elLog = $q('#log');
  const elGoal = $q('#goal');
  const elStat = $q('#stat');
  const elBtnGo = $q('#go');
  const elBtnStop = $q('#stop');
  const elSetup = $q('#setup');
  const elKey = $q('#key');

  let logSeq = 0;

  function addLog(kind, title, argsText, resultText) {
    const d = document.createElement('div');
    d.className = 'step' + (kind ? ' ' + kind : '');
    // 三个槽位恒定存在：后续流式更新会直接往 .r 里写，缺了会抛异常
    d.innerHTML =
      `<div class="t">${escape(title)}</div>` +
      `<div class="a"${argsText ? '' : ' hidden'}>${escape(argsText || '')}</div>` +
      `<div class="r">${escape(resultText || '')}</div>`;
    elLog.appendChild(d);
    elLog.scrollTop = elLog.scrollHeight;
    return d;
  }

  function escape(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  function setStat(t) {
    elStat.textContent = t || '';
  }

  function apiBase() {
    return String(get(K.base, SITE)).replace(/\/+$/, '');
  }

  function apiKey() {
    return String(get(K.key, '') || '').trim();
  }

  function refreshSetup() {
    const ok = /^cfag_/.test(apiKey());
    elSetup.hidden = ok;
    elKey.value = apiKey();
    elStat.textContent = ok ? '' : '未配置密钥';
  }

  /* ----------------------------- 主循环 ----------------------------- */

  function parseDecision(text) {
    let s = String(text || '').trim();
    s = s.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    const first = s.indexOf('{');
    const last = s.lastIndexOf('}');
    if (first < 0 || last <= first) return null;
    const body = s.slice(first, last + 1);
    const tries = [body, body.replace(/,\s*([}\]])/g, '$1')];
    for (const t of tries) {
      try {
        const o = JSON.parse(t);
        if (o && typeof o === 'object') return o;
      } catch {}
    }
    return null;
  }

  /** 读 SSE，把 delta 拼成完整文本 */
  async function askStep(payload, signal, onDelta) {
    const res = await fetch(apiBase() + '/api/agent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey() },
      body: JSON.stringify(payload),
      credentials: 'omit',
      signal,
    });
    const ctype = res.headers.get('content-type') || '';
    if (!res.ok || ctype.includes('application/json')) {
      const data = await res.json().catch(() => null);
      throw new Error(data?.error?.message || `HTTP ${res.status}`);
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
          onDelta && onDelta(out);
        }
      }
    }
    return out;
  }

  async function runAgent(goal) {
    if (run) return;
    const steps = [];
    run = { goal, steps, controller: new AbortController() };
    elBtnGo.disabled = true;
    elBtnStop.disabled = false;
    elLog.innerHTML = '';
    addLog('', '目标', '', goal);

    try {
      for (let n = 1; n <= MAX_STEPS; n++) {
        if (run.controller.signal.aborted) break;
        setStat(`第 ${n}/${MAX_STEPS} 步`);
        const pending = addLog('', `第 ${n} 步 · 思考中`, '', '');
        let text = '';
        try {
          text = await askStep(
            {
              goal,
              model: MODEL,
              page: { url: location.href, title: document.title },
              steps,
              max_steps: MAX_STEPS,
            },
            run.controller.signal,
            (soFar) => {
              pending.querySelector('.r').textContent = soFar.slice(-160);
            },
          );
        } catch (e) {
          if (run.controller.signal.aborted) break;
          pending.classList.add('err');
          pending.querySelector('.t').textContent = `第 ${n} 步 · 失败`;
          pending.querySelector('.r').textContent = String(e.message || e);
          break;
        }
        if (run.controller.signal.aborted) break;

        const d = parseDecision(text);
        if (!d) {
          pending.classList.add('err');
          pending.querySelector('.t').textContent = `第 ${n} 步 · 输出不是 JSON`;
          pending.querySelector('.r').textContent = text.slice(0, 300);
          break;
        }

        if (d.done) {
          pending.className = 'step done';
          pending.querySelector('.t').textContent = '完成';
          pending.querySelector('.r').textContent = String(d.thought || '');
          addLog('done', '结论', '', String(d.answer || d.thought || '（没有给出结论）'));
          break;
        }

        const tool = String(d.tool || '');
        const args = d.args && typeof d.args === 'object' ? d.args : {};
        pending.querySelector('.t').textContent = `${n}. ${tool}`;
        const aEl = pending.querySelector('.a');
        aEl.textContent = JSON.stringify(args).slice(0, 180);
        aEl.hidden = false;
        pending.querySelector('.r').textContent = String(d.thought || '');

        // 破坏性动作先问人
        if (tool === 'click') {
          const label = String(args.text || (args.i != null && (lastFind[args.i] ? textOf(lastFind[args.i]) : '')) || '');
          if (destructive.test(label) && !destructive.test(goal)) {
            if (!window.confirm(`Agent 想点击「${label}」，允许吗？`)) {
              steps.push({ tool, args, result: '用户拒绝了这个动作' });
              addLog('err', '已阻止', label, '用户点了取消');
              continue;
            }
          }
        }

        let result;
        try {
          result = await call(tool, args);
        } catch (e) {
          result = { ok: false, error: String(e.message || e) };
        }
        steps.push({ tool, args, result: JSON.stringify(result).slice(0, 1200) });

        const tail = result.ok === false ? `✗ ${result.error || '失败'}` : summary(result);
        const line = addLog(result.ok === false ? 'err' : '', '结果', '', tail);
        line.querySelector('.t').style.display = 'none';

        if (result.navigating) {
          // 把现场存起来，新页面加载后自动接上
          set(K.run, { goal, steps, at: Date.now() });
          setStat('跳转中…');
          location.assign(result.url);
          return;
        }
      }
    } finally {
      if (run && run.controller.signal.aborted) addLog('err', '已停止', '', '手动停止');
      setStat('');
      elBtnGo.disabled = false;
      elBtnStop.disabled = true;
      run = null;
      del(K.run);
    }
  }

  function summary(r) {
    if (r.text != null) return `读了 ${r.chars || 0} 字：${String(r.text).slice(0, 120)}…`;
    if (r.items) return `找到 ${r.count || 0} 个：` + (r.items.slice(0, 3).map((x) => `${x.i}:${x.text.slice(0, 14)}`).join(' / ') || '无');
    if (r.clicked) return `点了「${r.clicked.text.slice(0, 24)}」`;
    if (r.filled != null) return `填了 ${r.filled} 字${r.submitted ? ' 并回车' : ''}`;
    if (r.waited != null) return `等了 ${r.waited}ms`;
    if (r.found) return '元素已出现';
    if (r.y != null) return `滚到 ${r.y}`;
    if (r.key) return `按了 ${r.key}`;
    return JSON.stringify(r).slice(0, 120);
  }

  /* ----------------------------- 交互 ----------------------------- */

  elFab.addEventListener('click', () => {
    elPanel.hidden = !elPanel.hidden;
    refreshSetup();
  });
  $q('#btnMin').addEventListener('click', () => (elPanel.hidden = true));
  $q('#btnKey').addEventListener('click', () => {
    elSetup.hidden = !elSetup.hidden;
  });
  elKey.addEventListener('change', () => {
    const v = elKey.value.trim();
    if (v) set(K.key, v);
    else del(K.key);
    refreshSetup();
  });
  elBtnGo.addEventListener('click', () => {
    const goal = elGoal.value.trim();
    if (!goal) {
      elGoal.focus();
      return;
    }
    if (!/^cfag_/.test(apiKey())) {
      refreshSetup();
      elSetup.hidden = false;
      elKey.focus();
      return;
    }
    runAgent(goal);
  });
  elBtnStop.addEventListener('click', () => {
    if (run) run.controller.abort();
  });
  elBtnStop.disabled = true;

  // 普通页面里没有 GM_* 时不要让整段脚本中断（否则后面的续跑逻辑都不会执行）
  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('打开 Agent 面板', () => {
      elPanel.hidden = false;
      refreshSetup();
    });
  }

  /* --------------------------- 跳转后续跑 --------------------------- */

  (function resume() {
    let saved = get(K.run, null);
    if (typeof saved === 'string') {
      try {
        saved = JSON.parse(saved);
      } catch {
        saved = null;
      }
    }
    if (!saved || !saved.goal) return;
    const age = Date.now() - Number(saved.at || 0);
    del(K.run);
    if (age > RESUME_TTL) return;
    elPanel.hidden = false;
    refreshSetup();
    if (!/^cfag_/.test(apiKey())) return;
    setTimeout(() => {
      // 复用上次的轨迹，从第 n+1 步继续
      const steps = Array.isArray(saved.steps) ? saved.steps : [];
      addLog('', '接上上次任务', '', saved.goal);
      resumeRun(saved.goal, steps);
    }, 400);
  })();

  async function resumeRun(goal, steps) {
    elGoal.value = goal;
    if (run) return;
    run = { goal, steps, controller: new AbortController() };
    elBtnGo.disabled = true;
    elBtnStop.disabled = false;
    try {
      for (let n = steps.length + 1; n <= MAX_STEPS; n++) {
        if (run.controller.signal.aborted) break;
        setStat(`第 ${n}/${MAX_STEPS} 步`);
        const pending = addLog('', `第 ${n} 步 · 思考中`, '', '');
        let text = '';
        try {
          text = await askStep(
            { goal, model: MODEL, page: { url: location.href, title: document.title }, steps, max_steps: MAX_STEPS },
            run.controller.signal,
            (s) => (pending.querySelector('.r').textContent = s.slice(-160)),
          );
        } catch (e) {
          pending.classList.add('err');
          pending.querySelector('.t').textContent = `第 ${n} 步 · 失败`;
          pending.querySelector('.r').textContent = String(e.message || e);
          break;
        }
        const d = parseDecision(text);
        if (!d) {
          pending.classList.add('err');
          pending.querySelector('.r').textContent = text.slice(0, 300);
          break;
        }
        if (d.done) {
          addLog('done', '结论', '', String(d.answer || d.thought || ''));
          break;
        }
        const tool = String(d.tool || '');
        const args = d.args && typeof d.args === 'object' ? d.args : {};
        pending.querySelector('.t').textContent = `${n}. ${tool}`;
        const aEl = pending.querySelector('.a');
        aEl.textContent = JSON.stringify(args).slice(0, 180);
        aEl.hidden = false;
        let result;
        try {
          result = await call(tool, args);
        } catch (e) {
          result = { ok: false, error: String(e.message || e) };
        }
        steps.push({ tool, args, result: JSON.stringify(result).slice(0, 1200) });
        addLog(result.ok === false ? 'err' : '', '结果', '', result.ok === false ? `✗ ${result.error}` : summary(result));
        if (result.navigating) {
          set(K.run, { goal, steps, at: Date.now() });
          location.assign(result.url);
          return;
        }
      }
    } finally {
      setStat('');
      elBtnGo.disabled = false;
      elBtnStop.disabled = true;
      run = null;
      del(K.run);
    }
  }
})();
