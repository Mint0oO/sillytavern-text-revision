import test from 'node:test';
import assert from 'node:assert/strict';
import { RevisionController, SaveConflictError, KEY, rulesKey, verifyBatchChatSave, messageVersionKey } from '../controller.js';
import { applySelected, rebuild, normalizeScope, scopeKey, ENGINE_VERSION } from '../engine.js';
import { restoreBase, textKey } from '../history-store.js';
import {
  inspectBatchFloors, createInitialBatchSelection, reconcileBatchSelection, rememberSelectionRefs,
  applyBatchPreset, applyBatchRecent, applyBatchRange, toggleBatchAll, batchAllCheckState,
  toggleBatchSkipReviewed, toggleBatchFloor, summarizeBody, formatFloorRangeLabel,
  scanBatchFloors, allBatchGroups, batchSectionSelectionState,
} from '../batch-scan.js';
import { renderBatchSetup, renderBatchReview } from '../batch-view.js';
import { finalizeBatchCommit, createEmptyBatchSession, applyBatchChanges, handleBatchClick } from '../ui-batch-panel.js';

function makeBatchFixture(texts, { rules, scope } = {}) {
  let disk = null;
  let saveCalls = 0;
  let verifyCalls = 0;
  let failSave = false;
  let failVerify = null;
  const chat = texts.map((mes, i) => ({
    is_user: false,
    is_system: false,
    mes,
    swipe_id: 0,
    swipes: [mes],
    swipe_info: [{ gen_started: `g${i}` }],
    extra: {},
  }));
  const ctx = {
    chatId: 'batch-chat',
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
      if (failSave) throw new Error('network down');
      disk = {
        chat: structuredClone(ctx.chat),
        meta: structuredClone(ctx.chatMetadata),
      };
    },
  };
  const verifyBatch = async (c, plan, expectedMeta, opts) => {
    verifyCalls++;
    if (failVerify) throw failVerify;
    return { metadata: structuredClone(disk.meta), messages: structuredClone(disk.chat) };
  };
  const ctl = new RevisionController(() => ctx, async () => {}, { verifyBatchSave: verifyBatch });
  const s = ctl.settings();
  if (rules) s.rules = rules;
  if (scope) Object.assign(s, scope);
  return {
    ctx,
    ctl,
    disk: () => disk,
    saveCalls: () => saveCalls,
    verifyCalls: () => verifyCalls,
    setFailSave: v => { failSave = v; },
    setFailVerify: err => { failVerify = err; },
  };
}

