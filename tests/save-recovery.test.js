import test from 'node:test';
import assert from 'node:assert/strict';
import { RevisionController, KEY, verifyChatSave, verifyBatchChatSave } from '../controller.js';
import { attachAutoDetection } from '../auto-detection.js';
import { recoveryOptions, renderPendingSaveBanner } from '../ui-review-panel.js';
import { storeEditDraft, loadReviewDrafts } from '../ui-drafts.js';

const copy = value => JSON.parse(JSON.stringify(value));
const message = mes => ({ mes, extra: {}, swipes: [mes], swipe_id: 0 });
function fixture(t) {
  const map = new Map(), callbacks = {}, writes = [], events = [];
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: k => map.get(k), setItem: (k,v) => map.set(k,v), removeItem: k => map.delete(k),
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original);
    else delete globalThis.sessionStorage;
  });
  const ctx = {
    chatId: 'A', characterId: 0, chat: [message('她极其安静。空位极具吸引力。'), message('他极其疲惫。')],
    extensionSettings: {}, chatMetadata: {}, getRequestHeaders: () => ({}),
    eventTypes: Object.fromEntries(['GENERATION_STARTED','GENERATION_ENDED','CHARACTER_MESSAGE_RENDERED',
      'MESSAGE_EDITED','MESSAGE_UPDATED','CHAT_CHANGED'].map(key => [key,key])),
    eventSource: { on(type,fn) { callbacks[type] = fn; }, async emit(type,id) { events.push(type); callbacks[type]?.(id); } },
    updateMessageBlock() {}, saveSettingsDebounced() {},
    async saveChat() {
      writes.push(copy(ctx.chat));
      if (!f.skip) f.disk = copy([{ chat_metadata: ctx.chatMetadata }, ...ctx.chat]);
    },
  };
  const build = () => new RevisionController(() => ctx, verifyChatSave, { verifyBatchSave: verifyBatchChatSave });
  const f = { ctx, c: build(), callbacks, events, writes, failures: 0,
    refresh() {
      ctx.chat = copy(f.disk.slice(1)); ctx.chatMetadata = copy(f.disk[0].chat_metadata);
      f.c = build();
    },
  };
  t.mock.method(globalThis, 'fetch', async () => {
    if (f.failures-- > 0) throw new Error('断线');
    return { ok: true, json: async () => copy(f.disk) };
  });
  return f;
}

test('generation defers writes, keeps the inline draft and does not interrupt the previous floor', async t => {
  const f = fixture(t);
  let open = true, timer;
  const ui = { isMainOpen: () => open, async openDetected() { assert.fail('抢占编辑面板'); }, say: assert.fail };
  attachAutoDetection(f.c, ui, { setTimeout(fn) { timer = fn; }, clearTimeout() { timer = null; } });
  f.callbacks.GENERATION_STARTED('normal', {}, false);
  const r = await f.c.detect(0);
  storeEditDraft(new Map(), r, { key: r.id + ':0', groupId: 0, roundId: r.id, text: '手改', matches: r.groups[0].matches });
  f.ctx.chat.push(message('新楼层。'));
  f.callbacks.CHARACTER_MESSAGE_RENDERED(2, 'normal');
  const commit = f.c.commit(r);
  await Promise.resolve();
  assert.equal(f.writes.length, 0);
  assert.equal(timer, null);
  assert.equal(loadReviewDrafts().get(r.id + ':0').text, '手改');
  open = false;
  await ui.onMainClosed();
  f.callbacks.GENERATION_ENDED();
  await commit;
  assert.equal(f.writes.length, 1);
  assert.equal(f.disk[3].mes, '新楼层。');
  assert.equal(f.c.pendingSave, null);
});

test('busy generation end flushes deferred draft after the queue becomes idle', async t => {
  const f = fixture(t);
  f.c.beginGeneration();
  const r = await f.c.detect(0);
  Object.assign(r.groups[0], { manual: true, draft: '手动修改', selected: true });
  await f.c.persistDraft();
  f.c.busy = true;
  f.c.endGeneration();
  assert.equal(f.writes.length, 0);
  f.c.busy = false;
  await Promise.resolve();
  await f.c.writeTail;
  assert.equal(f.disk[0].chat_metadata[KEY].rounds[0].groups[0].draft, '手动修改');
});

test('rendered without a streaming processor does not release a pending write before generation ends', async t => {
  const f = fixture(t);
  f.c.beginGeneration();
  await f.c.detect(0);
  f.c.generationRendered();
  await new Promise(resolve => setTimeout(resolve, 1550));
  assert.equal(f.writes.length, 0);
  f.c.endGeneration();
  await f.c.writeTail;
  assert.equal(f.writes.length, 1);
});

