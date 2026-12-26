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
  assert.equal(jsonPayload.info, `词句修订 v${built.version}（星落·酒馆助手适配版）`);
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

test('starfall button-click saving works without native form submit, shows inline modal errors, and clears stale status on re-detect', async () => {
  const built = buildStarfall();
  const bundleCode = fs.readFileSync(built.jsOut, 'utf8');
  const doc = createDomStub();
  const storageMap = new Map();
  let flushCount = 0;
  const starfallMessages = [
    { db_id: 201, message_id: 0, role: 'assistant', message: '他极其紧张。', swipe_id: 0, swipes: ['他极其紧张。'] },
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
    screen: { width: 900, height: 700 },
    document: doc,
    matchMedia: () => ({ matches: false }),
    localStorage: {
      getItem: k => (storageMap.has(String(k)) ? storageMap.get(String(k)) : null),
      setItem: (k, v) => storageMap.set(String(k), String(v)),
      removeItem: k => storageMap.delete(String(k)),
      __starfallFlush: async () => { flushCount++; },
    },
    confirm: () => true,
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
      chatId: '99',
      getCurrentChatId: () => '99',
      getContext: () => ({ name1: '顾衍', name2: '沈青', chatId: '99', characters: [{ name: '沈青', avatar: '' }] }),
    },
    getLastMessageId: async () => starfallMessages.length - 1,
    getChatMessagesAsync: async range => {
      if (range === '0' || range === 0) return [structuredClone(starfallMessages[0])];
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
    eventOn: () => {},
    toast: () => {},
    replaceScriptButtons: () => {},
    addEventListener: () => {},
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(bundleCode, sandbox);
  await new Promise(resolve => setTimeout(resolve, 40));

  const inst = sandbox.__TR_STARFALL_INSTANCE__;
  assert.ok(inst);

  // Stale status error should clear when clicking 重新检测.
  inst.ui.say('正文或回复版本已变化，请重新检测，避免覆盖你的修改。', true);
  assert.match(inst.ui.dialog.querySelector('.tr-status').textContent, /正文或回复版本已变化/);
  const scanBtn = inst.ui.dialog.querySelector('[data-action="scan"]');
  assert.ok(scanBtn);
  scanBtn.click();
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(inst.ui.dialog.querySelector('.tr-status').textContent, '');

  // Switch to rules screen.
  inst.ui.dialog.querySelector('[data-screen="rules"]').click();
  await new Promise(resolve => setTimeout(resolve, 20));
  const flushesBefore = flushCount;

  // 1) Create a new rule using button click (no form submit event), including validation error banner check.
  inst.ui.openRuleModal('new');
  const saveRuleBtn = inst.ui.ruleModal.querySelector('[data-action="save-rule"]');
  assert.ok(saveRuleBtn, 'save-rule button should exist');
  assert.equal(saveRuleBtn.type, 'button', 'save-rule must be type=button for sandboxed iframes');

  // Empty find triggers validation error rendered inside ruleModal.
  saveRuleBtn.click();
  await new Promise(resolve => setTimeout(resolve, 20));
  const modalErr = inst.ui.ruleModal.querySelector('.tr-modal-error');
  assert.ok(modalErr && modalErr.textContent.length > 0, 'Validation error should appear inside open ruleModal');

  // Typing clears modal error, then clicking save-rule saves & flushes immediately.
  const findInput = inst.ui.ruleModal.querySelector('#tr-find');
  findInput.value = '不由自主';
  findInput.dispatchEvent({ type: 'input', target: findInput });
  assert.equal(inst.ui.ruleModal.querySelector('.tr-modal-error'), null, 'Typing inside modal should clear .tr-modal-error');
  saveRuleBtn.click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(inst.ui.ruleModal.open, false);
  assert.ok(inst.controller.settings().rules.some(r => r.find === '不由自主'));
  assert.ok(JSON.parse(storageMap.get('tr_sf_settings_v1')).rules.some(r => r.find === '不由自主'));
  assert.ok(flushCount > flushesBefore, 'Saving a rule should trigger leading flush immediately');

  // 2) Edit an existing rule via save-rule button click (including inline rule naming).
  const created = inst.controller.settings().rules.find(r => r.find === '不由自主');
  inst.ui.openRuleModal(created.id);
  const nameInput = inst.ui.ruleModal.querySelector('#tr-rule-name');
  const nameSizer = inst.ui.ruleModal.querySelector('.tr-rule-name-sizer');
  assert.ok(nameInput && nameSizer, 'inline rule name input and sizer should exist in ruleModal header');
  assert.equal(nameSizer.textContent, '规则');
  nameInput.value = '123';
  nameInput.dispatchEvent({ type: 'input', target: nameInput });
  assert.equal(nameSizer.textContent, '123');
  const editFind = inst.ui.ruleModal.querySelector('#tr-find');
  editFind.value = '情不自禁';
  editFind.dispatchEvent({ type: 'input', target: editFind });
  inst.ui.ruleModal.querySelector('[data-action="save-rule"]').click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(inst.ui.ruleModal.open, false);
  assert.ok(inst.controller.settings().rules.some(r => r.id === created.id && r.find === '情不自禁' && r.name === '123'));
  assert.ok(JSON.parse(storageMap.get('tr_sf_settings_v1')).rules.some(r => r.id === created.id && r.find === '情不自禁' && r.name === '123'));
  assert.match(inst.ui.dialog.querySelector('.tr-rules-list').innerHTML, /123中 · 删除/);

  // Clearing the name restores default '规则' sizer and regex summary display.
  inst.ui.openRuleModal(created.id);
  const nameInputClear = inst.ui.ruleModal.querySelector('#tr-rule-name');
  const nameSizerClear = inst.ui.ruleModal.querySelector('.tr-rule-name-sizer');
  assert.equal(nameInputClear.value, '123');
  assert.equal(nameSizerClear.textContent, '123');
  nameInputClear.value = '';
  nameInputClear.dispatchEvent({ type: 'input', target: nameInputClear });
  assert.equal(nameSizerClear.textContent, '规则');
  inst.ui.ruleModal.querySelector('[data-action="save-rule"]').click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(inst.ui.ruleModal.open, false);
  assert.equal(Object.hasOwn(inst.controller.settings().rules.find(r => r.id === created.id), 'name'), false);
  assert.match(inst.ui.dialog.querySelector('.tr-rules-list').innerHTML, /情不自禁中 · 删除/);

  // 3) Create a group via save-group button click (no form submit event).
  inst.ui.openGroupModal(null);
  const saveGroupBtn = inst.ui.groupModal.querySelector('[data-action="save-group"]');
  assert.ok(saveGroupBtn);
  assert.equal(saveGroupBtn.type, 'button');
  inst.ui.groupModal.querySelector('#tr-group-name').value = '星落测试组';
  saveGroupBtn.click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(inst.ui.groupModal.open, false);
  assert.ok(JSON.parse(storageMap.get('tr_sf_settings_v1')).ruleGroups.some(g => g.name === '星落测试组'));

  // 4) Create a preset via preset menu + save-preset button click (no form submit event).
  (inst.ui.dialog.querySelector('[data-action="toggle-preset-actions"]') || inst.ui.dialog.querySelector('[data-action="toggle-preset-menu"]')).click();
  await new Promise(resolve => setTimeout(resolve, 10));
  inst.ui.dialog.querySelector('[data-action="create-body-preset"]').click();
  await new Promise(resolve => setTimeout(resolve, 10));
  const savePresetBtn = inst.ui.presetModal.querySelector('[data-action="save-preset"]');
  assert.ok(savePresetBtn);
  assert.equal(savePresetBtn.type, 'button');
  inst.ui.presetModal.querySelector('#tr-preset-name').value = '星落新预设';
  savePresetBtn.click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(inst.ui.presetModal.open, false);
  assert.equal(JSON.parse(storageMap.get('tr_sf_settings_v1')).activeBodyPresetName, '星落新预设');
});

test('starfall handles delayed setChatMessages read-back, concurrent MESSAGE_UPDATED, and resolvePendingWithServer', async () => {
  const built = buildStarfall();
  const bundleCode = fs.readFileSync(built.jsOut, 'utf8');
  const doc = createDomStub();
  const storageMap = new Map();
  const hostListeners = new Map();
  const starfallMessages = [
    { db_id: 300, message_id: 0, role: 'assistant', message: '开场白。', swipe_id: 0, swipes: ['开场白。'] },
    { db_id: 301, message_id: 1, role: 'assistant', message: '他极其疲惫。', swipe_id: 0, swipes: ['他极其疲惫。'] },
    { db_id: 302, message_id: 2, role: 'assistant', message: '她极其紧张。', swipe_id: 0, swipes: ['她极其紧张。'] },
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
    screen: { width: 900, height: 700 },
    document: doc,
    localStorage: {
      getItem: k => (storageMap.has(String(k)) ? storageMap.get(String(k)) : null),
      setItem: (k, v) => storageMap.set(String(k), String(v)),
      removeItem: k => storageMap.delete(String(k)),
      __starfallFlush: async () => {},
    },
    confirm: () => true,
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
      chatId: '77',
      getCurrentChatId: () => '77',
      getContext: () => ({ name1: 'A', name2: 'B', chatId: '77', characters: [{ name: 'B', avatar: '' }] }),
    },
    getLastMessageId: async () => starfallMessages.length - 1,
    getChatMessagesAsync: async range => {
      if (range === '0' || range === 0) return [structuredClone(starfallMessages[0])];
      if (range === '1' || range === 1) return [structuredClone(starfallMessages[1])];
      if (range === '2' || range === 2) return [structuredClone(starfallMessages[2])];
      return structuredClone(starfallMessages);
    },
    setChatMessages: async updates => {
      // Simulate delayed Starfall backend read-back + concurrent MESSAGE_UPDATED.
      for (const fn of hostListeners.get('MESSAGE_UPDATED') || []) fn(updates[0]?.message_id);
      setTimeout(() => {
        for (const item of updates) {
          const target = starfallMessages.find(m => (item.db_id && m.db_id === item.db_id) || m.message_id === item.message_id);
          if (target) {
            target.message = item.message;
            if (Array.isArray(target.swipes)) target.swipes[target.swipe_id] = item.message;
          }
        }
      }, 80);
      return true;
    },
    eventOn: (ev, fn) => {
      let list = hostListeners.get(ev);
      if (!list) { list = []; hostListeners.set(ev, list); }
      list.push(fn);
    },
    toast: () => {},
    replaceScriptButtons: () => {},
    addEventListener: () => {},
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(bundleCode, sandbox);
  await new Promise(resolve => setTimeout(resolve, 40));

  const inst = sandbox.__TR_STARFALL_INSTANCE__;
  await inst.ui.open(1, { force: true });
  const round = inst.ui.panelRound();
  assert.ok(round && round.count >= 1);

  // Single-floor commit succeeds despite 80ms read-back lag and concurrent MESSAGE_UPDATED.
  await inst.controller.commit(round);
  assert.equal(starfallMessages[1].message, '他疲惫。');
  assert.equal(inst.host.context.chat[1].mes, '他疲惫。');
  assert.equal(inst.controller.pendingSave, null);

  // Batch commit succeeds despite 80ms read-back lag across multiple floors (0# greeting excluded by default).
  starfallMessages[1].message = '他极其疲惫。';
  starfallMessages[1].swipes = ['他极其疲惫。'];
  await inst.host.syncChat();
  inst.ui.reviewMode = 'batch';
  inst.ui.batchSession.snapshotDirty = true;
  inst.ui.render();
  inst.ui.dialog.querySelector('[data-action="batch-scan"]').click();
  await new Promise(resolve => setTimeout(resolve, 120));
  const batchRes = await inst.controller.commitBatch(inst.ui.batchSession.scan);
  assert.ok(batchRes.changed >= 2);
  assert.equal(starfallMessages[1].message, '他疲惫。');
  assert.equal(starfallMessages[2].message, '她紧张。');
  assert.equal(inst.controller.pendingSave, null);

  // resolvePendingWithServer syncs without calling fetch.
  inst.controller.pendingSave = { kind: 'single', chatKey: JSON.stringify([null, 0, '77']), status: 'diverged' };
  const resolved = await inst.controller.resolvePendingWithServer();
  assert.deepEqual({ ...resolved }, { reloaded: false });
  assert.equal(inst.controller.pendingSave, null);
});

function saveGlobalDescriptor(prop) {
  return Object.getOwnPropertyDescriptor(globalThis, prop);
}

function setGlobalValue(prop, value) {
  Object.defineProperty(globalThis, prop, { configurable: true, writable: true, value });
}

function restoreGlobalDescriptor(prop, desc) {
  if (desc) Object.defineProperty(globalThis, prop, desc);
  else delete globalThis[prop];
}

function makeMemStorage(map = new Map()) {
  return {
    getItem: k => (map.has(String(k)) ? map.get(String(k)) : null),
    setItem: (k, v) => map.set(String(k), String(v)),
    removeItem: k => map.delete(String(k)),
    __starfallFlush: async () => {},
  };
}

async function withPatchedGlobals(overrides, fn) {
  const saved = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, saveGlobalDescriptor(key));
    setGlobalValue(key, value);
  }
  try {
    return await fn();
  } finally {
    for (const [key, desc] of saved.entries()) {
      restoreGlobalDescriptor(key, desc);
    }
  }
}

