import test from 'node:test';
import assert from 'node:assert/strict';
import { rulesKey, RevisionController, KEY } from '../controller.js';
import {
  ensureBodyPresets, listBodyPresets, switchBodyPreset, createBodyPreset, installBodyPreset, findBodyPreset,
  duplicateBodyPreset, renameBodyPreset, deleteBodyPreset, prunePresetCharacterOverrides,
} from '../body-presets.js';
import {
  bodyRuleOverrideState, setCharacterBodyRuleOverride, characterRulesKey,
  scanCharacterTargets, commitCharacterScan, inspectCharacterContext, createInitialCharacterSelection,
} from '../character-scan.js';
import { createRuleSet, stringifyRuleSet, parseRuleSet, applyRuleSet } from '../rule-transfer.js';
import { renderRulesView, renderBodyPresetMenu, renderPresetActions } from '../rules-view.js';
import { summarizeBody, inspectBatchFloors, createInitialBatchSelection, reconcileBatchSelection, rememberSelectionRefs, toggleBatchFloor } from '../batch-scan.js';
import { normalizeScope } from '../engine.js';
import { openRuleImport, importRules, handleRulesClick, handleRulesSubmit } from '../ui-rules-panel.js';
import { RevisionUI } from '../ui.js';
import { stageEdit } from '../ui-drafts.js';

test('preset import replaces only the previewed name and can create a copy', () => {
  const s = { rules: [], ruleGroups: [] };
  ensureBodyPresets(s);
  renameBodyPreset(s, 'default', 'Preset A');
  const source = { ...s, rules: [{ kind: 'regex', find: '示例', remove: true, action: 'delete' }] };
  const parsed = parseRuleSet(stringifyRuleSet(source));
  assert.equal(parsed.presetName, 'Preset A');
  const result = applyRuleSet([], parsed, 'replace');
  const other = createBodyPreset(s, '其他');
  assert.equal(findBodyPreset(s, ' preset a ').id, 'default');
  assert.throws(() => installBodyPreset(s, parsed.presetName, result), /重新核对/);
  installBodyPreset(s, parsed.presetName, result, 'default');
  assert.equal(s.activeBodyPresetId, other);
  assert.equal(s.rules.length, 0);
  assert.equal(s.inactiveBodyPresets[0].rules[0].find, '示例');
  const newId = installBodyPreset(s, '副本', applyRuleSet([], parsed, 'replace'));
  assert.equal(s.activeBodyPresetId, newId);
  assert.equal(s.rules.length, 1);
  assert.equal(listBodyPresets(s).length, 3);
  assert.throws(() => installBodyPreset(s, '副本', result, 'default'), /重新核对/);
});

test('body presets keep active preset solely at top level, isolate overrides, preserve legacy rules, and keep rulesKey stable on duplicate', () => {
  const settings = {
    rules: [
      { id: 'r1', find: '极其', kind: 'regex', editorVersion: 1, values: [], remove: true, action: 'delete', enabled: true, execution: 'inherit' },
      { id: 'legacy-1', find: '像{A}一样', kind: 'pattern', values: ['宛如{A}'], enabled: true },
    ],
    ruleGroups: [{ id: 'g1', name: '描写', enabled: true, execution: 'inherit' }],
    ungroupedEnabled: false,
    ruleExecution: 'auto',
    characterBodyOverrides: { groups: { g1: false }, rules: { r1: false } },
  };
  ensureBodyPresets(settings);
  assert.equal(settings.bodyPresetVersion, 1);
  assert.equal(Object.hasOwn(settings, 'characterBodyOverrides'), false);
  assert.equal(settings.inactiveBodyPresets.length, 0);
  assert.equal(settings.rules.length, 2, 'legacy rules must survive migration verbatim');
  assert.equal(bodyRuleOverrideState(settings).ruleEnabled(settings.rules[0]), false);

  const origKey = rulesKey(settings);
  const dupId = duplicateBodyPreset(settings, '默认副本');
  assert.equal(settings.activeBodyPresetId, dupId);
  assert.equal(rulesKey(settings), origKey, 'duplicating preset must preserve rule/group IDs and rulesKey');
  assert.equal(bodyRuleOverrideState(settings).ruleEnabled(settings.rules[0]), false);
  assert.ok(!settings.inactiveBodyPresets.some(p => p.id === dupId));

  // Mutating duplicate does not touch original default preset.
  settings.rules[0].enabled = false;
  setCharacterBodyRuleOverride(settings, 'r1', true);
  assert.equal(bodyRuleOverrideState(settings).ruleEnabled(settings.rules[0]), true);

  switchBodyPreset(settings, 'default');
  assert.equal(settings.rules[0].enabled, true);
  assert.equal(bodyRuleOverrideState(settings).ruleEnabled(settings.rules[0]), false);
  assert.equal(settings.ungroupedEnabled, false);

  // Create blank preset starts clean in review mode.
  const blankId = createBodyPreset(settings, '空白预设');
  assert.equal(settings.rules.length, 0);
  assert.equal(settings.ruleExecution, 'review');
  assert.equal(settings.ungroupedEnabled, true);

  renameBodyPreset(settings, blankId, '新名字');
  assert.equal(settings.activeBodyPresetName, '新名字');
  assert.equal(settings.activeBodyPresetId, blankId);
  assert.equal(listBodyPresets(settings).length, 3);

  deleteBodyPreset(settings, blankId);
  assert.equal(Object.hasOwn(settings.characterBodyOverridesByPreset, blankId), false);
  assert.equal(listBodyPresets(settings).length, 2);

  // Prune stale overrides safely while preserving empty-string ungrouped override.
  switchBodyPreset(settings, 'default');
  settings.characterBodyOverridesByPreset.default.rules.ghost = false;
  settings.characterBodyOverridesByPreset.default.groups[''] = false;
  settings.characterBodyOverridesByPreset.default.groups.ghost = false;
  prunePresetCharacterOverrides(settings);
  assert.equal(Object.hasOwn(settings.characterBodyOverridesByPreset.default.rules, 'ghost'), false);
  assert.equal(Object.hasOwn(settings.characterBodyOverridesByPreset.default.groups, 'ghost'), false);
  assert.equal(settings.characterBodyOverridesByPreset.default.groups[''], false);

  // UI smoke checks
  const barHtml = renderRulesView([], { search: '' }, 'review', {}, { ...settings, showBodyPresets: true });
  assert.match(barHtml, /data-action="toggle-preset-menu"[^>]*>默认预设</);
  const menuHtml = renderBodyPresetMenu(listBodyPresets(settings));
  assert.match(menuHtml, /data-action="switch-body-preset"/);
  assert.doesNotMatch(menuHtml, /duplicate-body-preset|delete-body-preset/);
  const actions = renderPresetActions({ canDelete: true });
  assert.match(actions, /data-action="duplicate-body-preset"/);
  assert.match(actions, /data-action="delete-body-preset"/);
  assert.match(actions, /import-preset/);
});