test('blank-line collapse removes extra empty line after deleting a whole paragraph and restores losslessly', async () => {
  const base = '段落1。\n\n段落2极其多余。\n\n段落3。';
  const f = makeBatchFixture([base]);
  const r = await f.ctl.detect(0);
  r.groups[0].manual = true;
  r.groups[0].draft = '';
  r.groups[0].selected = true;
  const copy = structuredClone(r);
  applySelected(copy, { collapseBlankLines: true });
  assert.equal(copy.expected, '段落1。\n\n段落3。');
  assert.equal(restoreBase(copy.expected, copy.groups, textKey(base), copy.blankLinePatches), base);

  // Disabled option preserves original double blank line.
  const copyOff = structuredClone(r);
  applySelected(copyOff, { collapseBlankLines: false });
  assert.equal(copyOff.expected, '段落1。\n\n\n\n段落3。');

  // Single-newline style keeps single newline.
  const singleBase = '第一行。\n第二行极其多余。\n第三行。';
  const fs = makeBatchFixture([singleBase]);
  const rs = await fs.ctl.detect(0);
  rs.groups[0].manual = true;
  rs.groups[0].draft = '';
  rs.groups[0].selected = true;
  applySelected(rs, { collapseBlankLines: true });
  assert.equal(rs.expected, '第一行。\n第三行。');
  assert.equal(restoreBase(rs.expected, rs.groups, textKey(singleBase), rs.blankLinePatches), singleBase);

  // CRLF line endings preserved.
  const crlfBase = '段落1。\r\n\r\n段落2极其多余。\r\n\r\n段落3。';
  const fc = makeBatchFixture([crlfBase]);
  const rc = await fc.ctl.detect(0);
  rc.groups[0].manual = true;
  rc.groups[0].draft = '';
  rc.groups[0].selected = true;
  applySelected(rc, { collapseBlankLines: true });
  assert.equal(rc.expected, '段落1。\r\n\r\n段落3。');
  assert.equal(restoreBase(rc.expected, rc.groups, textKey(crlfBase), rc.blankLinePatches), crlfBase);

  // Partial-line deletion does not alter blank lines.
  const partialBase = '段落1。\n\n他极其紧张地站着。\n\n段落3。';
  const fp = makeBatchFixture([partialBase]);
  const rp = await fp.ctl.detect(0);
  applySelected(rp, { collapseBlankLines: true });
  assert.equal(rp.expected, '段落1。\n\n他紧张地站着。\n\n段落3。');
  assert.equal(rp.blankLinePatches.length, 0);

  // Opening/closing extraction tag newlines are preserved.
  const tagBase = '<content>\n段落极其多余。\n\n保留段落。\n</content>';
  const ft = makeBatchFixture([tagBase], { scope: { extractEnabled: true, extractTags: ['content'] } });
  const rt = await ft.ctl.detect(0);
  rt.groups[0].manual = true;
  rt.groups[0].draft = '';
  rt.groups[0].selected = true;
  applySelected(rt, { collapseBlankLines: true });
  assert.equal(rt.expected, '<content>\n保留段落。\n</content>');
  assert.equal(restoreBase(rt.expected, rt.groups, textKey(tagBase), rt.blankLinePatches), tagBase);
});

test('batch presets, range validation, and greeting exclusion behave strictly', () => {
  const texts = Array.from({ length: 12 }, (_, i) => `第${i}层极其安静。`);
  const f = makeBatchFixture(texts);
  const snapshot = inspectBatchFloors(f.ctl);
  const selection = createInitialBatchSelection(snapshot);
  // Default: latest 10 non-greeting floors (floors 2..11).
  assert.equal(selection.selectedKeys.size, 10);
  assert.equal(selection.selectedKeys.has(snapshot.floors[0].key), false);

  applyBatchPreset(snapshot, selection, 'last5');
  assert.equal(selection.selectedKeys.size, 5);
  applyBatchPreset(snapshot, selection, 'all');
  assert.equal(selection.selectedKeys.size, 11);
  assert.equal(selection.selectedKeys.has(snapshot.floors[0].key), false);
  applyBatchPreset(snapshot, selection, 'clear');
  assert.equal(selection.selectedKeys.size, 0);

  assert.throws(() => applyBatchRange(snapshot, selection, '', '3'), /完整/);
  assert.throws(() => applyBatchRange(snapshot, selection, '-1', '3'), /非负整数/);
  assert.throws(() => applyBatchRange(snapshot, selection, '1.5', '3'), /非负整数/);
  assert.throws(() => applyBatchRange(snapshot, selection, '5', '2'), /不能大于/);

  const matched = applyBatchRange(snapshot, selection, '0', '2');
  assert.equal(matched, 3);
  assert.equal(selection.selectedKeys.has(snapshot.floors[0].key), true);

  // Skip reviewed only skips records with all 4 matching fingerprints.
  f.ctx.chat[1].extra[KEY] = { id: 'uid-1' };
  const s = f.ctl.settings();
  f.ctx.chatMetadata[KEY] = {
    formatVersion: 2,
    total: 1,
    rounds: [{
      id: 'r1', chatKey: '[null,0,"batch-chat"]', messageUid: 'uid-1', swipeId: 0,
      versionKey: messageVersionKey(f.ctx.chat[1], 0), expectedKey: textKey(f.ctx.chat[1].mes),
      reviewed: true, engineVersion: ENGINE_VERSION,
      reviewedRulesKey: rulesKey(s), reviewedScopeKey: scopeKey(normalizeScope(s)),
      groups: [], logOnly: true, log: [],
    }],
  };
  const snap2 = inspectBatchFloors(f.ctl);
  assert.equal(snap2.floors[1].reviewed, true);
  assert.equal(snap2.floors[2].reviewed, false);
  toggleBatchSkipReviewed(snap2, selection, true);
  assert.equal(selection.selectedKeys.has('uid:uid-1'), false);
});