test('deferred edits survive switching chats and refreshing, without changing the other chat', async t => {
  const f = fixture(t);
  await f.ctx.saveChat();
  f.c.beginGeneration();
  const r = await f.c.detect(0);
  Object.assign(r.groups[0], { manual: true, userEdited: true, draft: '手动编辑', selected: true });
  await f.c.persistDraft();
  f.ctx.chatId = 'B';
  f.ctx.chatMetadata = {};
  f.ctx.chat = [message(r.base)];
  f.c.endGeneration();
  f.c.resetBaseline();
  assert.equal(f.c.history().length, 0);
  assert.equal(f.writes.length, 1);
  f.ctx.chatId = 'A';
  f.refresh();
  const restored = f.c.freshRound(f.c.captureTarget(0));
  assert.equal(restored.groups[0].draft, '手动编辑');
  await f.c.commit(restored);
  f.refresh();
  assert.match(f.ctx.chat[0].mes, /^手动编辑/);
  assert.equal(f.c.deferredDrafts.size, 0);
});

test('clean unsaved rollback does not create pendingSave or lock the panel', async t => {
  const f = fixture(t);
  const r = await f.c.detect(0);
  f.skip = true;
  await assert.rejects(f.c.commit(r), /仍保留原文/);
  assert.equal(f.c.pendingSave, null);
  assert.equal(f.ctx.chat[0].mes, f.disk[1].mes);
  assert.equal(f.c.editable(r), true);
  // Retry immediately works once server saves again.
  f.skip = false;
  assert.equal(await f.c.commit(r), 2);
  assert.equal(f.c.pendingSave, null);
});

test('old body after unconfirmed save offers a retry across refresh, then notifies the host and keeps undo', async t => {
  const f = fixture(t);
  const r = await f.c.detect(0);
  f.skip = true;
  f.failures = 2;
  await assert.rejects(f.c.commit(r), /断线/);
  assert.equal(f.c.pendingSave.status, 'unconfirmed');
  const proposed = f.c.pendingSave.text;
  f.refresh();
  await assert.rejects(f.c.confirmPendingSave(), /仍保留原文/);
  assert.equal(f.c.pendingSave.status, 'unsaved');
  assert.equal(f.ctx.chat[0].mes, f.disk[1].mes);
  const preview = await f.c.inspectPending();
  assert.equal(preview.canRetry, true);
  const options = recoveryOptions(f.c.pendingSave, preview);
  assert.match(options, /重新保存/);
  assert.doesNotMatch(options, /<details[^>]* open/);
  assert.match(recoveryOptions(f.c.pendingSave, preview, '', true), /稍后可点「处理保存」/);
  f.events.length = 0;
  f.skip = false;
  assert.equal((await f.c.retryPendingSave(preview)).status, 'saved');
  assert.deepEqual(f.events, ['MESSAGE_EDITED','MESSAGE_UPDATED']);
  assert.equal(f.disk[1].mes, proposed);
  assert.equal(f.c.pendingSave, null);
  await f.c.commit(f.c.current(), { undo: true });
  assert.equal(f.disk[1].mes, r.base);
});

test('an old review flag cannot be confirmed as saved after refresh', async t => {
  const f = fixture(t);
  const r = await f.c.detect(0);
  f.skip = true;
  f.failures = 2;
  await assert.rejects(f.c.finishReview(r), /断线/);
  f.refresh();
  await assert.rejects(f.c.confirmPendingSave(), /审阅/);
  f.skip = false;
  await f.c.retryPendingSave(await f.c.inspectPending());
  assert.equal(f.disk[0].chat_metadata[KEY].rounds[0].reviewed, true);
});

test('a transient read is retried without a second write, later selection does not change the saved snapshot', async t => {
  const f = fixture(t);
  const r = await f.c.detect(0);
  f.failures = 1;
  r.groups[1].selected = false;
  await f.c.commit(r);
  assert.equal(f.writes.length, 2);
  const r2 = await f.c.detect(1);
  f.failures = 2;
  await assert.rejects(f.c.commit(r2), /断线/);
  r2.groups[0].selected = !r2.groups[0].selected;
  assert.equal((await f.c.confirmPendingSave()).status, 'saved');
});

test('unrelated history mismatch keeps the other floor manual draft and unlocks confirmed text', async t => {
  const f = fixture(t);
  const r = await f.c.detect(1);
  Object.assign(r.groups[0], { manual: true, userEdited: true, draft: '他睡了。', selected: true });
  await f.c.persistDraft();
  const target = await f.c.detect(0);
  const save = f.ctx.saveChat;
  f.ctx.saveChat = async () => { await save(); f.disk[0].chat_metadata[KEY].rounds = []; };
  await f.c.commit(target);
  assert.equal(f.c.pendingSave, null);
  assert.equal(f.c.history().find(row => row.id === r.id).groups[0].draft, '他睡了。');
  assert.match(f.c.historyWarning.message, /正文已保存/);
});