test('rule-transfer v3 supports optional ungroupedEnabled without breaking default export format', () => {
  const sTrue = { rules: [], ruleGroups: [], ungroupedEnabled: true, ruleExecution: 'review' };
  const exportedTrue = createRuleSet(sTrue);
  assert.equal(Object.hasOwn(exportedTrue, 'ungroupedEnabled'), false);
  assert.equal(parseRuleSet(stringifyRuleSet(sTrue)).ungroupedEnabled, undefined);

  const sFalse = { rules: [], ruleGroups: [], ungroupedEnabled: false, ruleExecution: 'review' };
  const exportedFalse = createRuleSet(sFalse);
  assert.equal(exportedFalse.ungroupedEnabled, false);
  const parsed = parseRuleSet(stringifyRuleSet(sFalse));
  assert.equal(parsed.ungroupedEnabled, false);
  assert.equal(applyRuleSet([], parsed, 'replace').ungroupedEnabled, false);
  assert.equal(applyRuleSet([], parsed, 'append').ungroupedEnabled, null);

  assert.throws(() => parseRuleSet(JSON.stringify({ type: 'henge-rule-set', formatVersion: 3, groups: [], rules: [], ungroupedEnabled: 'no' })), /布尔值/);
});

test('character scan records characterRulesKey and rejects stale apply after preset switch', async () => {
  const ctx = {
    characterId: 0,
    groupId: null,
    characters: [{ name: '测试', avatar: 'a.png', description: '她极其冷静。' }],
    world_info: { entries: {} },
    extensionSettings: {},
  };
  const settings = {
    enabled: true,
    rules: [{ id: 'r1', find: '极其', kind: 'regex', editorVersion: 1, values: [], remove: true, action: 'delete', enabled: true, execution: 'inherit' }],
    ruleGroups: [],
    ungroupedEnabled: true,
    ruleExecution: 'review',
    characterRules: [],
    characterRuleGroups: [],
    characterIncludeBodyRules: true,
  };
  ensureBodyPresets(settings);
  const snap = await inspectCharacterContext(ctx);
  const sel = createInitialCharacterSelection(snap);
  const scan = await scanCharacterTargets(ctx, snap, sel, settings);
  assert.equal(scan.characterRulesKey, characterRulesKey(settings));

  // Switch to blank preset -> apply must be rejected!
  createBodyPreset(settings, '空白');
  await assert.rejects(commitCharacterScan(ctx, scan, { settings, saveCharacter: async () => {} }), /预设已变化/);
});

