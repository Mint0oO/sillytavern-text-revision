import { DEFAULT_RULES, DEFAULT_RULE_GROUPS, DEFAULT_EXCLUDE_TAGS, ENGINE_VERSION, applySelected, rebuild, ready, hasUnappliedManualEdits, newId, normalizeScope, scopeKey } from './engine.js';
import { scanPrepared } from './scanner.js';
import { HISTORY_FORMAT_VERSION, compactRound, boundHistory, migrateRounds, upsertRound, mergeBatchHistory, pinnedFloorKeys, stampReviewedMeta, hasReviewedFingerprints, restoreBase, restoreUndoGroups, textKey } from './history-store.js';
import { effectiveRules, legacyPriorityValues, legacyPriorityRules, migrateRulePriorities } from './rule-groups.js';
import { buildCleanupText, cleanupRulesKey, cleanupSummaryForScan } from './cleanup-engine.js';
import { ensureBodyPresets } from './body-presets.js';

export const KEY = 'text_revision';
export const clone = value => structuredClone(value);
export const chatKey = c => JSON.stringify([c.groupId ?? null, c.characterId ?? null, c.chatId ?? c.getCurrentChatId?.()]);
export const hasActiveChat = c => Boolean(c && (c.chatId || c.getCurrentChatId?.()));
export const swipeId = m => m?.swipe_id ?? 0;
export const messageRole = m => !m || m.is_system ? 'system' : (m.is_user ? 'user' : 'assistant');
export const detectSwipeMode = m => Array.isArray(m?.swipes) ? 'swipes' : 'none';
export const isMessageSlot = (m, { includeUser = false } = {}) => Boolean(m && !m.is_system && typeof m.mes === 'string' && (!m.is_user || includeUser));
export const isEligibleMessage = (m, { includeUser = false } = {}) => Boolean(isMessageSlot(m, { includeUser }) && m.mes.trim());
export const isReplySlot = m => isMessageSlot(m, { includeUser: false });
export const isReply = m => isEligibleMessage(m, { includeUser: false });
export const messageVersionKey = (message, sid = swipeId(message)) => {
  const marker = message?.swipe_info?.[sid]?.gen_started ?? message?.swipe_info?.[sid]?.send_date ?? message?.send_date ?? null;
  return JSON.stringify([sid, marker]);
};
export const hasConsistentSwipe = (message, sid = swipeId(message), expectedText = message?.mes) => {
  if (!Array.isArray(message?.swipes)) return true;
  if (message.swipes.length === 0 || !Number.isInteger(sid) || sid < 0) return false;
  const slot = message.swipes[sid];
  return slot === undefined || slot === expectedText;
};
export const hasStrictSwipe = (message, sid = swipeId(message), expectedText = message?.mes) => {
  if (!Array.isArray(message?.swipes)) return true;
  if (!Number.isInteger(sid) || sid < 0 || sid >= message.swipes.length) return false;
  const slot = message.swipes[sid];
  return typeof slot === 'string' && slot === expectedText;
};
const stripRuleNames = rules => Array.isArray(rules)
  ? rules.map(rule => {
    if (!rule || typeof rule !== 'object' || !Object.hasOwn(rule, 'name')) return rule;
    const { name, ...rest } = rule;
    return rest;
  })
  : rules;
export const rulesKey = settings => {
  const input = JSON.stringify([settings.enabled !== false, settings.ruleExecution ?? 'review', settings.ungroupedEnabled !== false, stripRuleNames(settings.rules), settings.ruleGroups]);
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < input.length; i++) hash = BigInt.asUintN(64, (hash ^ BigInt(input.charCodeAt(i))) * 0x100000001b3n);
  return `${input.length}:${hash.toString(16)}`;
};

export function locateMessageTarget(chat, target, { allowEmpty = false, includeUser = false, expectedRole = null } = {}) {
  if (!Array.isArray(chat) || !target) throw new Error('所选楼层已不存在或身份无法确认，请重新选择该楼层。');
  let messageId = -1;
  if (target.messageUid) {
    const matches = [];
    for (let i = 0; i < chat.length; i++) {
      if (chat[i]?.extra?.[KEY]?.id === target.messageUid) matches.push(i);
    }
    if (matches.length !== 1) throw new Error('所选楼层已不存在或身份无法确认，请重新选择该楼层。');
    messageId = matches[0];
  } else {
    messageId = chat.indexOf(target.message);
    if (messageId < 0) throw new Error('所选楼层已不存在或身份无法确认，请重新选择该楼层。');
  }
  const message = chat[messageId];
  const role = expectedRole ?? target.role ?? null;
  if (role && messageRole(message) !== role) {
    throw new Error('所选楼层消息角色已变化，请重新选择该楼层。');
  }
  const allowUser = Boolean(includeUser || role === 'user');
  const ok = allowEmpty ? isMessageSlot(message, { includeUser: allowUser }) : isEligibleMessage(message, { includeUser: allowUser });
  if (!ok) throw new Error('所选楼层已不存在或不可编辑，请重新选择该楼层。');
  return { messageId, message };
}

export class DetectionCancelledError extends Error {
  constructor() { super('检测任务已取消。'); this.name = 'DetectionCancelledError'; }
}
export const isDetectionCancelled = error => error?.name === 'DetectionCancelledError';
export class SaveConflictError extends Error {
  constructor(status, message) { super(message); this.name = 'SaveConflictError'; this.status = status; }
}

const sameJson = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

function snapshotMessageFields(m, sid) {
  const hasSwipes = Array.isArray(m?.swipes);
  const hadExtra = Boolean(m && Object.hasOwn(m, 'extra') && m.extra && typeof m.extra === 'object');
  const hadKeyExtra = Boolean(hadExtra && Object.hasOwn(m.extra, KEY));
  const hadTokenCount = Boolean(hadExtra && Object.hasOwn(m.extra, 'token_count'));
  const swipeExtra = m?.swipe_info?.[sid]?.extra;
  const hadSwipeTokenCount = Boolean(swipeExtra && typeof swipeExtra === 'object' && Object.hasOwn(swipeExtra, 'token_count'));
  return {
    mes: m?.mes,
    hadSwipes: hasSwipes,
    swipeText: hasSwipes ? m.swipes[sid] : undefined,
    hadTokenCount,
    tokenCount: hadTokenCount ? clone(m.extra.token_count) : undefined,
    hadSwipeTokenCount,
    swipeTokenCount: hadSwipeTokenCount ? clone(swipeExtra.token_count) : undefined,
    hadExtra,
    hadKeyExtra,
    oldKeyExtra: hadKeyExtra ? clone(m.extra[KEY]) : undefined,
  };
}

function restoreMessageFields(m, sid, item, afterText, { rollbackUid = false } = {}) {
  let clean = true;
  if (m.mes === afterText) m.mes = item.before;
  else if (m.mes !== item.before) clean = false;

  if (item.hadSwipes && Array.isArray(m.swipes)) {
    if (m.swipes[sid] === afterText) m.swipes[sid] = item.swipeText !== undefined ? item.swipeText : item.before;
    else if (m.swipes[sid] !== (item.swipeText !== undefined ? item.swipeText : item.before)) clean = false;
  }

  if (item.hadTokenCount) {
    if (m.extra && !Object.hasOwn(m.extra, 'token_count')) m.extra.token_count = clone(item.tokenCount);
  }
  if (item.hadSwipeTokenCount) {
    const swipeExtra = m.swipe_info?.[sid]?.extra;
    if (swipeExtra && !Object.hasOwn(swipeExtra, 'token_count')) swipeExtra.token_count = clone(item.swipeTokenCount);
  }

  if (rollbackUid && !item.hadPersistedUid) {
    if (m.extra?.[KEY]?.id === item.messageUid) {
      if (item.hadKeyExtra) m.extra[KEY] = clone(item.oldKeyExtra);
      else delete m.extra[KEY];
      if (!item.hadExtra && m.extra && !Object.keys(m.extra).length) delete m.extra;
    } else if (m.extra?.[KEY]?.id !== item.oldKeyExtra?.id) {
      clean = false;
    }
  }
  return clean;
}

function isEditingInDom(messageId) {
  return typeof document !== 'undefined' && Boolean(document.querySelector?.(`.mes[mesid="${messageId}"] .edit_textarea`));
}

function isFloorRenderedInDom(index) {
  if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return true;
  const chatEl = document.getElementById('chat');
  if (!chatEl || typeof chatEl.querySelector !== 'function') return true;
  return Boolean(chatEl.querySelector(`.mes[mesid="${index}"]`));
}

function safeUpdateMessageBlock(c, index, message) {
  if (typeof c?.updateMessageBlock !== 'function') return;
  if (!isFloorRenderedInDom(index)) return;
  try {
    c.updateMessageBlock(index, message);
  } catch {
    // Host DOM rendering errors (e.g. offscreen/truncated floors or modified themes) must never abort saves or rollbacks.
  }
}

async function safeEmitMessageEvent(c, type, index) {
  if (!type || typeof c?.eventSource?.emit !== 'function') return;
  try {
    await c.eventSource.emit(type, index);
  } catch {
    // Third-party listener errors must not trap saves; assertStable/checkStable validates state immediately after.
  }
}

function buildServerBody(c) {
  const group = c.groupId !== undefined && c.groupId !== null && c.groupId !== false;
  const character = c.characters?.[c.characterId];
  return {
    url: group ? '/api/chats/group/get' : '/api/chats/get',
    body: group ? { id: c.chatId } : { ch_name: character?.name, file_name: c.chatId, avatar_url: character?.avatar },
  };
}

async function fetchServerChat(c, retry = false) {
  const key = chatKey(c);
  try { return await readServerChat(c); }
  catch (error) {
    if (!retry) throw error;
    await new Promise(resolve => setTimeout(resolve, 320));
    if (chatKey(c) !== key) throw error;
    return readServerChat(c);
  }
}