test('starfall rollback after genuine SaveConflictError("old") prevents stray setChatMessages on persistDraft', async () => {
  const { createStarfallHost } = await import('../starfall-adapter.js');
  const { RevisionController } = await import('../controller.js');

  const storageMap = new Map();
  let setCalls = 0;
  const backing = [
    { db_id: 401, message_id: 0, role: 'assistant', message: '他极其疲惫。', swipe_id: 0, swipes: ['他极其疲惫。'] },
  ];

  await withPatchedGlobals({
    localStorage: makeMemStorage(storageMap),
    sessionStorage: makeMemStorage(),
    SillyTavern: {
      chatId: '55',
      getCurrentChatId: () => '55',
      getContext: () => ({ name1: 'U', name2: 'C', chatId: '55', characters: [{ name: 'C', avatar: '' }] }),
    },
    getLastMessageId: async () => 0,
    getChatMessagesAsync: async () => structuredClone(backing),
    setChatMessages: async () => { setCalls++; return true; },
  }, async () => {
    const host = createStarfallHost({ verifyTimeoutMs: 60, verifyBatchTimeoutMs: 60, verifyPollMs: 15 });
    const c = new RevisionController(() => host.context, host.verifyStarfallSave, { verifyBatchSave: host.verifyStarfallBatchSave });
    await host.syncChat();
    const round = await c.detect(0);
    assert.ok(round && round.count >= 1);

    await assert.rejects(() => c.commit(round), /星落尚未保存这次修改/);
    assert.equal(setCalls, 1);
    assert.equal(host.context.chat[0].mes, '他极其疲惫。');
    assert.equal(c.pendingSave, null);

    // Subsequent persistDraft must NOT re-send the rolled-back message to setChatMessages.
    await c.persistDraft();
    assert.equal(setCalls, 1, 'persistDraft after rollback must not invoke setChatMessages');
  });
});

