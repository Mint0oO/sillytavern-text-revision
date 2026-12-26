import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  PLUGIN_VERSION,
  ERROR_LOG_STORAGE_KEY,
  createErrorLog,
  formatErrorLogReport,
  isUnexpectedRuntimeError,
  markErrorLogged,
  isErrorLogged,
} from '../error-log.js';

function createMemoryStorage() {
  const map = new Map();
  return {
    map,
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
  };
}

test('PLUGIN_VERSION matches manifest.json', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert.equal(PLUGIN_VERSION, manifest.version);
});

test('two-generation session rotation keeps only previous session and prunes on clean refresh', () => {
  const storage = createMemoryStorage();
  let t = 1700000000000;
  const log = createErrorLog({ getStorage: () => storage, getNow: () => (t += 1000) });

  // Session 1: records 2 errors
  log.initSession({ env: 'sillytavern' });
  log.recordError('controller.commit', new Error('s1-err-1'));
  log.recordError('scanner.timeout', new Error('s1-err-2'));
  assert.equal(log.getSnapshot().current.entries.length, 2);
  assert.equal(log.getSnapshot().previous, null);

  // Refresh -> Session 2: Session 1 moves to previous
  log.initSession({ env: 'sillytavern' });
  let snap = log.getSnapshot();
  assert.equal(snap.current.entries.length, 0);
  assert.equal(snap.previous?.entries.length, 2);
  assert.equal(snap.previous.entries[0].message, 's1-err-2');

  // Refresh again with no new errors in Session 2 -> previous is pruned!
  log.initSession({ env: 'sillytavern' });
  snap = log.getSnapshot();
  assert.equal(snap.current.entries.length, 0);
  assert.equal(snap.previous, null);
  assert.equal(snap.totalCount, 0);

  // Session 3 records an error; Session 4 records an error; Session 5 sees only Session 4
  log.recordError('s3', new Error('s3-err'));
  log.initSession({ env: 'starfall' });
  log.recordError('s4', new Error('s4-err'));
  log.initSession({ env: 'starfall' });
  snap = log.getSnapshot();
  assert.equal(snap.previous?.entries.length, 1);
  assert.equal(snap.previous.entries[0].message, 's4-err');
  assert.equal(snap.env, 'starfall');
});

test('ignores expected cancellations, deduplicates error instances, and classifies unexpected errors', () => {
  const storage = createMemoryStorage();
  const log = createErrorLog({ getStorage: () => storage });
  log.initSession({ env: 'sillytavern' });

  const cancelled = new Error('cancelled');
  cancelled.name = 'DetectionCancelledError';
  const deferred = new Error('deferred');
  deferred.name = 'AutoCommitDeferredError';
  assert.equal(log.recordError('auto', cancelled), null);
  assert.equal(log.recordError('auto', deferred), null);
  assert.equal(log.getSnapshot().totalCount, 0);

  const err = new TypeError('boom');
  assert.ok(log.recordError('ui.action', err));
  assert.equal(isErrorLogged(err), true);
  assert.equal(log.recordError('ui.action', err), null);
  assert.equal(log.getSnapshot().totalCount, 1);

  const wrapped = new Error('wrapped');
  markErrorLogged(wrapped);
  assert.equal(log.recordError('ui.action', wrapped), null);
  assert.equal(log.getSnapshot().totalCount, 1);

  assert.equal(isUnexpectedRuntimeError(new TypeError('x')), true);
  assert.equal(isUnexpectedRuntimeError(new ReferenceError('x')), true);
  assert.equal(isUnexpectedRuntimeError(new RangeError('x')), true);
  assert.equal(isUnexpectedRuntimeError(new Error('规则名不能为空。')), false);
  const abortErr = new Error('aborted');
  abortErr.name = 'AbortError';
  assert.equal(isUnexpectedRuntimeError(abortErr), false);
});

test('caps entries at 30, truncates message/stack, and strips sensitive meta keys', () => {
  const storage = createMemoryStorage();
  const log = createErrorLog({ getStorage: () => storage });
  log.initSession({ env: 'sillytavern' });

  for (let i = 0; i < 35; i++) {
    const err = new Error(`err-${i}`);
    err.stack = Array.from({ length: 20 }, (_, n) => `at line${n} (${'x'.repeat(100)})`).join('\n');
    log.recordError('test', err, {
      httpStatus: 500,
      endpoint: '/api/chats/get',
      token: 'secret-token',
      headers: 'csrf',
      content: 'private chat',
      mes: 'private message',
      before: 'private before',
      after: 'private after',
      text: 'private text',
      auth: 'bearer',
    });
  }

  const snap = log.getSnapshot();
  assert.equal(snap.current.entries.length, 30);
  assert.equal(snap.current.entries[0].message, 'err-34');
  assert.equal(snap.current.entries[29].message, 'err-5');
  assert.ok(snap.current.entries[0].stack.length <= 1200);
  assert.deepEqual(snap.current.entries[0].meta, { httpStatus: 500, endpoint: '/api/chats/get' });
});

test('gracefully falls back to memory when storage throws and supports clear()', () => {
  const brokenStorage = {
    getItem() { throw new Error('denied'); },
    setItem() { throw new Error('quota'); },
    removeItem() { throw new Error('denied'); },
  };
  const log = createErrorLog({ getStorage: () => brokenStorage });
  assert.doesNotThrow(() => log.initSession({ env: 'starfall' }));
  assert.doesNotThrow(() => log.recordError('starfall.storage', new Error('write failed')));
  assert.equal(log.getSnapshot().totalCount, 1);
  assert.doesNotThrow(() => log.clear());
  assert.equal(log.getSnapshot().totalCount, 0);

  // Format test with real storage
  const storage = createMemoryStorage();
  const okLog = createErrorLog({ getStorage: () => storage, getNow: () => 1700000000000 });
  okLog.initSession({ env: 'starfall' });
  okLog.recordError('starfall.event', new TypeError('listener boom'), { eventName: 'CHAT_CHANGED' });
  const report = formatErrorLogReport(okLog.getSnapshot(), { now: 1700000005000, userAgent: 'TestUA/1.0' });
  assert.match(report, /=== 词句修订 报错日志 ===/);
  assert.match(report, new RegExp(`版本: ${PLUGIN_VERSION.replace(/\./g, '\\.')}`));
  assert.match(report, /星落酒馆助手 \(starfall\)/);
  assert.match(report, /\[本次运行\] \(1\)/);
  assert.match(report, /\[starfall\.event\] TypeError: listener boom/);
  assert.match(report, /"eventName":"CHAT_CHANGED"/);
  assert.match(report, /UA: TestUA\/1\.0/);

  assert.ok(storage.map.has(ERROR_LOG_STORAGE_KEY));
  okLog.clear();
  assert.equal(storage.map.has(ERROR_LOG_STORAGE_KEY), false);
});