test('batch scan is side-effect free, supports cancellation, tracks extraction notices, and assigns unique reviewIds', async () => {
  const f = makeBatchFixture(['开场白。', '甲极其安静。乙极度冷静。', '没有标签。', '丙极其紧张。']);
  f.ctx.chat[2].mes = '无标签内容极其多。';
  f.ctx.chat[2].swipes[0] = f.ctx.chat[2].mes;
  const snapshot = inspectBatchFloors(f.ctl);
  const selection = createInitialBatchSelection(snapshot);

  const scan = await scanBatchFloors(f.ctl, snapshot, selection);
  assert.equal(f.ctx.chatMetadata[KEY], undefined, 'batch scan must not mutate chatMetadata');
  assert.ok(f.ctx.chat.every(m => !m.extra?.[KEY]?.id), 'batch scan must not assign UIDs');
  const groups = allBatchGroups(scan);
  assert.equal(new Set(groups.map(g => g.reviewId)).size, groups.length);
  assert.equal(scan.matchedCount, 3);
  assert.equal(scan.sections[0].groups.length, 2);

  // Cancellation returns null cleanly with zero side effects.
  const ac = new AbortController();
  ac.abort();
  const cancelled = await scanBatchFloors(f.ctl, snapshot, selection, { signal: ac.signal });
  assert.equal(cancelled, null);

  // Setup & Review rendering smoke check + collapsed section selection state.
  const setupHtml = renderBatchSetup({ snapshot, selection, ruleCount: 3, modeButtonHtml: '<button>批量审查</button>' });
  assert.match(setupHtml, /0处问题\/0字段/);
  assert.match(setupHtml, /1#-3#/);
  assert.doesNotMatch(setupHtml, /使用正文规则/);
  assert.match(setupHtml, /data-action="batch-apply-recent"/);
  assert.match(setupHtml, /data-batch-all/);
  assert.match(setupHtml, /data-batch-skip-reviewed/);
  assert.doesNotMatch(setupHtml, /清空/);
  assert.match(setupHtml, /开场白/);
  const reviewHtml = renderBatchReview({ scan, collapsedSections: new Set([scan.sections[1].id]), editable: true, modeButtonHtml: '<button>批量审查</button>', renderRow: g => `<div data-r="${g.reviewId}"></div>` });
  assert.doesNotMatch(reviewHtml, /tr-legend/);
  assert.match(reviewHtml, /1#-3#/);
  assert.equal(batchSectionSelectionState(scan.sections[1]).selectedCount, scan.sections[1].groups.length);
});

test('summarizeBody and batch previews exclude thinking blocks, handle tag errors safely, and respect extraction tags', async () => {
  const scope = normalizeScope({ excludeEnabled: true, excludeTags: ['thinking'] });
  const body = '<thinking>secret reasoning 极其秘密</thinking>\n\n真正的正文极其自然。';
  const ok = summarizeBody(body, scope);
  assert.equal(ok.status, 'ok');
  assert.equal(ok.preview, '真正的正文极其自然。');
  assert.equal(ok.length, '真正的正文极其自然。'.length);
  assert.doesNotMatch(ok.preview, /thinking|secret/);

  const unclosed = summarizeBody('<thinking>leaked secret text', scope);
  assert.equal(unclosed.status, 'tag-error');
  assert.equal(unclosed.preview, '标签异常');
  assert.equal(unclosed.length, 0);
  assert.doesNotMatch(unclosed.preview, /leaked|secret/);

  const onlyThinking = summarizeBody('<thinking>only internal thoughts</thinking>', scope);
  assert.equal(onlyThinking.status, 'empty');
  assert.equal(onlyThinking.preview, '无可检测正文');
  assert.equal(onlyThinking.length, 0);

  const extractScope = normalizeScope({ extractEnabled: true, extractTags: ['content'], excludeEnabled: true, excludeTags: ['thinking'] });
  const noExtract = summarizeBody('<thinking>abc</thinking>\n普通段落。', extractScope);
  assert.equal(noExtract.status, 'no-extract');
  assert.equal(noExtract.preview, '未找到提取标签');
  assert.equal(noExtract.length, 0);

  const f = makeBatchFixture(['开场白。', body]);
  const snap = inspectBatchFloors(f.ctl);
  assert.doesNotMatch(snap.floors[1].preview, /thinking|secret/);
  assert.equal(snap.floors[1].length, '真正的正文极其自然。'.length);
  const sel = createInitialBatchSelection(snap);
  const scan = await scanBatchFloors(f.ctl, snap, sel);
  assert.doesNotMatch(scan.sections[0].preview, /thinking|secret/);
  assert.equal(scan.sections[0].preview, '真正的正文极其自然。');
});

test('formatFloorRangeLabel ignores interleaved user floors and scan.rangeLabel includes zero-hit scanned floors', async () => {
  const f = makeBatchFixture(['开场白。', '甲极其安静。', '用户发言', '丙没有命中。', '丁没有命中。']);
  f.ctx.chat[2].is_user = true;
  const snap = inspectBatchFloors(f.ctl);
  assert.equal(formatFloorRangeLabel(snap.floors, []), '0#');
  assert.equal(formatFloorRangeLabel(snap.floors, [snap.floors[1]]), '1#');
  assert.equal(formatFloorRangeLabel(snap.floors, [snap.floors[1], snap.floors[2]]), '1#-3#');
  assert.equal(formatFloorRangeLabel(snap.floors, [snap.floors[1], snap.floors[3]]), '已选2层');

  const sel = createInitialBatchSelection(snap);
  const scan = await scanBatchFloors(f.ctl, snap, sel);
  assert.equal(scan.matchedCount, 1);
  assert.equal(scan.scannedCount, 3);
  assert.equal(scan.rangeLabel, '1#-4#');
});

test('batch recent + skipReviewed is order-independent (Q2=A), preserves manual re-checks, and supports 3-state all toggle', () => {
  const texts = Array.from({ length: 12 }, (_, i) => `第${i}层极其安静。`);
  const f = makeBatchFixture(texts);
  const s = f.ctl.settings();
  // Mark floors 9 and 10 as reviewed.
  for (const idx of [9, 10]) {
    const uid = `u-${idx}`;
    f.ctx.chat[idx].extra[KEY] = { id: uid };
    f.ctx.chatMetadata[KEY] ??= { formatVersion: 2, total: 0, rounds: [] };
    f.ctx.chatMetadata[KEY].rounds.push({
      id: `r-${idx}`, chatKey: '[null,0,"batch-chat"]', messageUid: uid, swipeId: 0,
      versionKey: messageVersionKey(f.ctx.chat[idx], 0), expectedKey: textKey(f.ctx.chat[idx].mes),
      reviewed: true, engineVersion: ENGINE_VERSION,
      reviewedRulesKey: rulesKey(s), reviewedScopeKey: scopeKey(normalizeScope(s)),
      groups: [], logOnly: true, log: [],
    });
  }
  const snap = inspectBatchFloors(f.ctl);
  // Order 1: recent 5 -> skipReviewed
  const sel1 = createInitialBatchSelection(snap);
  applyBatchRecent(snap, sel1, 5);
  toggleBatchSkipReviewed(snap, sel1, true);
  // Order 2: skipReviewed -> recent 5
  const sel2 = createInitialBatchSelection(snap);
  toggleBatchSkipReviewed(snap, sel2, true);
  applyBatchRecent(snap, sel2, 5);

  assert.deepEqual([...sel1.selectedKeys].sort(), [...sel2.selectedKeys].sort());
  assert.equal(sel1.selectedKeys.size, 3, 'recent 5 minus 2 reviewed floors must stay 3 (never backfill)');
  assert.equal(batchAllCheckState(snap, sel1).indeterminate, true);

  // Manually re-checking a reviewed floor survives reconcileBatchSelection!
  toggleBatchFloor(snap, sel1, snap.floors[9].key, true);
  assert.equal(sel1.selectedKeys.has(snap.floors[9].key), true);
  const reconciled = reconcileBatchSelection(snap, {
    ...sel1,
    selectedRefs: rememberSelectionRefs(snap, sel1),
  });
  assert.equal(reconciled.selectedKeys.has(snap.floors[9].key), true);

  // Turning skipReviewed OFF restores floor 10 from baseSelectedKeys.
  toggleBatchSkipReviewed(snap, reconciled, false);
  assert.equal(reconciled.selectedKeys.size, 5);
  assert.equal(reconciled.selectedKeys.has(snap.floors[10].key), true);

  // Checking ALL selects all non-greeting floors; unchecking clears all including manually included 0#.
  toggleBatchAll(snap, reconciled, true);
  assert.equal(reconciled.selectedKeys.size, 11);
  assert.equal(batchAllCheckState(snap, reconciled).checked, true);
  toggleBatchFloor(snap, reconciled, snap.floors[0].key, true);
  assert.equal(reconciled.selectedKeys.size, 12);
  toggleBatchAll(snap, reconciled, false);
  assert.equal(reconciled.selectedKeys.size, 0);
  assert.equal(batchAllCheckState(snap, reconciled).indeterminate, false);
  assert.equal(batchAllCheckState(snap, reconciled).checked, false);

  assert.throws(() => applyBatchRecent(snap, reconciled, '0'), /大于 0/);
  assert.throws(() => applyBatchRecent(snap, reconciled, 'abc'), /大于 0/);
});

test('commitBatch uses one save & verify, aborts with zero writes on last-floor conflict, supports partial applies & empty-floor undo', async () => {
  const f = makeBatchFixture(['开场白。', '甲极其安静。乙极度冷静。', '只有这一句极其多余。']);
  const snapshot = inspectBatchFloors(f.ctl);
  const selection = createInitialBatchSelection(snapshot);
  const scan = await scanBatchFloors(f.ctl, snapshot, selection);
  assert.equal(scan.sections.length, 2);

  // Pre-check conflict on last floor => zero writes.
  f.ctx.chat[2].mes = '外部改写。';
  f.ctx.chat[2].swipes[0] = '外部改写。';
  await assert.rejects(f.ctl.commitBatch(scan), /2#/);
  assert.equal(f.saveCalls(), 0);
  assert.equal(f.ctx.chat[1].mes, '甲极其安静。乙极度冷静。');

  // Restore last floor and apply partial edit on floor 1 first, deleting floor 2 entirely.
  f.ctx.chat[2].mes = '只有这一句极其多余。';
  f.ctx.chat[2].swipes[0] = '只有这一句极其多余。';
  scan.sections[0].groups[1].selected = false;
  scan.sections[1].groups[0].manual = true;
  scan.sections[1].groups[0].draft = '';
  scan.sections[1].groups[0].selected = true;

  const uiMock = { batchSession: { ...createEmptyBatchSession(), scan, snapshot }, panelRound: () => null };
  const res1 = await f.ctl.commitBatch(scan);
  assert.equal(res1.changed, 2);
  assert.equal(f.saveCalls(), 1);
  assert.equal(f.verifyCalls(), 1);
  assert.equal(f.ctx.chat[1].mes, '甲安静。乙极度冷静。');
  assert.equal(f.ctx.chat[2].mes, '');
  finalizeBatchCommit(uiMock, res1);
  assert.ok(uiMock.batchSession.undoBatch);

  // Undo empty floor + partial floor works even after rules change!
  f.ctl.settings().ruleExecution = 'auto';
  await assert.rejects(f.ctl.commitBatch(scan), /规则或检测范围已变化/);
  const undoRes = await f.ctl.commitBatch(scan, { undo: true, undoBatch: uiMock.batchSession.undoBatch });
  assert.equal(undoRes.changed, 2);
  assert.equal(f.ctx.chat[1].mes, '甲极其安静。乙极度冷静。');
  assert.equal(f.ctx.chat[2].mes, '只有这一句极其多余。');
  finalizeBatchCommit(uiMock, undoRes);
  assert.equal(uiMock.batchSession.undoBatch, null);

  // Consecutive partial applies on same scan succeed with updated `before`.
  f.ctl.settings().ruleExecution = 'review';
  scan.sections[0].groups[0].selected = true;
  scan.sections[0].groups[1].selected = false;
  scan.sections[1].groups[0].selected = false;
  const rA = await f.ctl.commitBatch(scan);
  finalizeBatchCommit(uiMock, rA);
  assert.equal(f.ctx.chat[1].mes, '甲安静。乙极度冷静。');
  scan.sections[0].groups[1].selected = true;
  const rB = await f.ctl.commitBatch(scan);
  finalizeBatchCommit(uiMock, rB);
  assert.equal(f.ctx.chat[1].mes, '甲安静。乙冷静。');
});

test('batch undo restores reviewed=true ONLY when prior expectedKey and full fingerprints match before', async () => {
  const f = makeBatchFixture(['开场白。', '现在是极其不同的正文。']);
  f.ctx.chat[1].extra[KEY] = { id: 'u1' };
  const s = f.ctl.settings();
  f.ctx.chatMetadata[KEY] = {
    formatVersion: 2,
    total: 1,
    rounds: [{
      id: 'old-r', chatKey: '[null,0,"batch-chat"]', messageUid: 'u1', swipeId: 0,
      versionKey: messageVersionKey(f.ctx.chat[1], 0),
      expectedKey: textKey('以前审阅过的旧正文。'),
      reviewed: true, engineVersion: ENGINE_VERSION,
      reviewedRulesKey: rulesKey(s), reviewedScopeKey: scopeKey(normalizeScope(s)),
      groups: [], logOnly: true, log: [],
    }],
  };
  const snap = inspectBatchFloors(f.ctl);
  const sel = createInitialBatchSelection(snap);
  const scan = await scanBatchFloors(f.ctl, snap, sel);
  const uiMock = { batchSession: { ...createEmptyBatchSession(), scan, snapshot: snap }, panelRound: () => null };
  const applyRes = await f.ctl.commitBatch(scan);
  finalizeBatchCommit(uiMock, applyRes);
  const undoRes = await f.ctl.commitBatch(scan, { undo: true, undoBatch: uiMock.batchSession.undoBatch });
  finalizeBatchCommit(uiMock, undoRes);
  const stored = f.ctx.chatMetadata[KEY].rounds.find(r => r.messageUid === 'u1');
  assert.equal(stored.reviewed, false);
  assert.equal(stored.reviewedRulesKey, null);
});

test('verifyBatchChatSave classifies all 6 read-back states accurately', async t => {
  const f = makeBatchFixture(['开场白。', '甲极其安静。', '乙极度冷静。']);
  f.ctx.characters = [{ name: '测试', avatar: 'a.png' }];
  f.ctx.getRequestHeaders = () => ({});
  const baseMeta = { formatVersion: 2, total: 0, rounds: [] };
  const expectedMeta = { formatVersion: 2, total: 1, rounds: [{ id: 'x' }] };
  const plan = {
    items: [
      { messageId: 1, messageUid: 'u1', hadPersistedUid: true, swipeId: 0, versionKey: '[0,"g1"]', before: '甲极其安静。', after: '甲安静。', floorLabel: '1#' },
      { messageId: 2, messageUid: 'u2', hadPersistedUid: true, swipeId: 0, versionKey: '[0,"g2"]', before: '乙极度冷静。', after: '乙冷静。', floorLabel: '2#' },
    ],
  };
  let serverReply = null;
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => serverReply }));
  const msg = (id, uid, mes, g) => ({ mes, swipe_id: 0, swipes: [mes], swipe_info: [{ gen_started: g }], extra: { [KEY]: { id: uid } } });

  // 1. All after + expected meta -> OK
  serverReply = [{ chat_metadata: { [KEY]: expectedMeta } }, msg(0, 'u0', '开场白。', 'g0'), msg(1, 'u1', '甲安静。', 'g1'), msg(2, 'u2', '乙冷静。', 'g2')];
  await verifyBatchChatSave(f.ctx, plan, expectedMeta, { serverBaseMeta: baseMeta, serverBaseMetaKnown: true });

  // 2. All before + base meta -> old
  serverReply = [{ chat_metadata: { [KEY]: baseMeta } }, msg(0, 'u0', '开场白。', 'g0'), msg(1, 'u1', '甲极其安静。', 'g1'), msg(2, 'u2', '乙极度冷静。', 'g2')];
  await assert.rejects(verifyBatchChatSave(f.ctx, plan, expectedMeta, { serverBaseMeta: baseMeta, serverBaseMetaKnown: true }), e => e instanceof SaveConflictError && e.status === 'old');

  // 3. Unknown server baseline -> diverged (never guess old!)
  await assert.rejects(verifyBatchChatSave(f.ctx, plan, expectedMeta, { serverBaseMeta: baseMeta, serverBaseMetaKnown: false }), e => e instanceof SaveConflictError && e.status === 'diverged');

  // 4. Mixed new & old -> diverged
  serverReply = [{ chat_metadata: { [KEY]: expectedMeta } }, msg(0, 'u0', '开场白。', 'g0'), msg(1, 'u1', '甲安静。', 'g1'), msg(2, 'u2', '乙极度冷静。', 'g2')];
  await assert.rejects(verifyBatchChatSave(f.ctx, plan, expectedMeta, { serverBaseMeta: baseMeta, serverBaseMetaKnown: true }), e => e instanceof SaveConflictError && e.status === 'diverged');

  // 5. All after but old metadata -> diverged
  serverReply = [{ chat_metadata: { [KEY]: baseMeta } }, msg(0, 'u0', '开场白。', 'g0'), msg(1, 'u1', '甲安静。', 'g1'), msg(2, 'u2', '乙冷静。', 'g2')];
  await assert.rejects(verifyBatchChatSave(f.ctx, plan, expectedMeta, { serverBaseMeta: baseMeta, serverBaseMetaKnown: true }), e => e instanceof SaveConflictError && e.status === 'diverged');

  // 6. Third-party text -> diverged
  serverReply = [{ chat_metadata: { [KEY]: expectedMeta } }, msg(0, 'u0', '开场白。', 'g0'), msg(1, 'u1', '第三方修改', 'g1'), msg(2, 'u2', '乙冷静。', 'g2')];
  await assert.rejects(verifyBatchChatSave(f.ctx, plan, expectedMeta, { serverBaseMeta: baseMeta, serverBaseMetaKnown: true }), e => e instanceof SaveConflictError && e.status === 'diverged');
});

