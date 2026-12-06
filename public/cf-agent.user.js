// ==UserScript==
// @name         CF Chat Agent · 浏览器操作员
// @namespace    https://ai.itcc.dpdns.org/
// @version      1.0.4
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
// @grant        GM_openInTab
// @connect      ai.itcc.dpdns.org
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

  // 默认站点：只在「没在自建页面上、也没手动填过」时兜底用。
  // 真正生效的是 K.base：进到带 <meta name="cf-chat"> 的页面会自动记下那个域名。
  // @connect 白名单见文件头部，换域名要同步改两处（@connect + 下面 SITE_HOSTS 可留空）。
  const SITE = 'https://ai.itcc.dpdns.org';
  const SITE_HOSTS = []; // 本站页面只装桥接、不弹面板（靠 meta 识别，无需硬编码）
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

  /* ------------------------ 跨站交接（换标签页） ------------------------ */

  /**
   * 跨域以后 GM/localStorage 都不一定还能读到（油猴的存储可能按域隔离，
   * localStorage 更是必然隔离），所以把「目标」编码进 URL 的 hash 带走：
   * hash 不发给服务器、不进 Referer，是最稳的跨站通道。
   */
  function encodeRun(goal, steps) {
    try {
      const payload = { goal: String(goal || '').slice(0, 400), at: Date.now(), steps: steps || [] };
      return btoa(unescape(encodeURIComponent(JSON.stringify(payload))));
    } catch {
      return '';
    }
  }

  function decodeRun(code) {
    try {
      const o = JSON.parse(decodeURIComponent(escape(atob(String(code || '')))));
      return o && o.goal ? o : null;
    } catch {
      return null;
    }
  }

  /** 新标签页打开。油猴环境用 GM_openInTab，不会被弹窗拦截 */
  function openTab(url) {
    if (typeof GM_openInTab === 'function') {
      try {
        GM_openInTab(url, { active: true, insert: true, setParent: true });
        return true;
      } catch {}
    }
    try {
      const a = document.createElement('a');
      a.href = url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      document.documentElement.appendChild(a);
      a.click();
      a.remove();
      return true;
    } catch {}
    return false;
  }

  /**
   * goto 的落地方式：
   *  - 同域：本页跳，带完整轨迹（新页面接着跑最省 token）
   *  - 跨域：**开新标签页，当前页保留**（否则当前页的 Agent 面板直接消失，用户以为 AI 没了）
   */
  function handoff(rawUrl, goal, steps) {
    let target = String(rawUrl || '');
    if (!/^https?:\/\//i.test(target)) return { mode: 'fail', url: target };

    let same = false;
    try {
      same = new URL(target).origin === location.origin;
    } catch {}

    const code = encodeRun(goal, same ? steps : []);
    const hashIdx = target.indexOf('#');
    const base = hashIdx === -1 ? target : target.slice(0, hashIdx);
    const carried = code ? `${base}#cfagent=${code}` : target;

    // 尽力而为地存一份：同域时新页面可以直接读到完整轨迹
    try {
      set(K.run, { goal, steps: same ? steps : [], at: Date.now() });
    } catch {}

    if (same) {
      location.assign(carried);
      return { mode: 'same', url: carried };
    }
    return { mode: openTab(carried) ? 'tab' : 'fail', url: carried };
  }

  /* -------------------------- DOM 工具引擎 -------------------------- */

  function inOwnUI(el) {
    try {
      return Boolean(el && el.closest && el.closest(SKIP_UI));
    } catch {
      return false;
    }
  }

  /** 完全落在视口矩形之外（上方/左侧也算） */
  function offscreenRect(r) {
    const w = window.innerWidth || 0;
    const h = window.innerHeight || 0;
    return r.right <= 0 || r.bottom <= 0 || r.left >= w || r.top >= h;
  }

  /**
   * 自身或祖先里有 fixed / sticky 定位 → 再怎么滚动也不会把它带进视口。
   * 抽屉、侧栏、弹层关闭时通常就是「fixed + translateX(100%)」停在屏幕外：
   * getBoundingClientRect 会给出正常的宽高和视口外的坐标，只看尺寸根本发现不了。
   */
  function pinnedOut(el) {
    let n = el;
    for (let depth = 0; n && depth < 12; depth++) {
      try {
        const pos = getComputedStyle(n).position;
        if (pos === 'fixed' || pos === 'sticky') return true;
      } catch {}
      n = n.parentElement;
    }
    return false;
  }

  function visible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || cs.opacity === '0') return false;
    try {
      if (el.closest('[aria-hidden="true"],[inert]')) return false;
    } catch {}
    if (offscreenRect(r) && pinnedOut(el)) return false;
    return true;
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

  /** 连续空 find 的次数：用来把「换个词再试」升级成「这页没有，别找了」 */
  let emptyFindStreak = 0;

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
    const hit = items.length > 0;
    emptyFindStreak = hit ? 0 : emptyFindStreak + 1;
    return {
      ok: hit,
      count: list.length,
      items,
      note: hit
        ? '用 i 做 click / type'
        : emptyFindStreak >= 2
          ? `连 ${emptyFindStreak} 次都没找到。这个页面大概率确实没有你要的元素：别再 find 同一个词，用 read_page 看全页，或直接 done 说明页面缺什么`
          : '没找到：换个更短的词，或用 selector 直接试 textarea / input，也可以 read_page 看全页',
    };
  }

  function pick(args) {
    if (Number.isInteger(args.i) && lastFind[args.i]) return lastFind[args.i];
    if (args.selector) {
      try {
        const el = document.querySelector(String(args.selector));
        if (el instanceof HTMLElement && !inOwnUI(el) && visible(el)) return el;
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

  // 站点自报家门（<meta name="cf-chat">）：任何域名部署了这套页面都能被认出来。
  // 顺手把当前域名记成 API 地址——换域名、绑多个域名都不用改脚本。
  const ownSite = (() => {
    try {
      if (!document.querySelector('meta[name="cf-chat"]')) return false;
      const origin = location.origin;
      const cur = String(get(K.base, '') || '');
      if (/^https?:\/\//.test(origin) && (!cur || cur === SITE)) set(K.base, origin);
      return true;
    } catch {
      return false;
    }
  })();

  if (ownSite || SITE_HOSTS.includes(location.hostname)) return; // 本站用站点自带的 Agent 面板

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
    let hopped = false; // 已把任务交接出去：收尾时不能把续跑数据删掉
    let stall = 0; // 连续无进展步数：到阈值强制收尾，别让模型空转烧 token
    let lastReadText = ''; // 最近一次 read_page 读到的正文，兜底产出结论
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

        // 无进展检测：区分「真在推进」和「原地空转」
        if (tool === 'read_page' && result && typeof result.text === 'string') lastReadText = result.text;
        const findFailed = tool === 'find' && (!result || result.ok === false || !result.count);
        const readEmpty = tool === 'read_page' && (!result || !result.text);
        if (findFailed || readEmpty) stall++;
        else stall = 0;

        // 连续空转 3 次：直接收尾，用已读到的内容兜底
        if (stall >= 3) {
          addLog('done', '自动收尾', '', '连续几次没进展，把已读到的内容直接给你');
          const answer = lastReadText
            ? `已读到的页面内容：\n\n${String(lastReadText).slice(0, 1500)}`
            : '页面里没找到可进一步操作的内容，任务到此为止。';
          addLog('done', '结论', '', answer);
          break;
        }

        if (result.navigating) {
          hopped = true;
          const h = handoff(result.url, goal, steps);
          if (h.mode === 'tab') {
            setStat('已开新标签页');
            addLog('', '换了标签页', '', '这个页面留着不动，新页面会自动接着跑（3 分钟内）');
            return;
          }
          if (h.mode === 'fail') {
            addLog('err', '打不开目标页', result.url, '可能被浏览器拦了，目标已填进输入框，手动打开后点开始即可');
            elGoal.value = result.url;
            return;
          }
          setStat('跳转中…');
          return;
        }
      }
    } finally {
      if (run && run.controller.signal.aborted) addLog('err', '已停止', '', '手动停止');
      setStat('');
      elBtnGo.disabled = false;
      elBtnStop.disabled = true;
      run = null;
      if (!hopped) del(K.run);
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
    let tries = 0;
    const attempt = () => {
      if (tryResume()) return;
      // 大站基本都是 SPA，hash 可能被路由改写/延迟可见；多等几秒再看，最多 12 秒
      if (++tries < 12) setTimeout(attempt, 1000);
    };
    attempt();
  })();

  /** 返回 true 表示已经接到任务（或明确不该接），停止重试 */
  function tryResume() {
    // 优先读 URL 里的交接单：跨站跳转时 GM / localStorage 都不一定共享，hash 一定在
    let saved = null;
    let viaHash = false;
    try {
      const m = /#cfagent=([^&#]+)/.exec(location.hash || '');
      if (m) {
        saved = decodeRun(m[1]);
        if (saved) {
          viaHash = true;
          // 把 hash 擦掉，免得刷新页面时又跑一遍
          try {
            history.replaceState(null, '', location.pathname + location.search);
          } catch {}
        }
      }
    } catch {}

    if (!saved) {
      const stored = get(K.run, null);
      if (stored) {
        if (typeof stored === 'string') {
          try {
            saved = JSON.parse(stored);
          } catch {
            saved = null;
          }
        } else {
          saved = stored;
        }
        if (saved) del(K.run);
      }
    }
    if (!saved || !saved.goal) return false;

    const age = Date.now() - Number(saved.at || 0);
    // hash 交接过来的放宽到 10 分钟：大站（B 站、淘宝）首屏经常要几秒到几十秒
    if (age > (viaHash ? 600000 : RESUME_TTL)) return true;

    elPanel.hidden = false;
    refreshSetup();
    if (!/^cfag_/.test(apiKey())) {
      addLog('err', '接到任务但没有密钥', '', '点下面「⚙ 密钥」填好 cfag_，再点开始');
      elGoal.value = saved.goal;
      return true;
    }
    const steps = Array.isArray(saved.steps) ? saved.steps : [];
    addLog('', '接上上次任务', '', saved.goal);
    setTimeout(() => resumeRun(saved.goal, steps), 400);
    return true;
  }

  async function resumeRun(goal, steps) {
    elGoal.value = goal;
    if (run) return;
    let hopped = false;
    let stall = 0;
    let lastReadText = '';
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

        if (tool === 'read_page' && result && typeof result.text === 'string') lastReadText = result.text;
        const findFailed = tool === 'find' && (!result || result.ok === false || !result.count);
        const readEmpty = tool === 'read_page' && (!result || !result.text);
        if (findFailed || readEmpty) stall++;
        else stall = 0;
        if (stall >= 3) {
          addLog('done', '自动收尾', '', '连续几次没进展，把已读到的内容直接给你');
          addLog('done', '结论', '', lastReadText ? `已读到的页面内容：\n\n${String(lastReadText).slice(0, 1500)}` : '页面里没找到可进一步操作的内容，任务到此为止。');
          break;
        }

        if (result.navigating) {
          hopped = true;
          const h = handoff(result.url, goal, steps);
          if (h.mode !== 'same') {
            addLog('', '换了标签页', '', '新页面自动接着跑（3 分钟内）');
            return;
          }
          return;
        }
      }
    } finally {
      setStat('');
      elBtnGo.disabled = false;
      elBtnStop.disabled = true;
      run = null;
      if (!hopped) del(K.run);
    }
  }
})();