test('two independent pending chats survive reload and clearing one keeps the other', async t => {
  const f = fixture(t);
  const r = await f.c.detect(0);
  f.skip = true;
  f.failures = 2;
  await assert.rejects(f.c.commit(r));
  f.ctx.chatId = 'B';
  f.ctx.chatMetadata = {};
  f.ctx.chat = [message('他极其安静。')];
  assert.equal(f.c.pendingSave, null);
  f.skip = false;
  const b = await f.c.detect(0);
  f.skip = true;
  f.failures = 2;
  await assert.rejects(f.c.commit(b));
  f.refresh();
  assert.equal(f.c.pendingByChat.size, 2);
  await f.c.resolvePendingWithServer(await f.c.inspectPending());
  assert.equal(f.c.pendingSave, null);
  f.refresh();
  f.ctx.chatId = 'A';
  assert.equal(f.c.pendingSave.round?.id ?? f.c.pendingSave.identity.id, r.id);
});

test('third party body requires comparison, rechecks before overwrite, and rejects a changed second floor', async t => {
  const f = fixture(t);
  const r = await f.c.detect(0);
  f.skip = true;
  f.failures = 2;
  await assert.rejects(f.c.commit(r));
  f.disk[1].swipes[0] = f.disk[1].mes = '另一篇正文。';
  const preview = await f.c.inspectPending();
  assert.ok(preview.changed && preview.canRetry);
  const options = recoveryOptions(f.c.pendingSave, preview);
  assert.match(options, /<details[^>]* open>[\s\S]*另一篇正文/);
  assert.match(options, /使用修改稿/);
  assert.match(options, /保留酒馆版本/);
  f.disk[1].swipes[0] = f.disk[1].mes = '再次变动。';
  await assert.rejects(f.c.retryPendingSave(preview), /有变化/);
  f.disk[2].swipes[0] = f.disk[2].mes = '新楼层另有变动。';
  const conflict = await f.c.inspectPending();
  assert.equal(conflict.canRetry, false);
  assert.equal(conflict.reload, true);
  await assert.rejects(f.c.resolvePendingWithServer(conflict), /重新载入/);
  assert.ok(f.c.pendingSave);
  assert.equal(f.writes.length, 2);
});

test('adopting a new swipe synchronizes current text, version and swipe information together', async t => {
  const f = fixture(t);
  const r = await f.c.detect(0);
  f.skip = true;
  f.failures = 2;
  await assert.rejects(f.c.commit(r));
  Object.assign(f.disk[1], { swipe_id: 1, swipes: [r.base, '新版'], mes: '新版', swipe_info: [{}, { gen_started: 'new' }] });
  const preview = await f.c.inspectPending();
  assert.equal(preview.canRetry, false);
  await f.c.resolvePendingWithServer(preview);
  assert.equal(f.ctx.chat[0].swipe_id, 1);
  assert.equal(f.ctx.chat[0].mes, f.ctx.chat[0].swipes[1]);
  assert.equal(f.ctx.chat[0].swipe_info[1].gen_started, 'new');
});

test('failed verification offers a recheck and discard escape hatch while keeping draft text safe', () => {
  const html = recoveryOptions({ status: 'unconfirmed', text: '</textarea><img>', before: '原文' }, null, '离线 <error>');
  assert.match(html, /重新核对/);
  assert.match(html, /先关闭/);
  assert.match(html, /discard-pending/);
  assert.doesNotMatch(html, /稍后处理/);
  assert.match(html, /查看原因/);
  assert.match(html, /离线 &lt;error&gt;/);
  assert.doesNotMatch(html, /<img>|retry-pending|resolve-pending-server/);
});

test('failed retryPendingSave rolls back local chat and metadata, and review-status retry preserves token_count', async t => {
  const f = fixture(t);
  f.ctx.chat[0].extra.token_count = 77;
  const r = await f.c.detect(0);
  f.skip = true;
  f.failures = 2;
  await assert.rejects(f.c.commit(r), /断线/);
  await assert.rejects(f.c.confirmPendingSave(), /仍保留原文/);
  assert.equal(f.c.pendingSave.status, 'unsaved');
  const beforeMes = f.ctx.chat[0].mes;
  const beforeMeta = copy(f.ctx.chatMetadata);

  const preview = await f.c.inspectPending();
  await assert.rejects(f.c.retryPendingSave(preview), /仍保留原文/);
  assert.equal(f.c.pendingSave.status, 'unsaved');
  assert.equal(f.ctx.chat[0].mes, beforeMes);
  assert.deepEqual(f.ctx.chat[0].swipes, [beforeMes]);
  assert.deepEqual(copy(f.ctx.chatMetadata), beforeMeta);

  // Resolve and verify review-status retry does not delete token_count.
  await f.c.resolvePendingWithServer(await f.c.inspectPending());
  f.skip = false;
  f.ctx.chat[0].extra.token_count = 88;
  const r2 = await f.c.detect(0);
  f.skip = true;
  f.failures = 2;
  await assert.rejects(f.c.finishReview(r2), /断线/);
  assert.equal(f.ctx.chat[0].extra.token_count, 88);
  f.skip = false;
  await f.c.retryPendingSave(await f.c.inspectPending());
  assert.equal(f.ctx.chat[0].extra.token_count, 88);
  assert.equal(f.disk[0].chat_metadata[KEY].rounds[0].reviewed, true);
});