test('applyBatchChanges never blocks its own manual edits and lets user confirm overwriting old single-floor drafts', async () => {
  const f = makeBatchFixture(['开场白。', '甲极其安静。', '乙极度冷静。']);
  const snap = inspectBatchFloors(f.ctl);
  const sel = createInitialBatchSelection(snap);
  toggleBatchAll(snap, sel, true);
  const scan = await scanBatchFloors(f.ctl, snap, sel);

  // Simulate manual inline edit made inside the batch review session itself.
  const g0 = scan.sections[0].groups[0];
  Object.assign(g0, { manual: true, userEdited: true, draft: '甲很安静。', selected: true });

  const makeUi = findPending => ({
    c: f.ctl,
    batchSession: { ...createEmptyBatchSession(), phase: 'review', scan },
    batchSelectionMap: null,
    drafts: new Map(),
    edit: null,
    panelRound: () => null,
    // Matches RevisionUI: hasProtectedFloorEdits includes hasBatchManual from this batch session!
    hasProtectedFloorEdits: () => true,
    findPendingEditsForMessage: findPending,
    saveDrafts() { this.savedDrafts = true; },
    render() {},
    say() {},
  });

  // 1. Batch session's own manual edits apply smoothly without false conflict error.
  const ui1 = makeUi(() => ({ hasDraft: false, hasManual: false, round: null }));
  await applyBatchChanges(ui1);
  assert.equal(f.ctx.chat[1].mes, '甲很安静。');
  assert.equal(f.ctx.chat[2].mes, '乙冷静。');

  // 2. Real single-floor draft on a target floor prompts confirm: cancel aborts cleanly, confirm clears & applies.
  const f2 = makeBatchFixture(['开场白。', '甲极其安静。']);
  const snap2 = inspectBatchFloors(f2.ctl);
  const sel2 = createInitialBatchSelection(snap2);
  toggleBatchAll(snap2, sel2, true);
  const scan2 = await scanBatchFloors(f2.ctl, snap2, sel2);
  const fakeRound = { id: 'single-r1' };
  const drafts = new Map([['single-r1:0', { roundId: 'single-r1', text: '旧草稿' }]]);
  const ui2 = {
    ...makeUi(() => ({ hasDraft: true, hasManual: false, round: fakeRound })),
    c: f2.ctl,
    batchSession: { ...createEmptyBatchSession(), phase: 'review', scan: scan2 },
    drafts,
    edit: { roundId: 'single-r1', groupId: 0 },
  };
  const origConfirm = globalThis.confirm;
  try {
    let confirmCalls = 0;
    globalThis.confirm = () => { confirmCalls++; return false; };
    await applyBatchChanges(ui2);
    assert.equal(confirmCalls, 1);
    assert.equal(f2.ctx.chat[1].mes, '甲极其安静。');
    assert.equal(drafts.size, 1);

    globalThis.confirm = () => { confirmCalls++; return true; };
    await applyBatchChanges(ui2);
    assert.equal(confirmCalls, 2);
    assert.equal(f2.ctx.chat[1].mes, '甲安静。');
    assert.equal(drafts.size, 0);
    assert.equal(ui2.edit, null);
    assert.equal(ui2.savedDrafts, true);
  } finally {
    globalThis.confirm = origConfirm;
  }
});