async function readServerChat(c) {
  const { url, body } = buildServerBody(c);
  const response = await fetch(url, {
    method: 'POST', headers: c.getRequestHeaders(), cache: 'no-store', body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error('无法读取已保存的聊天，请检查网络。');
  const saved = await response.json();
  if (!Array.isArray(saved)) throw new Error('服务器返回的聊天格式异常。');
  const metadata = saved.find(item => item?.chat_metadata)?.chat_metadata ?? {};
  const messages = saved.filter(m => typeof m?.mes === 'string');
  return { saved, metadata, messages };
}

function locateServerMessageForItem(messages, item) {
  if (item.messageUid) {
    const byUid = [];
    for (let i = 0; i < messages.length; i++) {
      if (messages[i]?.extra?.[KEY]?.id === item.messageUid) byUid.push({ index: i, message: messages[i] });
    }
    if (byUid.length === 1) return { state: 'found', message: byUid[0].message, index: byUid[0].index };
    if (byUid.length > 1) return { state: 'ambiguous' };
  }
  // If UID was not persisted before this commit, check the original slot strictly without ambiguity.
  if (!item.hadPersistedUid && Number.isInteger(item.messageId) && item.messageId >= 0 && item.messageId < messages.length) {
    const candidate = messages[item.messageId];
    const roleOk = !item.role || messageRole(candidate) === item.role;
    const modeOk = !item.swipeMode || detectSwipeMode(candidate) === item.swipeMode;
    if (candidate && !candidate.extra?.[KEY]?.id && roleOk && modeOk && messageVersionKey(candidate, item.swipeId) === item.versionKey) {
      return { state: 'found_no_uid', message: candidate, index: item.messageId };
    }
  }
  return { state: 'missing' };
}

function rebuildWithPatches(base, groups, blankLinePatches = []) {
  const text = rebuild({ base, groups }, { collapseBlankLines: false });
  if (!Array.isArray(blankLinePatches) || !blankLinePatches.length) return text;
  let out = text;
  for (const patch of [...blankLinePatches].sort((a, b) => b.start - a.start)) {
    if (out.slice(patch.start, patch.start + patch.removed.length) === patch.removed) {
      out = out.slice(0, patch.start) + patch.inserted + out.slice(patch.start + patch.removed.length);
    }
  }
  return out;
}

export class RevisionController {
  constructor(getContext, verifySave, { verifyBatchSave = null } = {}) {
    this.context = getContext;
    this.verifySave = verifySave;
    this.verifyBatchSave = verifyBatchSave;
    this._busy = false;
    this.deferredDrafts = new Set();
    this.onChange = () => {};
    this.selectedId = null;
    this.detectionSequence = 0;
    this.detectionTasks = new WeakMap();
    this.writeTail = Promise.resolve();
    this.pendingByChat = this.loadPendingState();
    this.generation = null;
    this.historyWarning = null;
    this.runtimeRounds = new Map();
    this.recordSaveError = null;
    // Runtime-only server baseline & persisted UID tracker (NEVER stored on round objects).
    this.serverBaseline = { chatKey: null, meta: null, known: false };
    this.persistedUids = new Set();
    this.undoCleanup = null;
    this.getProtectedDraftFloors = () => new Set();
  }
  settings() {
    const c = this.context();
    c.extensionSettings[KEY] ??= {};
    const s = c.extensionSettings[KEY];
    const isFresh = s.rules == null;
    s.rules ??= clone(DEFAULT_RULES);
    s.ruleGroups ??= isFresh ? clone(DEFAULT_RULE_GROUPS) : [];
    s.ungroupedEnabled ??= true;
    s.characterRevisionEnabled ??= true;
    s.characterRules ??= [];
    s.characterRuleGroups ??= [];
    s.characterUngroupedEnabled ??= true;
    s.characterIncludeBodyRules ??= true;
    ensureBodyPresets(s);
    if (!s.priorityLevelVersion) {
      const legacy = legacyPriorityValues(s.rules);
      const affected = legacyPriorityRules(s.rules);
      s.rules = migrateRulePriorities(s.rules);
      s.priorityLevelVersion = 1;
      if (legacy.length > 1) s.priorityMigrationNotice = { values: legacy, rules: affected };
      c.saveSettingsDebounced?.();
    }
    s.theme ??= 'light';
    s.appearance ??= 'minimal';
    s.enabled ??= true;
    s.palette ??= 'soft';
    s.transparency = s.transparency == null ? 5 : Math.max(0, Math.min(100, Number(s.transparency) || 0));
    s.autoScan ??= true;
    s.ruleExecution ??= 'review';
    s.historyDetection ??= true;
    s.collapseBlankLines ??= true;
    if (!s.includeUserMessages || typeof s.includeUserMessages !== 'object') {
      s.includeUserMessages = { single: false, batch: false, cleanup: false };
    } else {
      s.includeUserMessages = {
        single: Boolean(s.includeUserMessages.single),
        batch: Boolean(s.includeUserMessages.batch),
        cleanup: Boolean(s.includeUserMessages.cleanup),
      };
    }
    s.showLauncher ??= false;
    s.launcherTransparency ??= 0;
    s.launcherColor ??= 'theme';
    s.extractTags ??= [];
    s.excludeTags ??= clone(DEFAULT_EXCLUDE_TAGS);
    s.extractEnabled ??= true;
    s.excludeEnabled ??= true;
    s.excludeRules ??= s.excludeTags.map(name => ({ start: `<${name}>`, end: `</${name}>` }));
    if (!s.exclusionDefaultsVersion) {
      const old = ['think', 'thinking', 'reasoning', 'script', 'style'];
      if (s.excludeRules.length === old.length && old.every(name => s.excludeRules.some(p => p.start === `<${name}>` && p.end === `</${name}>`))) {
        s.excludeTags = clone(DEFAULT_EXCLUDE_TAGS);
        s.excludeRules = s.excludeTags.map(name => ({ start: `<${name}>`, end: `</${name}>` }));
      }
      s.exclusionDefaultsVersion = 1;
    }
    return s;
  }
  ensureServerBaseline(c = this.context()) {
    const key = chatKey(c);
    if (this.serverBaseline.chatKey === key) return this.serverBaseline;
    this.serverBaseline = { chatKey: key, meta: clone(c.chatMetadata?.[KEY] ?? null), known: true };
    this.persistedUids = new Set();
    for (const msg of c.chat ?? []) {
      const uid = msg?.extra?.[KEY]?.id;
      if (uid) this.persistedUids.add(`${key}:${uid}`);
    }
    return this.serverBaseline;
  }
  resetBaseline(c = null) {
    this.restoredChat = null;
    this.recordSaveError = null;
    this.serverBaseline = { chatKey: null, meta: null, known: false };
    this.persistedUids = new Set();
    this.undoCleanup = null;
    if (c) this.ensureServerBaseline(c);
  }
  updateServerBaseline(c, meta, confirmedUids = []) {
    const key = chatKey(c);
    this.serverBaseline = { chatKey: key, meta: clone(meta ?? null), known: true };
    if (sameJson(meta, c.chatMetadata?.[KEY])) {
      this.deferredDrafts.delete(key);
      this.cacheDeferredEdits(c, true);
    }
    for (const uid of confirmedUids) if (uid) this.persistedUids.add(`${key}:${uid}`);
  }
  isUidPersisted(c, uid) {
    if (!uid) return false;
    this.ensureServerBaseline(c);
    return this.persistedUids.has(`${chatKey(c)}:${uid}`);
  }
  protectedFloors(rounds = this.context().chatMetadata?.[KEY]?.rounds ?? []) {
    const extra = new Set();
    try {
      for (const uid of this.getProtectedDraftFloors?.() ?? []) if (uid) extra.add(uid);
    } catch { /* ignore UI callback errors */ }
    return pinnedFloorKeys(rounds, extra);
  }
  history() {
    const c = this.context();
    this.restoreDeferredEdits(c);
    const metadata = c.chatMetadata?.[KEY];
    if (!metadata) return [];
    if (metadata.formatVersion !== HISTORY_FORMAT_VERSION) {
      const legacy = metadata.rounds ?? [];
      metadata.legacyBackup ??= clone(legacy);
      metadata.rounds = migrateRounds(legacy);
      metadata.formatVersion = HISTORY_FORMAT_VERSION;
    }
    return (metadata.rounds ?? []).map(record => {
      const runtime = this.runtimeRounds.get(record.id);
      if (record.logOnly) { this.runtimeRounds.delete(record.id); return record; }
      if (runtime && (textKey(runtime.expected) !== record.expectedKey || runtime.reviewed !== record.reviewed || (runtime.log?.length ?? 0) !== (record.log?.length ?? 0))) {
        this.runtimeRounds.delete(record.id);
      }
      if (this.runtimeRounds.has(record.id)) return runtime;
      const matches = (c.chat ?? []).filter(message => message?.extra?.[KEY]?.id === record.messageUid);
      const message = matches.length === 1 ? matches[0] : null;
      if (!message || swipeId(message) !== record.swipeId || messageVersionKey(message, record.swipeId) !== record.versionKey || textKey(message.mes) !== record.expectedKey || !hasConsistentSwipe(message, record.swipeId, message.mes)) return record;
      const base = restoreBase(message.mes, record.groups, record.baseKey, record.blankLinePatches);
      if (base === null) return record;
      const hydrated = { ...record, base, expected: message.mes };
      if (hydrated.undo) {
        const groups = hydrated.undo.groups ?? restoreUndoGroups(hydrated.groups, hydrated.undo.patches);
        if (!groups) return record;
        hydrated.undo = { ...hydrated.undo, groups, text: rebuildWithPatches(base, groups, hydrated.undo.blankLinePatches) };
      }
      this.runtimeRounds.set(record.id, hydrated);
      return hydrated;
    });
  }
  syncRound(round, optionsOrTouched = false) {
    const opts = typeof optionsOrTouched === 'boolean' ? { touched: optionsOrTouched, mode: 'commit', expectedPrevKey: null } : (optionsOrTouched ?? {});
    const { touched = false, mode = 'commit', expectedPrevKey = null } = opts;
    const metadata = this.context().chatMetadata?.[KEY];
    if (!metadata?.rounds) return false;
    const stored = metadata.rounds.find(item => item.id === round.id);
    if (!stored) { this.runtimeRounds.delete(round.id); return false; }
    if (mode === 'draft') {
      if (stored.logOnly || stored.expectedKey !== textKey(round.expected)) {
        this.runtimeRounds.delete(round.id);
        return false;
      }
    } else if (expectedPrevKey !== null) {
      if (stored.logOnly || stored.expectedKey !== expectedPrevKey) {
        this.runtimeRounds.delete(round.id);
        return false;
      }
    }
    if (touched) round.touchedAt = Date.now();
    const pinnedFloors = this.protectedFloors(metadata.rounds);
    metadata.rounds = boundHistory(metadata.rounds.map(item => item.id === round.id ? compactRound(round) : item), { pinnedFloors });
    const updated = metadata.rounds.find(item => item.id === round.id);
    if (!updated || updated.logOnly) this.runtimeRounds.delete(round.id);
    else this.runtimeRounds.set(round.id, round);
    return true;
  }
  get pendingSave() { return this.pendingByChat.get(chatKey(this.context())) ?? null; }
  set pendingSave(value) {
    if (value) this.pendingByChat.set(value.chatKey, value);
    else this.pendingByChat.delete(chatKey(this.context()));
  }
  loadPendingState() {
    const states = new Map();
    try {
      const raw = JSON.parse(sessionStorage.getItem('henge-pending-save-v1') || 'null');
      for (const p of Array.isArray(raw) ? raw : [raw]) {
        if (p?.chatKey && (typeof p.text === 'string' || Array.isArray(p.items))) states.set(p.chatKey, p);
      }
    } catch { /* Storage may be disabled. */ }
    return states;
  }
  savePendingState() {
    try {
      if (!this.pendingByChat.size) { sessionStorage.removeItem('henge-pending-save-v1'); return; }
      const states = Array.from(this.pendingByChat.values(), p => {
        const serializable = {
          kind: p.kind ?? 'single',
          mode: p.mode ?? 'body',
          chatKey: p.chatKey,
          status: p.status, reason: p.reason,
          undo: Boolean(p.undo),
          scanId: p.scanId ?? null,
          operationId: p.operationId ?? null,
          cleanupSummary: p.cleanupSummary ?? null,
          text: p.text,
          before: p.before,
          identity: p.round ? { id: p.round.id, messageUid: p.round.messageUid, messageId: p.round.messageId, role: p.round.role ?? null, swipeMode: p.round.swipeMode ?? null, swipeId: p.round.swipeId, versionKey: p.round.versionKey, reviewed: p.round.reviewed } : p.identity,
          localPreMeta: p.localPreMeta ?? null,
          serverBaseMeta: p.serverBaseMeta ?? null,
          serverBaseMetaKnown: Boolean(p.serverBaseMetaKnown),
          expectedMeta: p.expectedMeta ?? null,
          hadTainted: Boolean(p.hadTainted),
          oldTainted: p.oldTainted,
          items: Array.isArray(p.items) ? p.items.map(it => ({
            messageId: it.messageId,
            messageUid: it.messageUid,
            hadPersistedUid: Boolean(it.hadPersistedUid),
            role: it.role ?? null,
            swipeMode: it.swipeMode ?? null,
            swipeId: it.swipeId,
            versionKey: it.versionKey,
            before: it.before,
            after: it.after,
            floorLabel: it.floorLabel,
            hadSwipes: Boolean(it.hadSwipes),
            swipeText: it.swipeText,
            hadTokenCount: Boolean(it.hadTokenCount),
            tokenCount: it.tokenCount,
            hadSwipeTokenCount: Boolean(it.hadSwipeTokenCount),
            swipeTokenCount: it.swipeTokenCount,
            hadExtra: Boolean(it.hadExtra),
            hadKeyExtra: Boolean(it.hadKeyExtra),
            oldKeyExtra: it.oldKeyExtra,
          })) : undefined,
        };
        return serializable;
      });
      sessionStorage.setItem('henge-pending-save-v1', JSON.stringify(states.length === 1 ? states[0] : states));
      for (const p of this.pendingByChat.values()) p.storageFailed = false;
    } catch {
      for (const p of this.pendingByChat.values()) p.storageFailed = true;
      this.onChange({ type: 'pending-storage-failed' });
    }
  }
  includeUserFor(mode = 'single') {
    return Boolean(this.settings()?.includeUserMessages?.[mode]);
  }
  current() { return this.history().find(r => r.id === this.selectedId) ?? this.history().at(-1); }
  hasUndoableRound(message, { includeUser = false } = {}) {
    if (!isMessageSlot(message, { includeUser })) return false;
    const uid = message.extra?.[KEY]?.id;
    if (!uid) return false;
    const sid = swipeId(message), vKey = messageVersionKey(message, sid);
    if (!hasConsistentSwipe(message, sid, message.mes)) return false;
    const rounds = this.history();
    const round = rounds.findLast(r => !r.logOnly && r.messageUid === uid && r.versionKey === vKey && r.expected === message.mes && Boolean(r.undo));
    return Boolean(round);
  }
  isInspectableReply(message) {
    return Boolean(isReply(message) || this.hasUndoableRound(message, { includeUser: false }));
  }
  isInspectableMessage(message, { mode = 'single', includeUser = this.includeUserFor(mode) } = {}) {
    return Boolean(isEligibleMessage(message, { includeUser }) || this.hasUndoableRound(message, { includeUser: true }));
  }
  latestReply({ allowUndoable = false } = {}) {
    return (this.context().chat ?? []).findLastIndex(m => allowUndoable ? this.isInspectableReply(m) : isReply(m));
  }
  latestEligibleMessage(mode = 'single', { allowUndoable = false } = {}) {
    const includeUser = this.includeUserFor(mode);
    return (this.context().chat ?? []).findLastIndex(m => allowUndoable ? this.isInspectableMessage(m, { mode, includeUser }) : isEligibleMessage(m, { includeUser }));
  }
  captureTarget(messageId, { allowUndoable = false, includeUser = false } = {}) {
    const c = this.context(), message = c.chat[messageId];
    const ok = allowUndoable
      ? (includeUser ? this.isInspectableMessage(message, { includeUser: true }) : this.isInspectableReply(message))
      : isEligibleMessage(message, { includeUser });
    if (!ok) throw new Error(includeUser ? '所选楼层不是可检测的消息。' : '所选楼层不是可检测的 AI 回复。');
    return { chatKey: chatKey(c), message, messageUid: message.extra?.[KEY]?.id ?? null, role: messageRole(message) };
  }
  resolveTarget(target, { allowEmpty = false, includeUser } = {}) {
    const c = this.context();
    if (!target || target.chatKey !== chatKey(c)) throw new Error('聊天已切换，所选楼层已失效。');
    const allowUser = includeUser !== undefined ? Boolean(includeUser) : (target.role === 'user' || this.includeUserFor('single'));
    const { messageId, message } = locateMessageTarget(c.chat, target, { allowEmpty, includeUser: allowUser, expectedRole: target.role ?? null });
    target.message = message;
    target.messageUid ??= message.extra?.[KEY]?.id ?? null;
    target.role ??= messageRole(message);
    return messageId;
  }
  locateRound(round, { allowEmpty = false } = {}) {
    const c = this.context();
    if (!round || round.chatKey !== chatKey(c) || !round.messageUid) return -1;
    const allow = allowEmpty || (round.expected === '' && Boolean(round.undo));
    const matches = (c.chat ?? []).map((message, id) => message?.extra?.[KEY]?.id === round.messageUid ? id : -1).filter(id => id >= 0);
    if (matches.length !== 1) return -1;
    const msg = c.chat[matches[0]];
    if (round.role && messageRole(msg) !== round.role) return -1;
    const allowUser = round.role === 'user' || Boolean(round.undo) || this.includeUserFor('single');
    if (!(allow ? isMessageSlot(msg, { includeUser: allowUser }) : isEligibleMessage(msg, { includeUser: allowUser }))) return -1;
    round.messageId = matches[0];
    return matches[0];
  }
  sameTarget(left, right) {
    if (!left || !right || left.chatKey !== right.chatKey) return false;
    if (left.messageUid && right.messageUid) return left.messageUid === right.messageUid;
    return left.message === right.message;
  }
  freshRound(target) {
    this.restoreDeferredEdits(this.context());
    let messageId;
    try { messageId = this.resolveTarget(target, { allowEmpty: true }); } catch { return null; }
    const message = this.context().chat[messageId], uid = message.extra?.[KEY]?.id;
    if (!uid) return null;
    const sid = swipeId(message), vKey = messageVersionKey(message, sid);
    if (!hasConsistentSwipe(message, sid, message.mes)) return null;
    const round = this.history().findLast(item => !item.logOnly && item.messageUid === uid && item.swipeId === sid && item.versionKey === vKey && item.expected === message.mes);
    return round && (this.editable(round) || (round.undo && round.expected === '')) ? round : null;
  }
  assertIdle() {
    if (this.busy) throw new Error('正在保存，请稍候。');
    if (this.pendingSave) throw new Error('本聊天的修改尚未确认，请打开「处理保存」选择保留的版本。');
  }
  target(round, expected = round?.expected, { allowEmpty = false } = {}) {
    const c = this.context();
    if (!round || chatKey(c) !== round.chatKey) throw new Error('聊天已切换，请重新检测当前回复。');
    const allow = allowEmpty || (expected === '' && Boolean(round.undo));
    const messageId = this.locateRound(round, { allowEmpty: allow }), m = c.chat[messageId];
    if (messageId < 0) throw new Error('所选楼层已不存在或身份无法确认，请重新选择该楼层。');
    const sid = swipeId(m);
    if (sid !== round.swipeId || messageVersionKey(m, sid) !== round.versionKey || m.mes !== expected || !hasConsistentSwipe(m, sid, expected)) {
      throw new Error('正文或回复版本已变化，请重新检测，避免覆盖你的修改。');
    }
    return m;
  }
  editable(round) {
    try {
      const allowEmpty = round?.expected === '' && Boolean(round?.undo);
      this.target(round, round?.expected, { allowEmpty });
      return !round.logOnly &&
        this.history().some(r => r.id === round.id) &&
        this.settings().enabled !== false &&
        round.engineVersion === ENGINE_VERSION &&
        round.rulesKey === rulesKey(this.settings()) &&
        round.scope !== undefined &&
        scopeKey(round.scope) === scopeKey(this.settings()) &&
        !this.history().some(r => r.id !== round.id && r.number > round.number && r.messageUid === round.messageUid && r.versionKey === round.versionKey);
    } catch { return false; }
  }
  canUndoRound(round) {
    if (!round?.undo || round.logOnly) return false;
    try {
      this.target(round, round.expected, { allowEmpty: true });
      return this.settings().enabled !== false && this.history().some(r => r.id === round.id);
    } catch { return false; }
  }
  async detect(messageId = this.latestReply(), { auto = false, persist = true, includeUser = !auto && this.includeUserFor('single'), signal, onReady = () => {} } = {}) {
    this.assertIdle();
    if (this.settings().enabled === false) throw new Error('插件已停用，请先在设置中启用。');
    const c = this.context();
    this.ensureServerBaseline(c);
    const m = c.chat[messageId];
    if (!c.chatId && !c.getCurrentChatId?.()) throw new Error('请先打开并保存一个聊天。');
    const allowUser = !auto && Boolean(includeUser);
    if (!isEligibleMessage(m, { includeUser: allowUser })) throw new Error(allowUser ? '当前没有可检测的消息。' : '当前没有可检测的 AI 回复。');
    const role = messageRole(m);
    const sMode = detectSwipeMode(m);
    const sid = swipeId(m), vKey = messageVersionKey(m, sid);
    if (!hasConsistentSwipe(m, sid, m.mes)) throw new Error('正文与回复版本数据不一致，请先刷新或核对当前消息。');
    const sequence = this.detectionSequence, task = {};
    this.detectionTasks.set(m, task);
    const checkCancelled = () => {
      if (signal?.aborted || sequence !== this.detectionSequence || this.detectionTasks.get(m) !== task) throw new DetectionCancelledError();
    };
    checkCancelled();
    const settings = this.settings(), rules = clone(effectiveRules(settings.rules, settings.ruleGroups, settings.ungroupedEnabled !== false)), scope = normalizeScope(settings);
    const sKey = scopeKey(scope), rKey = rulesKey(settings);
    const snapshot = { key: chatKey(c), target: this.captureTarget(messageId, { includeUser: allowUser }), role, swipeMode: sMode, text: m.mes, swipe: sid, versionKey: vKey, rules: rKey, scopeKey: sKey, includeUser: allowUser };
    const existingUid = m.extra?.[KEY]?.id ?? null;
    const history = this.history();
    const previous = existingUid ? history.findLast(r => r.messageUid === existingUid && r.versionKey === vKey) : null;
    if (auto && previous) {
      if (!previous.logOnly && hasUnappliedManualEdits(previous.groups)) return null;
      if (!previous.logOnly && previous.engineVersion === ENGINE_VERSION && previous.rulesKey === rKey && previous.scope && scopeKey(previous.scope) === sKey && previous.expected === m.mes) {
        if (this.selectedId !== previous.id) { this.selectedId = previous.id; this.onChange(); }
        return null;
      }
      if (previous.logOnly && hasReviewedFingerprints(previous) && previous.engineVersion === ENGINE_VERSION && previous.reviewedRulesKey === rKey && previous.reviewedScopeKey === sKey && previous.expectedKey === textKey(m.mes)) {
        return null;
      }
    }
    // Check 10-floor pinned capacity before scanning or mutating any message UID/metadata.
    const existingRounds = c.chatMetadata?.[KEY]?.rounds ?? [];
    const pinnedBefore = this.protectedFloors(existingRounds);
    if (pinnedBefore.size >= 10 && (!existingUid || !pinnedBefore.has(existingUid))) {
      throw new Error('已有 10 个楼层保留未应用的手工修改或草稿，请先应用或在「记录」页放弃其中至少一层后再检测新楼层。');
    }
    const executionDefault = role === 'user' ? 'review' : settings.ruleExecution;
    const scanGroups = role === 'user' ? (settings.ruleGroups ?? []).map(g => ({ ...g, execution: 'review' })) : settings.ruleGroups;
    const scanRules = role === 'user' ? rules.map(r => ({ ...r, execution: 'review' })) : rules;
    const round = await scanPrepared(snapshot.text, scanRules, { scope, context: c, executionDefault, groups: scanGroups });
    checkCancelled();
    const now = this.context();
    let currentMessageId = -1;
    try { currentMessageId = this.resolveTarget(snapshot.target, { includeUser: allowUser }); } catch { /* Report stale error below. */ }
    const currentMessage = now.chat[currentMessageId];
    if (chatKey(now) !== snapshot.key || !currentMessage || messageRole(currentMessage) !== snapshot.role || detectSwipeMode(currentMessage) !== snapshot.swipeMode || currentMessage.mes !== snapshot.text || swipeId(currentMessage) !== snapshot.swipe || messageVersionKey(currentMessage, snapshot.swipe) !== snapshot.versionKey || !hasConsistentSwipe(currentMessage, snapshot.swipe, snapshot.text) || scopeKey(this.settings()) !== snapshot.scopeKey || rulesKey(this.settings()) !== snapshot.rules) {
      throw new Error('检测期间正文或设置已变化，请重新检测。');
    }
    if (this.busy || this.pendingSave) throw new DetectionCancelledError();
    const currentUid = currentMessage.extra?.[KEY]?.id ?? null;
    const pinnedNow = this.protectedFloors(now.chatMetadata?.[KEY]?.rounds ?? []);
    if (pinnedNow.size >= 10 && (!currentUid || !pinnedNow.has(currentUid))) {
      throw new Error('已有 10 个楼层保留未应用的手工修改或草稿，请先应用或在「记录」页放弃其中至少一层后再检测新楼层。');
    }
    currentMessage.extra ??= {};
    currentMessage.extra[KEY] ??= { id: newId() };
    const prior = this.history(), uid = currentMessage.extra[KEY].id;
    const priorVersion = prior.findLast(item => item.messageUid === uid && item.versionKey === vKey);
    round.log = clone(priorVersion?.log ?? []);
    Object.assign(round, { rulesKey: snapshot.rules, chatKey: chatKey(now), messageId: currentMessageId, messageUid: uid, role: snapshot.role, swipeMode: snapshot.swipeMode, swipeId: sid, versionKey: vKey, version: priorVersion?.version ?? 1 + Math.max(0, ...prior.filter(item => item.messageUid === uid).map(item => item.version ?? 1)), number: (now.chatMetadata[KEY]?.total ?? 0) + 1 });
    const stored = upsertRound(now.chatMetadata[KEY]?.rounds ?? [], round, { pinnedFloors: pinnedNow });
    now.chatMetadata[KEY] = { ...now.chatMetadata[KEY], formatVersion: HISTORY_FORMAT_VERSION, total: round.number, rounds: stored };
    this.runtimeRounds.set(round.id, round);
    const retained = new Set(stored.filter(item => !item.logOnly).map(item => item.id));
    for (const id of this.runtimeRounds.keys()) if (!retained.has(id)) this.runtimeRounds.delete(id);
    this.selectedId = round.id;
    onReady(round);
    this.onChange({ type: 'detection', round });
    if (persist) await this.persistDraft();
    return round;
  }
  saveSettings() { this.context().saveSettingsDebounced(); }
  get busy() { return this._busy; }
  set busy(value) {
    this._busy = value;
    if (!value && this.deferredDrafts.size) Promise.resolve().then(() => this.flushDeferredDraft());
  }
  flushDeferredDraft() {
    const key = chatKey(this.context());
    if (this.generation || this.busy || this.pendingSave || !this.deferredDrafts.delete(key)) return;
    this.persistDraft().catch(() => {}); // persistDraft exposes the retry control.
  }
  // An in-progress generation may outlive the open chat. Store only hand edits.
  cacheDeferredEdits(c, clear = false) {
    const key = 'henge-deferred-edits:' + chatKey(c);
    try {
      if (typeof sessionStorage === 'undefined') return;
      const rounds = clear ? [] : (c.chatMetadata?.[KEY]?.rounds ?? []).filter(r => hasUnappliedManualEdits(r.groups));
      if (rounds.length) sessionStorage.setItem(key, JSON.stringify(rounds));
      else sessionStorage.removeItem(key);
    } catch {
      this.onChange({ type: 'draft-storage-failed' });
    }
  }
  restoreDeferredEdits(c) {
    if (!hasActiveChat(c) || !c.chatMetadata || !c.chat?.length || this.busy) return;
    const key = chatKey(c);
    if (this.restoredChat?.key === key && this.restoredChat.metadata === c.chatMetadata) return;
    if (this.pendingSave) return;
    this.restoredChat = { key, metadata: c.chatMetadata };
    let edits;
    try { edits = JSON.parse(sessionStorage.getItem('henge-deferred-edits:' + key) || '[]'); }
    catch { return; }
    if (!Array.isArray(edits) || !edits.length) return;
    this.ensureServerBaseline(c);
    for (const r of edits) {
      if (r?.chatKey !== key || !r.messageUid || !Array.isArray(r.groups)) continue;
      const target = this._resolvePendingTarget(c, r);
      const msg = target?.message;
      if (!msg || messageRole(msg) !== r.role || messageVersionKey(msg) !== r.versionKey ||
          !hasConsistentSwipe(msg) || textKey(msg.mes) !== r.expectedKey) continue;
      const meta = c.chatMetadata[KEY] ??= { formatVersion: HISTORY_FORMAT_VERSION, rounds: [] };
      const other = meta.rounds?.find(x => x.messageUid === r.messageUid && x.versionKey === r.versionKey);
      if (other && (other.id !== r.id || other.expectedKey !== r.expectedKey || hasUnappliedManualEdits(other.groups))) continue;
      msg.extra ??= {};
      msg.extra[KEY] ??= { id: r.messageUid };
      this.runtimeRounds.delete(r.id);
      meta.rounds = upsertRound(meta.rounds ?? [], r);
      meta.total = Math.max(meta.total ?? 0, r.number ?? 0);
      this.deferredDrafts.add(key);
    }
  }
  beginGeneration() {
    const previous = this.generation;
    if (previous) { clearTimeout(previous.timer); previous.finish(); }
    let finish;
    const done = new Promise(resolve => { finish = resolve; });
    const key = chatKey(this.context());
    this.generation = { key, done, finish };
  }
  generationRendered() {
    const current = this.generation;
    if (!current) return;
    // Some hosts only report rendering. A render alone is not a write barrier.
    clearTimeout(current.timer);
    current.timer = setTimeout(() => {
      const processor = this.context().streamingProcessor;
      if (current !== this.generation) return;
      const types = this.context().eventTypes ?? this.context().event_types;
      if (processor?.isFinished || processor?.isStopped || (!processor && !types?.GENERATION_ENDED)) this.endGeneration();
      else if (processor) this.generationRendered();
    }, 1500);
    current.timer.unref?.();
  }
  endGeneration() {
    const previous = this.generation;
    if (!previous) return;
    this.generation = null;
    clearTimeout(previous.timer);
    previous.finish();
    if (previous.key === chatKey(this.context())) this.flushDeferredDraft();
  }
  async waitForGeneration(key) {
    while (this.generation?.key === key) {
      const current = this.generation;
      this.onChange({ type: 'waiting-generation' });
      let timer;
      try {
        await Promise.race([current.done, new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('仍在等待回复生成，修改已保留，稍后可再次应用。')), 30000);
        })]);
      } finally { clearTimeout(timer); }
      if (key !== chatKey(this.context())) throw new DetectionCancelledError();
    }
  }
  enqueueWrite(operation, key = chatKey(this.context())) {
    const next = this.writeTail.then(async () => {
      if (this.generation?.key === key) await this.waitForGeneration(key);
      if (chatKey(this.context()) !== key) throw new DetectionCancelledError();
      if (this.pendingSave) throw new Error('本聊天的修改尚未确认，请打开「处理保存」选择保留的版本。');
      return operation();
    });
    this.writeTail = next.catch(() => {});
    return next;
  }
  _enqueueRecovery(operation) {
    const next = this.writeTail.then(operation);
    this.writeTail = next.catch(() => {});
    return next;
  }
  async persistDraft() {
    if (this.generation?.key === chatKey(this.context()) && !this.pendingSave) {
      this.deferredDrafts.add(chatKey(this.context()));
      for (const round of [...this.runtimeRounds.values()]) this.syncRound(round, { mode: 'draft' });
      this.cacheDeferredEdits(this.context());
      return;
    }
    if (this.pendingSave) throw new Error('上一笔保存尚未确认，暂不保存记录以免覆盖服务器正文。');
    try {
      const key = chatKey(this.context());
      await this.enqueueWrite(async () => {
        for (const round of [...this.runtimeRounds.values()]) this.syncRound(round, { mode: 'draft' });
        const c = this.context();
        await c.saveChat();
        if (chatKey(this.context()) !== key) throw new DetectionCancelledError();
        if (this.generation?.key !== key && !this.deferredDrafts.has(key)) {
          this.cacheDeferredEdits(c, true);
        }
        this.serverBaseline.known = false;
      }, key);
      this.recordSaveError = null;
    } catch (error) {
      if (isDetectionCancelled(error)) throw error;
      this.recordSaveError = error.message;
      this.onChange({ type: 'record-save-failed' });
      throw new Error(`检测记录尚未可靠保存：${error.message}`);
    }
  }
  async discardRoundEdits(roundId) {
    this.assertIdle();
    const c = this.context();
    const metadata = c.chatMetadata?.[KEY];
    const stored = metadata?.rounds?.find(item => item.id === roundId);
    if (!stored) return false;
    const clear = groups => {
      for (const g of groups ?? []) {
        if (!g || g.applied != null && !((g.manual && g.draft != null) || g.userEdited)) continue;
        if (g.manual) { g.manual = false; g.draft = null; }
        g.userEdited = false;
        g.selected = false;
      }
    };
    clear(stored.groups);
    const runtime = this.runtimeRounds.get(roundId);
    if (runtime) clear(runtime.groups);
    this.runtimeRounds.delete(roundId);
    const pinnedFloors = this.protectedFloors(metadata.rounds);
    metadata.rounds = boundHistory(metadata.rounds, { pinnedFloors });
    await this.persistDraft();
    this.onChange();
    return true;
  }
  adoptHistory(c, incoming, prior = c.chatMetadata[KEY]) {
    const protectedRounds = (prior?.rounds ?? []).filter(r => hasUnappliedManualEdits(r.groups));
    const next = clone(incoming ?? null);
    if (protectedRounds.length) {
      const ids = new Set(protectedRounds.map(r => r.id));
      const history = next ?? { formatVersion: HISTORY_FORMAT_VERSION };
      history.rounds = boundHistory([...(history.rounds ?? []).filter(r => !ids.has(r.id)), ...protectedRounds]);
      history.total = Math.max(history.total ?? 0, prior.total ?? 0);
      c.chatMetadata[KEY] = history;
    } else if (next) c.chatMetadata[KEY] = next;
    else delete c.chatMetadata[KEY];
    this.runtimeRounds.clear();
  }
  noteHistoryMismatch(c, expected, server) {
    // Keep the local undo record when only our save is missing. Other server history wins.
    const actual = server.metadata?.[KEY];
    if (actual && !sameJson(actual, server.previousMeta) && !sameJson(actual, expected)) {
      this.adoptHistory(c, actual, expected);
    } else if (expected) c.chatMetadata[KEY] = clone(expected);
    this.historyWarning = { key: chatKey(c), message: '正文已保存，修订记录未完全同步，部分撤销可能不可用。' };
  }
  async confirmPendingSave({ clearOnUnsaved = false } = {}) {
    if (this.busy) throw new Error('正在处理保存确认，请稍候。');
    const pending = this.pendingSave;
    if (!pending || pending.chatKey !== chatKey(this.context())) throw new Error('当前聊天没有待确认的保存。');
    this.busy = true;
    this.onChange({ type: 'busy' });
    try {
      return await this._enqueueRecovery(() => this._confirmPendingSaveCore(pending, { clearOnUnsaved }));
    } finally {
      this.busy = false;
      this.onChange();
    }
  }
  async _confirmPendingSaveCore(pending = this.pendingSave, { clearOnUnsaved = false } = {}) {
    if (!pending || pending.chatKey !== chatKey(this.context())) throw new Error('当前聊天没有待确认的保存。');
    const startKey = pending.chatKey;
    const isMulti = (pending.kind === 'batch' || pending.kind === 'cleanup') && Array.isArray(pending.items);
    const kind = pending.kind === 'cleanup' ? 'cleanup' : isMulti ? 'batch' : 'single';
    const validateAllPhase1 = (liveC, items, modeLabel) => {
      const resolved = [];
      const seenMessages = new Set();
      for (const item of items) {
        const found = this._resolvePendingTarget(liveC, item);
        if (!found) {
          pending.status = 'diverged';
          this.savePendingState();
          throw new Error(`${item.floorLabel ?? ''} 身份缺失或重复，无法安全${modeLabel}；请核对后选择以服务器为准。`);
        }
        const { index: liveIndex, message: msg } = found;
        if (seenMessages.has(msg)) {
          pending.status = 'diverged';
          this.savePendingState();
          throw new Error('多个待确认项指向同一条消息，已保留冲突状态；请核对后选择以服务器为准。');
        }
        seenMessages.add(msg);
        const sid = swipeId(msg);
        if (sid !== item.swipeId || messageVersionKey(msg, sid) !== item.versionKey) {
          pending.status = 'diverged';
          this.savePendingState();
          throw new Error(`${item.floorLabel ?? ''} 当前回复版本已变化，插件不会覆盖另一版本；请核对后选择处理方式。`);
        }
        if (item.role && messageRole(msg) !== item.role) {
          pending.status = 'diverged';
          this.savePendingState();
          throw new Error(`${item.floorLabel ?? ''} 消息角色已变化，已保留冲突状态。`);
        }
        if (item.swipeMode && detectSwipeMode(msg) !== item.swipeMode) {
          pending.status = 'diverged';
          this.savePendingState();
          throw new Error(`${item.floorLabel ?? ''} 回复版本结构已变化，已保留冲突状态。`);
        }
        if (msg.mes !== item.after && msg.mes !== item.before) {
          pending.status = 'diverged';
          this.savePendingState();
          throw new Error(modeLabel === '回滚' ? '服务器仍是旧稿，但本地正文已被外部修改；插件不会覆盖本地正文。' : '检测到本地正文已被其他操作修改，已保留冲突状态；请核对后选择处理方式。');
        }
        if (Array.isArray(msg.swipes)) {
          if (msg.swipes.length === 0 || !Number.isInteger(sid) || sid < 0) {
            pending.status = 'diverged';
            this.savePendingState();
            throw new Error(`${item.floorLabel ?? ''} 回复版本槽位异常，已保留冲突状态。`);
          }
          const slot = msg.swipes[sid];
          if (slot !== undefined && slot !== item.after && slot !== item.before && slot !== item.swipeText) {
            pending.status = 'diverged';
            this.savePendingState();
            throw new Error(modeLabel === '回滚' ? '服务器仍是旧稿，但本地回复版本已被外部修改；插件不会覆盖。' : '检测到本地回复版本已被其他操作修改，已保留冲突状态；请核对后选择处理方式。');
          }
          // Both mes and active swipe slot must agree (never mix before & after).
          if (slot !== undefined && slot !== msg.mes && !(msg.mes === item.before && slot === item.swipeText)) {
            pending.status = 'diverged';
            this.savePendingState();
            throw new Error(`${item.floorLabel ?? ''} 正文与回复版本状态不一致，已保留冲突状态。`);
          }
        }
        resolved.push({ item, msg, liveIndex });
      }
      return resolved;
    };
    try {
      const c = this.context();
      let serverData = null;
      if (isMulti) {
        if (!this.verifyBatchSave) throw new Error('当前环境不支持批量保存确认。');
        serverData = await this.verifyBatchSave(c, pending, pending.expectedMeta, { localPreMeta: pending.localPreMeta, serverBaseMeta: pending.serverBaseMeta, serverBaseMetaKnown: pending.serverBaseMetaKnown });
      } else {
        pending.round ??= { chatKey: pending.chatKey, ...pending.identity };
        const mode = pending.mode ?? 'body';
        const res = await this.verifySave(c, pending.round, pending.text, pending.before, false, {
          mode,
          serverBaseMeta: pending.serverBaseMeta,
          serverBaseMetaKnown: pending.serverBaseMetaKnown,
          expectedMeta: pending.expectedMeta,
          hadPersistedUid: pending.items?.[0]?.hadPersistedUid, localPreMeta: pending.localPreMeta,
        });
        serverData = res ?? null;
      }
      if (chatKey(this.context()) !== startKey || this.pendingSave !== pending) throw new DetectionCancelledError();

      const liveC = this.context();
      const items = pending.items ?? [];
      // Phase 1: Validate every target strictly before mutating any state.
      const resolved = validateAllPhase1(liveC, items, '对齐');
      if (!items.length && pending.mode === 'review-status') {
        try { this.target(pending.round, pending.text, { allowEmpty: true }); }
        catch (error) { throw new SaveConflictError('diverged', error.message); }
      }

      // Phase 2: Align local state with confirmed server state before releasing lock.
      if (serverData?.metadata) {
        if (!serverData.historyMismatch) {
          if (serverData.metadata[KEY] == null) delete liveC.chatMetadata[KEY];
          else liveC.chatMetadata[KEY] = clone(serverData.metadata[KEY]);
        } else this.noteHistoryMismatch(liveC, pending.expectedMeta, serverData);
      } else if (pending.expectedMeta) {
        liveC.chatMetadata[KEY] = clone(pending.expectedMeta);
      }
      for (const { item, msg, liveIndex } of resolved) {
        msg.mes = item.after;
        if (Array.isArray(msg.swipes)) msg.swipes[item.swipeId] = item.after;
        if (item.messageUid) { msg.extra ??= {}; msg.extra[KEY] ??= {}; msg.extra[KEY].id = item.messageUid; }
        safeUpdateMessageBlock(liveC, liveIndex, msg);
      }
      this.runtimeRounds.clear();
      if (kind === 'cleanup') {
        if (pending.undo) {
          this.undoCleanup = null;
        } else if (resolved.length) {
          this.undoCleanup = {
            operationId: pending.operationId ?? newId(),
            chatKey: startKey,
            summary: pending.cleanupSummary ?? null,
            items: resolved.map(({ item }) => ({
              messageUid: item.messageUid,
              role: item.role ?? 'assistant',
              swipeMode: item.swipeMode ?? 'none',
              swipeId: item.swipeId,
              versionKey: item.versionKey,
              before: item.before,
              after: item.after,
              floorLabel: item.floorLabel,
            })),
          };
        }
      }
      const confirmedUids = items.map(it => it.messageUid).filter(Boolean);
      this.updateServerBaseline(liveC, serverData?.metadata ? serverData.metadata[KEY] : liveC.chatMetadata?.[KEY], confirmedUids);
      this.pendingSave = null;
      this.savePendingState();
      return { status: 'saved', kind, scanId: pending.scanId ?? null, plan: pending, historyMismatch: serverData?.historyMismatch };
    } catch (error) {
      if (isDetectionCancelled(error) || this.pendingSave !== pending) throw new DetectionCancelledError();
      if (error instanceof SaveConflictError && (error.status === 'old' && this.verifySave !== verifyChatSave || (clearOnUnsaved && error.status === 'unsaved'))) {
        if (chatKey(this.context()) !== startKey) throw new DetectionCancelledError();
        const liveC = this.context();
        const items = pending.items ?? [];
        const resolved = validateAllPhase1(liveC, items, '回滚');
        let clean = true;
        if (typeof pending.restore === 'function') {
          const result = pending.restore();
          if (result === false) clean = false;
        } else if (items.length) {
          for (const { item, msg, liveIndex } of resolved) {
            if (!restoreMessageFields(msg, item.swipeId, item, item.after, { rollbackUid: true })) clean = false;
            safeUpdateMessageBlock(liveC, liveIndex, msg);
          }
          const targetMeta = pending.serverBaseMetaKnown ? pending.serverBaseMeta : pending.localPreMeta;
          if (targetMeta === null) delete liveC.chatMetadata[KEY];
          else if (targetMeta !== undefined) liveC.chatMetadata[KEY] = clone(targetMeta);
          if (pending.hadTainted) liveC.chatMetadata.tainted = pending.oldTainted;
          else delete liveC.chatMetadata.tainted;
          this.runtimeRounds.clear();
        } else if (pending.round) {
          const found = this._resolvePendingTarget(liveC, { messageUid: pending.round.messageUid, messageId: pending.round.messageId, hadPersistedUid: Boolean(pending.round.messageUid), role: pending.round.role ?? null, swipeMode: pending.round.swipeMode ?? null, swipeId: pending.round.swipeId, versionKey: pending.round.versionKey });
          if (found && found.message.mes === pending.text && swipeId(found.message) === pending.round.swipeId) {
            found.message.mes = pending.before;
            if (Array.isArray(found.message.swipes)) found.message.swipes[pending.round.swipeId] = pending.before;
            safeUpdateMessageBlock(liveC, found.index, found.message);
          } else if (!found || found.message.mes !== pending.before) {
            clean = false;
          }
          if (pending.localPreMeta !== undefined) {
            if (pending.localPreMeta === null) delete liveC.chatMetadata[KEY];
            else liveC.chatMetadata[KEY] = clone(pending.localPreMeta);
          }
          this.runtimeRounds.clear();
        }
        if (!clean) {
          pending.status = 'diverged';
          this.savePendingState();
          throw new Error('回滚时部分内容无法确认恢复，已保持冲突保护，请核对后选择以服务器为准。');
        }
        const metaAfter = liveC.chatMetadata?.[KEY] ?? null;
        liveC.persistMetadata?.();
        if (pending.serverBaseMetaKnown) this.updateServerBaseline(liveC, pending.serverBaseMeta);
        else this.serverBaseline = { chatKey: startKey, meta: clone(metaAfter), known: false };
        this.pendingSave = null;
        this.savePendingState();
        return { status: 'old', kind, scanId: pending.scanId ?? null, plan: pending };
      }
      pending.status = error instanceof SaveConflictError ? (error.status === 'old' ? 'unsaved' : error.status) : pending.status === 'diverged' ? 'diverged' : 'unconfirmed';
      pending.reason = error.message;
      this.savePendingState();
      throw error;
    }
  }
  get supportsServerRecovery() { return this.verifySave === verifyChatSave; }

  // Only allow a retry against the exact versions shown to the user.
  async inspectPending() {
    const p = this.pendingSave;
    if (!p || !this.supportsServerRecovery) return null;
    const { metadata, messages } = await fetchServerChat(this.context());
    if (p !== this.pendingSave) throw new DetectionCancelledError();
    const c = this.context();
    const identity = p.identity ?? p.round;
    const items = p.items?.length ? p.items : [{ ...identity, before: p.before, after: p.text, floorLabel: `${identity?.messageId}#` }];
    const seen = new Set();
    const rows = items.map(item => {
      const local = this._resolvePendingTarget(c, item);
      const remote = locateServerMessageForItem(messages, item);
      const m = local?.message, saved = remote.message;
      const sameVersion = msg => msg && (!item.role || messageRole(msg) === item.role) &&
        (!item.swipeMode || detectSwipeMode(msg) === item.swipeMode) &&
        swipeId(msg) === item.swipeId && messageVersionKey(msg) === item.versionKey &&
        hasConsistentSwipe(msg, item.swipeId);
      const aligned = !!(saved && m && local.index === remote.index && !seen.has(local.index));
      if (aligned) seen.add(local.index);
      const writable = aligned && sameVersion(m) && sameVersion(saved) &&
        (m.mes === item.before || m.mes === item.after || m.mes === saved.mes) &&
        (remote.state === 'found' || saved.mes === item.before) &&
        (p.mode !== 'review-status' || saved.mes === item.before) &&
        !isEditingInDom(local.index);
      return { item, index: local?.index, aligned, writable, saved, local: m?.mes };
    });
    const meta = metadata[KEY] ?? null;
    const safeHistory = [null, p.localPreMeta, p.expectedMeta, ...(p.serverBaseMetaKnown ? [p.serverBaseMeta] : [])].some(value => sameJson(meta, value));
    const sameOtherFloors = messages.length === c.chat.length && messages.every((m, i) => {
      if (seen.has(i)) return true;
      const local = c.chat[i];
      return local && messageRole(local) === messageRole(m) && messageVersionKey(local) === messageVersionKey(m) &&
        local.mes === m.mes && sameJson(local.swipes, m.swipes) && local.extra?.[KEY]?.id === m.extra?.[KEY]?.id;
    });
    const safeChat = sameOtherFloors && messages.every((m, i) => {
      const local = c.chat[i];
      if (!local || messageRole(local) !== messageRole(m) || messageVersionKey(local) !== messageVersionKey(m)) return false;
      if (!seen.has(i)) return true;
      return sameJson(local.swipes?.filter((_, j) => j !== swipeId(local)), m.swipes?.filter((_, j) => j !== swipeId(m)));
    });
    const canRetry = !!p.expectedMeta && safeHistory && safeChat && rows.every(row => row.writable && row.item.messageUid && typeof row.item.after === 'string');
    const changed = rows.some(({ saved, item }) => saved && saved.mes !== item.before && saved.mes !== item.after);
    const reload = !sameOtherFloors || rows.some(row => !row.aligned);
    const snapshot = JSON.stringify([meta, reload, rows.map(row => [row.index, row.local, row.saved, c.chat[row.index]?.swipes, c.chat[row.index]?.swipe_id])]);
    return { pending: p, rows, changed, canRetry, snapshot, metadata, safeChat, reload };
  }

  async retryPendingSave(preview) {
    const p = this.pendingSave;
    if (this.busy || this.generation || !p || p !== preview?.pending) throw new Error('请在生成结束后重新核对。');
    this.busy = true;
    this.onChange({ type: 'busy' });
    try {
      return await this._enqueueRecovery(async () => {
        const fresh = await this.inspectPending();
        if (p !== this.pendingSave || this.generation || !fresh?.canRetry || fresh.snapshot !== preview.snapshot) {
          throw new Error('正文或回复版本有变化，请重新核对后再保存。');
        }
        const c = this.context();
        if (c.chat.some((_, index) => isEditingInDom(index))) throw new Error('请先完成酒馆中的编辑。');
        const prevStatus = p.status;
        const prevReason = p.reason;
        const hadMeta = Object.hasOwn(c.chatMetadata, KEY);
        const prevMeta = hadMeta ? clone(c.chatMetadata[KEY]) : undefined;
        const hadTainted = Object.hasOwn(c.chatMetadata, 'tainted');
        const prevTainted = hadTainted ? c.chatMetadata.tainted : undefined;
        const rowBackups = fresh.rows.map(({ item, index }) => {
          const msg = c.chat[index];
          return {
            item,
            msg,
            mes: msg.mes,
            hadSwipes: Array.isArray(msg.swipes),
            swipes: Array.isArray(msg.swipes) ? clone(msg.swipes) : undefined,
            hadExtra: Object.hasOwn(msg, 'extra'),
            extra: Object.hasOwn(msg, 'extra') ? clone(msg.extra) : undefined,
            hadSwipeInfo: Object.hasOwn(msg, 'swipe_info'),
            swipeInfo: Object.hasOwn(msg, 'swipe_info') ? clone(msg.swipe_info) : undefined,
          };
        });
        const rollbackLocal = () => {
          for (const snap of rowBackups) {
            const { msg } = snap;
            if (!msg) continue;
            msg.mes = snap.mes;
            if (snap.hadSwipes) msg.swipes = clone(snap.swipes);
            else delete msg.swipes;
            if (snap.hadExtra) msg.extra = clone(snap.extra);
            else delete msg.extra;
            if (snap.hadSwipeInfo) msg.swipe_info = clone(snap.swipeInfo);
            else delete msg.swipe_info;
            const liveIdx = c.chat?.indexOf?.(msg) ?? -1;
            if (liveIdx >= 0) safeUpdateMessageBlock(c, liveIdx, msg);
          }
          if (hadMeta) c.chatMetadata[KEY] = clone(prevMeta);
          else delete c.chatMetadata[KEY];
          if (hadTainted) c.chatMetadata.tainted = prevTainted;
          else delete c.chatMetadata.tainted;
          this.runtimeRounds.clear();
        };
        const checkStable = () => {
          if (this.pendingSave !== p || this.generation || !sameJson(c.chatMetadata[KEY], p.expectedMeta) ||
              fresh.rows.some(({ item, index }) => {
                const msg = c.chat[index];
                return msg?.extra?.[KEY]?.id !== item.messageUid || messageVersionKey(msg) !== item.versionKey ||
                  msg.mes !== item.after || !hasConsistentSwipe(msg) || isEditingInDom(index);
              })) throw new Error('保存期间聊天发生变化，已暂停写入，请重新核对。');
        };
        for (const { item, index } of fresh.rows) {
          const msg = c.chat[index];
          msg.mes = item.after;
          if (Array.isArray(msg.swipes)) msg.swipes[item.swipeId] = item.after;
          msg.extra ??= {};
          msg.extra[KEY] ??= {};
          msg.extra[KEY].id = item.messageUid;
          if (p.mode !== 'review-status') {
            delete msg.extra.token_count;
            if (msg.swipe_info?.[item.swipeId]?.extra) delete msg.swipe_info[item.swipeId].extra.token_count;
          }
        }
        c.chatMetadata[KEY] = clone(p.expectedMeta);
        if (p.mode !== 'review-status') c.chatMetadata.tainted = true;
        this.runtimeRounds.clear();
        p.status = 'unconfirmed';
        p.reason = '正在核对本次保存。';
        this.savePendingState();
        let saveError = null;
        try {
          for (const { index } of fresh.rows) safeUpdateMessageBlock(c, index, c.chat[index]);
          if (fresh.rows.some(({ item, saved }) => item.after !== saved.mes) || !sameJson(fresh.metadata[KEY], p.expectedMeta)) {
            checkStable();
            for (const { item, index, saved } of fresh.rows) {
              if (item.after === saved.mes) continue;
              for (const type of [c.eventTypes?.MESSAGE_EDITED, c.eventTypes?.MESSAGE_UPDATED]) {
                await safeEmitMessageEvent(c, type, index);
                checkStable();
              }
            }
            try { await c.saveChat(); } catch (error) { saveError = error; p.reason = error.message; }
          }
        } catch (error) {
          if (this.pendingSave === p) {
            rollbackLocal();
            p.status = prevStatus;
            p.reason = error.message;
            this.savePendingState();
          }
          throw error;
        }
        if (p !== this.pendingSave) throw new DetectionCancelledError();
        try {
          return await this._confirmPendingSaveCore(p);
        } catch (error) {
          if (this.pendingSave === p && error instanceof SaveConflictError && (error.status === 'unsaved' || error.status === 'old')) {
            rollbackLocal();
          }
          if (saveError && this.pendingSave === p && error.message && !(error instanceof SaveConflictError)) {
            p.status = 'unconfirmed';
            p.reason = saveError.message || prevReason || error.message;
            this.savePendingState();
          }
          throw error;
        }
      });
    } finally {
      this.busy = false;
      this.onChange();
    }
  }

  async resolvePendingWithServer(preview) {
    if (this.busy || this.generation) throw new Error('请等待本次保存或生成完成。');
    const pending = this.pendingSave;
    if (!pending) throw new Error('当前聊天没有待处理的保存。');
    this.busy = true;
    this.onChange({ type: 'busy' });
    try {
      return await this._enqueueRecovery(async () => {
        const fresh = await this.inspectPending();
        if (!fresh || pending !== this.pendingSave || this.generation ||
            (preview && (preview.pending !== pending || preview.snapshot !== fresh.snapshot))) {
          throw new Error('聊天内容已变化，请重新核对。');
        }
        const c = this.context();
        const reloaded = fresh.reload;
        const prior = c.chatMetadata[KEY];
        if (c.chat.some((_, i) => isEditingInDom(i))) throw new Error('请先完成酒馆中的编辑。');
        if (reloaded) {
          const group = c.groupId !== undefined && c.groupId !== null && c.groupId !== false;
          if (group && typeof c.openGroupChat === 'function') await c.openGroupChat(c.groupId, c.chatId);
          else if (!group && typeof c.openCharacterChat === 'function') await c.openCharacterChat(c.chatId);
          else throw new Error('楼层位置已变化，请重新载入该聊天后再处理。');
          if (pending !== this.pendingSave) throw new DetectionCancelledError();
          const check = await this.inspectPending();
          if (pending !== this.pendingSave || !check?.safeChat || check.rows.some(r => r.local !== r.saved?.mes)) {
            throw new Error('当前聊天与酒馆保存的版本仍不同，请核对后再处理。');
          }
        } else {
          for (const { index, saved } of fresh.rows) {
            const local = c.chat[index];
            for (const key of ['mes','swipes','swipe_id','swipe_info','send_date','gen_started','gen_finished','extra']) {
              if (Object.hasOwn(saved, key)) local[key] = clone(saved[key]);
              else delete local[key];
            }
            safeUpdateMessageBlock(c, index, local);
          }
          if (pending.hadTainted) c.chatMetadata.tainted = pending.oldTainted;
          else delete c.chatMetadata.tainted;
        }
        this.adoptHistory(this.context(), reloaded ? this.context().chatMetadata[KEY] : fresh.metadata[KEY], prior);
        this.resetBaseline(this.context());
        this.pendingSave = null;
        this.savePendingState();
        return { reloaded };
      });
    } finally {
      this.busy = false;
      this.onChange();
    }
  }
  discardPendingSave() {
    const pending = this.pendingSave;
    if (!pending) return;
    if (typeof pending.restore === 'function') {
      try { pending.restore(); } catch {}
    }
    this.pendingSave = null;
    this.savePendingState();
    this.resetBaseline(this.context());
    this.onChange();
  }
  _resolvePendingTarget(c, item) {
    const chat = c.chat ?? [];
    if (item.messageUid) {
      const matches = [];
      for (let i = 0; i < chat.length; i++) {
        if (chat[i]?.extra?.[KEY]?.id === item.messageUid) matches.push({ index: i, message: chat[i] });
      }
      if (matches.length === 1) return matches[0];
      if (matches.length > 1) return null;
    }
    if (!item.hadPersistedUid && Number.isInteger(item.messageId) && item.messageId >= 0 && item.messageId < chat.length) {
      const candidate = chat[item.messageId];
      if (!candidate) return null;
      const roleOk = !item.role || messageRole(candidate) === item.role;
      const modeOk = !item.swipeMode || detectSwipeMode(candidate) === item.swipeMode;
      const existingUid = candidate.extra?.[KEY]?.id;
      if (roleOk && modeOk && (!existingUid || existingUid === item.messageUid) && messageVersionKey(candidate, item.swipeId) === item.versionKey) {
        return { index: item.messageId, message: candidate };
      }
    }
    return null;
  }
  _findLiveMessageForPending(c, item) {
    return this._resolvePendingTarget(c, item)?.message ?? null;
  }
  _createRollbackGuard(c, items, preMeta, expectedMeta, hadTainted, oldTainted, { rollbackUid = false } = {}) {
    return () => {
      let clean = true;
      for (const item of items) {
        const m = item.liveMessage;
        if (!m) { clean = false; continue; }
        const curSid = swipeId(m);
        if (curSid !== item.swipeId || messageVersionKey(m, curSid) !== item.versionKey || (item.role && messageRole(m) !== item.role)) {
          clean = false;
          continue;
        }
        if (!restoreMessageFields(m, item.swipeId, item, item.after, { rollbackUid })) clean = false;
        const idx = c.chat?.indexOf?.(m);
        if (idx >= 0) safeUpdateMessageBlock(c, idx, m);
      }
      if (expectedMeta === null || sameJson(c.chatMetadata?.[KEY] ?? null, expectedMeta)) {
        if (preMeta === null) delete c.chatMetadata[KEY];
        else c.chatMetadata[KEY] = clone(preMeta);
      } else if (!sameJson(c.chatMetadata?.[KEY] ?? null, preMeta)) {
        clean = false;
      }
      if (hadTainted) c.chatMetadata.tainted = oldTainted;
      else if (c.chatMetadata.tainted === true) delete c.chatMetadata.tainted;
      this.runtimeRounds.clear();
      return clean;
    };
  }
  async finishReview(round) {
    this.assertIdle();
    this.target(round);
    if (!this.editable(round)) throw new Error('这轮结果已过期，请重新检测。');
    const c = this.context();
    const baseline = this.ensureServerBaseline(c);
    const serverBaseMeta = clone(baseline.meta);
    const serverBaseMetaKnown = Boolean(baseline.known);
    const localPreMeta = clone(c.chatMetadata?.[KEY] ?? null);
    const expectedPrevKey = textKey(round.expected);
    const previous = {
      reviewed: round.reviewed,
      engineVersion: round.engineVersion,
      reviewedRulesKey: round.reviewedRulesKey,
      reviewedScopeKey: round.reviewedScopeKey,
      expectedKey: round.expectedKey,
      selections: round.groups.map(g => g.selected),
    };
    let marked = false, saveStarted = false, expectedMeta = null;
    this.busy = true;
    this.onChange({ type: 'busy' });
    try {
      await this.enqueueWrite(async () => {
        const nowC = this.context();
        this.target(round);
        if (!this.editable(round)) throw new Error('这轮结果已过期，请重新检测。');
        const settings = this.settings();
        round.reviewed = true;
        round.groups.forEach(g => { g.selected = false; });
        stampReviewedMeta(round, {
          engineVersion: ENGINE_VERSION,
          rulesKey: rulesKey(settings),
          scopeKey: scopeKey(normalizeScope(settings)),
          expectedKey: textKey(round.expected),
        });
        marked = true;
        this.syncRound(round, { touched: true, mode: 'commit', expectedPrevKey });
        expectedMeta = clone(nowC.chatMetadata?.[KEY] ?? null);
        saveStarted = true;
        await nowC.saveChat();
        await this.verifySave(nowC, round, round.expected, round.expected, false, {
          mode: 'review-status',
          serverBaseMeta,
          serverBaseMetaKnown,
          expectedMeta,
          hadPersistedUid: this.isUidPersisted(nowC, round.messageUid), localPreMeta,
        });
        if (chatKey(this.context()) !== round.chatKey) throw new Error('已切换聊天，返回后核对审阅状态。');
        this.updateServerBaseline(nowC, nowC.chatMetadata?.[KEY] ?? null, [round.messageUid]);
      }, round.chatKey);
    } catch (error) {
      if (isDetectionCancelled(error)) throw error;
      const restore = () => {
        round.reviewed = previous.reviewed;
        round.engineVersion = previous.engineVersion;
        round.reviewedRulesKey = previous.reviewedRulesKey;
        round.reviewedScopeKey = previous.reviewedScopeKey;
        round.expectedKey = previous.expectedKey;
        round.groups.forEach((g, i) => { g.selected = previous.selections[i]; });
        const metaNow = this.context().chatMetadata?.[KEY] ?? null;
        if (expectedMeta === null || sameJson(metaNow, expectedMeta)) {
          if (localPreMeta === null) delete this.context().chatMetadata[KEY];
          else this.context().chatMetadata[KEY] = clone(localPreMeta);
          this.runtimeRounds.set(round.id, round);
          return true;
        }
        return false;
      };
      if (marked && (!saveStarted || (error instanceof SaveConflictError && (error.status === 'old' || error.status === 'unsaved')))) {
        const clean = restore();
        if (!clean) {
          this.pendingSave = { kind: 'single', mode: 'review-status', chatKey: round.chatKey, round, text: round.expected, before: round.expected, status: 'diverged', localPreMeta, serverBaseMeta, serverBaseMetaKnown, expectedMeta, restore };
          this.savePendingState();
        }
      } else if (marked) {
        this.pendingSave = {
          kind: 'single',
          mode: 'review-status',
          chatKey: round.chatKey,
          round,
          text: round.expected,
          before: round.expected,
          status: error instanceof SaveConflictError ? error.status : 'unconfirmed', reason: error.message,
          localPreMeta,
          serverBaseMeta,
          serverBaseMetaKnown,
          expectedMeta,
          restore,
        };
        this.savePendingState();
      }
      throw new Error(`未能确认审阅状态已保存。${error.message}`);
    } finally {
      this.busy = false;
      this.onChange();
    }
  }
  async commit(round, { undo = false, automatic = false, signal, beforeWrite } = {}) {
    this.assertIdle();
    const allowEmpty = undo || (round?.expected === '' && Boolean(round?.undo));
    this.target(round, round?.expected, { allowEmpty });
    if (undo ? !this.canUndoRound(round) : !this.editable(round)) throw new Error('这轮结果已过期，请重新检测后再应用。');
    const c = this.context();
    const baseline = this.ensureServerBaseline(c);
    const serverBaseMeta = clone(baseline.meta);
    const serverBaseMetaKnown = Boolean(baseline.known);
    const m0 = this.target(round, round.expected, { allowEmpty }), before = m0.mes, originalRound = clone(round), copy = clone(round);
    if (isEditingInDom(round.messageId)) throw new Error('这条消息正在酒馆正文中编辑，请先完成或取消编辑。');
    const settings = this.settings();
    const collapseBlankLines = settings.collapseBlankLines !== false;
    let changed;
    if (undo) {
      if (!copy.undo) throw new Error('没有可以撤销的修改。');
      const operationId = newId(), time = Date.now();
      const reversals = copy.groups.flatMap((group, index) => {
        const previous = copy.undo.groups[index];
        const prevText = group.applied ?? group.original, nextText = previous?.applied ?? previous?.original;
        return prevText === nextText ? [] : [{ before: prevText, after: nextText, rule: '撤销上次应用', automatic: false, operationId, time }];
      });
      const prevMeta = copy.undo.prevReviewMeta ?? null;
      const canRestoreReviewed = Boolean(
        prevMeta
          ? (prevMeta.reviewed && prevMeta.engineVersion && prevMeta.reviewedRulesKey && prevMeta.reviewedScopeKey && prevMeta.expectedKey === textKey(copy.undo.text))
          : false
      );
      copy.expected = copy.undo.text;
      copy.groups = copy.undo.groups;
      copy.blankLinePatches = copy.undo.blankLinePatches ?? [];
      copy.reviewed = canRestoreReviewed;
      copy.log = [...(copy.log ?? []), ...reversals];
      copy.undo = null;
      if (canRestoreReviewed) {
        stampReviewedMeta(copy, {
          engineVersion: prevMeta.engineVersion,
          rulesKey: prevMeta.reviewedRulesKey,
          scopeKey: prevMeta.reviewedScopeKey,
          expectedKey: prevMeta.expectedKey,
        });
      } else {
        copy.reviewedRulesKey = null;
        copy.reviewedScopeKey = null;
      }
      changed = 1;
    } else {
      const prevReviewMeta = {
        reviewed: Boolean(copy.reviewed),
        engineVersion: copy.engineVersion ?? null,
        reviewedRulesKey: copy.reviewedRulesKey ?? copy.rulesKey ?? null,
        reviewedScopeKey: copy.reviewedScopeKey ?? (copy.scope !== undefined ? scopeKey(copy.scope) : null),
        expectedKey: textKey(before),
      };
      changed = applySelected(copy, { automatic, collapseBlankLines });
      if (changed && copy.undo) copy.undo.prevReviewMeta = prevReviewMeta;
      copy.reviewed = automatic ? !copy.groups.some(g => !g.kept && g.matches.some(m => !m.done)) : true;
      if (copy.reviewed) {
        stampReviewedMeta(copy, { engineVersion: ENGINE_VERSION, rulesKey: rulesKey(settings), scopeKey: scopeKey(normalizeScope(settings)), expectedKey: textKey(copy.expected) });
      }
    }
    if (!changed) return 0;

    const expectedPrevKey = textKey(before);
    const hadPersistedUid = this.isUidPersisted(c, round.messageUid);
    this.busy = true;
    this.onChange({ type: 'busy' });
    try {
      return await this.enqueueWrite(async () => {
        if (signal?.aborted) throw new DetectionCancelledError();
        if (typeof beforeWrite === 'function') await beforeWrite();
        const liveC = this.context();
        const m = this.target(round, before, { allowEmpty });
        if (automatic && messageRole(m) !== 'assistant') {
          throw new Error('自动应用仅允许修改 AI 回复。');
        }
        if (m !== m0 && !this.sameTarget({ chatKey: chatKey(liveC), message: m, messageUid: m.extra?.[KEY]?.id }, { chatKey: round.chatKey, message: m0, messageUid: round.messageUid })) {
          throw new Error('正文身份已变化，请重新检测。');
        }
        if (undo ? !this.canUndoRound(round) : !this.editable(round)) throw new Error('这轮结果已过期，请重新检测。');
        if (isEditingInDom(round.messageId)) throw new Error('这条消息正在酒馆正文中编辑，请先完成或取消编辑。');

        const sid = round.swipeId;
        const fieldSnap = snapshotMessageFields(m, sid);
        const localPreMeta = clone(liveC.chatMetadata?.[KEY] ?? null);
        const hadTainted = Boolean(liveC.chatMetadata && Object.hasOwn(liveC.chatMetadata, 'tainted'));
        const oldTainted = liveC.chatMetadata?.tainted;
        const item = {
          messageId: round.messageId,
          messageUid: round.messageUid,
          hadPersistedUid,
          role: messageRole(m),
          swipeMode: detectSwipeMode(m),
          swipeId: sid,
          versionKey: round.versionKey,
          before,
          after: copy.expected,
          floorLabel: `${round.messageId}#`,
          liveMessage: m,
          ...fieldSnap,
        };
        let wroteBody = false, saveStarted = false, expectedMeta = null;
        const rollback = () => {
          const clean = this._createRollbackGuard(liveC, [item], localPreMeta, expectedMeta, hadTainted, oldTainted, { rollbackUid: false })();
          if (clean) {
            for (const k of Object.keys(round)) if (!Object.hasOwn(originalRound, k)) delete round[k];
            Object.assign(round, originalRound);
            this.runtimeRounds.set(round.id, round);
          }
          return clean;
        };
        try {
          wroteBody = true;
          m.mes = copy.expected;
          if (Array.isArray(m.swipes)) m.swipes[sid] = m.mes;
          if (m.extra) delete m.extra.token_count;
          if (m.swipe_info?.[sid]?.extra) delete m.swipe_info[sid].extra.token_count;
          liveC.chatMetadata.tainted = true;
          Object.assign(round, copy);
          this.syncRound(round, { touched: true, mode: 'commit', expectedPrevKey });
          expectedMeta = clone(liveC.chatMetadata?.[KEY] ?? null);
          const expectedMetaJson = JSON.stringify(expectedMeta);

          safeUpdateMessageBlock(liveC, round.messageId, m);
          const assertStable = () => {
            if (chatKey(this.context()) !== round.chatKey) throw new Error('保存期间聊天已切换，请重新检测。');
            const nowM = this.target(round, copy.expected, { allowEmpty: true });
            if (nowM !== m || m.mes !== copy.expected || !hasConsistentSwipe(m, sid, copy.expected) || JSON.stringify(this.context().chatMetadata?.[KEY] ?? null) !== expectedMetaJson) {
              throw new Error('保存期间正文发生变化，请重新检测。');
            }
          };
          await safeEmitMessageEvent(liveC, liveC.eventTypes?.MESSAGE_EDITED, round.messageId);
          assertStable();
          if (liveC.eventTypes?.MESSAGE_UPDATED) {
            await safeEmitMessageEvent(liveC, liveC.eventTypes.MESSAGE_UPDATED, round.messageId);
            assertStable();
          }

          saveStarted = true;
          await liveC.saveChat();
          const confirmed = await this.verifySave(liveC, round, copy.expected, before, false, {
            mode: 'body',
            serverBaseMeta,
            serverBaseMetaKnown,
            expectedMeta,
            hadPersistedUid, localPreMeta,
          });
          if (chatKey(this.context()) !== round.chatKey) throw new Error('已切换聊天，返回后核对保存结果。');
          if (confirmed?.historyMismatch) this.noteHistoryMismatch(liveC, expectedMeta, confirmed);
          this.updateServerBaseline(liveC, confirmed?.metadata ? confirmed.metadata[KEY] : liveC.chatMetadata?.[KEY], [round.messageUid]);
          return changed;
        } catch (error) {
          if (isDetectionCancelled(error)) {
            if (wroteBody && !saveStarted) rollback();
            throw error;
          }
          if (wroteBody && (!saveStarted || (error instanceof SaveConflictError && (error.status === 'old' || error.status === 'unsaved')))) {
            const clean = rollback();
            if (!clean) {
              this.pendingSave = {
                kind: 'single', mode: 'body', chatKey: round.chatKey, round, text: copy.expected, before, undo,
                status: 'diverged', localPreMeta, serverBaseMeta, serverBaseMetaKnown, expectedMeta, hadTainted, oldTainted,
                items: [item], restore: rollback,
              };
              this.savePendingState();
            }
          } else if (wroteBody) {
            this.pendingSave = {
              kind: 'single', mode: 'body', chatKey: round.chatKey, round, text: copy.expected, before, undo,
              status: error instanceof SaveConflictError ? error.status : 'unconfirmed', reason: error.message,
              localPreMeta, serverBaseMeta, serverBaseMetaKnown, expectedMeta, hadTainted, oldTainted,
              items: [item], restore: rollback,
            };
            this.savePendingState();
          }
          throw new Error(`未能确认保存成功，修改建议仍保留。${error.message}`);
        }
      }, round.chatKey);
    } finally {
      this.busy = false;
      this.onChange();
    }
  }
  async commitMultiMessagePlan({
    kind = 'batch',
    chatKey: targetChatKey,
    scanId = null,
    operationId = null,
    undo = false,
    cleanupSummary = null,
    planItems = [],
    allowEmpty = undo,
    validateBeforeQueue = null,
    buildMetadata = null,
    onConfirmed = null,
    signal,
    errorPrefix = '未能确认批量保存成功，修改建议仍保留。',
  }) {
    this.assertIdle();
    if (!planItems.length) return { changed: 0, plan: null };
    this.busy = true;
    this.onChange({ type: 'busy' });
    try {
      return await this.enqueueWrite(async () => {
        if (signal?.aborted) throw new DetectionCancelledError();
        const liveC = this.context();
        const liveSettings = this.settings();
        if (chatKey(liveC) !== targetChatKey) throw new Error('聊天已切换，请重新检测。');
        if (typeof validateBeforeQueue === 'function') await validateBeforeQueue(liveC, liveSettings);

        // Read server baseline INSIDE the write queue so queued draft saves are reflected.
        const baseline = this.ensureServerBaseline(liveC);
        const serverBaseMeta = clone(baseline.meta);
        const serverBaseMetaKnown = Boolean(baseline.known);

        // Phase 1: Full pre-check across ALL floors before any mutation.
        const resolvedItems = [];
        const seenMessages = new Set();
        const existingRounds = liveC.chatMetadata?.[KEY]?.rounds ?? [];
        for (const p of planItems) {
          let loc;
          try {
            const lookupTarget = {
              ...p.target,
              messageUid: p.target?.messageUid ?? (p.hadPersistedUid ? p.messageUid : null),
            };
            loc = locateMessageTarget(liveC.chat, lookupTarget, {
              allowEmpty: Boolean(allowEmpty || p.allowEmpty),
              includeUser: Boolean(p.includeUser || p.role === 'user'),
              expectedRole: p.role ?? p.target?.role ?? null,
            });
          } catch (err) {
            throw new Error(`${p.floorLabel ?? ''} 身份校验失败：${err.message}`);
          }
          const { messageId, message: m } = loc;
          if (seenMessages.has(m)) throw new Error(`${messageId}# 目标重复，整批未写入，请刷新楼层列表。`);
          seenMessages.add(m);
          const sid = swipeId(m);
          const role = messageRole(m);
          const sMode = detectSwipeMode(m);
          if (p.role && role !== p.role) throw new Error(`${messageId}# 消息角色已变化，整批未写入，请重新检测。`);
          if (p.swipeMode && sMode !== p.swipeMode) throw new Error(`${messageId}# 回复版本结构已变化，整批未写入，请重新检测。`);
          if (sid !== p.swipeId || messageVersionKey(m, sid) !== p.versionKey || m.mes !== p.before || !hasConsistentSwipe(m, sid, p.before)) {
            throw new Error(`${messageId}# 正文或回复版本已变化，整批未写入，请重新检测。`);
          }
          if (isEditingInDom(messageId)) {
            throw new Error(`${messageId}# 正在酒馆正文中编辑，请先完成或取消编辑。`);
          }
          // Resolve final UID and prevReviewState inside the write queue to prevent races.
          const existingUid = m.extra?.[KEY]?.id ?? null;
          const uid = existingUid ?? p.messageUid ?? newId();
          const hadPersistedUid = this.isUidPersisted(liveC, existingUid);
          const existingHist = existingRounds.findLast(item => (item.messageUid || '') === uid && item.versionKey === p.versionKey);
          const prevReviewState = p.prevReviewState ?? (existingHist ? {
            existed: true,
            reviewed: Boolean(existingHist.reviewed),
            engineVersion: existingHist.engineVersion ?? null,
            reviewedRulesKey: existingHist.reviewedRulesKey ?? existingHist.rulesKey ?? null,
            reviewedScopeKey: existingHist.reviewedScopeKey ?? (existingHist.scope !== undefined ? scopeKey(existingHist.scope) : null),
            expectedKey: existingHist.expectedKey ?? null,
          } : {
            existed: false,
            reviewed: false,
            engineVersion: null,
            reviewedRulesKey: null,
            reviewedScopeKey: null,
            expectedKey: null,
          });
          resolvedItems.push({
            ...p,
            messageId,
            messageUid: uid,
            hadPersistedUid,
            role,
            swipeMode: sMode,
            prevReviewState,
            floorLabel: `${messageId}#`,
            liveMessage: m,
            ...snapshotMessageFields(m, sid),
          });
        }

        const localPreMeta = clone(liveC.chatMetadata?.[KEY] ?? null);
        const hadTainted = Boolean(liveC.chatMetadata && Object.hasOwn(liveC.chatMetadata, 'tainted'));
        const oldTainted = liveC.chatMetadata?.tainted;
        let wroteBody = false, saveStarted = false, expectedMeta = null;

        const rollback = this._createRollbackGuard(liveC, resolvedItems, localPreMeta, null, hadTainted, oldTainted, { rollbackUid: true });
        const runRollback = () => this._createRollbackGuard(liveC, resolvedItems, localPreMeta, expectedMeta, hadTainted, oldTainted, { rollbackUid: true })();

        try {
          wroteBody = true;
          for (const item of resolvedItems) {
            const m = item.liveMessage;
            const sid = item.swipeId;
            m.mes = item.after;
            if (Array.isArray(m.swipes)) m.swipes[sid] = m.mes;
            m.extra ??= {};
            m.extra[KEY] ??= {};
            m.extra[KEY].id = item.messageUid;
            delete m.extra.token_count;
            if (m.swipe_info?.[sid]?.extra) delete m.swipe_info[sid].extra.token_count;
          }

          liveC.chatMetadata.tainted = true;
          liveC.chatMetadata[KEY] ??= { formatVersion: HISTORY_FORMAT_VERSION, total: 0, rounds: [] };
          if (typeof buildMetadata === 'function') buildMetadata(liveC, resolvedItems);
          expectedMeta = clone(liveC.chatMetadata[KEY]);
          const expectedMetaJson = JSON.stringify(expectedMeta);

          for (const item of resolvedItems) {
            safeUpdateMessageBlock(liveC, item.messageId, item.liveMessage);
          }
          const assertAllStable = () => {
            const nowC = this.context();
            if (chatKey(nowC) !== targetChatKey) throw new Error('保存期间聊天已切换，整批已中止。');
            if (JSON.stringify(nowC.chatMetadata?.[KEY] ?? null) !== expectedMetaJson) {
              throw new Error('保存期间历史元数据发生变化，整批已中止。');
            }
            const uidIndex = new Map();
            const dupUids = new Set();
            for (let i = 0; i < (nowC.chat ?? []).length; i++) {
              const id = nowC.chat[i]?.extra?.[KEY]?.id;
              if (!id) continue;
              if (uidIndex.has(id)) dupUids.add(id);
              else uidIndex.set(id, { index: i, message: nowC.chat[i] });
            }
            for (const item of resolvedItems) {
              if (dupUids.has(item.messageUid)) throw new Error(`${item.floorLabel} 保存期间身份重复，整批已中止。`);
              const entry = uidIndex.get(item.messageUid);
              if (!entry) throw new Error(`${item.floorLabel} 保存期间已不存在，整批已中止。`);
              const nowM = entry.message;
              const nowSid = swipeId(nowM);
              if (nowM !== item.liveMessage || messageRole(nowM) !== item.role || detectSwipeMode(nowM) !== item.swipeMode || nowSid !== item.swipeId || nowM.mes !== item.after || messageVersionKey(nowM, nowSid) !== item.versionKey || !hasConsistentSwipe(nowM, nowSid, item.after)) {
                throw new Error(`${item.floorLabel} 保存期间正文发生变化，整批已中止。`);
              }
            }
          };
          for (const item of resolvedItems) {
            await safeEmitMessageEvent(liveC, liveC.eventTypes?.MESSAGE_EDITED, item.messageId);
            assertAllStable();
            if (liveC.eventTypes?.MESSAGE_UPDATED) {
              await safeEmitMessageEvent(liveC, liveC.eventTypes.MESSAGE_UPDATED, item.messageId);
              assertAllStable();
            }
          }

          saveStarted = true;
          await liveC.saveChat();
          let confirmed;
          if (this.verifyBatchSave) {
            confirmed = await this.verifyBatchSave(liveC, { items: resolvedItems }, expectedMeta, { serverBaseMeta, serverBaseMetaKnown, localPreMeta });
          } else {
            throw new Error('当前环境未配置批量保存校验器。');
          }
          if (chatKey(this.context()) !== targetChatKey) throw new Error('已切换聊天，返回后核对保存结果。');
          if (confirmed?.historyMismatch) this.noteHistoryMismatch(liveC, expectedMeta, confirmed);
          this.updateServerBaseline(liveC, confirmed?.metadata ? confirmed.metadata[KEY] : liveC.chatMetadata?.[KEY], resolvedItems.map(it => it.messageUid));
          if (typeof onConfirmed === 'function') onConfirmed(resolvedItems);
          return { changed: resolvedItems.length, plan: { kind, scanId, operationId, undo, items: resolvedItems } };
        } catch (error) {
          if (isDetectionCancelled(error)) {
            if (wroteBody && !saveStarted) runRollback();
            throw error;
          }
          if (wroteBody && (!saveStarted || (error instanceof SaveConflictError && (error.status === 'old' || error.status === 'unsaved')))) {
            const clean = expectedMeta === null ? rollback() : runRollback();
            if (!clean) {
              this.pendingSave = {
                kind, mode: 'body', chatKey: targetChatKey, scanId, operationId, cleanupSummary, undo,
                status: 'diverged', localPreMeta, serverBaseMeta, serverBaseMetaKnown, expectedMeta, hadTainted, oldTainted,
                items: resolvedItems, restore: runRollback,
              };
              this.savePendingState();
            }
          } else if (wroteBody) {
            this.pendingSave = {
              kind, mode: 'body', chatKey: targetChatKey, scanId, operationId, cleanupSummary, undo,
              status: error instanceof SaveConflictError ? error.status : 'unconfirmed', reason: error.message,
              localPreMeta, serverBaseMeta, serverBaseMetaKnown, expectedMeta, hadTainted, oldTainted,
              items: resolvedItems, restore: runRollback,
            };
            this.savePendingState();
          }
          throw new Error(`${errorPrefix}${error.message}`);
        }
      }, targetChatKey);
    } finally {
      this.busy = false;
      this.onChange();
    }
  }
  async commitBatch(batchScan, { undo = false, undoBatch = null, signal } = {}) {
    this.assertIdle();
    const c = this.context();
    const settings = this.settings();
    if (!batchScan || batchScan.chatKey !== chatKey(c)) throw new Error('聊天已切换，请重新进行批量检测。');
    if (!undo) {
      if (settings.enabled === false) throw new Error('插件已停用，请先在设置中启用。');
      if (batchScan.engineVersion !== ENGINE_VERSION || batchScan.rulesKey !== rulesKey(settings) || batchScan.scopeKey !== scopeKey(normalizeScope(settings))) {
        throw new Error('规则或检测范围已变化，请重新检测后再应用。');
      }
      if (Boolean(batchScan.includeUser) !== this.includeUserFor('batch')) {
        throw new Error('用户消息设置已变化，请重新检测后再应用。');
      }
    } else if (!undoBatch?.items?.length) {
      throw new Error('没有可以撤销的批量修改。');
    }

    const collapseBlankLines = settings.collapseBlankLines !== false;
    const rKey = rulesKey(settings), sKey = scopeKey(normalizeScope(settings));
    const planItems = [];

    if (undo) {
      for (const u of undoBatch.items) {
        planItems.push({
          sectionId: u.sectionId,
          target: clone(u.target),
          messageUid: u.messageUid,
          hadPersistedUid: true,
          role: u.role ?? u.target?.role ?? 'assistant',
          swipeMode: u.swipeMode ?? null,
          includeUser: true,
          swipeId: u.swipeId,
          versionKey: u.versionKey,
          before: u.after,
          after: u.before,
          prevReviewState: clone(u.prevReviewState),
          previousGroups: clone(u.previousGroups),
          previousReviewed: u.previousReviewed,
          previousBlankLinePatches: clone(u.previousBlankLinePatches ?? []),
          floorLabel: u.floorLabel,
          logEntries: u.reversals ?? [{ before: u.after, after: u.before, rule: '撤销上次批量应用', automatic: false, operationId: newId(), time: Date.now() }],
          summary: u.summary,
        });
      }
    } else {
      for (const section of batchScan.sections ?? []) {
        const copy = clone(section.round);
        const before = copy.expected;
        const count = applySelected(copy, { automatic: false, collapseBlankLines });
        if (!count) continue;
        const newLogEntries = (copy.log ?? []).slice(section.round.log?.length ?? 0);
        const reversals = [];
        for (const group of copy.groups) {
          const prevG = section.round.groups[group.id];
          const prevText = group.applied ?? group.original;
          const nextText = prevG?.applied ?? prevG?.original;
          if (prevText !== nextText) reversals.push({ before: prevText, after: nextText, rule: '撤销上次批量应用', automatic: false, operationId: newId(), time: Date.now() });
        }
        planItems.push({
          sectionId: section.id,
          target: { chatKey: batchScan.chatKey, message: section.message, messageUid: section.target.messageUid ?? null, role: section.role ?? section.target?.role ?? null },
          role: section.role ?? section.target?.role ?? null,
          swipeMode: section.swipeMode ?? null,
          includeUser: Boolean(batchScan.includeUser),
          swipeId: section.swipeId,
          versionKey: section.versionKey,
          before,
          after: copy.expected,
          nextRound: copy,
          previousGroups: clone(section.round.groups),
          previousReviewed: Boolean(section.round.reviewed),
          previousBlankLinePatches: clone(section.round.blankLinePatches ?? []),
          reversals,
          logEntries: newLogEntries,
          summary: { count: copy.count ?? 0, fields: copy.groups?.length ?? 0 },
        });
      }
    }
    if (!planItems.length) return { changed: 0, plan: null };

    const nowTs = Date.now();
    return this.commitMultiMessagePlan({
      kind: 'batch',
      chatKey: batchScan.chatKey,
      scanId: batchScan.id,
      undo,
      planItems,
      signal,
      validateBeforeQueue: (_liveC, liveSettings) => {
        if (undo) return;
        if (liveSettings.enabled === false) throw new Error('插件已停用，请先在设置中启用。');
        if (batchScan.engineVersion !== ENGINE_VERSION || batchScan.rulesKey !== rulesKey(liveSettings) || batchScan.scopeKey !== scopeKey(normalizeScope(liveSettings))) {
          throw new Error('规则或检测范围已变化，请重新检测后再应用。');
        }
        if (Boolean(batchScan.includeUser) !== this.includeUserFor('batch')) {
          throw new Error('用户消息设置已变化，请重新检测后再应用。');
        }
      },
      buildMetadata: (liveC, resolvedItems) => {
        const batchRecords = resolvedItems.map(item => {
          let revState;
          if (undo) {
            const pr = item.prevReviewState;
            const canRestoreReviewed = Boolean(
              pr?.existed && pr.reviewed && pr.engineVersion && pr.reviewedRulesKey && pr.reviewedScopeKey && pr.expectedKey === textKey(item.after)
            );
            revState = canRestoreReviewed
              ? { reviewed: true, engineVersion: pr.engineVersion, reviewedRulesKey: pr.reviewedRulesKey, reviewedScopeKey: pr.reviewedScopeKey }
              : { reviewed: false, engineVersion: null, reviewedRulesKey: null, reviewedScopeKey: null };
          } else {
            revState = { reviewed: true, engineVersion: ENGINE_VERSION, reviewedRulesKey: rKey, reviewedScopeKey: sKey };
          }
          return {
            id: newId(),
            chatKey: batchScan.chatKey,
            messageUid: item.messageUid,
            messageId: item.messageId,
            swipeId: item.swipeId,
            versionKey: item.versionKey,
            expectedKey: textKey(item.after),
            time: nowTs,
            touchedAt: nowTs,
            ...revState,
            summary: item.summary,
            log: item.logEntries,
          };
        });
        const existingRounds = liveC.chatMetadata[KEY].rounds ?? [];
        const pinnedFloors = this.protectedFloors(existingRounds);
        const affectedKeys = new Set(resolvedItems.map(it => `${it.messageUid}:${it.versionKey}`));
        for (const [rid, rr] of [...this.runtimeRounds.entries()]) {
          if (affectedKeys.has(`${rr.messageUid}:${rr.versionKey}`)) this.runtimeRounds.delete(rid);
        }
        liveC.chatMetadata[KEY] = {
          ...liveC.chatMetadata[KEY],
          formatVersion: HISTORY_FORMAT_VERSION,
          rounds: mergeBatchHistory(existingRounds, batchRecords, { pinnedFloors }),
        };
      },
    });
  }
  async commitCleanup(cleanupScan, { undo = false, undoCleanup = this.undoCleanup, signal } = {}) {
    this.assertIdle();
    const c = this.context();
    const settings = this.settings();
    const currentChatKey = chatKey(c);
    if (undo) {
      if (!undoCleanup?.items?.length || undoCleanup.chatKey !== currentChatKey) {
        throw new Error('没有可以撤销的清理记录。');
      }
      const planItems = undoCleanup.items.map(u => ({
        target: { chatKey: currentChatKey, messageUid: u.messageUid, role: u.role },
        messageUid: u.messageUid,
        hadPersistedUid: true,
        role: u.role,
        swipeMode: u.swipeMode ?? null,
        includeUser: true,
        allowEmpty: true,
        swipeId: u.swipeId,
        versionKey: u.versionKey,
        before: u.after,
        after: u.before,
        floorLabel: u.floorLabel,
      }));
      const opId = undoCleanup.operationId;
      return this.commitMultiMessagePlan({
        kind: 'cleanup',
        chatKey: currentChatKey,
        operationId: opId,
        undo: true,
        allowEmpty: true,
        planItems,
        signal,
        errorPrefix: '未能确认撤销清理保存成功。',
        buildMetadata: liveC => {
          const hist = Array.isArray(liveC.chatMetadata[KEY]?.cleanupHistory) ? liveC.chatMetadata[KEY].cleanupHistory : [];
          liveC.chatMetadata[KEY] = {
            ...liveC.chatMetadata[KEY],
            formatVersion: HISTORY_FORMAT_VERSION,
            cleanupHistory: hist.map(entry => entry.operationId === opId ? { ...entry, undone: true } : entry),
          };
        },
        onConfirmed: () => {
          this.undoCleanup = null;
        },
      });
    }

    if (!cleanupScan || cleanupScan.chatKey !== currentChatKey) throw new Error('聊天已切换，请重新扫描。');
    if (settings.enabled === false) throw new Error('插件已停用，请先在设置中启用。');
    if (cleanupScan.cleanupKey !== cleanupRulesKey(settings) || Boolean(cleanupScan.includeUser) !== this.includeUserFor('cleanup')) {
      throw new Error('清理规则或用户消息设置已变化，请重新扫描后再应用。');
    }
    const collapseBlankLines = settings.collapseBlankLines !== false;
    const planItems = [];
    for (const section of cleanupScan.sections ?? []) {
      const picked = (section.blocks ?? []).filter(b => b.selected && !b.conflict);
      if (!picked.length) continue;
      const res = buildCleanupText(section.text, picked, { collapseBlankLines });
      if (res.after === section.text) continue;
      planItems.push({
        target: { chatKey: cleanupScan.chatKey, message: section.message, messageUid: section.target?.messageUid ?? null, role: section.role },
        role: section.role,
        swipeMode: section.swipeMode ?? null,
        includeUser: Boolean(cleanupScan.includeUser),
        allowEmpty: res.becomesEmpty,
        swipeId: section.swipeId,
        versionKey: section.versionKey,
        before: section.text,
        after: res.after,
      });
    }
    if (!planItems.length) return { changed: 0, plan: null };

    const opId = newId();
    const summary = cleanupSummaryForScan(cleanupScan, collapseBlankLines);
    const summaryEntry = {
      operationId: opId,
      time: Date.now(),
      floorCount: planItems.length,
      blockCount: summary.blockCount,
      removedChars: summary.removedChars,
      rules: summary.rules,
      undone: false,
    };

    return this.commitMultiMessagePlan({
      kind: 'cleanup',
      chatKey: cleanupScan.chatKey,
      operationId: opId,
      cleanupSummary: summaryEntry,
      undo: false,
      planItems,
      signal,
      errorPrefix: '未能确认清理保存成功，原内容已保护。',
      validateBeforeQueue: (_liveC, liveSettings) => {
        if (liveSettings.enabled === false) throw new Error('插件已停用，请先在设置中启用。');
        if (cleanupScan.cleanupKey !== cleanupRulesKey(liveSettings) || Boolean(cleanupScan.includeUser) !== this.includeUserFor('cleanup')) {
          throw new Error('清理规则或用户消息设置已变化，请重新扫描后再应用。');
        }
      },
      buildMetadata: liveC => {
        const prev = Array.isArray(liveC.chatMetadata[KEY]?.cleanupHistory) ? liveC.chatMetadata[KEY].cleanupHistory : [];
        liveC.chatMetadata[KEY] = {
          ...liveC.chatMetadata[KEY],
          formatVersion: HISTORY_FORMAT_VERSION,
          cleanupHistory: [...prev, summaryEntry].slice(-50),
        };
      },
      onConfirmed: resolvedItems => {
        this.undoCleanup = {
          operationId: opId,
          chatKey: cleanupScan.chatKey,
          summary: summaryEntry,
          items: resolvedItems.map(it => ({
            messageUid: it.messageUid,
            role: it.role,
            swipeMode: it.swipeMode,
            swipeId: it.swipeId,
            versionKey: it.versionKey,
            before: it.before,
            after: it.after,
            floorLabel: it.floorLabel,
          })),
        };
      },
    });
  }
  selectedCount(round) { return round?.groups.filter(g => g.selected && ready(g)).length ?? 0; }
}