test('summarizeBody avoids phantom spaces/counts on inline tags; WeakMap reconciles insert & UID migration cleanly without positional ref:i bugs', () => {
  const scope = normalizeScope({ excludeEnabled: true, excludeTags: ['think'] });
  const inline = summarizeBody('甲<b>乙</b>丙', scope);
  assert.equal(inline.preview, '甲乙丙');
  assert.equal(inline.length, 3);
  const inlineAttrs = summarizeBody('甲<b class="x y">乙</b>丙', scope);
  assert.equal(inlineAttrs.preview, '甲乙丙');
  assert.equal(inlineAttrs.length, 3);
  const excludedMid = summarizeBody('甲<think>两 个字</think>乙', scope);
  assert.equal(excludedMid.preview, '甲乙');
  assert.equal(excludedMid.length, 2);

  // WeakMap identity: inserting before selected no-UID message must NOT select the inserted message,
  // and first UID assignment on the same object migrates the selection cleanly!
  const msgA = { is_user: false, is_system: false, mes: '原消息A', extra: {} };
  const msgNew = { is_user: false, is_system: false, mes: '新插入', extra: {} };
  const ctx = { chatId: 'c', characterId: 0, chat: [msgA], chatMetadata: {}, extensionSettings: {} };
  const ctl = new RevisionController(() => ctx, async () => {});
  const snap1 = inspectBatchFloors(ctl);
  const sel1 = createInitialBatchSelection(snap1);
  toggleBatchFloor(snap1, sel1, snap1.floors[0].key, true);

  // Insert msgNew at index 0 AND give msgA its first UID!
  msgA.extra[KEY] = { id: 'uid-a' };
  ctx.chat.unshift(msgNew);
  const snap2 = inspectBatchFloors(ctl);
  const sel2 = reconcileBatchSelection(snap2, { ...sel1, prevFloors: rememberSelectionRefs(snap1, sel1).prevFloors });
  assert.equal(sel2.selectedKeys.has(snap2.floors[0].key), false, 'inserted message at old index 0 must NOT inherit selection');
  assert.equal(sel2.selectedKeys.has(snap2.floors[1].key), true, 'same object gaining its first UID must keep selection');

  // Duplicate UID detection flags conflict and blocks selection.
  ctx.chat.push({ is_user: false, is_system: false, mes: '冲突消息', extra: { [KEY]: { id: 'uid-a' } } });
  const snap3 = inspectBatchFloors(ctl);
  assert.equal(snap3.floors[1].uidConflict, true);
  assert.equal(snap3.floors[2].uidConflict, true);
});

test('single-floor undo restores ORIGINAL reviewed fingerprints rather than stamping current rulesKey', async () => {
  const ctx = {
    chatId: 'undo-fp',
    characterId: 0,
    groupId: null,
    chat: [{ is_user: false, is_system: false, mes: '她极其紧张。', swipe_id: 0, swipes: ['她极其紧张。'], swipe_info: [{ gen_started: 'g0' }], extra: {} }],
    chatMetadata: {},
    extensionSettings: {},
    eventTypes: { MESSAGE_EDITED: 'MESSAGE_EDITED', MESSAGE_UPDATED: 'MESSAGE_UPDATED' },
    eventSource: { async emit() {} },
    updateMessageBlock() {},
    saveSettingsDebounced() {},
    async saveChat() {},
  };
  const ctl = new RevisionController(() => ctx, async () => {});
  const r = await ctl.detect(0);
  await ctl.finishReview(r);
  const oldKey = r.reviewedRulesKey;
  assert.equal(r.reviewed, true);

  // Apply an edit under rules A, then switch ruleExecution to B, then undo!
  r.groups[0].selected = true;
  await ctl.commit(r);
  ctl.settings().ruleExecution = 'auto';
  const keyB = rulesKey(ctl.settings());
  assert.notEqual(keyB, oldKey);
  await ctl.commit(r, { undo: true });
  assert.equal(r.reviewed, true);
  assert.equal(r.reviewedRulesKey, oldKey, 'undo must restore rules A fingerprint, NOT stamp rules B');
});

test('confirmPendingSave refuses to align when local swipe has switched to another version', async () => {
  const msg = { is_user: false, is_system: false, mes: '原文', swipe_id: 1, swipes: ['新稿', '原文'], swipe_info: [{ gen_started: 'g0' }, { gen_started: 'g1' }], extra: { [KEY]: { id: 'u-sw' } } };
  const ctx = {
    chatId: 'sw-chat',
    characterId: 0,
    groupId: null,
    chat: [msg],
    chatMetadata: {},
    extensionSettings: {},
    updateMessageBlock() {},
    saveSettingsDebounced() {},
  };
  const ctl = new RevisionController(() => ctx, async () => {}, {
    verifyBatchSave: async () => ({ metadata: {}, messages: [{ ...structuredClone(msg), swipe_id: 0, mes: '新稿' }] }),
  });
  ctl.pendingSave = {
    kind: 'batch',
    chatKey: '[null,0,"sw-chat"]',
    status: 'unconfirmed',
    expectedMeta: null,
    serverBaseMeta: null,
    serverBaseMetaKnown: true,
    items: [{
      messageId: 0, messageUid: 'u-sw', hadPersistedUid: true, role: 'assistant', swipeMode: 'swipes',
      swipeId: 0, versionKey: JSON.stringify([0, 'g0']), before: '原文', after: '新稿', floorLabel: '0#',
      hadSwipes: true, swipeText: '原文',
    }],
  };
  await assert.rejects(ctl.confirmPendingSave(), /回复版本已变化/);
  assert.deepEqual(msg.swipes, ['新稿', '原文'], 'swipe 1 must NOT be overwritten');
  assert.equal(ctl.pendingSave.status, 'diverged');
});

