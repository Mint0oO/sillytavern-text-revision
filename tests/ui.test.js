import test from 'node:test';
import assert from 'node:assert/strict';
import { RevisionUI, renderChangeLog } from '../ui.js';
import { renderSettingsView } from '../settings-view.js';
import { stageEdit, changedInput } from '../ui-drafts.js';
import { RevisionController, KEY } from '../controller.js';
import { attachMessageButtons, messageIdFromElement } from '../message-buttons.js';
import { clearErrorLog, getErrorLogSnapshot, initErrorLogSession, recordError } from '../error-log.js';
import { handleSettingsHistoryClick } from '../ui-settings-history.js';
// IDs in these DOM doubles are numeric; browsers provide the native CSS API.
globalThis.CSS ??= { escape: String };

test('dismissal remains available while saving, but editing actions stay blocked', async () => {
  const closed = [];
  const ui = Object.assign(Object.create(RevisionUI.prototype), {
    c: { busy: true }, ruleModal: { open: true },
    closeRuleModal() { closed.push('rule'); },
    importModal: { close() { closed.push('import'); } },
    scopeModal: { close() { closed.push('scope'); } },
    openRuleModal() { assert.fail('must not start editing while saving'); },
  });
  for (const action of ['cancel-rule', 'cancel-import', 'cancel-scope', 'new-rule']) {
    await ui.click({ target: { closest: () => ({ type: 'button', dataset: { action } }) } });
  }
  assert.deepEqual(closed, ['rule', 'import', 'scope']);
});

test('single selection updates only that row and cannot enable Apply during editing', () => {
  const updated = [], apply = {}, all = {};
  const groups = Array.from({ length: 200 }, (_, id) => ({ id, manual: true, original: '旧', draft: '新', selected: true }));
  const ui = Object.assign(Object.create(RevisionUI.prototype), {
    edit: { groupId: 0 }, c: { busy: false },
    dialog: { querySelector(selector) {
      if (selector === '[data-all]') return all;
      if (selector === '[data-action="apply"]') return apply;
      updated.push(selector);
      return { setAttribute() {}, closest: () => ({ classList: { toggle() {} } }) };
    } },
  });
  ui.updateReviewSelection({ groups }, [groups[1]]);
  assert.equal(updated.length, 1, 'a tap must not rewrite 200 rows');
  assert.equal(apply.disabled, true, 'pending inline edits must keep Apply disabled');
  assert.equal(all.checked, true);
});

test('close pointerdown retains input focus until click without suppressing other controls', () => {
  let prevented = 0;
  const ui = Object.create(RevisionUI.prototype);
  for (const action of ['cancel-rule', 'preview-rule']) {
    ui.pointerDown({ button: 0, target: { closest: () => ({ dataset: { action } }) }, preventDefault() { prevented++; } });
  }
  assert.equal(prevented, 1);
});

test('canceling the discard prompt retains the open editor and its unsaved draft', () => {
  const previousConfirm = globalThis.confirm;
  let closed = false;
  const draft = { find: '未保存' };
  const ui = Object.assign(Object.create(RevisionUI.prototype), {
    ruleId: 'one', ruleOriginal: JSON.stringify({ find: '原规则' }),
    ruleDrafts: new Map([['one', draft]]), ruleModal: { close() { closed = true; } },
  });
  try {
    globalThis.confirm = () => false;
    ui.closeRuleModal();
    assert.equal(closed, false);
    assert.equal(ui.ruleDrafts.get('one'), draft);
    globalThis.confirm = () => true;
    ui.closeRuleModal();
    assert.equal(closed, true);
  } finally {
    if (previousConfirm === undefined) delete globalThis.confirm; else globalThis.confirm = previousConfirm;
  }
});

test('execution mode changes preserve the independent trigger and existing settings', async () => {
  const settings = { autoScan: false, enabled: true, ruleExecution: 'review', rules: [{ id: 'existing' }], theme: 'dark' };
  const originalRules = settings.rules, help = {};
  let saves = 0;
  const ui = Object.assign(Object.create(RevisionUI.prototype), {
    c: { settings: () => settings, saveSettings() { saves++; } },
    dialog: { querySelector: () => help },
  });
  await ui.change({ target: { id: 'tr-rule-execution', value: 'auto', dataset: {}, hasAttribute: () => false } });
  assert.equal(settings.ruleExecution, 'auto');
  assert.equal(settings.autoScan, false);
  assert.equal(settings.enabled, true);
  assert.equal(settings.rules, originalRules);
  assert.equal(settings.theme, 'dark');
  assert.equal(saves, 1);
  assert.match(help.textContent, /手动检测先展示结果/);
});

test('history detection switch changes only per-floor entry visibility', async () => {
  const settings = { autoScan: true, enabled: true, historyDetection: true, ruleExecution: 'review' };
  let syncs = 0, saves = 0;
  const ui = Object.assign(Object.create(RevisionUI.prototype), {
    c: { settings: () => settings, saveSettings() { saves++; } },
    onPluginAvailabilityChange() { syncs++; },
  });
  await ui.change({ target: { id: 'tr-history-detection', checked: false, dataset: {}, hasAttribute: () => false } });
  assert.equal(settings.historyDetection, false);
  assert.equal(settings.enabled, true);
  assert.equal(settings.autoScan, true);
  assert.equal(settings.ruleExecution, 'review');
  assert.equal(syncs, 1);
  assert.equal(saves, 1);
});

