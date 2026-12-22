import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { buildStarfall } from '../scripts/build-starfall.mjs';

const VOID_TAGS = new Set(['input', 'br', 'hr', 'img', 'meta', 'link', 'path', 'circle']);

function decodeEntities(str) {
  return str
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function createDomStub() {
  class StubElement {
    constructor(tagName) {
      this.tagName = tagName.toUpperCase();
      this.nodeType = 1;
      this.attributes = new Map();
      this.children = [];
      this.parentNode = null;
      this.listeners = new Map();
      this._text = '';
      this._value = '';
      this.checked = false;
      this.disabled = false;
      this.hidden = false;
      this.open = false;
      this.scrollTop = 0;
      this.tabIndex = 0;
      const styleMap = new Map();
      this.style = {
        setProperty: (k, v) => styleMap.set(k, String(v)),
        removeProperty: k => styleMap.delete(k),
        getPropertyValue: k => styleMap.get(k) || '',
      };
      this.classList = {
        add: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          names.forEach(n => set.add(n));
          this.className = [...set].join(' ');
        },
        remove: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          names.forEach(n => set.delete(n));
          this.className = [...set].join(' ');
        },
        toggle: (name, force) => {
          const has = this.classList.contains(name);
          const next = force === undefined ? !has : Boolean(force);
          if (next) this.classList.add(name); else this.classList.remove(name);
          return next;
        },
        contains: name => this.className.split(/\s+/).filter(Boolean).includes(name),
      };
      this.dataset = new Proxy({}, {
        get: (_, prop) => {
          const attr = 'data-' + String(prop).replace(/[A-Z]/g, m => '-' + m.toLowerCase());
          return this.attributes.get(attr);
        },
        set: (_, prop, val) => {
          const attr = 'data-' + String(prop).replace(/[A-Z]/g, m => '-' + m.toLowerCase());
          this.attributes.set(attr, String(val));
          return true;
        },
        deleteProperty: (_, prop) => {
          const attr = 'data-' + String(prop).replace(/[A-Z]/g, m => '-' + m.toLowerCase());
          this.attributes.delete(attr);
          return true;
        },
      });
    }
    get id() { return this.attributes.get('id') || ''; }
    set id(v) { this.setAttribute('id', v); }
    get className() { return this.attributes.get('class') || ''; }
    set className(v) { this.setAttribute('class', v); }
    get type() { return this.attributes.get('type') || (this.tagName === 'BUTTON' ? 'submit' : 'text'); }
    set type(v) { this.setAttribute('type', v); }
    get value() {
      if (this.tagName === 'SELECT' && !this._value) {
        const first = this.children.find(c => c.tagName === 'OPTION');
        return first ? first.value : '';
      }
      return this._value;
    }
    set value(v) { this._value = String(v ?? ''); }
    get textContent() {
      if (!this.children.length) return this._text;
      return this._text + this.children.map(c => c.textContent).join('');
    }
    set textContent(v) {
      this.children = [];
      this._text = String(v ?? '');
    }
    get innerHTML() { return this._rawHtml ?? this.textContent; }
    set innerHTML(html) {
      this._rawHtml = String(html ?? '');
      this.children = [];
      this._text = '';
      parseInto(this, this._rawHtml);
    }
    set outerHTML(html) {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx < 0) return;
      const holder = new StubElement('div');
      holder.innerHTML = html;
      holder.children.forEach(c => { c.parentNode = this.parentNode; });
      this.parentNode.children.splice(idx, 1, ...holder.children);
      this.parentNode = null;
    }
    setAttribute(k, v) {
      const key = String(k);
      this.attributes.set(key, String(v));
      if (key === 'checked') this.checked = true;
      if (key === 'disabled') this.disabled = true;
      if (key === 'hidden') this.hidden = true;
      if (key === 'open') this.open = true;
      if (key === 'value') this._value = String(v);
    }
    getAttribute(k) { return this.attributes.get(String(k)) ?? null; }
    hasAttribute(k) { return this.attributes.has(String(k)); }
    removeAttribute(k) {
      const key = String(k);
      this.attributes.delete(key);
      if (key === 'disabled') this.disabled = false;
      if (key === 'hidden') this.hidden = false;
      if (key === 'open') this.open = false;
    }
    toggleAttribute(k, force) {
      const next = force === undefined ? !this.hasAttribute(k) : Boolean(force);
      if (next) this.setAttribute(k, ''); else this.removeAttribute(k);
      return next;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (typeof n === 'string') { this._text += n; continue; }
        if (!n) continue;
        if (n.parentNode) {
          const i = n.parentNode.children.indexOf(n);
          if (i >= 0) n.parentNode.children.splice(i, 1);
        }
        n.parentNode = this;
        this.children.push(n);
      }
    }
    prepend(...nodes) {
      for (const n of [...nodes].reverse()) {
        if (typeof n === 'string') { this._text = n + this._text; continue; }
        if (!n) continue;
        n.parentNode = this;
        this.children.unshift(n);
      }
    }
    after(...nodes) {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx < 0) return;
      const toInsert = nodes.filter(n => n && typeof n !== 'string');
      toInsert.forEach(n => { n.parentNode = this.parentNode; });
      this.parentNode.children.splice(idx + 1, 0, ...toInsert);
    }
    insertAdjacentHTML(position, html) {
      const holder = new StubElement('div');
      holder.innerHTML = html;
      if (position === 'afterbegin') this.prepend(...holder.children);
      else if (position === 'beforeend') this.append(...holder.children);
    }
    remove() {
      if (!this.parentNode) return;
      const i = this.parentNode.children.indexOf(this);
      if (i >= 0) this.parentNode.children.splice(i, 1);
      this.parentNode = null;
    }
    addEventListener(type, fn, options) {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
      let list = this.listeners.get(type);
      if (!list) { list = []; this.listeners.set(type, list); }
      list.push({ fn, capture, once: Boolean(options?.once) });
    }
    dispatchEvent(event) {
      event.target ??= this;
      let stopped = false;
      event.preventDefault ??= () => { event.defaultPrevented = true; };
      event.stopPropagation ??= () => { stopped = true; };
      const chain = [];
      for (let cur = this; cur; cur = cur.parentNode) chain.unshift(cur);
      for (const node of chain) {
        for (const item of [...(node.listeners.get(event.type) || [])]) {
          if (!item.capture) continue;
          item.fn.call(node, event);
        }
        if (stopped) return !event.defaultPrevented;
      }
      for (const node of chain.reverse()) {
        for (const item of [...(node.listeners.get(event.type) || [])]) {
          if (item.capture) continue;
          item.fn.call(node, event);
        }
        if (stopped) return !event.defaultPrevented;
      }
      return !event.defaultPrevented;
    }
    click() {
      this.dispatchEvent({ type: 'click', target: this, detail: 1 });
    }
    focus() { doc.activeElement = this; }
    select() {}
    getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 100 }; }
    setPointerCapture() {}
    show() { this.open = true; }
    showModal() { this.open = true; }
    close() {
      if (!this.open) return;
      this.open = false;
      this.dispatchEvent({ type: 'close', target: this });
    }
    matches(selector) {
      return selector.split(',').some(part => matchesChain(this, part.trim()));
    }
    closest(selector) {
      for (let cur = this; cur; cur = cur.parentNode) {
        if (cur.matches(selector)) return cur;
      }
      return null;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = node => {
        for (const child of node.children) {
          if (child.matches(selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    }
  }

  function matchesSimple(el, sel) {
    let rest = sel.trim();
    if (!rest) return false;
    const tagMatch = rest.match(/^[a-zA-Z0-9_-]+/);
    if (tagMatch) {
      if (el.tagName !== tagMatch[0].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    while (rest.length) {
      if (rest.startsWith('#')) {
        const m = rest.slice(1).match(/^[A-Za-z0-9_-]+/);
        if (!m || el.id !== m[0]) return false;
        rest = rest.slice(1 + m[0].length);
      } else if (rest.startsWith('.')) {
        const m = rest.slice(1).match(/^[A-Za-z0-9_-]+/);
        if (!m || !el.classList.contains(m[0])) return false;
        rest = rest.slice(1 + m[0].length);
      } else if (rest.startsWith('[')) {
        const end = rest.indexOf(']');
        if (end < 0) return false;
        const inner = rest.slice(1, end);
        const eq = inner.indexOf('=');
        if (eq < 0) {
          if (!el.hasAttribute(inner.trim())) return false;
        } else {
          const k = inner.slice(0, eq).trim();
          const v = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
          if (el.getAttribute(k) !== v) return false;
        }
        rest = rest.slice(end + 1);
      } else if (rest.startsWith(':not(')) {
        const end = rest.indexOf(')');
        if (end < 0) return false;
        if (matchesSimple(el, rest.slice(5, end))) return false;
        rest = rest.slice(end + 1);
      } else {
        return false;
      }
    }
    return true;
  }

  function matchesChain(el, chain) {
    const tokens = chain.replace(/\s*>\s*/g, ' > ').trim().split(/\s+/);
    let cur = el;
    for (let i = tokens.length - 1; i >= 0; i--) {
      const tok = tokens[i];
      if (tok === '>') {
        i--;
        cur = cur.parentNode;
        if (!cur || !matchesSimple(cur, tokens[i])) return false;
        continue;
      }
      if (i === tokens.length - 1) {
        if (!matchesSimple(cur, tok)) return false;
      } else {
        let p = cur.parentNode;
        while (p && !matchesSimple(p, tok)) p = p.parentNode;
        if (!p) return false;
        cur = p;
      }
    }
    return true;
  }

  function parseInto(root, html) {
    const stack = [root];
    const tokenRe = /<(\/?)([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g;
    let m;
    while ((m = tokenRe.exec(html)) !== null) {
      const parent = stack[stack.length - 1];
      if (m[4] !== undefined) {
        const text = decodeEntities(m[4]);
        if (parent === root) parent._text += text;
        else parent._text += text;
        continue;
      }
      const isClose = m[1] === '/';
      const tag = m[2].toLowerCase();
      const attrStr = m[3] || '';
      if (isClose) {
        for (let i = stack.length - 1; i > 0; i--) {
          if (stack[i].tagName === tag.toUpperCase()) { stack.length = i; break; }
        }
        continue;
      }
      const el = new StubElement(tag);
      const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      let am;
      while ((am = attrRe.exec(attrStr)) !== null) {
        const name = am[1];
        if (name === '/') continue;
        const val = am[2] ?? am[3] ?? am[4] ?? '';
        el.setAttribute(name, decodeEntities(val));
      }
      if (tag === 'textarea') {
        const closeIdx = html.indexOf('</textarea>', tokenRe.lastIndex);
        if (closeIdx >= 0) {
          const content = decodeEntities(html.slice(tokenRe.lastIndex, closeIdx));
          el._text = content;
          el._value = content;
          tokenRe.lastIndex = closeIdx + '</textarea>'.length;
        }
      }
      parent.append(el);
      if (!VOID_TAGS.has(tag) && !attrStr.trim().endsWith('/') && tag !== 'textarea') {
        stack.push(el);
      }
    }
  }

  const doc = {
    readyState: 'complete',
    hidden: false,
    activeElement: null,
    documentElement: new StubElement('html'),
    head: new StubElement('head'),
    body: new StubElement('body'),
    createElement: tag => new StubElement(tag),
    getElementById: id => doc.documentElement.querySelector(`#${id}`),
    querySelector: sel => doc.documentElement.querySelector(sel),
    querySelectorAll: sel => doc.documentElement.querySelectorAll(sel),
    addEventListener() {},
  };
  doc.documentElement.append(doc.head, doc.body);
  return doc;
}

test('starfall bundle builds, parses cleanly, and executes end-to-end in mock Starfall runtime', async () => {
  const built = buildStarfall();
  assert.ok(fs.existsSync(built.jsOut));
  assert.ok(fs.existsSync(built.jsonOut));

  const bundleCode = fs.readFileSync(built.jsOut, 'utf8');
  const jsonPayload = JSON.parse(fs.readFileSync(built.jsonOut, 'utf8'));
  assert.equal(jsonPayload.type, 'script');
  assert.equal(jsonPayload.enabled, true);
  assert.match(jsonPayload.info, /v0\.9\.70/);
  assert.deepEqual(jsonPayload.button.buttons, []);
  assert.equal(jsonPayload.content, bundleCode);
  assert.doesNotThrow(() => new Function(bundleCode));

  const doc = createDomStub();
  const storageMap = new Map();
  let flushCount = 0;
  const hostListeners = new Map();
  const toasts = [];
  const replacedButtonsCalls = [];
  const windowListeners = new Map();
  const starfallMessages = [
    { db_id: 101, message_id: 0, role: 'user', message: '你好。', swipe_id: 0, swipes: ['你好。'] },
    { db_id: 102, message_id: 1, role: 'assistant', message: '沈青极其疲惫，对顾衍说句话。', swipe_id: 0, swipes: ['沈青极其疲惫，对顾衍说句话。'] },
  ];

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    Promise,
    Date,
    Math,
    JSON,
    Map,
    Set,
    WeakMap,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    BigInt,
    AbortController,
    URL,
    Blob,
    CSS: { escape: String },
    structuredClone,
    innerWidth: 900,
    innerHeight: 700,
    screen: { width: 358, height: 696 },
    document: doc,
    localStorage: {
      getItem: k => (storageMap.has(String(k)) ? storageMap.get(String(k)) : null),
      setItem: (k, v) => storageMap.set(String(k), String(v)),
      removeItem: k => storageMap.delete(String(k)),
      __starfallFlush: async () => { flushCount++; },
    },
    sessionStorage: {
      getItem() { throw new Error('SecurityError'); },
      setItem() { throw new Error('SecurityError'); },
      removeItem() {},
    },
    confirm: () => false,
    tavern_events: {
      CHAT_CHANGED: 'CHAT_CHANGED',
      CHAT_LOADED: 'CHAT_LOADED',
      GENERATION_STARTED: 'GENERATION_STARTED',
      GENERATION_STOPPED: 'GENERATION_STOPPED',
      GENERATION_ENDED: 'GENERATION_ENDED',
      CHARACTER_MESSAGE_RENDERED: 'CHARACTER_MESSAGE_RENDERED',
      MESSAGE_RECEIVED: 'MESSAGE_RECEIVED',
      MESSAGE_SWIPED: 'MESSAGE_SWIPED',
      MESSAGE_EDITED: 'MESSAGE_EDITED',
      MESSAGE_UPDATED: 'MESSAGE_UPDATED',
      MESSAGE_DELETED: 'MESSAGE_DELETED',
    },
    SillyTavern: {
      chatId: '42',
      getCurrentChatId: () => '42',
      getContext: () => ({ name1: '顾衍', name2: '沈青', chatId: '42', characters: [{ name: '沈青', avatar: '' }] }),
    },
    getLastMessageId: async () => starfallMessages.length - 1,
    getChatMessagesAsync: async range => {
      if (range === '1' || range === 1) return [structuredClone(starfallMessages[1])];
      if (range === '2' || range === 2) return [structuredClone(starfallMessages[2])];
      return structuredClone(starfallMessages);
    },
    setChatMessages: async updates => {
      for (const item of updates) {
        const target = starfallMessages.find(m => (item.db_id && m.db_id === item.db_id) || m.message_id === item.message_id);
        if (target) {
          target.message = item.message;
          if (Array.isArray(target.swipes)) target.swipes[target.swipe_id] = item.message;
        }
      }
      return true;
    },
    eventOn: (ev, fn) => {
      let list = hostListeners.get(ev);
      if (!list) { list = []; hostListeners.set(ev, list); }
      list.push(fn);
    },
    toast: (type, text) => toasts.push({ type, text }),
    replaceScriptButtons: buttons => replacedButtonsCalls.push(buttons),
    addEventListener: (ev, fn) => {
      let list = windowListeners.get(ev);
      if (!list) { list = []; windowListeners.set(ev, list); }
      list.push(fn);
    },
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(bundleCode, sandbox);
  await new Promise(resolve => setTimeout(resolve, 40));

  const inst = sandbox.__TR_STARFALL_INSTANCE__;
  assert.ok(inst, 'Starfall instance should initialize');
  const styleEl = doc.getElementById('tr-starfall-style');
  assert.ok(styleEl, 'Starfall CSS should be injected');
  const hostCss = styleEl.textContent.slice(styleEl.textContent.lastIndexOf('html,body{'));
  assert.match(hostCss, /#tr-root\{[^}]*width:100%;height:100%/);
  assert.doesNotMatch(hostCss, /100vw|100dvh/);
  assert.doesNotMatch(hostCss, /#tr-sf-sizer\{[^}]*464px/);
  assert.ok(doc.querySelector('meta[name="viewport"]'), 'Viewport meta should be injected');
  assert.equal(JSON.stringify(replacedButtonsCalls), '[[]]', 'Stale script buttons should be cleared');
  const sizer = doc.getElementById('tr-sf-sizer');
  assert.ok(sizer, 'Starfall sizer element should be present');
  assert.equal(sizer.style.width, '330px', 'Sizer width should clamp to mobile screen width - 28');
  assert.equal(sizer.style.height, '556px', 'Sizer height should clamp to mobile screen height - 140');
  sandbox.innerWidth = 200;
  sandbox.innerHeight = 200;
  for (const fn of windowListeners.get('resize') || []) fn();
  assert.equal(sizer.style.width, '330px', 'Resize must not shrink sizer width in a feedback loop');
  assert.equal(sizer.style.height, '556px', 'Resize must not shrink sizer height in a feedback loop');
  sandbox.innerWidth = 900;
  sandbox.innerHeight = 700;
  assert.equal(typeof sandbox.__TR_REGEX_RUNNER__, 'function', 'Inline regex runner should be registered');
  assert.equal(inst.ui.dialog.open, true, 'Main revision dialog should be open');

  // Verify clicking rules navigation inside dialog switches screens cleanly.
  const rulesBtn = inst.ui.dialog.querySelector('[data-screen="rules"]');
  assert.ok(rulesBtn, 'Rules nav button should exist');
  rulesBtn.click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(inst.ui.screen, 'rules', 'Clicking rules button should open rules screen');
  const backBtn = inst.ui.dialog.querySelector('[data-screen="review"]');
  assert.ok(backBtn, 'Back button to review should exist');
  backBtn.click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(inst.ui.screen, 'review', 'Clicking back should return to review screen');

  // Verify settings defaults and persistence to localStorage.
  const settings = inst.controller.settings();
  assert.equal(settings.characterRevisionEnabled, false);
  settings.rules.push({
    id: 'macro_rule',
    kind: 'regex',
    find: '对{{char}}',
    values: ['对{{random::沈青::阿青}}'],
    remove: false,
    enabled: true,
    editorVersion: 1,
    priorityLevel: 1,
    execution: 'inherit',
    groupId: null,
  });
  //Wait: find uses plain regex; let's test replacement macro with {{char}} & {{random::...}}!
  settings.rules.pop();
  settings.rules.push({
    id: 'macro_rule',
    kind: 'regex',
    find: '说句话',
    values: ['对{{char}}{{random::轻声::低声}}开口'],
    remove: false,
    enabled: true,
    editorVersion: 1,
    priorityLevel: 1,
    execution: 'inherit',
    groupId: null,
  });
  inst.controller.saveSettings();
  assert.ok(storageMap.has('tr_sf_settings_v1'));

  // Re-detect floor 1 using inline regex + macro resolver, apply, verify read-back, then undo.
  await inst.ui.open(1, { force: true });
  const round = inst.ui.panelRound();
  assert.ok(round && round.count >= 2, 'Should detect default literal rule and regex+macro rule');

  await inst.controller.commit(round);
  assert.match(starfallMessages[1].message, /^沈青疲惫，对顾衍对沈青(?:轻声|低声)开口。$/);
  assert.ok(flushCount >= 1, 'Storage flush should be triggered after commit');

  await inst.controller.commit(round, { undo: true });
  assert.equal(starfallMessages[1].message, '沈青极其疲惫，对顾衍说句话。');

  // Verify 2-click confirm polyfill.
  assert.equal(sandbox.confirm('确定删除规则？'), false);
  assert.equal(sandbox.confirm('确定删除规则？'), true);

  // Verify auto-detection reacts to Starfall CHARACTER_MESSAGE_RENDERED while collapsed.
  sandbox.innerWidth = 0;
  starfallMessages.push({
    db_id: 103,
    message_id: 2,
    role: 'assistant',
    message: '她极其紧张地攥紧了衣角。',
    swipe_id: 0,
    swipes: ['她极其紧张地攥紧了衣角。'],
  });
  for (const fn of hostListeners.get('CHARACTER_MESSAGE_RENDERED') || []) {
    await fn(2);
  }
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal(inst.ui.panelRound()?.messageId, 2);
  assert.ok(toasts.some(t => t.type === 'info' && /检测到/.test(t.text)));

  // Starfall v0.9.70 exposes full parity: floating floor wheel, 3-mode switcher, header sync button, NO legacy .tr-sf-bar.
  assert.equal(inst.ui.dialog.querySelector('.tr-sf-bar'), null);
  assert.ok(inst.ui.dialog.querySelector('.tr-floor-trigger'));
  assert.ok(inst.ui.dialog.querySelector('.tr-mode-trigger'));
  assert.ok(inst.ui.dialog.querySelector('.tr-sf-sync-nav'));
  assert.deepEqual({ ...inst.ui.capabilities }, {
    floorSwitcher: true,
    batchReview: true,
    cleanup: true,
    includeUserMessages: true,
    bodyPresets: true,
  });

  // Sync button must reuse an auto-applied round instead of wiping rows and undo.
  sandbox.innerWidth = 900;
  inst.controller.settings().rules.push({
    id: 'auto_spine',
    kind: 'regex',
    find: '脊背',
    values: [],
    remove: true,
    action: 'delete',
    enabled: true,
    editorVersion: 1,
    priorityLevel: 1,
    execution: 'auto',
    groupId: null,
  });
  starfallMessages.push({
    db_id: 104,
    message_id: 3,
    role: 'assistant',
    message: '她脊背发凉。',
    swipe_id: 0,
    swipes: ['她脊背发凉。'],
  });
  for (const fn of hostListeners.get('CHARACTER_MESSAGE_RENDERED') || []) {
    await fn(3);
  }
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal(starfallMessages[3].message, '她发凉。');

  // Switching floors via floor switcher API (backing the wheel) must reuse an auto-applied round instead of wiping rows and undo.
  await inst.ui.switchReviewFloor(3);
  assert.equal(inst.ui.panelRound()?.messageId, 3);
  assert.equal(inst.ui.panelRound()?.groups.length, 1, 'Selecting auto-applied floor must preserve applied row');
  assert.ok(inst.ui.panelRound()?.undo, 'Selecting auto-applied floor must preserve undo state');

  const sfSync = inst.ui.dialog.querySelector('.tr-sf-sync-nav');
  assert.ok(sfSync);
  sfSync.click();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(inst.ui.panelRound()?.messageId, 3);
  assert.equal(inst.ui.panelRound()?.groups.length, 1, 'Sync button must preserve applied row');
  assert.ok(inst.ui.panelRound()?.undo, 'Sync button must preserve undo state');

  // Verify body presets via in-panel presetModal (NO window.prompt).
  rulesBtn.click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(inst.ui.dialog.querySelector('.tr-preset-trigger'), 'Rules toolbar should expose preset trigger');
  assert.ok(inst.ui.presetModal, 'In-panel presetModal should exist');
  const origPresetId = inst.controller.settings().activeBodyPresetId;
  inst.ui.presetModalMode = 'duplicate';
  inst.ui.presetModal.querySelector('.tr-modal-body').innerHTML = '<form id="tr-preset-form"><input id="tr-preset-name" value="星落副本"></form>';
  inst.ui.presetModal.showModal();
  inst.ui.submit({ target: { id: 'tr-preset-form' } });
  assert.notEqual(inst.controller.settings().activeBodyPresetId, origPresetId);
  assert.equal(inst.controller.settings().activeBodyPresetName, '星落副本');

  // Verify tag cleanup across AI <thinking> and user （…） without fabricating swipes.
  starfallMessages.push({
    db_id: 105,
    message_id: 4,
    role: 'user',
    message: '（提醒：慢点）继续写吧。',
  });
  starfallMessages.push({
    db_id: 106,
    message_id: 5,
    role: 'assistant',
    message: '<thinking>星落推理</thinking>\n\n她笑着点了点头（轻声）。',
    swipe_id: 0,
    swipes: ['<thinking>星落推理</thinking>\n\n她笑着点了点头（轻声）。'],
  });
  await inst.host.syncChat();
  assert.equal(Object.hasOwn(inst.host.context.chat[4], 'swipes'), false, 'syncChat must NOT fabricate swipes on user message');
  inst.controller.settings().includeUserMessages.cleanup = true;
  inst.controller.settings().cleanup = {
    initialized: true,
    exclusionSelections: { '["<thinking>","</thinking>"]': { enabled: true, role: 'assistant' } },
    customRules: [{ id: 'sf-paren', start: '（', end: '）', enabled: true, role: 'user' }],
  };
  await inst.ui.click({ target: { closest: sel => sel === 'button' ? { dataset: { screen: 'review' }, disabled: false, type: 'button' } : null } });
  inst.ui.reviewMode = 'cleanup';
  inst.ui.render();
  assert.equal(inst.ui.cleanupSession.snapshot.floors.length, 6);
  const cleanupBtn = inst.ui.dialog.querySelector('[data-action="cleanup-scan"]');
  assert.ok(cleanupBtn);
  cleanupBtn.click();
  await new Promise(resolve => setTimeout(resolve, 40));
  const applyCleanupBtn = inst.ui.dialog.querySelector('[data-action="cleanup-apply"]');
  assert.ok(applyCleanupBtn);
  applyCleanupBtn.click();
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(starfallMessages[4].message, '继续写吧。');
  assert.equal(starfallMessages[5].message, '她笑着点了点头（轻声）。');
  assert.ok(inst.controller.undoCleanup, 'Cleanup undo should be ready after Starfall commit');

  await inst.controller.commitCleanup(null, { undo: true });
  assert.equal(starfallMessages[4].message, '（提醒：慢点）继续写吧。');
  assert.equal(starfallMessages[5].message, '<thinking>星落推理</thinking>\n\n她笑着点了点头（轻声）。');

  // Verify batch review scan + multi-message commit + undo in mock Starfall runtime.
  inst.ui.reviewMode = 'batch';
  inst.ui.batchSession.snapshotDirty = true;
  inst.ui.render();
  const batchScanBtn = inst.ui.dialog.querySelector('[data-action="batch-scan"]');
  assert.ok(batchScanBtn);
  batchScanBtn.click();
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(inst.ui.batchSession.phase, 'review');
  assert.ok(inst.ui.batchSession.scan.matchedCount >= 1);
  const batchApplyRes = await inst.controller.commitBatch(inst.ui.batchSession.scan);
  assert.ok(batchApplyRes.changed >= 1);
});