test('missing mesid returns -1 instead of 0 and user messages stay invisible to latestReply even when all includeUser flags are on', async () => {
  const { messageIdFromElement } = await import('../message-buttons.js');
  assert.equal(messageIdFromElement({ closest: () => ({ getAttribute: () => null }) }), -1);
  assert.equal(messageIdFromElement({ closest: () => ({ getAttribute: () => '' }) }), -1);
  assert.equal(messageIdFromElement({ closest: () => ({ getAttribute: () => '12' }) }), 12);

  const ctx = {
    chatId: 'iu-chat',
    characterId: 0,
    groupId: null,
    chat: [
      { is_user: false, is_system: false, mes: 'AI消息', extra: {} },
      { is_user: true, is_system: false, mes: '用户消息', extra: {} },
    ],
    chatMetadata: {},
    extensionSettings: {},
  };
  const ctl = new RevisionController(() => ctx, async () => {});
  ctl.settings().includeUserMessages = { single: true, batch: true, cleanup: true };
  assert.equal(ctl.latestReply(), 0, 'latestReply must remain strictly AI-only for auto-detection');
  assert.equal(ctl.latestEligibleMessage('single'), 1, 'manual single-floor mode sees user message');
});

test('invalid imports preserve the destination and offer to select a file again', async () => {
  for (const intent of ['preset', 'append']) {
    const title = {}, body = {};
    const ui = {
      c: { settings: () => ({ activeBodyPresetId: 'default' }) },
      dialog: { open: true }, capabilities: { bodyPresets: true }, importIntent: intent,
      importModal: { open: true, querySelector: key => key === 'h3' ? title : body },
    };
    await openRuleImport(ui, { name: '<bad>.json', text: async () => '{' });
    assert.equal(title.textContent, intent === 'preset' ? '预设未导入' : '规则未导入');
    assert.ok(body.innerHTML.includes(intent === 'preset' ? 'data-action="import-preset"' : 'data-action="import-rules"'));
    assert.match(body.innerHTML, /&lt;bad&gt;/);
    assert.doesNotMatch(body.innerHTML, /import-replace/);
    assert.equal(ui.ruleImport, null);
  }
});

test('appending rules succeeds with legacy rules present and installBodyPreset normalizes execution and name casing', () => {
  const legacyRule = { id: 'leg-1', kind: 'pattern', find: '像{A}一样', values: [], remove: true, enabled: true };
  const imported = parseRuleSet(stringifyRuleSet({
    ruleExecution: 'review',
    ruleGroups: [{ id: 'g1', name: '新增组', enabled: true, execution: 'inherit' }],
    rules: [{ id: 'r1', kind: 'regex', editorVersion: 1, find: '极其', values: [], remove: true, action: 'delete', enabled: true, execution: 'inherit', priorityLevel: 2, groupId: 'g1' }],
  }));
  const appended = applyRuleSet([legacyRule], imported, 'append', []);
  assert.equal(appended.added, 1);
  assert.equal(appended.rules.length, 2);
  assert.equal(appended.rules[0].id, 'leg-1');

  const s = { rules: [], ruleGroups: [] };
  ensureBodyPresets(s);
  renameBodyPreset(s, s.activeBodyPresetId, 'Preset A');
  installBodyPreset(s, 'preset a', { rules: [], groups: [], ruleExecution: null, ungroupedEnabled: true }, s.activeBodyPresetId);
  assert.equal(s.ruleExecution, 'review');
  assert.equal(s.activeBodyPresetName, 'preset a');
});

function makeImportModal() {
  const makeClassList = () => {
    const set = new Set();
    return {
      toggle(k, force) { if (force === undefined ? !set.has(k) : force) set.add(k); else set.delete(k); },
      has: k => set.has(k),
    };
  };
  const title = { textContent: '' };
  const nameInput = { value: '', focus() {}, select() {} };
  const submitBtn = { disabled: false, textContent: '' };
  const copyBtn = { hidden: true };
  const info = { textContent: '', classList: makeClassList() };
  const actions = { classList: makeClassList() };
  const body = {
    _html: '',
    get innerHTML() { return this._html; },
    set innerHTML(val) {
      this._html = val;
      const m = val.match(/id="tr-import-name"[^>]*value="([^"]*)"/);
      nameInput.value = m ? m[1] : '';
    },
  };
  return {
    open: false,
    title, body, nameInput, submitBtn, copyBtn, info, actions,
    showModal() { this.open = true; },
    close() { this.open = false; },
    querySelector(sel) {
      return {
        'h3': title,
        '.tr-modal-body': body,
        '#tr-import-name': nameInput,
        '[data-action="import-replace"]': submitBtn,
        '[data-action="import-copy"]': copyBtn,
        '[data-import-info]': info,
        '.tr-decision-actions': actions,
      }[sel] ?? null;
    },
  };
}

