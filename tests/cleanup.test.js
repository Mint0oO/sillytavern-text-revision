import test from 'node:test';
import assert from 'node:assert/strict';
import { RevisionController, SaveConflictError, KEY } from '../controller.js';
import {
  ensureCleanupSettings, listCleanupRules, effectiveCleanupRules, cleanupRulesKey,
  defaultRoleForCustomPair, validateCleanupPair, findCleanupBlocks, buildCleanupText,
} from '../cleanup-engine.js';
import { inspectCleanupFloors, scanCleanupFloors } from '../ui-cleanup-panel.js';
import { renderCleanupSetup, renderCleanupPreview } from '../cleanup-view.js';
import { createInitialBatchSelection } from '../batch-scan.js';

function makeCleanupFixture(messages, { includeUser = false, customRules = [] } = {}) {
  let disk = null;
  let saveCalls = 0;
  let failVerify = null;
  const chat = messages.map((item, i) => {
    const isUser = typeof item === 'object' ? Boolean(item.is_user) : false;
    const mes = typeof item === 'object' ? item.mes : item;
    const hasSwipes = typeof item === 'object' && Object.hasOwn(item, 'noSwipes') ? !item.noSwipes : !isUser;
    const msg = {
      is_user: isUser,
      is_system: false,
      mes,
      extra: {},
    };
    if (hasSwipes) {
      msg.swipe_id = 0;
      msg.swipes = [mes];
      msg.swipe_info = [{ gen_started: `g${i}` }];
    }
    return msg;
  });
  const ctx = {
    chatId: 'cleanup-chat',
    characterId: 0,
    groupId: null,
    chat,
    chatMetadata: {},
    extensionSettings: {},
    eventTypes: { MESSAGE_EDITED: 'MESSAGE_EDITED', MESSAGE_UPDATED: 'MESSAGE_UPDATED' },
    eventSource: { async emit() {} },
    updateMessageBlock() {},
    saveSettingsDebounced() {},
    async saveChat() {
      saveCalls++;
      disk = { chat: structuredClone(ctx.chat), meta: structuredClone(ctx.chatMetadata) };
    },
  };
  const ctl = new RevisionController(() => ctx, async () => {}, {
    verifyBatchSave: async () => {
      if (failVerify) throw failVerify;
      return { metadata: structuredClone(disk.meta), messages: structuredClone(disk.chat) };
    },
  });
  const s = ctl.settings();
  s.includeUserMessages.cleanup = includeUser;
  const cleanup = ensureCleanupSettings(s);
  if (customRules.length) cleanup.customRules.push(...customRules);
  return {
    ctx,
    ctl,
    settings: s,
    disk: () => disk,
    saveCalls: () => saveCalls,
    setFailVerify: err => { failVerify = err; },
  };
}

test('cleanup defaults check only think/thinking and preserve user-role custom rules when user messages are turned off', () => {
  const f = makeCleanupFixture(['<thinking>a</thinking>正文'], { includeUser: false });
  f.settings.excludeRules.push({ start: '<status>', end: '</status>' });
  const rules = listCleanupRules(f.settings);
  const think = rules.find(r => r.tagName === 'think');
  const thinking = rules.find(r => r.tagName === 'thinking');
  const status = rules.find(r => r.tagName === 'status');
  assert.equal(think.enabled, true);
  assert.equal(thinking.enabled, true);
  assert.equal(status.enabled, false);

  assert.equal(defaultRoleForCustomPair('（', '）'), 'user');
  assert.equal(defaultRoleForCustomPair('(', ')'), 'user');
  assert.equal(defaultRoleForCustomPair('<custom>', '</custom>'), 'assistant');
  assert.throws(() => validateCleanupPair('**', '**'), /完全相同/);
  assert.throws(() => validateCleanupPair('', '）'), /完整/);

  const cleanup = ensureCleanupSettings(f.settings);
  cleanup.customRules.push({ id: 'paren', start: '（', end: '）', enabled: true, role: 'user' });
  const listOff = listCleanupRules(f.settings);
  const parenOff = listOff.find(r => r.id === 'paren');
  assert.equal(parenOff.role, 'user', 'role must NOT be rewritten to assistant when user setting is off');
  assert.equal(parenOff.pausedBySetting, true);
  assert.equal(effectiveCleanupRules(f.settings).some(r => r.id === 'paren'), false);

  f.settings.includeUserMessages.cleanup = true;
  assert.equal(effectiveCleanupRules(f.settings).some(r => r.id === 'paren'), true);
});

