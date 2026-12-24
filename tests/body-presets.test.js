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
import { openRuleImport } from '../ui-rules-panel.js';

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