export async function verifyChatSave(c, round, text, before, requireRecord = false, options = {}) {
  const captured = Object.hasOwn(options, 'expectedMeta');
  const { metadata, messages } = await fetchServerChat(c, captured);
  const expectedMeta = captured ? options.expectedMeta : c.chatMetadata?.[KEY];
  const expectedRecord = expectedMeta?.rounds?.find(item => item.id === round.id);
  const savedRecord = metadata?.[KEY]?.rounds?.find(item => item.id === round.id);
  const recordMatches = Boolean(expectedRecord && savedRecord) &&
    sameJson(savedRecord, expectedRecord) &&
    (captured || sameJson(expectedRecord, compactRound(round))) &&
    sameJson(metadata?.[KEY], expectedMeta);
  if (requireRecord) {
    if (!recordMatches) throw new SaveConflictError('old', '服务器尚未保存这次检测记录或草稿状态。');
    return { metadata, messages };
  }

  const mode = options.mode ?? (before === undefined ? 'review-status' : 'body');
  const hasBase = Object.hasOwn(options, 'serverBaseMetaKnown');
  const serverBaseKnown = hasBase ? Boolean(options.serverBaseMetaKnown) : true;
  const serverBaseMeta = hasBase ? options.serverBaseMeta : undefined;
  const serverMetaMatchesBase = hasBase ? (serverBaseKnown && sameJson(metadata?.[KEY] ?? null, serverBaseMeta ?? null)) : true;

  const loc = locateServerMessageForItem(messages, {
    messageUid: round.messageUid,
    messageId: round.messageId,
    hadPersistedUid: Boolean(options.hadPersistedUid),
    role: round.role ?? null,
    swipeMode: round.swipeMode ?? null,
    swipeId: round.swipeId,
    versionKey: round.versionKey,
  });
  if (loc.state === 'ambiguous') throw new SaveConflictError('diverged', '服务器消息身份不唯一。');
  if (loc.state === 'missing') {
    const fallback = messages[round.messageId];
    if (!fallback) throw new SaveConflictError('diverged', '服务器消息已不存在。');
    const canOldNoUid = !options.hadPersistedUid && !fallback.extra?.[KEY]?.id && (!round.role || messageRole(fallback) === round.role) && (!round.swipeMode || detectSwipeMode(fallback) === round.swipeMode) && swipeId(fallback) === round.swipeId && messageVersionKey(fallback, round.swipeId) === round.versionKey && fallback.mes === before && hasConsistentSwipe(fallback, round.swipeId, before);
    if (canOldNoUid && serverMetaMatchesBase) throw new SaveConflictError('old', '服务器尚未保存这次修改。');
    throw new SaveConflictError('diverged', '服务器消息身份已变化。');
  }
  const m = loc.message;
  if (loc.state === 'found_no_uid') {
    const canOldNoUid = !options.hadPersistedUid && m.mes === before && hasConsistentSwipe(m, round.swipeId, before);
    if (!captured && canOldNoUid && serverMetaMatchesBase) throw new SaveConflictError('old', '服务器尚未保存这次修改。');
    if (captured && canOldNoUid) throw new SaveConflictError('unsaved', '酒馆仍保留原文，修改尚未保存。');
    throw new SaveConflictError('diverged', '服务器消息身份已变化。');
  }
  if (round.role && messageRole(m) !== round.role) {
    throw new SaveConflictError('diverged', '服务器消息角色已变化。');
  }
  if (round.swipeMode && detectSwipeMode(m) !== round.swipeMode) {
    throw new SaveConflictError('diverged', '服务器消息回复版本结构已变化。');
  }
  const sid = swipeId(m);
  if (sid !== round.swipeId || (round.versionKey && messageVersionKey(m, sid) !== round.versionKey)) {
    throw new SaveConflictError('diverged', '服务器消息回复版本已变化。');
  }

  if (mode === 'review-status') {
    if (m.mes !== text || !hasConsistentSwipe(m, sid, text)) {
      throw new SaveConflictError('diverged', '服务器正文已变化。');
    }
    if (recordMatches) return { metadata, messages };
    if (captured) throw new SaveConflictError('unsaved', '正文未变，完成审阅的标记尚未保存。');
    if (serverMetaMatchesBase) throw new SaveConflictError('old', '服务器尚未保存这次审阅状态。');
    throw new SaveConflictError('diverged', '服务器历史记录已分歧。');
  }

  // mode === 'body'
  if (m.mes === text && hasConsistentSwipe(m, sid, text)) {
    if (recordMatches) return { metadata, messages };
    if (captured) return { metadata, messages, historyMismatch: true, previousMeta: options.localPreMeta };
    throw new SaveConflictError('diverged', '服务器已保存新正文，但历史记录不一致或缺失。');
  }
  if (m.mes === before && hasConsistentSwipe(m, sid, before)) {
    if (captured) throw new SaveConflictError('unsaved', '酒馆仍保留原文，修改尚未保存。');
    if (serverMetaMatchesBase) throw new SaveConflictError('old', '服务器仍是另一版正文。');
    throw new SaveConflictError('diverged', '服务器正文仍是旧稿，但历史元数据不一致。');
  }
  throw new SaveConflictError('diverged', '服务器正文或回复版本存在分歧。');
}