test('findCleanupBlocks handles nesting, adjacent blocks, unclosed guards, cross-paragraph warnings, markdown links, code blocks, and crossings', () => {
  const f = makeCleanupFixture([''], {
    includeUser: true,
    customRules: [
      { id: 'zh', start: '（', end: '）', enabled: true, role: 'user' },
      { id: 'en', start: '(', end: ')', enabled: true, role: 'user' },
    ],
  });
  const rules = effectiveCleanupRules(f.settings);

  // Adjacent vs nested vs mixed vs crossing
  const res1 = findCleanupBlocks('（a）（b） （外层（内层）结束） （提醒(慢)）', rules, 'user');
  assert.equal(res1.blocks.length, 4);
  assert.equal(res1.blocks[0].text, '（a）');
  assert.equal(res1.blocks[1].text, '（b）');
  assert.equal(res1.blocks[2].text, '（外层（内层）结束）');
  assert.equal(res1.blocks[3].text, '（提醒(慢)）');
  assert.ok(res1.blocks.every(b => b.selected && !b.conflict));

  // Crossing spans marked conflict & disabled
  const cross = findCleanupBlocks('（a(b）c)', rules, 'user');
  assert.equal(cross.blocks.length, 2);
  assert.ok(cross.blocks.every(b => b.conflict && !b.selected));

  // Unclosed outer opener does not swallow to EOF and flags enclosed closed pair
  const unclosed = findCleanupBlocks('前言（未闭合（内层）尾巴', rules, 'user');
  assert.ok(unclosed.warnings.some(w => w.includes('未闭合')));
  assert.equal(unclosed.blocks.length, 1);
  assert.equal(unclosed.blocks[0].text, '（内层）');
  assert.equal(unclosed.blocks[0].selected, false);

  // Cross-paragraph literal rule warns & unchecks, whereas multi-paragraph <thinking> stays checked!
  const multiParaLiteral = findCleanupBlocks('（第一段\n\n第二段）', rules, 'user');
  assert.equal(multiParaLiteral.blocks[0].selected, false);
  assert.match(multiParaLiteral.blocks[0].warning, /跨段落/);

  const multiParaThink = findCleanupBlocks('<thinking>\n第一段\n\n第二段\n</thinking>\n\n正文。', rules, 'assistant');
  assert.equal(multiParaThink.blocks[0].selected, true);

  // Code block & markdown link protection
  const protectedRes = findCleanupBlocks('```js\nconst x = （非提醒）;\n```\n[说明（保留）](https://example.com) （要删）', rules, 'user');
  assert.equal(protectedRes.blocks.length, 1);
  assert.equal(protectedRes.blocks[0].text, '（要删）');

  // Inside <thinking>, code block with fake </thinking> does not prematurely close tag
  const thinkCode = findCleanupBlocks('<thinking>\n```\n</thinking>\n```\n真实结束</thinking>\n\n正文。', rules, 'assistant');
  assert.equal(thinkCode.blocks.length, 1);
  assert.ok(thinkCode.blocks[0].text.endsWith('真实结束</thinking>'));
});

test('buildCleanupText collapses leading, trailing, and middle seams cleanly for LF and CRLF', () => {
  const f = makeCleanupFixture([''], { includeUser: true });
  const rules = effectiveCleanupRules(f.settings);

  const lead = '<thinking>\n思考内容\n</thinking>\n\n正文。';
  const rLead = findCleanupBlocks(lead, rules, 'assistant');
  assert.equal(buildCleanupText(lead, rLead.blocks, { collapseBlankLines: true }).after, '正文。');

  const trail = '正文。\n\n<thinking>\n尾思考\n</thinking>';
  const rTrail = findCleanupBlocks(trail, rules, 'assistant');
  assert.equal(buildCleanupText(trail, rTrail.blocks, { collapseBlankLines: true }).after, '正文。');

  const mid = '第一段。\n\n<thinking>思考</thinking>\n\n第二段。';
  const rMid = findCleanupBlocks(mid, rules, 'assistant');
  assert.equal(buildCleanupText(mid, rMid.blocks, { collapseBlankLines: true }).after, '第一段。\n\n第二段。');

  const midCrlf = '第一段。\r\n\r\n<thinking>思考</thinking>\r\n\r\n第二段。';
  const rMidCrlf = findCleanupBlocks(midCrlf, rules, 'assistant');
  assert.equal(buildCleanupText(midCrlf, rMidCrlf.blocks, { collapseBlankLines: true }).after, '第一段。\r\n\r\n第二段。');
});