test('preset switch, create/duplicate, delete, and active preset import follow 94 confirm-leave rules and clear single/batch edits', async () => {
  const prevConfirm = globalThis.confirm;
  const makeUI = settings => {
    const singleGroup = { id: 0, original: '原句', matches: [], selected: false };
    const round = { id: 'r1', groups: [singleGroup] };
    const batchGroup = { id: 0, reviewId: 0, original: '批句', matches: [], selected: false };
    const section = { id: 's1', groups: [batchGroup] };
    const batchScan = { id: 'bs1', sections: [section], groupMap: new Map([[0, { section, group: batchGroup }]]) };
    const presetInput = { value: '', focus() {}, select() {} };
    const presetModal = {
      open: false,
      title: { textContent: '' },
      body: { innerHTML: '' },
      input: presetInput,
      showModal() { this.open = true; },
      close() { this.open = false; },
      querySelector(sel) {
        if (sel === 'h3') return this.title;
        if (sel === '.tr-modal-body') return this.body;
        if (sel === '#tr-preset-name') return this.input;
        return null;
      },
    };
    const importModal = makeImportModal();
    const ui = Object.assign(Object.create(RevisionUI.prototype), {
      screen: 'rules',
      capabilities: { bodyPresets: true, batchReview: true },
      c: { settings: () => settings, saveSettings() {}, assertIdle() {} },
      dialog: { open: true, querySelector: () => null },
      ruleModal: { open: false },
      presetModal,
      importModal,
      presetModalMode: null,
      ruleFilters: { search: '关键词' },
      ruleDeleteMode: true,
      ruleDeleteIds: new Set(['r1']),
      ruleDrafts: new Map([['r1', { find: 'x' }]]),
      ruleId: 'r1',
      ruleOriginal: '{}',
      collapsedRuleGroups: new Set(['g1']),
      expandedBodyMirrorGroups: new Set(['g1']),
      edit: null,
      reviewSelection: { round, rows: new Map() },
      batchSelectionMap: { scan: batchScan, rows: new Map() },
      batchSession: {
        phase: 'review',
        scan: batchScan,
        edit: null,
        undoBatch: { scanId: 'bs1' },
        snapshotDirty: false,
        collapsedSections: new Set(['s1']),
        epoch: 1,
      },
      panelRound: () => round,
      render() {},
      say() {},
    });
    return { ui, singleGroup, batchGroup };
  };

  try {
    // 1. Unchanged open inline editor does NOT prompt; clicking active preset does NOT prompt.
    const s1 = { rules: [], ruleGroups: [] };
    ensureBodyPresets(s1);
    const secondId = createBodyPreset(s1, '预设二');
    switchBodyPreset(s1, 'default');
    const { ui: ui1, singleGroup: g1, batchGroup: bg1 } = makeUI(s1);
    let confirms = [];
    globalThis.confirm = msg => { confirms.push(msg); return true; };

    ui1.edit = { groupId: 0, text: '原句' };
    assert.equal(ui1.hasSingleEdits(), false);
    await handleRulesClick(ui1, { action: 'switch-body-preset', presetId: secondId });
    assert.equal(confirms.length, 0);
    assert.equal(s1.activeBodyPresetId, secondId);
    assert.equal(ui1.edit, null);
    assert.equal(ui1.ruleFilters.search, '');
    assert.equal(ui1.ruleDeleteMode, false);
    assert.equal(ui1.ruleDeleteIds.size, 0);
    assert.equal(ui1.collapsedRuleGroups.size, 0);
    assert.equal(ui1.batchSession.scan, null);
    assert.equal(ui1.batchSession.phase, 'setup');
    assert.equal(ui1.batchSession.snapshotDirty, true);

    // Clicking the already-active preset with real manual edits must NOT prompt or clear edits.
    stageEdit(g1, '手改单层');
    await handleRulesClick(ui1, { action: 'switch-body-preset', presetId: secondId });
    assert.equal(confirms.length, 0);
    assert.equal(g1.draft, '手改单层');

    // 2. Switching preset with staged single + batch edits does NOT prompt and silently clears invalidated edits.
    const s2 = { rules: [], ruleGroups: [] };
    ensureBodyPresets(s2);
    const p2 = createBodyPreset(s2, '预设二');
    switchBodyPreset(s2, 'default');
    const { ui: ui2, singleGroup: g2, batchGroup: bg2 } = makeUI(s2);
    stageEdit(g2, '单层改');
    stageEdit(bg2, '批量改');

    confirms = [];
    globalThis.confirm = msg => { confirms.push(msg); return false; };
    await handleRulesClick(ui2, { action: 'switch-body-preset', presetId: p2 });
    assert.equal(confirms.length, 0);
    assert.equal(s2.activeBodyPresetId, p2);
    assert.deepEqual(g2, { id: 0, original: '原句', matches: [], selected: false });
    assert.deepEqual(bg2, { id: 0, reviewId: 0, original: '批句', matches: [], selected: false });
    assert.equal(ui2.batchSession.scan, null);
    assert.equal(ui2.batchSession.edit, null);
    assert.equal(ui2.batchSession.phase, 'setup');

    // 3. Delete preset prompts ONCE for deletion itself (cancel preserves, confirm deletes and clears edits).
    const s3 = { rules: [], ruleGroups: [] };
    ensureBodyPresets(s3);
    createBodyPreset(s3, '待删');
    const { ui: ui3, singleGroup: g3, batchGroup: bg3 } = makeUI(s3);
    stageEdit(g3, '单层改');
    stageEdit(bg3, '批量改');

    confirms = [];
    globalThis.confirm = msg => { confirms.push(msg); return false; };
    await handleRulesClick(ui3, { action: 'delete-body-preset' });
    assert.equal(confirms.length, 1);
    assert.doesNotMatch(confirms[0], /手改/);
    assert.equal(s3.activeBodyPresetName, '待删');
    assert.equal(g3.draft, '单层改');

    confirms = [];
    globalThis.confirm = msg => { confirms.push(msg); return true; };
    await handleRulesClick(ui3, { action: 'delete-body-preset' });
    assert.equal(confirms.length, 1);
    assert.equal(s3.activeBodyPresetId, 'default');
    assert.deepEqual(g3, { id: 0, original: '原句', matches: [], selected: false });
    assert.deepEqual(bg3, { id: 0, reviewId: 0, original: '批句', matches: [], selected: false });

    // 4. Create preset does not prompt for review edits; duplicate name throws without modifying state.
    const s4 = { rules: [], ruleGroups: [] };
    ensureBodyPresets(s4);
    const { ui: ui4, singleGroup: g4 } = makeUI(s4);
    stageEdit(g4, '单层改');
    confirms = [];
    globalThis.confirm = msg => { confirms.push(msg); return true; };

    await handleRulesClick(ui4, { action: 'create-body-preset' });
    assert.equal(confirms.length, 0);
    assert.equal(ui4.presetModal.open, true);

    ui4.presetModal.input.value = '默认预设';
    assert.throws(() => handleRulesSubmit(ui4, { id: 'tr-preset-form' }), /已存在/);
    assert.equal(confirms.length, 0);
    assert.equal(g4.draft, '单层改');

    ui4.presetModal.input.value = '新建预设';
    confirms = [];
    handleRulesSubmit(ui4, { id: 'tr-preset-form' });
    assert.equal(confirms.length, 0);
    assert.equal(s4.activeBodyPresetName, '新建预设');
    assert.deepEqual(g4, { id: 0, original: '原句', matches: [], selected: false });

    // 5. Preset import: replacing an INACTIVE preset does NOT prompt or clear edits; replacing/creating ACTIVE does.
    const s5 = { rules: [], ruleGroups: [] };
    ensureBodyPresets(s5);
    renameBodyPreset(s5, 'default', '背景预设');
    const activeId = createBodyPreset(s5, '当前预设');
    const { ui: ui5, singleGroup: g5, batchGroup: bg5 } = makeUI(s5);
    stageEdit(g5, '单层保留');
    stageEdit(bg5, '批量保留');

    const jsonInactive = stringifyRuleSet({ activeBodyPresetName: '背景预设', rules: [{ kind: 'regex', find: '甲', remove: true, action: 'delete' }], ruleGroups: [] });
    ui5.importIntent = 'preset';
    await openRuleImport(ui5, { name: 'ignored.json', size: jsonInactive.length, text: async () => jsonInactive });
    assert.equal(ui5.ruleImportMeta.replaceId, 'default');
    confirms = [];
    globalThis.confirm = msg => { confirms.push(msg); return false; };
    importRules(ui5, 'replace');
    assert.equal(confirms.length, 0, 'replacing an inactive preset must not prompt');
    assert.equal(s5.activeBodyPresetId, activeId);
    assert.equal(g5.draft, '单层保留');
    assert.equal(bg5.draft, '批量保留');

    // Legacy JSON without presetName falls back to filename without .json; copy avoids collision; creating new preset prompts once.
    const legacyJson = JSON.stringify({ type: 'henge-rule-set', formatVersion: 3, ruleExecution: 'review', groups: [], rules: [{ kind: 'regex', find: '乙', remove: true, action: 'delete' }] });
    ui5.importIntent = 'preset';
    await openRuleImport(ui5, { name: '当前预设.JSON', size: legacyJson.length, text: async () => legacyJson });
    assert.equal(ui5.importModal.nameInput.value, '当前预设');
    assert.equal(ui5.importModal.title.textContent, '已有同名预设');
    assert.equal(ui5.importModal.copyBtn.hidden, false);
    assert.equal(ui5.ruleImportMeta.replaceId, activeId);

    await handleRulesClick(ui5, { action: 'import-copy' });
    assert.equal(ui5.importModal.nameInput.value, '当前预设 副本');
    assert.equal(ui5.importModal.title.textContent, '导入新预设');
    assert.equal(ui5.importModal.copyBtn.hidden, true);
    assert.equal(ui5.ruleImportMeta.replaceId, null);

    confirms = [];
    globalThis.confirm = msg => { confirms.push(msg); return false; };
    importRules(ui5, 'replace');
    assert.equal(confirms.length, 0);
    assert.equal(s5.activeBodyPresetName, '当前预设 副本');
    assert.deepEqual(g5, { id: 0, original: '原句', matches: [], selected: false });
    assert.deepEqual(bg5, { id: 0, reviewId: 0, original: '批句', matches: [], selected: false });
    assert.equal(ui5.batchSession.scan, null);

    stageEdit(g5, '追加前的手改');
    const append = async () => {
      ui5.importIntent = 'append';
      await openRuleImport(ui5, { name: '甲.json', text: async () => jsonInactive });
      importRules(ui5, 'append');
    };
    confirms = [];
    await append();
    assert.equal(confirms.length, 0);
    assert.deepEqual(s5.rules.map(r => r.find), ['乙', '甲']);
    assert.deepEqual(g5, { id: 0, original: '原句', matches: [], selected: false });
    stageEdit(g5, '继续手改');
    await append();
    assert.equal(confirms.length, 0);
    assert.equal(g5.draft, '继续手改');
  } finally {
    if (prevConfirm === undefined) delete globalThis.confirm;
    else globalThis.confirm = prevConfirm;
  }
});