export async function verifyBatchChatSave(c, plan, expectedMeta, { localPreMeta } = {}) {
  const { metadata, messages } = await fetchServerChat(c, true);
  const items = plan?.items ?? [];
  if (!items.length) return { metadata, messages };
  const serverMeta = metadata?.[KEY] ?? null;
  const metaIsExpected = sameJson(serverMeta, expectedMeta ?? null);

  let allAfter = true, allBefore = true;
  for (const item of items) {
    const loc = locateServerMessageForItem(messages, item);
    if (loc.state === 'missing' || loc.state === 'ambiguous') {
      throw new SaveConflictError('diverged', `${item.floorLabel ?? ''} 服务器消息缺失或身份不唯一。`);
    }
    const m = loc.message;
    if (item.role && messageRole(m) !== item.role) {
      throw new SaveConflictError('diverged', `${item.floorLabel ?? ''} 服务器消息角色已变化。`);
    }
    if (item.swipeMode && detectSwipeMode(m) !== item.swipeMode) {
      throw new SaveConflictError('diverged', `${item.floorLabel ?? ''} 服务器回复版本结构已变化。`);
    }
    const sid = swipeId(m);
    if (sid !== item.swipeId || messageVersionKey(m, sid) !== item.versionKey) {
      throw new SaveConflictError('diverged', `${item.floorLabel ?? ''} 服务器回复版本已变化。`);
    }
    const isAfter = loc.state === 'found' && m.mes === item.after && hasConsistentSwipe(m, sid, item.after);
    const isBefore = m.mes === item.before && hasConsistentSwipe(m, sid, item.before);
    if (!isAfter) allAfter = false;
    if (!isBefore) allBefore = false;
    if (!isAfter && !isBefore) {
      throw new SaveConflictError('diverged', `${item.floorLabel ?? ''} 服务器正文已出现第三方修改。`);
    }
  }
  if (allAfter) return { metadata, messages, historyMismatch: !metaIsExpected, previousMeta: localPreMeta };
  if (allBefore) throw new SaveConflictError('unsaved', '酒馆仍保留修改前的正文，本次修改尚未保存。');
  throw new SaveConflictError('diverged', '服务器与本地保存状态出现混合或元数据分歧。');
}