test('cleanup commits AI thinking + user-only parentheses (no swipes!) in one batch, writes summary-only history, and supports undo even after disabling user messages', async () => {
  const f = makeCleanupFixture([
    { is_user: true, mes: '（提醒：慢一点）帮我继续写。' },
    { is_user: false, mes: '<thinking>大段推理秘籍</thinking>\n\n她推开了门（轻轻地）。' },
  ], {
    includeUser: true,
    customRules: [{ id: 'paren', start: '（', end: '）', enabled: true, role: 'user' }],
  });
  const snap = inspectCleanupFloors(f.ctl);
  assert.equal(snap.floors.length, 2);
  assert.equal(snap.floors[0].isGreeting, false, 'user message at 0# must NOT be treated as greeting');
  const sel = createInitialBatchSelection(snap);
  assert.equal(sel.selectedKeys.size, 2);

  const scan = scanCleanupFloors(f.ctl, snap, sel);
  assert.equal(scan.matchedCount, 2);
  assert.equal(scan.totalBlocks, 2);
  // AI floor's normal （轻轻地） is NOT touched because paren rule is role=user!
  assert.equal(scan.sections[0].blocks[0].text, '（提醒：慢一点）');
  assert.equal(scan.sections[1].blocks[0].text, '<thinking>大段推理秘籍</thinking>');

  const setupHtml = renderCleanupSetup({ snapshot: snap, selection: sel, rules: listCleanupRules(f.settings), includeUser: true });
  assert.match(setupHtml, /仅用户/);
  assert.match(setupHtml, /用户/);
  const previewHtml = renderCleanupPreview({ scan, editable: true });
  assert.match(previewHtml, /提醒：慢一点/);

  const res = await f.ctl.commitCleanup(scan);
  assert.equal(res.changed, 2);
  assert.equal(f.saveCalls(), 1);
  assert.equal(f.ctx.chat[0].mes, '帮我继续写。');
  assert.equal(Object.hasOwn(f.ctx.chat[0], 'swipes'), false, 'user message without swipes must NOT gain a synthetic swipes array');
  assert.equal(f.ctx.chat[1].mes, '她推开了门（轻轻地）。');

  // History stores ONLY compact summary, NO raw thinking text!
  const hist = f.ctx.chatMetadata[KEY].cleanupHistory;
  assert.equal(hist.length, 1);
  assert.equal(hist[0].floorCount, 2);
  assert.equal(hist[0].blockCount, 2);
  assert.equal(hist[0].undone, false);
  assert.doesNotMatch(JSON.stringify(hist), /大段推理秘籍|提醒：慢一点/);

  // Turning off includeUserMessages.cleanup must still allow undoing!
  f.settings.includeUserMessages.cleanup = false;
  assert.notEqual(cleanupRulesKey(f.settings), scan.cleanupKey);
  await assert.rejects(f.ctl.commitCleanup(scan), /已变化/);

  const undoRes = await f.ctl.commitCleanup(null, { undo: true });
  assert.equal(undoRes.changed, 2);
  assert.equal(f.ctx.chat[0].mes, '（提醒：慢一点）帮我继续写。');
  assert.equal(f.ctx.chat[1].mes, '<thinking>大段推理秘籍</thinking>\n\n她推开了门（轻轻地）。');
  assert.equal(f.ctx.chatMetadata[KEY].cleanupHistory[0].undone, true);
  assert.equal(f.ctl.undoCleanup, null);
});

test('cleanup pendingSave divergence & save confirm rebuilds undoCleanup cleanly', async () => {
  const f = makeCleanupFixture(['开场白。', '<thinking>x</thinking>\n\n正文。'], { includeUser: false });
  const snap = inspectCleanupFloors(f.ctl);
  const sel = createInitialBatchSelection(snap);
  const scan = scanCleanupFloors(f.ctl, snap, sel);
  f.setFailVerify(new SaveConflictError('unconfirmed', '网络波动'));
  await assert.rejects(f.ctl.commitCleanup(scan), /未能确认清理/);
  assert.equal(f.ctl.pendingSave.kind, 'cleanup');
  assert.equal(f.ctl.undoCleanup, null);

  f.setFailVerify(null);
  const conf = await f.ctl.confirmPendingSave();
  assert.equal(conf.status, 'saved');
  assert.equal(conf.kind, 'cleanup');
  assert.ok(f.ctl.undoCleanup, 'confirming saved cleanup must rebuild undoCleanup');
});

test('default-emptying floor is auto-unchecked on scan preview', () => {
  const f = makeCleanupFixture(['开场白。', '<thinking>全是思考没有正文</thinking>'], { includeUser: false });
  const snap = inspectCleanupFloors(f.ctl);
  const sel = createInitialBatchSelection(snap);
  const scan = scanCleanupFloors(f.ctl, snap, sel);
  assert.equal(scan.sections[0].defaultEmptied, true);
  assert.equal(scan.sections[0].blocks[0].selected, false);
});

test('cleanup scans current text with an out-of-date alternate and only syncs the selected slot', async () => {
  const f = makeCleanupFixture(['开场。', '<thinking>内容</thinking>正文。']);
  const m = f.ctx.chat[1];
  m.swipes = ['副本', '另一个回复'];
  const snapshot = inspectCleanupFloors(f.ctl);
  const scan = scanCleanupFloors(f.ctl, snapshot, createInitialBatchSelection(snapshot));
  await f.ctl.commitCleanup(scan);
  assert.deepEqual(m.swipes, ['正文。', '另一个回复']);
});