test('starfall enqueueEvent does not deadlock when setChatMessages awaits MESSAGE_UPDATED listeners', async () => {
  const built = buildStarfall();
  const bundleCode = fs.readFileSync(built.jsOut, 'utf8');
  const doc = createDomStub();
  const storageMap = new Map();
  const hostListeners = new Map();
  const starfallMessages = [
    { db_id: 500, message_id: 0, role: 'assistant', message: '他极其疲惫。', swipe_id: 0, swipes: ['他极其疲惫。'] },
  ];

  const sandbox = {
    console, setTimeout, clearTimeout, Promise, Date, Math, JSON, Map, Set, WeakMap,
    Array, Object, String, Number, Boolean, RegExp, Error, BigInt, AbortController, URL, Blob,
    CSS: { escape: String },
    structuredClone,
    innerWidth: 900, innerHeight: 700, screen: { width: 900, height: 700 },
    document: doc,
    localStorage: {
      getItem: k => (storageMap.has(String(k)) ? storageMap.get(String(k)) : null),
      setItem: (k, v) => storageMap.set(String(k), String(v)),
      removeItem: k => storageMap.delete(String(k)),
      __starfallFlush: async () => {},
    },
    confirm: () => true,
    tavern_events: {
      CHAT_CHANGED: 'CHAT_CHANGED', CHAT_LOADED: 'CHAT_LOADED',
      GENERATION_STARTED: 'GENERATION_STARTED', GENERATION_STOPPED: 'GENERATION_STOPPED',
      GENERATION_ENDED: 'GENERATION_ENDED', CHARACTER_MESSAGE_RENDERED: 'CHARACTER_MESSAGE_RENDERED',
      MESSAGE_RECEIVED: 'MESSAGE_RECEIVED', MESSAGE_SWIPED: 'MESSAGE_SWIPED',
      MESSAGE_EDITED: 'MESSAGE_EDITED', MESSAGE_UPDATED: 'MESSAGE_UPDATED', MESSAGE_DELETED: 'MESSAGE_DELETED',
    },
    SillyTavern: {
      chatId: '80',
      getCurrentChatId: () => '80',
      getContext: () => ({ name1: 'A', name2: 'B', chatId: '80', characters: [{ name: 'B', avatar: '' }] }),
    },
    getLastMessageId: async () => starfallMessages.length - 1,
    getChatMessagesAsync: async range => {
      if (range === '0' || range === 0) return [structuredClone(starfallMessages[0])];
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
      // Host awaits all registered MESSAGE_UPDATED listeners before returning!
      await Promise.all((hostListeners.get('MESSAGE_UPDATED') || []).map(fn => Promise.resolve(fn(updates[0]?.message_id))));
      return true;
    },
    eventOn: (ev, fn) => {
      let list = hostListeners.get(ev);
      if (!list) { list = []; hostListeners.set(ev, list); }
      list.push(fn);
    },
    toast: () => {},
    replaceScriptButtons: () => {},
    addEventListener: () => {},
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(bundleCode, sandbox);
  await new Promise(resolve => setTimeout(resolve, 40));

  const inst = sandbox.__TR_STARFALL_INSTANCE__;
  await inst.ui.open(0, { force: true });
  const round = inst.ui.panelRound();
  assert.ok(round && round.count >= 1);

  await Promise.race([
    inst.controller.commit(round),
    new Promise((_, reject) => setTimeout(() => reject(new Error('Deadlock detected in commit/eventOn')), 1000)),
  ]);
  assert.equal(starfallMessages[0].message, '他疲惫。');
  assert.equal(inst.controller.pendingSave, null);
});

test('starfall verifyStarfallSave rejects mid-poll chat switch and mismatched db_id', async () => {
  const { createStarfallHost } = await import('../starfall-adapter.js');
  const { RevisionController } = await import('../controller.js');

  const storageMap = new Map();
  let currentChatId = '55';
  const chats = {
    '55': [{ db_id: 401, message_id: 0, role: 'assistant', message: '他极其疲惫。', swipe_id: 0, swipes: ['他极其疲惫。'] }],
    '99': [{ db_id: 901, message_id: 0, role: 'assistant', message: '他疲惫。', swipe_id: 0, swipes: ['他疲惫。'] }],
  };
  let switchOnRead = false;
  let forceWrongDbId = false;

  await withPatchedGlobals({
    localStorage: makeMemStorage(storageMap),
    sessionStorage: makeMemStorage(),
    SillyTavern: {
      get chatId() { return currentChatId; },
      getCurrentChatId: () => currentChatId,
      getContext: () => ({ name1: 'U', name2: 'C', chatId: currentChatId, characters: [{ name: 'C', avatar: '' }] }),
    },
    getLastMessageId: async () => 0,
    getChatMessagesAsync: async () => {
      await new Promise(r => setTimeout(r, 10));
      if (switchOnRead) currentChatId = '99';
      if (forceWrongDbId) {
        return [{ db_id: 999, message_id: 0, role: 'assistant', message: '他疲惫。', swipe_id: 0, swipes: ['他疲惫。'] }];
      }
      return structuredClone(chats[currentChatId]);
    },
    setChatMessages: async () => true,
  }, async () => {
    const host = createStarfallHost({ verifyTimeoutMs: 60, verifyBatchTimeoutMs: 60, verifyPollMs: 15 });
    const c = new RevisionController(() => host.context, host.verifyStarfallSave, { verifyBatchSave: host.verifyStarfallBatchSave });
    await host.syncChat();
    const round = await c.detect(0);
    assert.ok(round && round.count >= 1);

    // 1) Mid-poll chat switch must throw diverged even if new chat has identical revised text at message_id 0.
    switchOnRead = true;
    await assert.rejects(() => c.commit(round), /当前聊天已切换，无法确认保存结果/);
    assert.equal(c.pendingSave?.status, 'diverged');
    assert.notEqual(host.context.chat[0].__sfSyncedMes, '他疲惫。');
    assert.ok(storageMap.has('tr_sf_meta_v1:55'), 'lastMetaBackup must NOT be restored on chat switch');

    // 2) Mismatched db_id with matching message_id must NOT fall back to message_id or res[0].
    currentChatId = '55';
    switchOnRead = false;
    c.pendingSave = null;
    await host.syncChat();
    // Reset host chat to clean state for a fresh detect/commit test.
    host.context.chat[0].mes = '他极其疲惫。';
    host.context.chat[0].swipes = ['他极其疲惫。'];
    delete host.context.chatMetadata.text_revision;
    storageMap.delete('tr_sf_meta_v1:55');
    c.runtimeRounds.clear();
    c.resetBaseline(host.context);
    const round2 = await c.detect(0);
    forceWrongDbId = true;
    await assert.rejects(() => c.commit(round2), /星落中未找到对应楼层消息/);
    assert.equal(c.pendingSave?.status, 'diverged');
  });
});

test('starfall resolvePendingWithServer keeps pendingSave and context.chat on read failure or chat switch', async () => {
  const built = buildStarfall();
  const bundleCode = fs.readFileSync(built.jsOut, 'utf8');
  const doc = createDomStub();
  const storageMap = new Map();
  const hostListeners = new Map();
  let currentChatId = '77';
  let shouldThrowRead = false;
  const starfallMessages = [
    { db_id: 300, message_id: 0, role: 'assistant', message: '开场白。', swipe_id: 0, swipes: ['开场白。'] },
    { db_id: 301, message_id: 1, role: 'assistant', message: '他极其疲惫。', swipe_id: 0, swipes: ['他极其疲惫。'] },
  ];

  const sandbox = {
    console, setTimeout, clearTimeout, Promise, Date, Math, JSON, Map, Set, WeakMap,
    Array, Object, String, Number, Boolean, RegExp, Error, BigInt, AbortController, URL, Blob,
    CSS: { escape: String },
    structuredClone,
    innerWidth: 900, innerHeight: 700, screen: { width: 900, height: 700 },
    document: doc,
    localStorage: {
      getItem: k => (storageMap.has(String(k)) ? storageMap.get(String(k)) : null),
      setItem: (k, v) => storageMap.set(String(k), String(v)),
      removeItem: k => storageMap.delete(String(k)),
      __starfallFlush: async () => {},
    },
    confirm: () => true,
    tavern_events: {
      CHAT_CHANGED: 'CHAT_CHANGED', CHAT_LOADED: 'CHAT_LOADED',
      GENERATION_STARTED: 'GENERATION_STARTED', GENERATION_STOPPED: 'GENERATION_STOPPED',
      GENERATION_ENDED: 'GENERATION_ENDED', CHARACTER_MESSAGE_RENDERED: 'CHARACTER_MESSAGE_RENDERED',
      MESSAGE_RECEIVED: 'MESSAGE_RECEIVED', MESSAGE_SWIPED: 'MESSAGE_SWIPED',
      MESSAGE_EDITED: 'MESSAGE_EDITED', MESSAGE_UPDATED: 'MESSAGE_UPDATED', MESSAGE_DELETED: 'MESSAGE_DELETED',
    },
    SillyTavern: {
      get chatId() { return currentChatId; },
      getCurrentChatId: () => currentChatId,
      getContext: () => ({ name1: 'A', name2: 'B', chatId: currentChatId, characters: [{ name: 'B', avatar: '' }] }),
    },
    getLastMessageId: async () => starfallMessages.length - 1,
    getChatMessagesAsync: async () => {
      if (shouldThrowRead) throw new Error('starfall read failed');
      return structuredClone(starfallMessages);
    },
    setChatMessages: async () => true,
    eventOn: (ev, fn) => {
      let list = hostListeners.get(ev);
      if (!list) { list = []; hostListeners.set(ev, list); }
      list.push(fn);
    },
    toast: () => {},
    replaceScriptButtons: () => {},
    addEventListener: () => {},
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(bundleCode, sandbox);
  await new Promise(resolve => setTimeout(resolve, 40));

  const inst = sandbox.__TR_STARFALL_INSTANCE__;
  const pending = { kind: 'single', chatKey: JSON.stringify([null, 0, '77']), status: 'diverged' };
  inst.controller.pendingSave = pending;

  // Non-strict syncChat on read failure must preserve context.chat when !chatChanged.
  shouldThrowRead = true;
  await inst.host.syncChat();
  assert.equal(inst.host.context.chat.length, 2);

  // resolvePendingWithServer on read failure must reject, preserve pendingSave, and preserve context.chat.
  await assert.rejects(() => inst.controller.resolvePendingWithServer(), /starfall read failed/);
  assert.equal(inst.controller.pendingSave, pending);
  assert.equal(inst.host.context.chat.length, 2);

  // resolvePendingWithServer when host switched chat must reject and preserve pendingSave.
  shouldThrowRead = false;
  currentChatId = '88';
  await assert.rejects(() => inst.controller.resolvePendingWithServer(), /当前聊天已切换/);
  assert.equal(inst.controller.pendingSave, null, 'the new chat has no pending write');
  currentChatId = '77';
  await inst.host.syncChat();
  assert.equal(inst.controller.pendingSave, pending, 'the original chat keeps its own pending write');
});

test('starfall resolvePendingWithServer reconciles chatMetadata instead of cementing failed rounds (in-memory and reload)', async () => {
  const built = buildStarfall();
  const bundleCode = fs.readFileSync(built.jsOut, 'utf8');
  const storageMap = new Map();
  const sessionMap = new Map();
  const starfallMessages = [
    { db_id: 300, message_id: 0, role: 'assistant', message: '开场白。', swipe_id: 0, swipes: ['开场白。'] },
    { db_id: 301, message_id: 1, role: 'assistant', message: '他极其疲惫。', swipe_id: 0, swipes: ['他极其疲惫。'] },
  ];

  const makeSandbox = () => {
    const doc = createDomStub();
    const sb = {
      console, setTimeout, clearTimeout, Promise, Date, Math, JSON, Map, Set, WeakMap,
      Array, Object, String, Number, Boolean, RegExp, Error, BigInt, AbortController, URL, Blob,
      CSS: { escape: String },
      structuredClone,
      innerWidth: 900, innerHeight: 700, screen: { width: 900, height: 700 },
      document: doc,
      localStorage: {
        getItem: k => (storageMap.has(String(k)) ? storageMap.get(String(k)) : null),
        setItem: (k, v) => storageMap.set(String(k), String(v)),
        removeItem: k => storageMap.delete(String(k)),
        __starfallFlush: async () => {},
      },
      sessionStorage: {
        getItem: k => (sessionMap.has(String(k)) ? sessionMap.get(String(k)) : null),
        setItem: (k, v) => sessionMap.set(String(k), String(v)),
        removeItem: k => sessionMap.delete(String(k)),
      },
      confirm: () => true,
      tavern_events: {
        CHAT_CHANGED: 'CHAT_CHANGED', CHAT_LOADED: 'CHAT_LOADED',
        GENERATION_STARTED: 'GENERATION_STARTED', GENERATION_STOPPED: 'GENERATION_STOPPED',
        GENERATION_ENDED: 'GENERATION_ENDED', CHARACTER_MESSAGE_RENDERED: 'CHARACTER_MESSAGE_RENDERED',
        MESSAGE_RECEIVED: 'MESSAGE_RECEIVED', MESSAGE_SWIPED: 'MESSAGE_SWIPED',
        MESSAGE_EDITED: 'MESSAGE_EDITED', MESSAGE_UPDATED: 'MESSAGE_UPDATED', MESSAGE_DELETED: 'MESSAGE_DELETED',
      },
      SillyTavern: {
        chatId: '77',
        getCurrentChatId: () => '77',
        getContext: () => ({ name1: 'A', name2: 'B', chatId: '77', characters: [{ name: 'B', avatar: '' }] }),
      },
      getLastMessageId: async () => starfallMessages.length - 1,
      getChatMessagesAsync: async () => structuredClone(starfallMessages),
      setChatMessages: async () => {
        // Third-party text appears on Starfall backend -> triggers diverged!
        starfallMessages[1].message = '第三方正文。';
        starfallMessages[1].swipes = ['第三方正文。'];
        return true;
      },
      eventOn: () => {},
      toast: () => {},
      replaceScriptButtons: () => {},
      addEventListener: () => {},
    };
    sb.globalThis = sb;
    sb.window = sb;
    return sb;
  };

  // Part A: in-memory diverged save -> resolvePendingWithServer restores pre-commit metadata.
  const sb1 = makeSandbox();
  vm.createContext(sb1);
  vm.runInContext(bundleCode, sb1);
  await new Promise(resolve => setTimeout(resolve, 40));
  const inst1 = sb1.__TR_STARFALL_INSTANCE__;
  await inst1.ui.open(1, { force: true });
  const round = inst1.ui.panelRound();
  assert.ok(round && round.count >= 1);

  await assert.rejects(() => inst1.controller.commit(round), /星落里的正文已变化/);
  assert.equal(inst1.controller.pendingSave?.status, 'diverged');
  // Optimistic failed round was written before verify failed.
  assert.equal(JSON.parse(storageMap.get('tr_sf_meta_v1:77')).text_revision.rounds[0].reviewed, true);

  // Save a snapshot of the diverged state to test Part B (reload) afterwards.
  const divergedMetaJson = storageMap.get('tr_sf_meta_v1:77');
  const divergedPendingJson = sessionMap.get('henge-pending-save-v1');

  await inst1.controller.resolvePendingWithServer();
  assert.equal(inst1.controller.pendingSave, null);
  assert.equal(inst1.host.context.chat[1].mes, '第三方正文。');
  assert.equal(inst1.host.context.chatMetadata.text_revision, undefined);
  assert.equal(storageMap.has('tr_sf_meta_v1:77'), false);

  // Part B: page reload while pendingSave and unconfirmed metadata were persisted in storage.
  storageMap.set('tr_sf_meta_v1:77', divergedMetaJson);
  sessionMap.set('henge-pending-save-v1', divergedPendingJson);
  const sb2 = makeSandbox();
  vm.createContext(sb2);
  vm.runInContext(bundleCode, sb2);
  await new Promise(resolve => setTimeout(resolve, 40));
  const inst2 = sb2.__TR_STARFALL_INSTANCE__;
  assert.equal(inst2.controller.pendingSave?.status, 'diverged');

  await inst2.controller.resolvePendingWithServer();
  assert.equal(inst2.controller.pendingSave, null);
  const reloadedMeta = JSON.parse(storageMap.get('tr_sf_meta_v1:77'));
  assert.equal(reloadedMeta.text_revision.rounds.length, 0);
  assert.equal(inst2.host.context.chatMetadata.text_revision.rounds.length, 0);
});

test('starfall verifyStarfallBatchSave rolls back to old on all-before timeout and diverged on partial write', async () => {
  const { createStarfallHost } = await import('../starfall-adapter.js');
  const { RevisionController } = await import('../controller.js');
  const { inspectBatchFloors, createInitialBatchSelection, toggleBatchAll, scanBatchFloors } = await import('../batch-scan.js');

  const storageMap = new Map();
  let backing = [
    { db_id: 600, message_id: 0, role: 'assistant', message: '开场白。', swipe_id: 0, swipes: ['开场白。'] },
    { db_id: 601, message_id: 1, role: 'assistant', message: '他极其疲惫。', swipe_id: 0, swipes: ['他极其疲惫。'] },
    { db_id: 602, message_id: 2, role: 'assistant', message: '她极其紧张。', swipe_id: 0, swipes: ['她极其紧张。'] },
  ];
  let partialWrite = false;

  await withPatchedGlobals({
    localStorage: makeMemStorage(storageMap),
    sessionStorage: makeMemStorage(),
    SillyTavern: {
      chatId: '66',
      getCurrentChatId: () => '66',
      getContext: () => ({ name1: 'U', name2: 'C', chatId: '66', characters: [{ name: 'C', avatar: '' }] }),
    },
    getLastMessageId: async () => backing.length - 1,
    getChatMessagesAsync: async () => structuredClone(backing),
    setChatMessages: async updates => {
      if (partialWrite && updates[0]) {
        const target = backing.find(m => m.db_id === updates[0].db_id);
        if (target) {
          target.message = updates[0].message;
          target.swipes = [updates[0].message];
        }
      }
      return true;
    },
  }, async () => {
    const host = createStarfallHost({ verifyTimeoutMs: 60, verifyBatchTimeoutMs: 60, verifyPollMs: 15 });
    const c = new RevisionController(() => host.context, host.verifyStarfallSave, { verifyBatchSave: host.verifyStarfallBatchSave });
    await host.syncChat();
    // Run persistDraft first so serverBaseMetaKnown becomes false (mirrors real usage).
    await c.detect(1);
    const preCommitMeta = storageMap.get('tr_sf_meta_v1:66');
    assert.equal(c.serverBaseline.known, false);

    // 1) All floors remain before at timeout -> throws 'old', rolls back metadata and messages cleanly.
    const snap1 = inspectBatchFloors(c, { includeUser: false });
    const sel1 = createInitialBatchSelection(snap1);
    toggleBatchAll(snap1, sel1, true);
    const scan1 = await scanBatchFloors(c, snap1, sel1);
    assert.equal(scan1.sections.length, 2);
    await assert.rejects(() => c.commitBatch(scan1), /星落仍为修改前旧稿/);
    assert.equal(c.pendingSave, null);
    assert.equal(host.context.chat[1].mes, '他极其疲惫。');
    assert.equal(host.context.chat[2].mes, '她极其紧张。');
    assert.equal(storageMap.get('tr_sf_meta_v1:66'), preCommitMeta);

    // 2) Partial write (floor 1 after, floor 2 before) -> still throws 'diverged'.
    partialWrite = true;
    const snap2 = inspectBatchFloors(c, { includeUser: false });
    const sel2 = createInitialBatchSelection(snap2);
    toggleBatchAll(snap2, sel2, true);
    const scan2 = await scanBatchFloors(c, snap2, sel2);
    await assert.rejects(() => c.commitBatch(scan2), /星落正文与本地保存状态不一致/);
    assert.equal(c.pendingSave?.status, 'diverged');
  });
});

test('starfall post-reload old rollback persists metadata and conflict reconcile discards temporary manual edits', async () => {
  const { createStarfallHost } = await import('../starfall-adapter.js');
  const { RevisionController, KEY } = await import('../controller.js');
  const { stageEdit } = await import('../ui-drafts.js');

  // Part 1: Post-reload confirmPendingSave hitting 'old' persists rolled-back chatMetadata to localStorage.
  const storageMap = new Map();
  const sessionMap = new Map();
  const backing = [
    { db_id: 700, message_id: 0, role: 'assistant', message: '开场白。', swipe_id: 0, swipes: ['开场白。'] },
    { db_id: 701, message_id: 1, role: 'assistant', message: '他极其疲惫。', swipe_id: 0, swipes: ['他极其疲惫。'] },
    { db_id: 702, message_id: 2, role: 'assistant', message: '她极其紧张。', swipe_id: 0, swipes: ['她极其紧张。'] },
  ];
  let failRead = false;

  await withPatchedGlobals({
    localStorage: makeMemStorage(storageMap),
    sessionStorage: makeMemStorage(sessionMap),
    SillyTavern: {
      chatId: '88',
      getCurrentChatId: () => '88',
      getContext: () => ({ name1: 'U', name2: 'C', chatId: '88', characters: [{ name: 'C', avatar: '' }] }),
    },
    getLastMessageId: async () => backing.length - 1,
    getChatMessagesAsync: async () => {
      if (failRead) throw new Error('网络读取失败');
      return structuredClone(backing);
    },
    setChatMessages: async () => true,
  }, async () => {
    const host1 = createStarfallHost({ verifyTimeoutMs: 40, verifyPollMs: 10 });
    const c1 = new RevisionController(() => host1.context, host1.verifyStarfallSave, { verifyBatchSave: host1.verifyStarfallBatchSave });
    await host1.syncChat();
    const r = await c1.detect(1);
    failRead = true;
    await assert.rejects(() => c1.commit(r), /网络读取失败/);
    assert.equal(c1.pendingSave?.status, 'unconfirmed');
    assert.ok(JSON.parse(storageMap.get('tr_sf_meta_v1:88'))[KEY].rounds.some(x => x.id === r.id && x.reviewed));

    // Simulate reload: fresh host has empty lastMetaBackup.
    failRead = false;
    const host2 = createStarfallHost({ verifyTimeoutMs: 40, verifyPollMs: 10 });
    const c2 = new RevisionController(() => host2.context, host2.verifyStarfallSave, { verifyBatchSave: host2.verifyStarfallBatchSave });
    await host2.syncChat();
    const res = await c2.confirmPendingSave();
    assert.equal(res.status, 'old');
    assert.equal(c2.pendingSave, null);
    const savedAfterRollback = JSON.parse(storageMap.get('tr_sf_meta_v1:88'))[KEY].rounds.find(x => x.id === r.id);
    assert.equal(savedAfterRollback?.reviewed, undefined);

    // Part 2: 0.9.94 discards temporary manual edits; persistDraft and reconcileMetadataAfterConflict must not resurrect them.
    const rDraft = await c2.detect(2);
    stageEdit(rDraft.groups[0], '她平静下来。');
    await c2.persistDraft();
    const persistedBeforeConflict = JSON.parse(storageMap.get('tr_sf_meta_v1:88'));
    assert.equal(persistedBeforeConflict[KEY].rounds.find(x => x.id === rDraft.id)?.groups?.[0]?.draft, '');

    // Even if storage contains a stale unapplied draft, conflict reconcile restores confirmed clean metadata and preserves confirmed history.
    const polluted = structuredClone(persistedBeforeConflict);
    const pollutedFloor2 = polluted[KEY].rounds.find(x => x.id === rDraft.id);
    pollutedFloor2.groups[0].manual = true;
    pollutedFloor2.groups[0].userEdited = true;
    pollutedFloor2.groups[0].draft = '旧临时草稿。';
    storageMap.set('tr_sf_meta_v1:88', JSON.stringify(polluted));

    backing[1].message = '第三方正文。';
    backing[1].swipes = ['第三方正文。'];
    await host2.syncChat();
    host2.reconcileMetadataAfterConflict('88');
    const reconciled = JSON.parse(storageMap.get('tr_sf_meta_v1:88'))[KEY].rounds;
    assert.ok(reconciled.some(x => x.id === r.id), 'keep confirmed history even if a floor changed');
    const keptClean = reconciled.find(x => x.id === rDraft.id);
    assert.ok(keptClean, 'confirmed unaffected floor round should remain');
    assert.equal(keptClean.groups[0].manual, false);
    assert.notEqual(keptClean.groups[0].draft, '旧临时草稿。');
    assert.notEqual(keptClean.groups[0].draft, '她平静下来。');

    const stale = reconciled.find(item => item.id === r.id);
    const other = { ...stale, id: 'other-version', versionKey: 'other-version', expectedKey: 'stale' };
    host2.context.chatMetadata[KEY].rounds.push(other);
    host2.context.persistMetadata();
    const prior = { ...stale, log: [{ before: '旧文', after: '已确认' }] };
    host2.reconcileMetadataAfterConflict('88', {
      kind: 'batch', items: [stale], localPreMeta: { rounds: [prior] },
    });
    const restored = host2.context.chatMetadata[KEY].rounds;
    assert.deepEqual(restored.find(item => item.id === stale.id), prior);
    assert.deepEqual(restored.find(item => item.id === other.id), other);

    host2.reconcileMetadataAfterConflict('88', { kind: 'single', identity: { id: r.id }, items: [stale] });
    const remaining = JSON.parse(storageMap.get('tr_sf_meta_v1:88'))[KEY].rounds;
    assert.ok(!remaining.some(item => item.id === r.id));
    assert.ok(remaining.some(item => item.id === other.id));
    assert.ok(remaining.some(item => item.id === rDraft.id));
  });
});

test('starfall verifyStarfallSave checks expectedMeta snapshot consistency', async () => {
  const { createStarfallHost } = await import('../starfall-adapter.js');
  const { RevisionController, KEY } = await import('../controller.js');

  const storageMap = new Map();
  const backing = [
    { db_id: 710, message_id: 0, role: 'assistant', message: '他极其疲惫。', swipe_id: 0, swipes: ['他极其疲惫。'] },
  ];

  await withPatchedGlobals({
    localStorage: makeMemStorage(storageMap),
    sessionStorage: makeMemStorage(),
    document: { getElementById: id => id === 'chat' ? { querySelector: () => null } : null },
    SillyTavern: {
      chatId: '89',
      getCurrentChatId: () => '89',
      getContext: () => ({ name1: 'U', name2: 'C', chatId: '89', characters: [{ name: 'C', avatar: '' }] }),
    },
    getLastMessageId: async () => 0,
    getChatMessagesAsync: async () => structuredClone(backing),
    setChatMessages: async updates => {
      for (const item of updates) {
        if (item.message_id === 0) {
          backing[0].message = item.message;
          backing[0].swipes = [item.message];
        }
      }
      return true;
    },
  }, async () => {
    const host = createStarfallHost({ verifyTimeoutMs: 40, verifyPollMs: 10 });
    const c = new RevisionController(() => host.context, host.verifyStarfallSave, { verifyBatchSave: host.verifyStarfallBatchSave });
    await host.syncChat();
    const r = await c.detect(0);
    await c.commit(r);

    assert.equal(backing[0].message, '他疲惫。');
    const savedMeta = JSON.parse(storageMap.get('tr_sf_meta_v1:89'))[KEY];
    // Mutating in-memory chatMetadata must not fool verifyStarfallSave when options.expectedMeta matches storage.
    host.context.chatMetadata[KEY] = { formatVersion: 2, total: 999, rounds: [] };
    const okRes = await host.verifyStarfallSave(host.context, r, '他疲惫。', '他极其疲惫。', false, {
      mode: 'body',
      expectedMeta: savedMeta,
    });
    assert.deepEqual(okRes.metadata[KEY], savedMeta);

    // Conversely, if storage differs from options.expectedMeta, verifyStarfallSave must reject as diverged.
    const differentExpected = structuredClone(savedMeta);
    differentExpected.total = 999;
    await assert.rejects(
      () => host.verifyStarfallSave(host.context, r, '他疲惫。', '他极其疲惫。', false, {
        mode: 'body',
        expectedMeta: differentExpected,
      }),
      err => err?.name === 'SaveConflictError' && err.status === 'diverged',
    );
  });
});

test('starfall export distinguishes body and character rules, closes popover menu, and uses preset filename', async () => {
  const built = buildStarfall();
  const bundleCode = fs.readFileSync(built.jsOut, 'utf8');
  const doc = createDomStub();
  const downloads = [];
  const origCreateElement = doc.createElement.bind(doc);
  doc.createElement = tag => {
    const el = origCreateElement(tag);
    if (String(tag).toLowerCase() === 'a') {
      const origClick = el.click.bind(el);
      el.click = () => {
        downloads.push({ download: el.download, href: el.href });
        return origClick();
      };
    }
    return el;
  };

  const storageMap = new Map();
  const timers = new Set();
  const trackedSetTimeout = (fn, ms, ...args) => {
    const id = setTimeout((...a) => { timers.delete(id); fn(...a); }, ms, ...args);
    id.unref?.();
    timers.add(id);
    return id;
  };
  const trackedClearTimeout = id => {
    timers.delete(id);
    clearTimeout(id);
  };
  const starfallMessages = [
    { db_id: 720, message_id: 0, role: 'assistant', message: '他极其疲惫。', swipe_id: 0, swipes: ['他极其疲惫。'] },
  ];

  const sandbox = {
    console,
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    Promise, Date, Math, JSON, Map, Set, WeakMap,
    Array, Object, String, Number, Boolean, RegExp, Error, BigInt, AbortController, URL, Blob,
    CSS: { escape: String },
    structuredClone,
    innerWidth: 900, innerHeight: 700, screen: { width: 900, height: 700 },
    document: doc,
    matchMedia: () => ({ matches: false }),
    localStorage: makeMemStorage(storageMap),
    confirm: () => true,
    tavern_events: {
      CHAT_CHANGED: 'CHAT_CHANGED', CHAT_LOADED: 'CHAT_LOADED',
      GENERATION_STARTED: 'GENERATION_STARTED', GENERATION_STOPPED: 'GENERATION_STOPPED',
      GENERATION_ENDED: 'GENERATION_ENDED', CHARACTER_MESSAGE_RENDERED: 'CHARACTER_MESSAGE_RENDERED',
      MESSAGE_RECEIVED: 'MESSAGE_RECEIVED', MESSAGE_SWIPED: 'MESSAGE_SWIPED',
      MESSAGE_EDITED: 'MESSAGE_EDITED', MESSAGE_UPDATED: 'MESSAGE_UPDATED', MESSAGE_DELETED: 'MESSAGE_DELETED',
    },
    SillyTavern: {
      chatId: '91',
      getCurrentChatId: () => '91',
      getContext: () => ({ name1: 'U', name2: 'C', chatId: '91', characters: [{ name: 'C', avatar: '' }] }),
    },
    getLastMessageId: async () => 0,
    getChatMessagesAsync: async () => structuredClone(starfallMessages),
    setChatMessages: async () => true,
    eventOn: () => {},
    toast: () => {},
    replaceScriptButtons: () => {},
    addEventListener: () => {},
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;

  try {
    vm.createContext(sandbox);
    vm.runInContext(bundleCode, sandbox);
    await new Promise(resolve => setTimeout(resolve, 40));

    const inst = sandbox.__TR_STARFALL_INSTANCE__;
    const settings = inst.controller.settings();
    settings.activeBodyPresetName = '古风:预设/A';
    settings.characterRevisionEnabled = true;
    settings.characterRuleGroups = [{ id: 'cg-1', name: '角色测试组', enabled: true, execution: 'review' }];
    settings.characterRules = [{
      id: 'cr-1', kind: 'regex', editorVersion: 1, find: '角色测试词',
      values: [], remove: true, action: 'delete', enabled: true, execution: 'review',
      priorityLevel: 2, groupId: 'cg-1',
    }];

    // 1) Body rules screen: export closes popover menu, exports body rules, and uses sanitized preset filename.
    inst.ui.screen = 'rules';
    inst.ui.render();
    (inst.ui.dialog.querySelector('[data-action="toggle-preset-actions"]') || inst.ui.dialog.querySelector('[data-action="toggle-rules-more"]')).click();
    assert.ok(inst.ui.openMenu, 'popover menu should be open before clicking export');
    const bodyExportBtn = inst.ui.dialog.querySelector('[data-action="export-rules"]');
    assert.ok(bodyExportBtn);
    bodyExportBtn.click();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(inst.ui.openMenu, null, 'clicking export-rules should close popover menu');

    const exportModal = doc.getElementById('tr-sf-export-modal');
    assert.ok(exportModal && exportModal.open, 'export modal should open');
    const bodyExported = JSON.parse(exportModal.querySelector('.tr-sf-export-text').value);
    assert.equal(bodyExported.rules.length, settings.rules.length);
    assert.equal(bodyExported.rules.some(r => r.find === '角色测试词'), false);
    assert.equal(downloads.at(-1)?.download, '古风_预设_A.json');
    exportModal.querySelector('[data-action="cancel-sf-export"]').click();
    assert.equal(exportModal.open, false);

    // 2) Character rules screen: export closes popover menu, exports character rules only, and uses character prefix filename.
    inst.ui.screen = 'character-rules';
    inst.ui.render();
    inst.ui.dialog.querySelector('[data-action="toggle-rules-more"]').click();
    assert.ok(inst.ui.openMenu, 'character rules popover menu should be open before clicking export');
    const charExportBtn = inst.ui.dialog.querySelector('[data-action="export-rules"]');
    assert.ok(charExportBtn);
    charExportBtn.click();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(inst.ui.openMenu, null, 'clicking export-rules in character screen should close popover menu');
    assert.equal(exportModal.open, true);
    assert.match(exportModal.querySelector('.tr-meta').textContent, /已导出 1 条规则/);
    const charExported = JSON.parse(exportModal.querySelector('.tr-sf-export-text').value);
    assert.equal(charExported.ruleExecution, 'review');
    assert.equal(charExported.rules.length, 1);
    assert.equal(charExported.rules[0].find, '角色测试词');
    assert.deepEqual(charExported.groups.map(g => g.name), ['角色测试组']);
    assert.match(downloads.at(-1)?.download || '', /^词句修订-角色规则-\d{4}-\d{2}-\d{2}\.json$/);
    exportModal.querySelector('[data-action="cancel-sf-export"]').click();
    assert.equal(exportModal.open, false);
  } finally {
    for (const id of timers) clearTimeout(id);
  }
});

test('starfall bundle captures event listener errors in collapsible settings error log and clears them', async () => {
  const built = buildStarfall();
  const bundleCode = fs.readFileSync(built.jsOut, 'utf8');
  const doc = createDomStub();
  const storageMap = new Map();
  const timers = new Set();
  const eventHandlers = new Map();
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout: (fn, ms) => { const id = setTimeout(() => { timers.delete(id); fn(); }, ms); timers.add(id); return id; },
    clearTimeout: id => { timers.delete(id); clearTimeout(id); },
    Promise, Date, Math, JSON, Map, Set, WeakMap, WeakSet,
    Array, Object, String, Number, Boolean, RegExp, Error, BigInt, AbortController, URL, Blob,
    CSS: { escape: String },
    structuredClone,
    innerWidth: 900, innerHeight: 700, screen: { width: 900, height: 700 },
    document: doc,
    matchMedia: () => ({ matches: false }),
    localStorage: makeMemStorage(storageMap),
    confirm: () => true,
    tavern_events: {
      CHAT_CHANGED: 'CHAT_CHANGED', CHAT_LOADED: 'CHAT_LOADED',
      GENERATION_STARTED: 'GENERATION_STARTED', GENERATION_STOPPED: 'GENERATION_STOPPED',
      GENERATION_ENDED: 'GENERATION_ENDED', CHARACTER_MESSAGE_RENDERED: 'CHARACTER_MESSAGE_RENDERED',
      MESSAGE_RECEIVED: 'MESSAGE_RECEIVED', MESSAGE_SWIPED: 'MESSAGE_SWIPED',
      MESSAGE_EDITED: 'MESSAGE_EDITED', MESSAGE_UPDATED: 'MESSAGE_UPDATED', MESSAGE_DELETED: 'MESSAGE_DELETED',
    },
    SillyTavern: {
      chatId: '99',
      getCurrentChatId: () => '99',
      getContext: () => ({ name1: 'U', name2: 'C', chatId: '99', characters: [{ name: 'C', avatar: '' }] }),
    },
    getLastMessageId: async () => 0,
    getChatMessagesAsync: async () => [{ db_id: 1, message_id: 0, role: 'assistant', message: '正文测试。', swipe_id: 0, swipes: ['正文测试。'] }],
    setChatMessages: async () => true,
    eventOn: (name, fn) => { eventHandlers.set(name, fn); },
    toast: () => {},
    replaceScriptButtons: () => {},
    addEventListener: () => {},
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;

  try {
    vm.createContext(sandbox);
    vm.runInContext(bundleCode, sandbox);
    await new Promise(resolve => setTimeout(resolve, 40));

    const inst = sandbox.__TR_STARFALL_INSTANCE__;
    // Trigger an error inside the Starfall event queue (eventTail).
    inst.host.context.eventSource.on('MESSAGE_EDITED', () => { throw new Error('starfall-event-boom'); });
    eventHandlers.get('MESSAGE_EDITED')?.(0);
    await new Promise(resolve => setTimeout(resolve, 30));

    // Open Settings: error log toggle starts collapsed with no count badge.
    inst.ui.screen = 'settings';
    inst.ui.render();
    const toggle = inst.ui.dialog.querySelector('[data-action="toggle-error-log"]');
    assert.ok(toggle, 'error log toggle should render in settings');
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');

    // Expand error log panel and verify captured event error.
    toggle.click();
    await new Promise(resolve => setTimeout(resolve, 20));
    const html = inst.ui.dialog.querySelector('.tr-main').innerHTML;
    assert.match(html, /starfall\.event/);
    assert.match(html, /starfall-event-boom/);
    assert.match(html, /本次运行（1）/);

    // Clear error log inside Starfall UI.
    const clearBtn = inst.ui.dialog.querySelector('[data-action="clear-error-log"]');
    assert.ok(clearBtn, 'clear error log button should render');
    clearBtn.click();
    await new Promise(resolve => setTimeout(resolve, 20));
    const afterClear = inst.ui.dialog.querySelector('.tr-main').innerHTML;
    assert.match(afterClear, /暂无报错记录。/);
  } finally {
    for (const id of timers) clearTimeout(id);
  }
});