test('clearing search restores all rules without changing delete selections', async () => {
  const selection = new Set(['keep']);
  let rendered = 0, focused = false;
  const ui = Object.assign(Object.create(RevisionUI.prototype), {
    c: { busy: false }, ruleFilters: { search: '极其' }, ruleDeleteIds: selection,
    render() { rendered++; },
    dialog: { querySelector: () => ({ focus() { focused = true; } }) },
  });
  await ui.click({ target: { closest: () => ({ type: 'button', dataset: { action: 'clear-rule-search' } }) } });
  assert.equal(ui.ruleFilters.search, '');
  assert.equal(rendered, 1);
  assert.equal(focused, true);
  assert.deepEqual([...selection], ['keep']);
});

test('rules search updates only the list container and does not interrupt IME composition', () => {
  const rules = [
    { id: 'one', kind: 'regex', find: '极其', values: [], action: 'delete', enabled: true },
    { id: 'two', kind: 'regex', find: '猛地', values: [], action: 'delete', enabled: true },
  ];
  const list = { innerHTML: '' };
  const clearBtn = { disabled: true };
  let fullRenders = 0;
  const ui = Object.assign(Object.create(RevisionUI.prototype), {
    screen: 'rules',
    ruleFilters: { search: '' },
    ruleDeleteMode: false,
    ruleDeleteIds: new Set(),
    collapsedRuleGroups: new Set(),
    expandedBodyMirrorGroups: new Set(),
    c: { busy: false, settings: () => ({ rules, ruleGroups: [], ruleExecution: 'review', ungroupedEnabled: true }) },
    render() { fullRenders++; },
    updateBusyControls() {},
    dialog: {
      querySelector(selector) {
        if (selector === '.tr-rules-list') return list;
        if (selector === '[data-action="clear-rule-search"]') return clearBtn;
        return null;
      },
    },
  });
  const inputEl = { dataset: { ruleFilter: 'search' }, value: 'j' };
  ui.input({ type: 'input', isComposing: true, target: inputEl });
  assert.equal(fullRenders, 0);
  assert.equal(ui.ruleFilters.search, '');
  assert.equal(list.innerHTML, '');
  assert.equal(clearBtn.disabled, true);

  inputEl.value = '极其';
  ui.input({ type: 'compositionend', target: inputEl });
  assert.equal(fullRenders, 0);
  assert.equal(ui.ruleFilters.search, '极其');
  assert.match(list.innerHTML, /极其/);
  assert.doesNotMatch(list.innerHTML, /猛地/);
  assert.equal(clearBtn.disabled, false);

  inputEl.value = '';
  ui.input({ type: 'input', isComposing: false, target: inputEl });
  assert.equal(fullRenders, 0);
  assert.equal(ui.ruleFilters.search, '');
  assert.match(list.innerHTML, /极其/);
  assert.match(list.innerHTML, /猛地/);
  assert.equal(clearBtn.disabled, true);
});

test('compact logs group changed text, escape markup and preserve the stored originals', () => {
  const log = [
    { before: '他极其冷漠。', after: '他冷漠。', rule: 'very-long-regex', automatic: false },
    { before: '她极具魅力。', after: '她很有魅力。', rule: 'another-regex', automatic: true },
    { before: '😀', after: '😁' },
    { before: '<x>', after: '' },
    { before: '原样', after: '原样' },
  ];
  const original = JSON.stringify(log), html = renderChangeLog(log);
  assert.match(html, /^<details class="tr-change-log tr-change-log-root"><summary>修改日志 · 4 处<\/summary><div class="tr-change-log-groups">/);
  assert.match(html, /删除 · 2 处/);
  assert.match(html, /替换 · 2 处/);
  assert.match(html, /<del>极其<\/del>/);
  assert.match(html, /<del>极具<\/del> → <ins>很有<\/ins>/);
  assert.match(html, /<del>😀<\/del> → <ins>😁<\/ins>/);
  assert.match(html, /&lt;x&gt;/);
  assert.doesNotMatch(html, /详情|very-long-regex|another-regex/);
  assert.doesNotMatch(html, /<p class="tr-sentence">他|<p class="tr-sentence">她|原样/);
  assert.equal(JSON.stringify(log), original);
  assert.equal(renderChangeLog([]), '');
});

test('the panel reads its own round instead of a background-selected round and clears it on main close', () => {
  const rounds = [{ id: 'floor-9' }, { id: 'background-latest' }];
  const ui = Object.assign(Object.create(RevisionUI.prototype), {
    c: { history: () => rounds, selectedId: 'background-latest', detectionSequence: 3 },
    panelRoundId: 'floor-9', panelTarget: { id: 9 }, panelEpoch: 4, detecting: true, panelDetection: new AbortController(),
    edit: { roundId: 'floor-9' }, reviewSelection: {},
  });
  assert.equal(ui.panelRound(), rounds[0]);
  ui.endPanelSession();
  assert.equal(ui.panelRoundId, null);
  assert.equal(ui.panelTarget, null);
  assert.equal(ui.detecting, false);
  assert.equal(ui.edit, null);
  assert.equal(ui.c.detectionSequence, 3, 'closing the panel must not cancel background detection');
  assert.equal(ui.panelDetection.signal.aborted, true);
});