test('collapsing an active batch section auto-finishes and saves its inline edit', async () => {
  const f = makeBatchFixture(['开场白。', '甲极其安静。']);
  const snap = inspectBatchFloors(f.ctl);
  const sel = createInitialBatchSelection(snap);
  toggleBatchAll(snap, sel, true);
  const scan = await scanBatchFloors(f.ctl, snap, sel);
  const section = scan.sections[0];
  const group = section.groups[0];
  const messages = [];
  let rendered = 0;

  const ui = {
    c: f.ctl,
    batchSession: {
      ...createEmptyBatchSession(),
      phase: 'review',
      scan,
      edit: { reviewId: group.reviewId, sectionId: section.id, text: '甲很安静。', matches: structuredClone(group.matches), expanded: false },
    },
    batchSelectionMap: null,
    dialog: { querySelector: () => null },
    render() { rendered++; },
    say(msg) { messages.push(msg); },
    row: () => '',
  };

  const origCSS = globalThis.CSS;
  globalThis.CSS = { escape: String };
  try {
    const handled = await handleBatchClick(ui, { batchSectionCollapse: section.id }, null, { detail: 1 });
    assert.equal(handled, true);
    assert.equal(ui.batchSession.edit, null);
    assert.equal(group.manual, true);
    assert.equal(group.draft, '甲很安静。');
    assert.equal(group.userEdited, true);
    assert.equal(group.selected, true);
    assert.equal(ui.batchSession.collapsedSections.has(section.id), true);
    assert.equal(rendered, 1);
    assert.deepEqual(messages, ['', '']);
  } finally {
    globalThis.CSS = origCSS;
  }
});
