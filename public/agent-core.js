/**
 * ============================================================
 *  Agent 引擎 · 页面内版本
 *  - 把 /api/agent 下发的动作翻译成真实的 DOM 操作
 *  - 油猴脚本里有一份等价实现（public/cf-agent.user.js），
 *    工具名与返回结构必须保持一致
 *  - 只操作「当前页面」，不发请求、不碰任何凭据
 * ============================================================
 */
(function () {
  'use strict';

  const MAX_TEXT = 3000;
  const SKIP_UI = '[data-agent-ui],#cf-agent-root';

  /** 是否在我们自己的 Agent 界面里（不能让它点自己） */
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
    // aria-hidden / inert 在语义上已经对辅助技术隐藏，别再交给模型
    try {
      if (el.closest('[aria-hidden="true"],[inert]')) return false;
    } catch {}
    // 视口外分两种：页面下方的内容能滚过去，保留；被固定面板挪出去的回不来，排除
    if (offscreenRect(r) && pinnedOut(el)) return false;
    return true;
  }

  function sq(s) {
    return String(s == null ? '' : s)
      .replace(/\s+/g, ' ')
      .trim();
  }

  function textOf(el) {
    if (!el) return '';
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      return sq(el.value || el.placeholder || '');
    }
    if (tag === 'SELECT') {
      const opt = el.selectedOptions && el.selectedOptions[0];
      return sq(opt ? opt.textContent : el.value);
    }
    return sq(el.innerText || el.textContent || '').slice(0, 120);
  }

  /** 交互元素优先：按钮/链接/输入框排在正文前面 */
  const INTERACTIVE =
    'a[href],button,input,textarea,select,summary,label,[role="button"],[role="link"],[role="tab"],[role="checkbox"],[contenteditable="true"],[onclick]';

  function collect(selector) {
    let list = [];
    try {
      list = selector ? Array.from(document.querySelectorAll(selector)) : Array.from(document.querySelectorAll(INTERACTIVE));
    } catch {
      list = [];
    }
    // 兜底：没有交互元素时退回「所有带文字的块」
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
        ? '用 i 字段做 click / type'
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
        // 明确给了 selector 也别碰看不见的（比如停在屏幕外的抽屉输入框）
        if (el && el instanceof HTMLElement && !inOwnUI(el) && visible(el)) return el;
      } catch {}
    }
    if (args.text) {
      const text = sq(args.text).toLowerCase();
      const list = collect('');
      return (
        list.find((el) => textOf(el).toLowerCase() === text) ||
        list.find((el) => textOf(el).toLowerCase().includes(text)) ||
        null
      );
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
    if (!el) return { ok: false, error: '没找到要点的元素，先 find 一下' };
    try {
      el.scrollIntoView({ block: 'center', inline: 'center' });
    } catch {}
    if (el.disabled) return { ok: false, error: '该元素是 disabled 状态，点不动' };
    if (el.tagName === 'A' && el.target === '_blank') {
      el.click();
      return { ok: true, clicked: shape(el, -1), note: '在新标签打开，本页不动' };
    }
    fireMouse(el, 'pointerdown');
    fireMouse(el, 'mousedown');
    fireMouse(el, 'pointerup');
    fireMouse(el, 'mouseup');
    if (typeof el.click === 'function') el.click();
    else fireMouse(el, 'click');
    return { ok: true, clicked: shape(el, -1) };
  }

  function nativeSet(el, value) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
  }

  function fireKey(el, key) {
    const opts = { key, code: key, bubbles: true, cancelable: true, composed: true };
    if (key === 'Enter') opts.keyCode = 13;
    ['keydown', 'keypress', 'keyup'].forEach((t) => el.dispatchEvent(new KeyboardEvent(t, opts)));
  }

  function type(args) {
    const el = pick(args);
    if (!el) return { ok: false, error: '没找到输入框，先 find 一下' };
    const text = String(args.text == null ? '' : args.text);
    const tag = el.tagName;
    if (!/^(INPUT|TEXTAREA)$/.test(tag) && !el.isContentEditable) {
      return { ok: false, error: `这个元素（${tag.toLowerCase()}）不能输入文字` };
    }
    try {
      el.focus();
    } catch {}
    if (el.isContentEditable) {
      el.textContent = text;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
    } else {
      if (tag === 'INPUT' && /^(checkbox|radio|file)$/i.test(el.type || '')) {
        return { ok: false, error: '这是勾选框/文件域，请用 click' };
      }
      nativeSet(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    if (args.submit) {
      fireKey(el, 'Enter');
      const form = el.closest && el.closest('form');
      if (form && typeof form.requestSubmit === 'function') {
        try {
          form.requestSubmit();
        } catch {}
      }
    }
    return { ok: true, field: shape(el, -1), filled: text.length, submitted: Boolean(args.submit) };
  }

  function press(args) {
    const key = String(args.key || 'Enter');
    const el = document.activeElement || document.body;
    fireKey(el, key);
    return { ok: true, key };
  }

  function scroll(args) {
    const to = String(args.to || 'down');
    const amount = Math.max(80, Math.min(Number(args.amount) || 520, 4000));
    if (to === 'top') window.scrollTo({ top: 0 });
    else if (to === 'bottom') window.scrollTo({ top: document.body.scrollHeight });
    else window.scrollBy({ top: to === 'up' ? -amount : amount });
    return { ok: true, y: Math.round(window.scrollY), to };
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
    const raw = bodyText(main);
    const text = raw
      .replace(/\n{3,}/g, '\n\n')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
    const links = collect('a[href]')
      .slice(0, 12)
      .map((a) => `${textOf(a).slice(0, 40)} → ${String(a.getAttribute('href') || '').slice(0, 60)}`);
    const inputs = collect('input,textarea,select')
      .slice(0, 12)
      .map((el) => `${el.tagName.toLowerCase()}${el.type ? '[' + el.type + ']' : ''} ${textOf(el).slice(0, 36)}`);
    return {
      ok: true,
      url: location.href,
      title: document.title,
      chars: text.length,
      truncated: text.length > max,
      text: text.slice(0, max),
      links,
      inputs,
      scroll: [Math.round(window.scrollY), Math.round(document.body.scrollHeight)],
    };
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
        return { ok: false, error: '选择器不合法：' + selector };
      }
      if (el) return { ok: true, found: selector, ms: Date.now() - t0 };
      await new Promise((r) => setTimeout(r, 150));
    }
    return { ok: false, error: `等了 ${ms}ms 还没出现：${selector}` };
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
      case 'press':
        return press(a);
      case 'scroll':
        return scroll(a);
      case 'wait':
        return waitTool(a);
      case 'goto': {
        const url = String(a.url || '');
        if (!/^https?:\/\//i.test(url)) return { ok: false, error: '只支持 http(s) 网址' };
        return { ok: true, navigating: true, url };
      }
      default:
        return { ok: false, error: `未知工具：${name}` };
    }
  }

  /** 给 UI 用：当前页面概况 + 是否有扩展桥接 */
  function info() {
    return {
      ok: true,
      bridge: 'page',
      url: location.href,
      title: document.title,
      chars: String(document.body.innerText || '').length,
      interactive: collect('').length,
    };
  }

  window.CFAgentCore = { call, info };
})();