test('unrendered floor DOM and crashing updateMessageBlock/listeners never abort saves or trap pendingSave', async t => {
  const f = fixture(t);
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  let renderedMes = new Set();
  const fakeChat = { querySelector: sel => renderedMes.has(sel) ? {} : null };
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { getElementById: id => id === 'chat' ? fakeChat : null, querySelector: () => null },
  });
  t.after(() => {
    if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
    else delete globalThis.document;
  });

  // 1) Unrendered floor (e.g. chat_truncation / BaiBai Tools): updateMessageBlock is skipped cleanly.
  let updateCalls = 0;
  f.ctx.updateMessageBlock = () => {
    updateCalls++;
    throw new TypeError("Cannot read properties of undefined (reading 'getAttribute')");
  };
  const r = await f.c.detect(0);
  await f.c.commit(r);
  assert.equal(updateCalls, 0);
  assert.equal(f.c.pendingSave, null);
  assert.equal(f.disk[1].mes, f.ctx.chat[0].mes);

  // Also verify retryPendingSave, confirmPendingSave, and resolvePendingWithServer skip unrendered floors.
  const r2 = await f.c.detect(1);
  f.skip = true;
  f.failures = 2;
  await assert.rejects(f.c.commit(r2), /断线/);
  f.skip = false;
  assert.equal((await f.c.retryPendingSave(await f.c.inspectPending())).status, 'saved');
  assert.equal(updateCalls, 0);

  const r3 = await f.c.detect(1);
  f.failures = 1;
  await f.c.commit(r3);
  assert.equal(f.c.pendingSave, null);
  assert.equal(updateCalls, 0);

  // 2) Rendered floor where updateMessageBlock and MESSAGE_UPDATED listener both throw.
  renderedMes = new Set(['.mes[mesid="0"]']);
  f.ctx.eventSource.emit = async type => {
    if (type === 'MESSAGE_UPDATED') throw new Error('third-party listener crashed');
  };
  f.ctx.chat[0].mes = '她极其紧张。';
  f.ctx.chat[0].swipes[0] = '她极其紧张。';
  await f.ctx.saveChat();
  const r4 = await f.c.detect(0);
  await f.c.commit(r4);
  assert.ok(updateCalls > 0);
  assert.equal(f.c.pendingSave, null);
  assert.equal(f.disk[1].mes, f.ctx.chat[0].mes);

  // Also verify resolvePendingWithServer completes cleanly when updateMessageBlock throws on a rendered floor.
  f.ctx.chat[0].mes = '她极其冷静。';
  f.ctx.chat[0].swipes[0] = '她极其冷静。';
  await f.ctx.saveChat();
  f.skip = true;
  f.failures = 2;
  const r5 = await f.c.detect(0);
  await assert.rejects(f.c.commit(r5), /断线/);
  await f.c.resolvePendingWithServer(await f.c.inspectPending());
  assert.equal(f.c.pendingSave, null);
});

test('silent background confirmPendingSave clears clean unsaved lock and discardPendingSave releases lock', async t => {
  const f = fixture(t);
  const r = await f.c.detect(0);
  f.skip = true;
  f.failures = 2;
  await assert.rejects(f.c.commit(r), /断线/);
  assert.equal(f.c.pendingSave.status, 'unconfirmed');
  const res = await f.c.confirmPendingSave({ clearOnUnsaved: true });
  assert.equal(res.status, 'old');
  assert.equal(f.c.pendingSave, null);
  assert.equal(f.ctx.chat[0].mes, f.disk[1].mes);

  // Manual escape hatch clears diverged pending lock immediately.
  f.skip = true;
  f.failures = 2;
  await assert.rejects(f.c.commit(r), /断线/);
  const banner = renderPendingSaveBanner({ c: f.c });
  assert.match(banner, /inspect-save/);
  assert.match(banner, /discard-pending/);
  f.c.discardPendingSave();
  assert.equal(f.c.pendingSave, null);
});