test('preset edge cases: deep clone, undefined name lookup, 40-char duplicate, broken existing regex, and import tab switch', async () => {
  const s = { rules: [], ruleGroups: [] };
  ensureBodyPresets(s);
  assert.equal(findBodyPreset(s, undefined), undefined);

  const sharedRules = [{ id: 'r1', kind: 'regex', find: '极其', values: [], remove: true, action: 'delete', enabled: true }];
  const sharedGroups = [{ id: 'g1', name: '组', enabled: true, execution: 'inherit' }];
  const idA = installBodyPreset(s, '甲', { rules: sharedRules, groups: sharedGroups, ruleExecution: 'review', ungroupedEnabled: true });
  const idB = installBodyPreset(s, '乙', { rules: sharedRules, groups: sharedGroups, ruleExecution: 'review', ungroupedEnabled: true });
  sharedRules[0].find = '污染';
  const getPreset = id => id === s.activeBodyPresetId ? s : s.inactiveBodyPresets.find(p => p.id === id);
  assert.notEqual(getPreset(idA).rules[0].find, '污染');
  assert.notEqual(getPreset(idB).rules[0].find, '污染');

  const idC = installBodyPreset(s, '空数组保护', { rules: null, groups: 'bad' });
  const pC = getPreset(idC);
  assert.deepEqual(pC.rules, []);
  assert.deepEqual(pC.ruleGroups, []);

  // 40-char preset duplicate truncates cleanly and submits without throwing.
  renameBodyPreset(s, s.activeBodyPresetId, '长'.repeat(40));
  const presetInput = { value: '', focus() {}, select() {} };
  const presetModal = {
    open: false,
    showModal() { this.open = true; },
    close() { this.open = false; },
    querySelector: sel => sel === '#tr-preset-name' ? presetInput : (sel === 'h3' ? { textContent: '' } : { innerHTML: '', set innerHTML(v) { const m = v.match(/value="([^"]*)"/); if (m) presetInput.value = m[1]; } }),
  };
  let saved = 0;
  const ui = Object.assign(Object.create(RevisionUI.prototype), {
    screen: 'rules',
    capabilities: { bodyPresets: true },
    c: { settings: () => s, saveSettings() { saved++; }, assertIdle() {}, runtimeRounds: new Map() },
    dialog: { open: true, querySelector: () => null },
    ruleModal: { open: false, close() { this.open = false; } },
    presetModal,
    importModal: { open: false, showModal() { this.open = true; }, close() { this.open = false; }, querySelector: () => ({ textContent: '', innerHTML: '' }) },
    ruleScope: 'body',
    ruleId: 'new',
    ruleDrafts: new Map([['new', { find: '极度', values: '', remove: true, action: 'delete', priorityLevel: 2, execution: 'inherit', groupId: null, name: '' }]]),
    ruleFilters: { search: '' },
    ruleDeleteMode: false,
    ruleDeleteIds: new Set(),
    collapsedRuleGroups: new Set(),
    expandedBodyMirrorGroups: new Set(),
    panelRound: () => null,
    render() {},
    say() {},
  });
  await handleRulesClick(ui, { action: 'duplicate-body-preset' });
  assert.ok(presetInput.value.length <= 40);
  handleRulesSubmit(ui, { id: 'tr-preset-form' });
  assert.ok(s.activeBodyPresetName.length <= 40);

  // Broken regex in existing rule list must not block saving a new valid rule.
  s.rules = [{ id: 'broken', kind: 'regex', editorVersion: 1, find: '[unclosed', values: [], remove: true, action: 'delete', enabled: true }];
  ui.ruleId = 'new';
  ui.ruleDrafts.set('new', { find: '极其', valuesText: '', wholeReplacement: false, priorityLevel: 2, execution: 'inherit', groupId: null, name: '' });
  handleRulesSubmit(ui, { id: 'tr-rule-form' });
  assert.equal(s.rules.length, 2);

  // Switching away from rules screen during async file.text() aborts import cleanly.
  const json = stringifyRuleSet({ rules: [], ruleGroups: [] });
  let resolveText;
  ui.importIntent = 'preset';
  const importTask = openRuleImport(ui, { name: 'p.json', size: json.length, text: () => new Promise(res => { resolveText = res; }) });
  ui.screen = 'review';
  resolveText(json);
  await assert.rejects(importTask, /切换预设或规则页面/);
});

test('RevisionUI preset menus use 94 popover layer without tr-menu-float and separate switch/manage/more menus', () => {
  const settings = {
    rules: [{ id: 'r1', kind: 'regex', find: '极其', values: [], remove: true, action: 'delete', enabled: true }],
    ruleGroups: [],
    characterRules: [],
    characterRuleGroups: [],
  };
  ensureBodyPresets(settings);
  createBodyPreset(settings, '第二预设');

  const menuEl = { offsetHeight: 120, offsetWidth: 120, style: {} };
  const layer = { innerHTML: '', querySelector: sel => sel === '.tr-inline-menu' ? menuEl : null };
  const shell = { getBoundingClientRect: () => ({ top: 0, left: 0, width: 360, height: 600, bottom: 600, right: 360 }) };
  const trigger = {
    expanded: 'false',
    getBoundingClientRect: () => ({ top: 52, bottom: 84, left: 96, right: 128 }),
    setAttribute(k, v) { if (k === 'aria-expanded') this.expanded = v; },
    focus() {},
  };
  const ui = Object.assign(Object.create(RevisionUI.prototype), {
    screen: 'rules',
    openMenu: null,
    capabilities: { bodyPresets: true },
    c: { settings: () => settings },
    ruleFilters: { search: '' },
    collapsedRuleGroups: new Set(),
    dialog: {
      querySelector(sel) {
        if (sel === '.tr-popover-layer') return layer;
        if (sel === '.tr-shell') return shell;
        return null;
      },
      querySelectorAll(sel) {
        return sel.includes('.tr-preset-manage') ? [trigger] : [];
      },
    },
  });

  ui.openPopoverMenu('body-preset', trigger);
  assert.match(layer.innerHTML, /class="tr-inline-menu tr-preset-menu"/);
  assert.match(layer.innerHTML, /<small>0 条<\/small>/);
  assert.match(layer.innerHTML, /<small>1 条<\/small>/);
  assert.doesNotMatch(layer.innerHTML, /tr-menu-float/);
  assert.equal(menuEl.style.left, '96px');
  assert.equal(menuEl.style.right, 'auto');

  ui.openPopoverMenu('preset-actions', trigger);
  assert.match(layer.innerHTML, /class="tr-inline-menu tr-preset-actions"/);
  assert.match(layer.innerHTML, /data-action="import-preset"/);
  assert.match(layer.innerHTML, /data-action="export-rules"/);
  assert.doesNotMatch(layer.innerHTML, /tr-menu-float/);
  assert.equal(trigger.expanded, 'true');
  assert.equal(menuEl.style.left, '96px');
  assert.equal(menuEl.style.right, 'auto');
  ui.closePopoverMenu(false);
  assert.equal(trigger.expanded, 'false');
  assert.equal(layer.innerHTML, '');

  ui.openPopoverMenu('rules-more', trigger);
  assert.match(layer.innerHTML, /追加导入规则/);
  assert.doesNotMatch(layer.innerHTML, /data-action="export-rules"/);

  ui.reviewMode = 'single';
  ui.capabilities.batchReview = true;
  ui.openPopoverMenu('mode', trigger);
  assert.match(layer.innerHTML, /data-mode="batch"/);
  assert.doesNotMatch(layer.innerHTML, /data-mode="single"/);
  ui.closePopoverMenu(false);
  ui.screen = 'character-rules';
  ui.openPopoverMenu('rules-more', trigger);
  assert.match(layer.innerHTML, />导入规则</);
  assert.match(layer.innerHTML, /data-action="export-rules"/);
});