test('review statistics show the host floor id and never borrow the controller current round', () => {
  const target = { id: 'target', count: 2, groups: [], reviewed: false };
  const background = { id: 'background', count: 99, groups: [] };
  let html = '';
  const ui = Object.assign(Object.create(RevisionUI.prototype), {
    screen: 'review', detecting: false, panelRoundId: target.id, reviewSelection: null,
    c: { settings: () => ({ enabled: true }), history: () => [target, background], current: () => background, editable: () => true, locateRound: () => 9 },
    body(value) { html = value; }, legend: () => '', row: () => '', reviewFooter() {},
    dialog: { querySelector: () => ({ insertAdjacentHTML() {} }) },
  });
  ui.review();
  assert.match(html, /2处问题\/0字段　9#/);
  assert.doesNotMatch(html, /99处/);
});

test('editable rows expose one-line pencil actions and an adjacent restore/delete menu', () => {
  const ui = Object.assign(Object.create(RevisionUI.prototype), { edit: null, panelRound: () => ({ id: 'round' }) });
  const group = { id: 0, original: '原句', matches: [{ id: 1, old: '原', value: '新', options: [], done: false }], selected: true, kept: false, manual: false };
  const html = ui.row(group, true);
  assert.match(html, /class="tr-row-actions"/);
  assert.match(html, /data-edit="0"/);
  assert.match(html, /data-quick-toggle="0"/);
  assert.match(html, /data-quick="restore"/);
  assert.match(html, />恢复<\/button>/);
  assert.match(html, /data-quick="delete"/);
  assert.match(html, />删除<\/button>/);
});

test('completed rows use right-edge states without a visible status badge', () => {
  const ui = Object.assign(Object.create(RevisionUI.prototype), { edit: null, panelRound: () => ({ id: 'round' }) });
  const group = { id: 0, original: '原句', applied: '新句', matches: [{ id: 1, start: 0, end: 1, old: '原', value: '新', options: [], done: true }], selected: false, kept: false, manual: false };
  const applied = ui.row(group, false), kept = ui.row({ ...group, kept: true }, false);
  assert.match(applied, /tr-state-applied/);
  assert.match(kept, /tr-state-kept/);
  assert.match(applied, /class="tr-sr-only">已应用<\/span>/);
  assert.doesNotMatch(applied + kept, /tr-row-state|tr-row-has-state/);
});

test('quick restore and delete actions update the pending group without saving the chat', async () => {
  const group = id => ({ id, original: '原句', matches: [{ id: 1, old: '原', value: '新', options: [], done: false }], selected: true, kept: false, manual: false });
  const round = { id: 'round', groups: [group(0), group(1)] };
  const saved = [];
  const ui = Object.assign(Object.create(RevisionUI.prototype), {
    edit: null, panelRound: () => round, badge() {}, refreshReviewRows(r, ids) { saved.push(['refresh', r, ids]); },
    c: { target() {}, assertIdle() {}, editable() { return true; }, async persistDraft() { saved.push(['persist']); } },
  });
  await ui.click({ target: { closest: () => ({ type: 'button', dataset: { quick: 'restore', quickGroup: '0' } }) } });
  assert.equal(round.groups[0].kept, true);
  assert.equal(round.groups[0].selected, false);
  await ui.click({ target: { closest: () => ({ type: 'button', dataset: { quick: 'delete', quickGroup: '1' } }) } });
  assert.equal(round.groups[1].manual, true);
  assert.equal(round.groups[1].draft, '');
  assert.equal(round.groups[1].selected, true);
  assert.equal(ui.edit, null);
  assert.equal(saved.filter(([kind]) => kind === 'persist').length, 0);
});

test('a background result cannot replace another floor that is already open', async () => {
  let opened = 0;
  const active = { chatKey: 'chat', message: {} }, incoming = { chatKey: 'chat', message: {} };
  const ui = Object.assign(Object.create(RevisionUI.prototype), {
    dialog: { open: true }, screen: 'review', panelTarget: active,
    c: { settings: () => ({ enabled: true }), sameTarget: (left, right) => left === right },
    targetForRound: () => incoming,
    async open() { opened++; },
  });
  assert.equal(await ui.openDetected({ id: 'incoming' }), false);
  assert.equal(opened, 0);
});

test('group modal submits name and execution mode cleanly', async () => {
  const settings = { ruleGroups: [{ id: 'g1', name: '字词', enabled: true, execution: 'inherit' }] };
  let saves = 0, closed = 0, rendered = 0, status = '';
  const ui = Object.assign(Object.create(RevisionUI.prototype), {
    groupId: 'g1',
    c: { settings: () => settings, saveSettings() { saves++; } },
    groupModal: {
      querySelector(selector) {
        if (selector === '#tr-group-name') return { value: '字词' };
        if (selector === '#tr-group-execution') return { value: 'auto' };
        return null;
      },
      close() { closed++; },
    },
    render() { rendered++; },
    say(text) { status = text; },
  });
  await ui.submit({ target: { id: 'tr-group-form' } });
  assert.equal(settings.ruleGroups[0].execution, 'auto');
  assert.equal(saves, 1);
  assert.equal(closed, 1);
  assert.equal(rendered, 1);
  assert.match(status, /分组已保存/);
});

test('message toolbar ids are read again from the owning host message', () => {
  const message = { getAttribute: name => name === 'mesid' ? '109' : null };
  assert.equal(messageIdFromElement({ closest: selector => selector === '.mes' ? message : null }), 109);
  assert.equal(messageIdFromElement({ closest: () => ({ getAttribute: () => 'not-a-number' }) }), -1);
});

test('review bar omits legend, exposes borderless floor/mode triggers when enabled, and settings retains preview legend', () => {
  const round = { id: 'r0', chatKey: '[null,0,"c"]', messageUid: 'u0', count: 1, groups: [], reviewed: false, expected: 'a', undo: null };
  let html = '';
  const ui = Object.assign(Object.create(RevisionUI.prototype), {
    screen: 'review',
    reviewMode: 'single',
    capabilities: { floorSwitcher: true, batchReview: true },
    detecting: false,
    openMenu: null,
    panelRoundId: 'r0',
    reviewSelection: null,
    c: {
      settings: () => ({ enabled: true }),
      context: () => ({ chatId: 'c', characterId: 0, groupId: null, chat: [{ is_user: false, mes: 'a' }] }),
      history: () => [round],
      editable: () => true,
      locateRound: () => 0,
      resolvePendingWithServer: async () => ({ reloaded: false }),
      pendingSave: null,
    },
    body(value) { html = value; },
    legend: () => '<div class="tr-legend">删除 新增 待改</div>',
    row: () => '',
    reviewFooter() {},
    dialog: { querySelector: () => ({ insertAdjacentHTML() {} }) },
  });
  ui.review();
  assert.doesNotMatch(html, /tr-legend/);
  assert.match(html, /class="tr-bar-btn tr-floor-trigger"[^>]*>0#</);
  assert.match(html, /class="tr-bar-btn tr-mode-trigger"[^>]*>当前楼层</);

  // Pending save banner renders even when panelRound is null.
  ui.panelRoundId = null;
  ui.c.pendingSave = { kind: 'batch', chatKey: '[null,0,"c"]', status: 'diverged', items: [{ floorLabel: '1#', after: '新1' }, { floorLabel: '2#', after: '新2' }] };
  ui.review();
  assert.match(html, /tr-save-pending/);
  assert.match(html, /resolve-pending-server/);
  assert.match(html, /新1/);
  assert.match(html, /新2/);

  const settingsHtml = renderSettingsView(
    { enabled: true, autoScan: true, characterRevisionEnabled: true, historyDetection: true, collapseBlankLines: true, ruleExecution: 'review', extractEnabled: false, extractTags: [], excludeEnabled: true, excludeRules: [], appearance: 'minimal', theme: 'light', transparency: 5, palette: 'soft', showLauncher: false },
    { legend: () => '<div class="tr-legend">删除 新增 待改</div>', slider: () => '', glyph: () => '' },
  );
  assert.match(settingsHtml, /tr-palette-preview[^>]*><div class="tr-legend">/);
  assert.match(settingsHtml, /id="tr-collapse-blank-lines"/);
  assert.match(settingsHtml, /删段后合并多余空行/);
});

test('no-chat review panel preserves full top bar with 0# and ui.open skips detect without error', async () => {
  let html = '';
  let detectCalls = 0;
  let lastStatus = '';
  let lastError = false;
  const ui = Object.assign(Object.create(RevisionUI.prototype), {
    screen: 'review',
    reviewMode: 'single',
    capabilities: { floorSwitcher: true, batchReview: true },
    detecting: false,
    openMenu: null,
    panelTarget: null,
    panelRoundId: null,
    reviewSelection: null,
    dialog: {
      open: false,
      showModal() { this.open = true; },
      querySelector: () => null,
    },
    c: {
      settings: () => ({ enabled: true }),
      context: () => ({ chatId: null, getCurrentChatId: () => null, chat: [] }),
      history: () => [],
      latestReply: () => { throw new Error('must not query latestReply without active chat'); },
      pendingSave: null,
    },
    viewport() {},
    render() { this.review(); },
    body(value) { html = value; },
    say(msg, err = false) { lastStatus = msg; lastError = err; },
    detectPanelTarget: async () => { detectCalls++; },
  });

  const prevDoc = globalThis.document;
  globalThis.document = {
    activeElement: null,
    documentElement: { style: { overflow: '' } },
    body: { style: { overflow: '' } },
  };
  try {
    await ui.open();
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
  assert.equal(detectCalls, 0);
  assert.equal(lastError, false);
  assert.equal(lastStatus, '');
  assert.match(html, /0处问题\/0字段/);
  assert.match(html, /data-action="toggle-floor-menu"[^>]*disabled[^>]*>0#</);
  assert.match(html, /data-action="toggle-mode-menu"[^>]*disabled[^>]*>当前楼层</);
  assert.match(html, /data-action="scan-latest"[^>]*disabled[^>]*>重新检测</);
  assert.match(html, /请先打开一个聊天后再开始检测/);
});

test('floating asymmetric floor wheel uses 45/75 spacers, click shield, and Q1=A confirm/cancel semantics', async () => {
  const wheelListeners = new Map();
  const fakeWheel = {
    scrollTop: 0,
    querySelectorAll() { return []; },
    addEventListener(name, fn) { wheelListeners.set(name, fn); },
  };
  const layer = {
    innerHTML: '',
    querySelector(sel) {
      if (sel === '.tr-floor-wheel') return fakeWheel;
      return null;
    },
  };
  const shell = { getBoundingClientRect: () => ({ top: 0, left: 0, width: 360, height: 600, bottom: 600, right: 360 }) };
  const trigger = {
    expanded: 'false',
    getBoundingClientRect: () => ({ top: 52, bottom: 84, left: 100, right: 140 }),
    setAttribute(k, v) { if (k === 'aria-expanded') this.expanded = v; },
    focus() {},
  };
  const switched = [];
  const ui = Object.assign(Object.create(RevisionUI.prototype), {
    capabilities: { floorSwitcher: true, batchReview: true },
    reviewMode: 'single',
    openMenu: null,
    c: {
      context: () => ({ chat: [{ is_user: false, mes: 'a' }, { is_user: true, mes: 'u' }, { is_user: false, mes: 'b' }, { is_user: false, mes: 'c' }] }),
      locateRound: () => 2,
    },
    panelRound: () => ({ id: 'r2' }),
    targetFloor: () => 2,
    dialog: {
      querySelector(sel) {
        if (sel === '.tr-popover-layer') return layer;
        if (sel === '.tr-shell') return shell;
        if (sel === '.tr-floor-wheel') return fakeWheel;
        return null;
      },
      querySelectorAll() { return []; },
    },
    switchReviewFloor: async floorId => { switched.push(floorId); },
  });

  ui.openPopoverMenu('floor', trigger);
  assert.match(layer.innerHTML, /data-popover-shield/);
  assert.match(layer.innerHTML, /--tr-wheel-h:150px;--tr-wheel-top-pad:45px;--tr-wheel-bot-pad:75px/);
  assert.match(layer.innerHTML, /data-wheel-floor="0"/);
  assert.doesNotMatch(layer.innerHTML, /data-wheel-floor="1"/);
  assert.match(layer.innerHTML, /data-wheel-floor="2"[^>]*aria-selected="true"/);
  assert.match(layer.innerHTML, /data-wheel-floor="3"/);
  assert.equal(fakeWheel.scrollTop, 30, 'index 1 (floor 2#) must center at scrollTop = 30');
  assert.equal(trigger.expanded, 'true');

  // Escape cancels without switching.
  ui.closePopoverMenu(true);
  assert.equal(switched.length, 0);
  assert.equal(layer.innerHTML, '');

  // Reopen, scroll to index 2 (floor 3#), confirm via shield click.
  ui.openPopoverMenu('floor', trigger);
  fakeWheel.scrollTop = 60;
  wheelListeners.get('scroll')();
  assert.equal(ui.openMenu.pendingFloorId, 3);
  await ui.click({
    target: { closest: sel => sel === '[data-popover-shield]' ? {} : null },
    preventDefault() {},
    stopPropagation() {},
  });
  assert.deepEqual(switched, [3]);
  assert.equal(ui.openMenu, null);

  // Reopen, tap neighbor directly (floor 0#).
  ui.openPopoverMenu('floor', trigger);
  await ui.click({
    target: { closest: sel => sel === 'button' ? { dataset: { action: 'wheel-floor', wheelFloor: '0' }, disabled: false, type: 'button' } : null },
    preventDefault() {},
    stopPropagation() {},
  });
  assert.deepEqual(switched, [3, 0]);
});

test('closing panel keeps completed single-floor edits in memory while closing open editor (scenarios 1-5)', () => {
  const g = { original: '原句', matches: [], selected: false };
  const round = { id: 'r1', groups: [g] };
  const ui = Object.assign(Object.create(RevisionUI.prototype), {
    c: { runtimeRounds: new Map([['r1', round]]) },
    panelRound: () => round,
    viewport() {},
  });
  ui.edit = { groupId: 0, text: '原句' };
  assert.equal(ui.hasSingleEdits(), false);
  ui.edit.text = '改过';
  assert.ok(changedInput(ui.edit, g));
  assert.equal(ui.hasSingleEdits(), true);
  stageEdit(g, ui.edit.text);
  // Closing panel leaves completed manual edit intact in memory and drops only open textbox.
  ui.edit = { groupId: 0, text: '未点完成的输入' };
  ui.endPanelSession();
  assert.equal(ui.edit, null);
  assert.equal(g.draft, '改过');
  assert.equal(g.selected, true);
  assert.equal(ui.confirmLeaveReview('关闭面板'), true);
});

test('stageEdit fixes editing back to original and re-selecting empty proposal', () => {
  // Editing manually back to original must leave no ghost manual edit.
  const g1 = { original: '他极具魅力。', matches: [{ id: 0, start: 1, end: 3, old: '极具', value: '很有', options: ['很有'], done: false }], selected: true, kept: false };
  stageEdit(g1, '手动改句。');
  assert.ok(g1.beforeEdit);
  stageEdit(g1, '他极具魅力。');
  assert.equal(g1.beforeEdit, undefined);
  assert.equal(g1.kept, true);
  assert.equal(g1.selected, false);
  assert.equal(g1.userEdited, false);

  // Unselected row whose rule proposal is already empty must re-select on quick delete.
  const g2 = { original: '删我', matches: [{ id: 0, start: 0, end: 2, old: '删我', value: '', options: [], done: false }], selected: false, kept: false };
  stageEdit(g2, '');
  assert.equal(g2.selected, true);
});

test('UI fixes: batch cancel clears old scan/edit, failed detect keeps open editor, and rule rename preserves edits', async () => {
  // 1. batch-cancel-scan clears stale scan/edit/undoBatch.
  const { handleBatchClick } = await import('../ui-batch-panel.js');
  const batchUi = Object.assign(Object.create(RevisionUI.prototype), {
    batchSession: { epoch: 1, phase: 'detecting', detection: { abort() {} }, progress: {}, scan: { sections: [] }, edit: { reviewId: 0 }, undoBatch: { scanId: 'x' } },
    viewport() {}, render() {}, say() {},
  });
  await handleBatchClick(batchUi, { action: 'batch-cancel-scan' }, {}, {});
  assert.equal(batchUi.batchSession.scan, null);
  assert.equal(batchUi.batchSession.edit, null);
  assert.equal(batchUi.batchSession.undoBatch, null);
  assert.equal(batchUi.batchSession.phase, 'setup');

  // 2. detectPanelTarget throwing assertIdle leaves open ui.edit intact (no null TypeError).
  const g = { original: '原句', matches: [], selected: false };
  const round = { id: 'r1', groups: [g] };
  const guardUi = Object.assign(Object.create(RevisionUI.prototype), {
    c: { assertIdle() { throw new Error('正在保存'); }, resolveTarget() { return 0; } },
    panelTarget: { chatKey: 'c1' },
    edit: { groupId: 0, text: '输入中' },
    panelRound: () => round,
  });
  await assert.rejects(() => guardUi.detectPanelTarget(), /正在保存/);
  assert.deepEqual(guardUi.edit, { groupId: 0, text: '输入中' });

  // 3. Rule name-only edit preserves staged review edits; real rule edit clears them silently.
  const { handleRulesSubmit } = await import('../ui-rules-panel.js');
  const { validateRule } = await import('../engine.js');
  const settings = {
    rules: [validateRule({ id: 'r1', kind: 'regex', editorVersion: 1, find: '极其', values: [], remove: true, action: 'delete', replacementMode: 'candidates', enabled: true, execution: 'inherit', priorityLevel: 2, groupId: null, name: '旧名' })],
    ruleGroups: [],
    ungroupedEnabled: true,
    ruleExecution: 'review',
  };
  stageEdit(g, '保留手改');
  const rulesUi = Object.assign(Object.create(RevisionUI.prototype), {
    screen: 'rules', ruleScope: 'body', ruleId: 'r1', ruleOriginal: '{}',
    ruleDrafts: new Map([['r1', { find: '极其', valuesText: '', wholeReplacement: false, priorityLevel: 2, execution: 'inherit', groupId: null, name: '新名' }]]),
    c: { settings: () => settings, saveSettings() {}, runtimeRounds: new Map([['r1', round]]) },
    ruleModal: { open: false, close() {} },
    panelRound: () => round,
    viewport() {}, render() {}, say() {},
  });
  handleRulesSubmit(rulesUi, { id: 'tr-rule-form' });
  assert.equal(g.draft, '保留手改');
  rulesUi.ruleId = 'r1';
  rulesUi.ruleDrafts.set('r1', { find: '极度', valuesText: '', wholeReplacement: false, priorityLevel: 2, execution: 'inherit', groupId: null, name: '新名' });
  handleRulesSubmit(rulesUi, { id: 'tr-rule-form' });
  assert.equal(g.draft, undefined);
  assert.equal(g.beforeEdit, undefined);

  // 4. saveScope clears invalidated edits only when scopeKey actually changes.
  const { saveScope } = await import('../ui-settings-history.js');
  stageEdit(g, '范围未变');
  const scopeSettings = { extractTags: ['content'], extractEnabled: true, excludeEnabled: false, excludeRules: [] };
  const scopeUi = Object.assign(Object.create(RevisionUI.prototype), {
    scopeDraft: { extractTags: 'content', extractEnabled: true, excludeEnabled: false, excludeRules: [] },
    c: { settings: () => scopeSettings, saveSettings() {}, runtimeRounds: new Map([['r1', round]]) },
    scopeModal: { close() {} },
    panelRound: () => round,
    viewport() {}, render() {}, say() {},
  });
  saveScope(scopeUi);
  assert.equal(g.draft, '范围未变');
  scopeUi.scopeDraft.extractTags = 'maintext';
  saveScope(scopeUi);
  assert.equal(g.draft, undefined);
});

test('mobile tr-kb stays active while focus moves within .tr-inline-editor and clears on close', () => {
  const prevWin = globalThis.window, prevDoc = globalThis.document;
  try {
    let activeEl = null;
    const classes = new Set();
    const styles = new Map();
    const listeners = new Map();
    const editorControl = { closest: sel => sel === '.tr-inline-editor' ? {} : null };
    const outsideEl = { closest: () => null };
    const dialog = {
      open: true,
      classList: {
        toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
        contains: name => classes.has(name),
      },
      style: { setProperty: (k, v) => styles.set(k, v) },
      getRootNode: () => ({ activeElement: activeEl }),
      querySelector: () => ({ textContent: '', style: {}, classList: { toggle() {}, add() {}, remove() {} } }),
      addEventListener: (type, fn) => listeners.set(type, fn),
    };
    globalThis.window = { innerWidth: 390, innerHeight: 800, visualViewport: { height: 500, offsetTop: 0, addEventListener() {} }, addEventListener() {} };
    globalThis.document = { activeElement: null };

    const ui = Object.assign(Object.create(RevisionUI.prototype), {
      dialog, edit: { groupId: 0, text: 'a' }, openMenu: null,
      c: { settings: () => ({}), current: () => null, editable: () => false },
      launcher: null,
      theme() {}, badge() {},
    });
    // Wire the same viewport + focusin logic used in constructor:
    let restingHeight = 0, lastWidth = 0;
    ui.viewport = () => {
      const height = globalThis.window.visualViewport.height;
      const top = globalThis.window.visualViewport.offsetTop;
      const curActive = dialog.getRootNode().activeElement;
      const editing = Boolean(dialog.open && (ui.edit || ui.batchSession?.edit) && curActive?.closest?.('.tr-inline-editor'));
      if (globalThis.window.innerWidth !== lastWidth || (!editing && height >= restingHeight - 100)) restingHeight = height;
      lastWidth = globalThis.window.innerWidth;
      dialog.classList.toggle('tr-kb', globalThis.window.innerWidth <= 640 && editing && Math.max(restingHeight, globalThis.window.innerHeight) - height > 100);
      dialog.style.setProperty('--tr-height', `${height}px`);
      dialog.style.setProperty('--tr-top', `${top}px`);
    };

    activeEl = editorControl;
    ui.viewport();
    assert.equal(classes.has('tr-kb'), true);

    // Moving focus to another control inside .tr-inline-editor keeps tr-kb active.
    activeEl = { closest: sel => sel === '.tr-inline-editor' ? {} : null };
    ui.viewport();
    assert.equal(classes.has('tr-kb'), true);

    // Leaving editor or clearing ui.edit removes tr-kb.
    activeEl = outsideEl;
    ui.viewport();
    assert.equal(classes.has('tr-kb'), false);

    activeEl = editorControl;
    ui.viewport();
    assert.equal(classes.has('tr-kb'), true);
    ui.edit = null;
    ui.viewport();
    assert.equal(classes.has('tr-kb'), false);
  } finally {
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
  }
});

test('per-floor message button reuses auto-applied round instead of wiping rows and undo', async () => {
  const calls = [];
  let clickHandler = null;
  const message = { getAttribute: name => name === 'mesid' ? '0' : null };
  const action = { closest: sel => sel === '.mes' ? message : (sel === '.tr-message-scan' ? action : null), remove() {} };
  const chat = {
    querySelectorAll: () => [],
    contains: node => node === action,
    addEventListener(type, fn) { if (type === 'click') clickHandler = fn; },
  };
  const root = {
    body: {},
    getElementById: id => id === 'chat' ? chat : null,
  };
  const ctx = {
    chatId: 'c1',
    characterId: 0,
    groupId: null,
    chat: [{ is_user: false, mes: '她脊背发凉。', swipe_id: 0, swipes: ['她脊背发凉。'], extra: {} }],
    chatMetadata: {},
    extensionSettings: {
      [KEY]: {
        enabled: true,
        autoScan: true,
        historyDetection: true,
        ruleExecution: 'review',
        rules: [{ id: 'r1', kind: 'regex', editorVersion: 1, find: '脊背', values: [], remove: true, action: 'delete', enabled: true, execution: 'auto', priorityLevel: 2, groupId: null }],
        ruleGroups: [],
      },
    },
    eventTypes: { MESSAGE_EDITED: 'edited', MESSAGE_UPDATED: 'updated' },
    eventSource: { async emit() {} },
    updateMessageBlock() {},
    saveSettingsDebounced() {},
    async saveChat() {},
  };
  const ctl = new RevisionController(() => ctx, async () => {});

  const prevMO = globalThis.MutationObserver;
  const prevDoc = globalThis.document;
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  globalThis.document = {
    activeElement: null,
    documentElement: { style: {} },
    body: { style: {} },
    querySelector: () => null,
  };
  try {
    let html = '', logHtml = '', footHtml = '', detectCalls = [];
    const ui = Object.assign(Object.create(RevisionUI.prototype), {
      c: ctl,
      screen: 'review',
      reviewMode: 'single',
      capabilities: { floorSwitcher: true, batchReview: false },
      detecting: false,
      edit: null,
      openMenu: null,
      panelEpoch: 0,
      panelTarget: null,
      panelRoundId: null,
      reviewSelection: null,
      dialog: {
        open: false,
        showModal() { this.open = true; },
        querySelector: () => ({ insertAdjacentHTML(_pos, content) { logHtml += content; } }),
      },
      viewport() {},
      say() {},
      badge() {},
      body(value) { html = value; },
      legend: () => '',
      render() { this.review(); },
      reviewFooter(r) {
        footHtml = ctl.canUndoRound(r) ? 'UNDO_VISIBLE' : 'NO_UNDO';
      },
      async detectPanelTarget(opts) { detectCalls.push(opts); return null; },
      async run(fn) { await fn(); },
    });
    attachMessageButtons(ctl, ui, root);
    assert.ok(clickHandler, 'click handler should attach to #chat');

    // Simulate auto-apply completing on floor 0.
    const round = await ctl.detect(0, { auto: true, persist: false });
    await ctl.commit(round, { automatic: true });
    assert.equal(ctx.chat[0].mes, '她发凉。');

    const origOpen = ui.open.bind(ui);
    ui.open = async (id, opts) => {
      calls.push({ id, opts });
      return origOpen(id, opts);
    };

    // Clicking the per-floor message button must pass force: false and reuse the auto-applied round.
    clickHandler({ target: action, preventDefault() {}, stopPropagation() {} });
    await new Promise(resolve => setTimeout(resolve, 10));

    assert.deepEqual(calls, [{ id: 0, opts: { force: false } }]);
    assert.equal(detectCalls.length, 0, 'fresh auto-applied round must be reused without rescanning');
    assert.equal(ui.panelRound()?.groups.length, 1);
    assert.match(html, /tr-state-applied/);
    assert.match(html, /<del>脊背<\/del>/);
    assert.match(logHtml, /修改日志/);
    assert.equal(ctl.canUndoRound(ui.panelRound()), true);
    assert.equal(footHtml, 'UNDO_VISIBLE');

    // Once rules change so freshRound is null, open(0, { force: false }) falls back to detectPanelTarget({ skipManualConfirm: false }).
    ctl.settings().rules[0].values = ['背'];
    ctl.settings().rules[0].remove = false;
    ctl.settings().rules[0].action = 'replace';
    await ui.open(0, { force: false });
    assert.deepEqual(detectCalls, [{ skipManualConfirm: false }]);
  } finally {
    if (prevMO === undefined) delete globalThis.MutationObserver; else globalThis.MutationObserver = prevMO;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
  }
});

test('error log section is collapsed by default without count badge and renders collapsible entries when expanded', async () => {
  const mem = new Map();
  const prevLSDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: k => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => { mem.set(k, String(v)); },
      removeItem: k => { mem.delete(k); },
    },
  });
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  try {
    clearErrorLog();
    initErrorLogSession({ env: 'sillytavern' });
    recordError('controller.persistDraft', new Error('save failed'), { httpStatus: 500 });
    initErrorLogSession({ env: 'sillytavern' });
    const curErr = new TypeError('runtime crash');
    recordError('ui.action', curErr, { screen: 'settings' });

    const s = {
      enabled: true, autoScan: false, historyDetection: true, collapseBlankLines: true,
      characterRevisionEnabled: true, ruleExecution: 'review',
      extractEnabled: false, extractTags: [], excludeEnabled: false, excludeRules: [],
      appearance: 'minimal', theme: 'light', transparency: 100, palette: 'classic', showLauncher: false,
    };
    const opts = { legend: () => '', slider: () => '', glyph: () => '<svg></svg>' };

    const collapsedHtml = renderSettingsView(s, { ...opts, errorLog: { open: false, snapshot: getErrorLogSnapshot(), copyFallbackText: '' } });
    assert.match(collapsedHtml, /data-action="toggle-error-log"[^>]*aria-expanded="false"/);
    assert.match(collapsedHtml, /<span>报错日志<\/span>/);
    assert.doesNotMatch(collapsedHtml, /tr-error-log-panel/);
    assert.doesNotMatch(collapsedHtml, /报错日志\s*\(\d+\)/);

    const expandedHtml = renderSettingsView(s, { ...opts, errorLog: { open: true, snapshot: getErrorLogSnapshot(), copyFallbackText: '' } });
    assert.match(expandedHtml, /aria-expanded="true"/);
    assert.match(expandedHtml, /本次运行（1）/);
    assert.match(expandedHtml, /上次刷新前（1）/);
    assert.match(expandedHtml, /<details class="tr-error-log-item">/);
    assert.match(expandedHtml, /runtime crash/);
    assert.match(expandedHtml, /save failed/);

    // Test toggle, copy (success & fallback), and clear handlers
    let renderCount = 0;
    const messages = [];
    let selected = false;
    let copiedText = '';
    const fakeBox = { focus() {}, select() { selected = true; } };
    const ui = {
      errorLogOpen: false,
      errorLogCopyText: '',
      dialog: { querySelector: sel => sel === '.tr-error-log-copybox' ? fakeBox : null },
      render() { renderCount++; },
      say(text) { messages.push(text); },
    };

    assert.equal(await handleSettingsHistoryClick(ui, { action: 'toggle-error-log' }), true);
    assert.equal(ui.errorLogOpen, true);
    assert.equal(renderCount, 1);

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText: async text => { copiedText = text; } } },
    });
    assert.equal(await handleSettingsHistoryClick(ui, { action: 'copy-error-log' }), true);
    assert.match(copiedText, /runtime crash/);
    assert.match(copiedText, /save failed/);
    assert.equal(messages.at(-1), '报错日志已复制到剪贴板。');

    // Clipboard failure falls back to readonly copybox
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText: async () => { throw new Error('denied'); } } },
    });
    assert.equal(await handleSettingsHistoryClick(ui, { action: 'copy-error-log' }), true);
    assert.match(ui.errorLogCopyText, /runtime crash/);
    assert.equal(selected, true);
    assert.equal(messages.at(-1), '已选中全部日志，请按 Ctrl+C 复制。');

    // Clear removes all entries and resets fallback text
    assert.equal(await handleSettingsHistoryClick(ui, { action: 'clear-error-log' }), true);
    assert.equal(ui.errorLogCopyText, '');
    assert.equal(getErrorLogSnapshot().totalCount, 0);
    assert.equal(messages.at(-1), '已清空报错日志。');
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc);
    else delete globalThis.navigator;
    clearErrorLog();
    if (prevLSDesc) Object.defineProperty(globalThis, 'localStorage', prevLSDesc);
    else delete globalThis.localStorage;
  }
});

test('ui.run ignores plain validation errors and logs unexpected runtime errors', async () => {
  clearErrorLog();
  initErrorLogSession({ env: 'sillytavern' });
  const said = [];
  const ui = Object.assign(Object.create(RevisionUI.prototype), {
    screen: 'rules',
    say(text, isError) { said.push({ text, isError }); },
  });
  await ui.run(() => { throw new Error('规则名不能为空。'); });
  assert.equal(getErrorLogSnapshot().totalCount, 0);
  assert.deepEqual(said.at(-1), { text: '规则名不能为空。', isError: true });

  await ui.run(() => { throw new TypeError('cannot read property'); });
  assert.equal(getErrorLogSnapshot().totalCount, 1);
  assert.equal(getErrorLogSnapshot().current.entries[0].name, 'TypeError');
  assert.equal(getErrorLogSnapshot().current.entries[0].source, 'ui.action');
  clearErrorLog();
});
