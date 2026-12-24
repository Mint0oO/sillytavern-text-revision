import { hasUnappliedManualEdits } from './engine.js';
import { RevisionController, SaveConflictError, KEY, messageRole, clone, chatKey } from './controller.js';
import { textKey, upsertRound } from './history-store.js';
import { RevisionUI } from './ui.js';
import { ruleStore } from './ui-rules-panel.js';
import { attachAutoDetection } from './auto-detection.js';
import { collectRegex } from './regex-worker.js';
import { stringifyRuleSet } from './rule-transfer.js';
import { createSubmodal, button } from './ui-primitives.js';

const SETTINGS_KEY = 'tr_sf_settings_v1';
const META_PREFIX = 'tr_sf_meta_v1:';
const UIDS_PREFIX = 'tr_sf_uids_v1:';

const STARFALL_HOST_CSS = `
html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent}
#tr-root{position:fixed;inset:0;left:0;top:0;transform:none;width:100%;height:100%;max-width:none;max-height:none;border:0;border-radius:0;box-shadow:none;z-index:10}
#tr-root .tr-submodal{z-index:30;box-shadow:0 0 0 100vmax rgba(0,0,0,.35),0 12px 48px #0005}
#tr-root::backdrop{background:transparent}
#tr-launcher{display:none!important}
#tr-root .tr-head nav button[data-action="close"]{display:none}
#tr-root .tr-head nav button.tr-sf-sync-nav{color:var(--tr-muted);font-size:13px}
#tr-root .tr-head nav button.tr-sf-sync-nav:hover:not(:disabled){color:var(--tr-ink)}
#tr-root .tr-sf-export-text{min-height:220px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;line-height:1.5;margin-top:8px}
#tr-root .tr-sf-confirm-tip{margin:8px 0;padding:8px 10px;border:1px solid var(--tr-strike);border-radius:6px;color:var(--tr-strike);font-size:12px;background:color-mix(in srgb,var(--tr-strike) 8%,var(--tr-surface))}
#tr-sf-sizer{display:block;opacity:0;pointer-events:none;user-select:none}
@media(max-width:640px){#tr-root{width:100%;height:100%}}
@media(max-width:480px){
#tr-root .tr-head{padding:6px 10px;gap:4px}
#tr-root h2{font-size:15px}
#tr-root .tr-head nav{gap:2px;flex-wrap:nowrap}
#tr-root .tr-head nav button{font-size:13px;padding:4px 6px;min-height:34px;white-space:nowrap}
#tr-root .tr-review-bar{gap:4px;white-space:normal}
#tr-root .tr-foot{padding:6px 10px;gap:6px;min-height:48px}
#tr-root .tr-foot .tr-check{white-space:nowrap;font-size:12px}
#tr-root .tr-foot>div{flex-wrap:nowrap;gap:4px}
#tr-root .tr-foot button{padding:6px 8px;font-size:12px;white-space:nowrap;min-height:34px}
}
`;

function ensureSessionStorage() {
  try {
    if (globalThis.sessionStorage) {
      globalThis.sessionStorage.getItem('__tr_test__');
      return;
    }
  } catch { /* Opaque iframe origins deny native sessionStorage. */ }
  const mem = new Map();
  const shim = {
    get length() { return mem.size; },
    key(index) { return [...mem.keys()][index] ?? null; },
    getItem(key) { return mem.has(String(key)) ? mem.get(String(key)) : null; },
    setItem(key, value) { mem.set(String(key), String(value)); },
    removeItem(key) { mem.delete(String(key)); },
    clear() { mem.clear(); },
  };
  try {
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: shim });
  } catch { /* Keep going if host locks sessionStorage. */ }
}

function readJson(key, fallback) {
  try {
    const raw = globalThis.localStorage?.getItem?.(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function createStorageManager() {
  let flushTimer = null;
  let pendingTrailing = false;
  const doFlush = () => {
    try { globalThis.localStorage?.__starfallFlush?.()?.catch?.(() => { }); } catch { }
  };
  const flush = (immediate = false) => {
    if (immediate) {
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      pendingTrailing = false;
      doFlush();
      return;
    }
    if (!flushTimer) {
      doFlush();
      pendingTrailing = false;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        if (pendingTrailing) {
          pendingTrailing = false;
          doFlush();
        }
      }, 150);
    } else {
      pendingTrailing = true;
    }
  };
  const writeJson = (key, value, immediate = false) => {
    try {
      globalThis.localStorage?.setItem?.(key, JSON.stringify(value));
      flush(immediate);
      return true;
    } catch {
      return false;
    }
  };
  return { flush, writeJson };
}

function ensureViewportMeta() {
  if (typeof document === 'undefined' || document.querySelector?.('meta[name="viewport"]')) return;
  const meta = document.createElement('meta');
  meta.setAttribute('name', 'viewport');
  meta.setAttribute('content', 'width=device-width, initial-scale=1');
  (document.head || document.documentElement).append(meta);
}

function useNonModalDialog(dialog) {
  if (!dialog) return;
  dialog.showModal = () => {
    if (typeof dialog.show === 'function') {
      if (!dialog.open) dialog.show();
    } else {
      dialog.open = true;
      dialog.setAttribute?.('open', '');
    }
  };
}

function injectStarfallStyles() {
  if (typeof document === 'undefined' || document.getElementById('tr-starfall-style')) return;
  const style = document.createElement('style');
  style.id = 'tr-starfall-style';
  style.textContent = `${globalThis.__TR_STARFALL_CSS__ || ''}\n${STARFALL_HOST_CSS}`;
  (document.head || document.documentElement).append(style);
}

function createEventEmitter() {
  const listeners = new Map();
  const on = (event, handler) => {
    if (!event || typeof handler !== 'function') return;
    let set = listeners.get(event);
    if (!set) { set = new Set(); listeners.set(event, set); }
    set.add(handler);
  };
  const off = (event, handler) => {
    listeners.get(event)?.delete(handler);
  };
  const once = (event, handler) => {
    if (typeof handler !== 'function') return;
    const wrapped = (...args) => { off(event, wrapped); return handler(...args); };
    on(event, wrapped);
  };
  const emit = async (event, ...args) => {
    const set = listeners.get(event);
    if (!set?.size) return;
    for (const handler of [...set]) await handler(...args);
  };
  return { on, once, off, removeListener: off, emit };
}

const FETCH_FAILED = Symbol('fetch_failed');

async function fetchStarfallMessages({ throwOnError = false } = {}) {
  const reader = globalThis.getChatMessagesAsync ?? globalThis.getChatMessages;
  if (typeof reader !== 'function') {
    const fallbackChat = globalThis.SillyTavern?.getContext?.()?.chat;
    return Array.isArray(fallbackChat) ? fallbackChat : [];
  }
  let lastId = -1;
  if (typeof globalThis.getLastMessageId === 'function') {
    try {
      const raw = await globalThis.getLastMessageId();
      if (raw !== null && raw !== undefined && Number.isInteger(Number(raw)) && Number(raw) >= 0) {
        lastId = Number(raw);
      }
    } catch { }
  }
  const candidates = lastId >= 0 ? [`0-${lastId}`, '0-{{lastMessageId}}', -1] : ['0-{{lastMessageId}}', -1];
  let lastError = null;
  for (const range of candidates) {
    try {
      const result = await reader(range, { include_swipes: true });
      if (Array.isArray(result)) return result;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }
  if (throwOnError) {
    throw lastError || new Error('无法读取星落对话消息。');
  }
  return FETCH_FAILED;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function matchesTargetRecord(r, sfId, sfDbId) {
  if (!r || typeof r !== 'object') return false;
  const hasRecDbId = r.db_id !== undefined && r.db_id !== null && r.db_id !== '' && Number.isFinite(Number(r.db_id));
  if (sfDbId !== null && hasRecDbId) {
    return Number(r.db_id) === sfDbId;
  }
  const hasRecMsgId = r.message_id !== undefined && r.message_id !== null && r.message_id !== '' && Number.isFinite(Number(r.message_id));
  return hasRecMsgId && Number(r.message_id) === sfId;
}

async function readTargetRecord(reader, sfId, sfDbId) {
  for (const query of [String(sfId), sfId]) {
    try {
      const res = await reader(query, { include_swipes: true });
      if (Array.isArray(res) && res.length) {
        const hit = res.find(r => matchesTargetRecord(r, sfId, sfDbId)) ?? null;
        if (hit) return hit;
      }
    } catch { }
  }
  const all = await fetchStarfallMessages({ throwOnError: true });
  return all.find(r => matchesTargetRecord(r, sfId, sfDbId)) ?? null;
}

function normalizeMessage(rec, fallbackIndex, existingByKey, uidMap) {
  const mes = typeof rec?.message === 'string' ? rec.message : (typeof rec?.mes === 'string' ? rec.mes : '');
  const isUser = typeof rec?.is_user === 'boolean' ? rec.is_user : rec?.role === 'user';
  const isSystem = typeof rec?.is_system === 'boolean' ? rec.is_system : rec?.role === 'system';
  const swipeId = Number.isInteger(Number(rec?.swipe_id)) && Number(rec.swipe_id) >= 0 ? Number(rec.swipe_id) : 0;
  const hasSwipes = Array.isArray(rec?.swipes);
  const swipes = hasSwipes ? clone(rec.swipes) : undefined;
  const swipeInfo = Array.isArray(rec?.swipe_info) ? clone(rec.swipe_info) : undefined;
  const sfId = rec?.message_id !== undefined && Number.isInteger(Number(rec.message_id)) && Number(rec.message_id) >= 0
    ? Number(rec.message_id)
    : fallbackIndex;
  const sfDbId = rec?.db_id !== undefined && rec?.db_id !== null && Number.isFinite(Number(rec.db_id))
    ? Number(rec.db_id)
    : null;
  const sfUidKey = sfDbId !== null ? `db:${sfDbId}` : `id:${sfId}`;
  const existing = existingByKey.get(sfUidKey);
  const extra = rec?.extra && typeof rec.extra === 'object' ? clone(rec.extra) : {};
  const persistedUid = uidMap[sfUidKey] ?? existing?.extra?.[KEY]?.id ?? extra?.[KEY]?.id ?? null;
  if (persistedUid) {
    extra[KEY] = { ...(extra[KEY] || {}), id: persistedUid };
    uidMap[sfUidKey] = persistedUid;
  }
  const name = typeof rec?.name === 'string' ? rec.name : '';
  // Update existing message object in place so WeakMap floor identity survives syncChat().
  if (existing) {
    existing.is_user = Boolean(isUser);
    existing.is_system = Boolean(isSystem);
    existing.mes = mes;
    existing.name = name;
    existing.swipe_id = swipeId;
    if (hasSwipes) existing.swipes = swipes;
    else delete existing.swipes;
    if (swipeInfo) existing.swipe_info = swipeInfo;
    else delete existing.swipe_info;
    existing.extra = extra;
    existing.__sfId = sfId;
    existing.__sfDbId = sfDbId;
    existing.__sfUidKey = sfUidKey;
    existing.__sfSyncedMes = mes;
    return existing;
  }
  return {
    is_user: Boolean(isUser),
    is_system: Boolean(isSystem),
    mes,
    name,
    swipe_id: swipeId,
    ...(hasSwipes ? { swipes } : {}),
    ...(swipeInfo ? { swipe_info: swipeInfo } : {}),
    extra,
    __sfId: sfId,
    __sfDbId: sfDbId,
    __sfUidKey: sfUidKey,
    __sfSyncedMes: mes,
  };
}

export function createStarfallHost({ verifyTimeoutMs = 4000, verifyBatchTimeoutMs = 5000, verifyPollMs = 120 } = {}) {
  const storage = createStorageManager();
  const eventSource = createEventEmitter();
  const baseEvents = {
    APP_READY: 'APP_READY',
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
  };
  const eventTypes = Object.assign({}, baseEvents, globalThis.tavern_events || {});
  const dirtyMessages = new Map();
  let uidMap = {};
  let loadedChatId = null;
  let lastMetaBackup = { chatId: null, hadKey: false, value: null };
  let confirmedMeta = { chatId: null, hadKey: false, value: null };
  let hasPendingConflict = () => false;

  const readMetaSnapshot = chatId => {
    const metaKey = `${META_PREFIX}${chatId}`;
    let raw = null;
    try { raw = globalThis.localStorage?.getItem?.(metaKey); } catch { }
    const hadKey = raw !== null && raw !== undefined;
    const value = hadKey ? readJson(metaKey, {}) : {};
    return { chatId, hadKey, value: clone(value) };
  };

  const writeMetaSnapshot = (chatId, hadKey, value) => {
    const metaKey = `${META_PREFIX}${chatId}`;
    try {
      if (!hadKey) {
        globalThis.localStorage?.removeItem?.(metaKey);
        storage.flush(true);
      } else {
        storage.writeJson(metaKey, clone(value || {}), true);
      }
    } catch { }
  };

  const restoreLastMeta = chatId => {
    if (lastMetaBackup.chatId !== chatId) return;
    const backup = lastMetaBackup;
    lastMetaBackup = { chatId: null, hadKey: false, value: null };
    writeMetaSnapshot(chatId, backup.hadKey, backup.value);
  };

  const storedSettings = readJson(SETTINGS_KEY, null);
  const initialPluginSettings = storedSettings ?? {
    characterRevisionEnabled: false,
    showLauncher: false,
    historyDetection: false,
  };
  if (!storedSettings) storage.writeJson(SETTINGS_KEY, initialPluginSettings);

  const resolveChatId = () => {
    const id = globalThis.SillyTavern?.getCurrentChatId?.() || globalThis.SillyTavern?.chatId || globalThis.SillyTavern?.getContext?.()?.chatId;
    return id ? String(id) : 'default';
  };

  const context = {
    chatId: resolveChatId(),
    characterId: 0,
    groupId: null,
    name1: '',
    name2: '',
    characters: [],
    chat: [],
    chatMetadata: {},
    extensionSettings: { [KEY]: initialPluginSettings },
    eventSource,
    eventTypes,
    getCurrentChatId: () => context.chatId,
    saveSettingsDebounced() {
      const ok = storage.writeJson(SETTINGS_KEY, context.extensionSettings?.[KEY] ?? {});
      if (!ok) globalThis.toast?.('error', '本地存储写入失败，规则或设置可能未保存。');
    },
    substituteParamsExtended(macro) {
      if (/^\{\{user\}\}$/i.test(macro)) return context.name1 || '';
      if (/^\{\{char\}\}$/i.test(macro)) return context.name2 || '';
      const randMatch = macro.match(/^\{\{random::([^{}]+)\}\}$/i);
      if (randMatch) {
        const choices = randMatch[1].split('::');
        return choices[Math.floor(Math.random() * choices.length)] ?? '';
      }
      if (typeof globalThis.substituteParams === 'function') return globalThis.substituteParams(macro);
      return String(macro ?? '');
    },
    updateMessageBlock(messageId, message) {
      dirtyMessages.set(messageId, message);
      const uid = message?.extra?.[KEY]?.id;
      if (uid && message.__sfUidKey) {
        uidMap[message.__sfUidKey] = uid;
        storage.writeJson(`${UIDS_PREFIX}${context.chatId}`, uidMap);
      }
    },
    persistMetadata() {
      const hasMeta = Boolean(context.chatMetadata && Object.keys(context.chatMetadata).length);
      writeMetaSnapshot(context.chatId, hasMeta, context.chatMetadata || {});
      confirmedMeta = readMetaSnapshot(context.chatId);
      if (lastMetaBackup.chatId === context.chatId) {
        lastMetaBackup = { chatId: null, hadKey: false, value: null };
      }
    },
    async saveChat() {
      for (const message of context.chat) {
        const uid = message?.extra?.[KEY]?.id;
        if (uid && message.__sfUidKey) uidMap[message.__sfUidKey] = uid;
      }
      storage.writeJson(`${UIDS_PREFIX}${context.chatId}`, uidMap);
      const metaKey = `${META_PREFIX}${context.chatId}`;
      let rawPrev = null;
      try { rawPrev = globalThis.localStorage?.getItem?.(metaKey); } catch { }
      lastMetaBackup = {
        chatId: context.chatId,
        hadKey: rawPrev !== null && rawPrev !== undefined,
        value: rawPrev ? readJson(metaKey, {}) : null,
      };
      storage.writeJson(metaKey, context.chatMetadata || {}, true);
      if (!dirtyMessages.size) {
        if (!hasPendingConflict(context.chatId)) confirmedMeta = readMetaSnapshot(context.chatId);
        return true;
      }
      const updates = [...dirtyMessages.values()]
        .filter(m => m && m.mes !== m.__sfSyncedMes)
        .map(m => ({
          message_id: m.__sfId,
          ...(m.__sfDbId !== null && m.__sfDbId !== undefined ? { db_id: m.__sfDbId } : {}),
          message: m.mes,
        }));
      try {
        if (!updates.length) {
          if (!hasPendingConflict(context.chatId)) confirmedMeta = readMetaSnapshot(context.chatId);
          return true;
        }
        if (typeof globalThis.setChatMessages === 'function') {
          await globalThis.setChatMessages(updates, { refresh: 'affected' });
        } else if (typeof globalThis.setChatMessage === 'function') {
          for (const item of updates) await globalThis.setChatMessage(item.message, item.message_id, { refresh: 'affected' });
        }
      } finally {
        dirtyMessages.clear();
      }
      return true;
    },
  };

  const syncChat = async ({ strict = false } = {}) => {
    const nextChatId = resolveChatId();
    const stCtx = globalThis.SillyTavern?.getContext?.() || {};
    const chatChanged = nextChatId !== loadedChatId;
    const rawRecords = await fetchStarfallMessages({ throwOnError: strict });

    context.chatId = nextChatId;
    context.name1 = stCtx.name1 ?? globalThis.SillyTavern?.name1 ?? '';
    context.name2 = stCtx.name2 ?? globalThis.SillyTavern?.name2 ?? '';
    context.characters = Array.isArray(stCtx.characters) ? stCtx.characters : (context.name2 ? [{ name: context.name2, avatar: '' }] : []);

    if (chatChanged) {
      loadedChatId = nextChatId;
      dirtyMessages.clear();
      uidMap = readJson(`${UIDS_PREFIX}${nextChatId}`, {});
      const snapshot = readMetaSnapshot(nextChatId);
      context.chatMetadata = clone(snapshot.value);
      confirmedMeta = hasPendingConflict(nextChatId)
        ? { chatId: null, hadKey: false, value: null }
        : snapshot;
    }

    if (rawRecords === FETCH_FAILED) {
      if (chatChanged) context.chat = [];
      return context;
    }

    const existingByKey = new Map();
    if (!chatChanged) {
      for (const msg of context.chat) {
        if (msg?.__sfUidKey) existingByKey.set(msg.__sfUidKey, msg);
      }
    }

    const nextChat = [];
    rawRecords.forEach((rec, index) => {
      if (!rec || typeof rec !== 'object') return;
      const normalized = normalizeMessage(rec, index, existingByKey, uidMap);
      const slot = normalized.__sfId <= 100000 ? normalized.__sfId : index;
      nextChat[slot] = normalized;
    });
    for (let i = 0; i < nextChat.length; i++) {
      if (nextChat[i] === undefined) nextChat[i] = null;
    }
    context.chat = nextChat;
    storage.writeJson(`${UIDS_PREFIX}${nextChatId}`, uidMap);
    return context;
  };

  const assertSameChat = chatId => {
    if (resolveChatId() !== chatId) {
      throw new SaveConflictError('diverged', '当前聊天已切换，无法确认保存结果。');
    }
  };

  const findRoundTargetMessage = (chat, round) => {
    if (!Array.isArray(chat) || !round) return null;
    if (round.messageUid) {
      const uidMatches = chat.filter(m => m?.extra?.[KEY]?.id === round.messageUid);
      if (uidMatches.length === 1) return uidMatches[0];
      if (uidMatches.length > 1) return null;
    }
    if (Number.isInteger(round.messageId) && round.messageId >= 0 && round.messageId < chat.length) {
      const candidate = chat[round.messageId];
      if (!candidate) return null;
      if (round.role && messageRole(candidate) !== round.role) return null;
      return candidate;
    }
    return null;
  };

  const reconcileMetadataAfterConflict = (chatId = context.chatId) => {
    if (lastMetaBackup.chatId === chatId) {
      lastMetaBackup = { chatId: null, hadKey: false, value: null };
    }
    const currentSnapshot = readMetaSnapshot(chatId);
    const preservedDrafts = (currentSnapshot.value?.[KEY]?.rounds ?? []).filter(round => {
      if (!hasUnappliedManualEdits(round?.groups) || typeof round?.expectedKey !== 'string') return false;
      const msg = findRoundTargetMessage(context.chat, round);
      return Boolean(msg && textKey(msg.mes) === round.expectedKey);
    });
    const mergePreserved = (baseMeta, hadKey) => {
      const next = hadKey ? clone(baseMeta || {}) : {};
      if (preservedDrafts.length) {
        const plugin = next[KEY] ??= { formatVersion: 1, rounds: [] };
        let rounds = Array.isArray(plugin.rounds) ? [...plugin.rounds] : [];
        for (const draftRound of preservedDrafts) {
          const existing = rounds.find(item => item?.id === draftRound.id);
          if (existing && hasUnappliedManualEdits(existing.groups)) continue;
          rounds = upsertRound(rounds, clone(draftRound));
          plugin.total = Math.max(plugin.total ?? 0, draftRound.number ?? 0);
        }
        plugin.rounds = rounds;
      }
      return next;
    };
    if (confirmedMeta.chatId === chatId) {
      const restored = mergePreserved(confirmedMeta.value, confirmedMeta.hadKey);
      if (restored?.[KEY] && Array.isArray(restored[KEY].rounds)) {
        restored[KEY].rounds = restored[KEY].rounds.filter(round => {
          if (typeof round?.expectedKey !== 'string') return true;
          const msg = findRoundTargetMessage(context.chat, round);
          return Boolean(msg && textKey(msg.mes) === round.expectedKey);
        });
        if (!restored[KEY].rounds.length && !preservedDrafts.length) {
          delete restored[KEY];
        }
      }
      const hadKey = Object.keys(restored).length > 0;
      context.chatMetadata = restored;
      writeMetaSnapshot(chatId, hadKey, restored);
      confirmedMeta = { chatId, hadKey, value: clone(restored) };
      return context.chatMetadata;
    }
    const meta = currentSnapshot.hadKey ? clone(currentSnapshot.value || {}) : {};
    if (meta?.[KEY] && Array.isArray(meta[KEY].rounds)) {
      meta[KEY].rounds = meta[KEY].rounds.filter(round => {
        if (typeof round?.expectedKey !== 'string') return true;
        const msg = findRoundTargetMessage(context.chat, round);
        return Boolean(msg && textKey(msg.mes) === round.expectedKey);
      });
    }
    context.chatMetadata = meta;
    writeMetaSnapshot(chatId, currentSnapshot.hadKey, meta);
    confirmedMeta = { chatId, hadKey: currentSnapshot.hadKey, value: clone(meta) };
    return context.chatMetadata;
  };

  const verifyStarfallSave = async (c, round, text, before, requireRecord = false, options = {}) => {
    assertSameChat(c.chatId);
    const savedMeta = readJson(`${META_PREFIX}${c.chatId}`, {});
    const expected = options.expectedMeta ?? c.chatMetadata?.[KEY];
    const expectedRecord = expected?.rounds?.find(item => item.id === round.id);
    const savedRecord = savedMeta?.[KEY]?.rounds?.find(item => item.id === round.id);
    const recordMatches = Boolean(expectedRecord && savedRecord) &&
      JSON.stringify(savedRecord) === JSON.stringify(expectedRecord) &&
      JSON.stringify(savedMeta?.[KEY]) === JSON.stringify(expected);
    const mode = options.mode ?? (before === undefined ? 'review-status' : 'body');
    if (requireRecord) {
      if (!recordMatches) throw new SaveConflictError('old', '本地记录尚未保存这次检测或审阅状态。');
      confirmedMeta = readMetaSnapshot(c.chatId);
      return { metadata: savedMeta };
    }
    if (!recordMatches && mode === 'review-status') {
      throw new SaveConflictError('old', '本地记录尚未保存这次审阅状态。');
    }

    const msg = c.chat[round.messageId] ?? (c.chat ?? []).find(m => m?.extra?.[KEY]?.id === round.messageUid);
    const sfId = msg?.__sfId ?? round.messageId;
    const sfDbId = msg?.__sfDbId ?? null;
    const reader = globalThis.getChatMessagesAsync ?? globalThis.getChatMessages;
    if (typeof reader !== 'function') {
      if (!msg || msg.mes !== text) throw new SaveConflictError(msg?.mes === before ? 'old' : 'diverged', '正文保存状态未确认。');
      if (!recordMatches) throw new SaveConflictError('diverged', '本地记录与正文不一致。');
      msg.__sfSyncedMes = text;
      confirmedMeta = readMetaSnapshot(c.chatId);
      return { metadata: savedMeta };
    }

    const shouldPoll = mode !== 'review-status' && text !== before;
    const deadline = Date.now() + (shouldPoll ? Math.max(0, verifyTimeoutMs) : 0);
    while (true) {
      assertSameChat(c.chatId);
      let targetRec;
      try {
        targetRec = await readTargetRecord(reader, sfId, sfDbId);
      } catch (err) {
        assertSameChat(c.chatId);
        throw err;
      }
      assertSameChat(c.chatId);
      if (!targetRec) throw new SaveConflictError('diverged', '星落中未找到对应楼层消息。');
      if (round.role) {
        const recRole = (typeof targetRec.is_system === 'boolean' && targetRec.is_system) || targetRec.role === 'system'
          ? 'system'
          : ((typeof targetRec.is_user === 'boolean' ? targetRec.is_user : targetRec.role === 'user') ? 'user' : 'assistant');
        if (recRole !== round.role) throw new SaveConflictError('diverged', '星落消息角色已变化。');
      }
      const savedText = typeof targetRec.message === 'string' ? targetRec.message : targetRec.mes;
      if (savedText === text) {
        if (msg) msg.__sfSyncedMes = text;
        if (!recordMatches) throw new SaveConflictError('diverged', '本地记录尚未与正文同步。');
        confirmedMeta = readMetaSnapshot(c.chatId);
        return { metadata: savedMeta };
      }
      if (savedText !== before) {
        throw new SaveConflictError('diverged', '星落里的正文已变化，请核对。');
      }
      const remaining = deadline - Date.now();
      if (!shouldPoll || remaining <= 0) {
        if (shouldPoll) restoreLastMeta(c.chatId);
        throw new SaveConflictError('old', '星落尚未保存这次修改。');
      }
      await sleep(Math.min(verifyPollMs, remaining));
    }
  };

  const verifyStarfallBatchSave = async (c, plan, expectedMeta, { serverBaseMeta, serverBaseMetaKnown = false } = {}) => {
    assertSameChat(c.chatId);
    const savedMetaRoot = readJson(`${META_PREFIX}${c.chatId}`, {});
    const savedMeta = savedMetaRoot?.[KEY] ?? null;
    const metaIsExpected = JSON.stringify(savedMeta) === JSON.stringify(expectedMeta ?? null);

    const items = plan?.items ?? [];
    if (!items.length) {
      confirmedMeta = readMetaSnapshot(c.chatId);
      return { metadata: { [KEY]: savedMeta }, messages: [] };
    }
    const recRoleOf = r => ((typeof r?.is_system === 'boolean' && r.is_system) || r?.role === 'system')
      ? 'system'
      : ((typeof r?.is_user === 'boolean' ? r.is_user : r?.role === 'user') ? 'user' : 'assistant');

    const deadline = Date.now() + Math.max(0, verifyBatchTimeoutMs);
    while (true) {
      assertSameChat(c.chatId);
      let rawRecords;
      try {
        rawRecords = await fetchStarfallMessages({ throwOnError: true });
      } catch (err) {
        assertSameChat(c.chatId);
        throw err;
      }
      assertSameChat(c.chatId);
      let allAfter = true;
      let allBefore = true;
      const resolvedLocalMsgs = [];
      for (const item of items) {
        const localMsg = item.liveMessage
          ?? (item.messageUid ? (c.chat ?? []).find(m => m?.extra?.[KEY]?.id === item.messageUid) : null)
          ?? c.chat?.[item.messageId]
          ?? null;
        const sfId = localMsg?.__sfId ?? item.messageId;
        const sfDbId = localMsg?.__sfDbId ?? null;
        const targetRec = rawRecords.find(r => matchesTargetRecord(r, sfId, sfDbId));
        if (!targetRec) throw new SaveConflictError('diverged', `${item.floorLabel ?? ''} 星落中未找到对应楼层消息。`);
        if (item.role && recRoleOf(targetRec) !== item.role) {
          throw new SaveConflictError('diverged', `${item.floorLabel ?? ''} 星落消息角色已变化。`);
        }
        const savedText = typeof targetRec.message === 'string' ? targetRec.message : targetRec.mes;
        const isAfter = savedText === item.after;
        const isBefore = savedText === item.before;
        if (!isAfter) allAfter = false;
        if (!isBefore) allBefore = false;
        if (!isAfter && !isBefore) {
          throw new SaveConflictError('diverged', `${item.floorLabel ?? ''} 星落正文已出现第三方修改。`);
        }
        resolvedLocalMsgs.push({ localMsg, after: item.after });
      }
      if (allAfter) {
        if (!metaIsExpected) throw new SaveConflictError('diverged', '星落正文与本地保存状态不一致。');
        for (const { localMsg, after } of resolvedLocalMsgs) {
          if (localMsg) localMsg.__sfSyncedMes = after;
        }
        confirmedMeta = readMetaSnapshot(c.chatId);
        return { metadata: { [KEY]: savedMeta }, messages: rawRecords };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        assertSameChat(c.chatId);
        if (allBefore && items.length > 0 && resolvedLocalMsgs.length === items.length) {
          restoreLastMeta(c.chatId);
          throw new SaveConflictError('old', '星落仍为修改前旧稿。');
        }
        throw new SaveConflictError('diverged', '星落正文与本地保存状态不一致。');
      }
      await sleep(Math.min(verifyPollMs, remaining));
    }
  };

  return {
    context,
    syncChat,
    verifyStarfallSave,
    verifyStarfallBatchSave,
    storage,
    reconcileMetadataAfterConflict,
    setHasPendingConflict: fn => { hasPendingConflict = typeof fn === 'function' ? fn : () => false; },
  };
}

function setupExportModal(ui) {
  const modal = createSubmodal(ui.dialog, {
    id: 'tr-sf-export-modal',
    title: '导出规则集',
    closeLabel: '关闭导出规则集',
    closeAction: 'cancel-sf-export',
    onEvent: {
      click: async e => {
        const btn = e.target.closest?.('button');
        if (!btn) return;
        if (btn.dataset.action === 'cancel-sf-export') { modal.close(); return; }
        if (btn.dataset.action === 'sf-copy-export') {
          const area = modal.querySelector('.tr-sf-export-text');
          const text = area?.value ?? '';
          try {
            if (globalThis.navigator?.clipboard?.writeText) {
              await globalThis.navigator.clipboard.writeText(text);
              ui.say('规则 JSON 已复制到剪贴板。');
              globalThis.toast?.('success', '规则 JSON 已复制到剪贴板');
              return;
            }
          } catch { }
          area?.focus?.();
          area?.select?.();
          ui.say('已选中全部文本，请按 Ctrl+C 复制。');
        }
      },
      input: () => { },
      change: () => { },
      submit: () => { },
    },
  });
  const openExport = () => {
    const store = ruleStore(ui);
    const settings = ui.c.settings();
    const payload = store.scope === 'character'
      ? { rules: store.rules, ruleGroups: store.groups, ungroupedEnabled: store.ungroupedEnabled, ruleExecution: 'review' }
      : settings;
    const text = stringifyRuleSet(payload);
    const escText = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const filename = payload.activeBodyPresetName
      ? `${payload.activeBodyPresetName.replace(/[\\/:*?"<>|]/g, '_')}.json`
      : `${store.exportPrefix}-${new Date().toISOString().slice(0, 10)}.json`;
    modal.querySelector('.tr-modal-body').innerHTML = `<p class="tr-meta">已导出 ${store.rules.length} 条规则（不含聊天记录）。点击下方按钮复制，或尝试下载保存。</p><textarea class="tr-sf-export-text" readonly>${escText}</textarea><div class="tr-form-actions">${button('关闭', 'data-action="cancel-sf-export"')}${button('复制 JSON', 'class="tr-primary" data-action="sf-copy-export"')}</div>`;
    if (!modal.open) modal.showModal();
    try {
      const url = URL.createObjectURL(new Blob([text], { type: 'application/json;charset=utf-8' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch { }
  };
  return { modal, openExport };
}

function injectSyncNavButton(ui) {
  if (ui.screen !== 'review') return;
  const nav = ui.dialog.querySelector('.tr-head nav');
  if (!nav || nav.querySelector('[data-action="sf-sync"]')) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'tr-sf-sync-nav';
  btn.dataset.action = 'sf-sync';
  btn.textContent = '同步';
  nav.prepend(btn);
}

export async function initStarfall() {
  if (globalThis.__TR_STARFALL_INSTANCE__) return globalThis.__TR_STARFALL_INSTANCE__;
  globalThis.__TR_REGEX_RUNNER__ = collectRegex;
  ensureSessionStorage();
  ensureViewportMeta();
  injectStarfallStyles();

  let activeUI = null;
  let pendingConfirm = null;
  globalThis.confirm = message => {
    const text = String(message ?? '');
    const now = Date.now();
    if (pendingConfirm && pendingConfirm.message === text && now - pendingConfirm.at <= 5000) {
      pendingConfirm = null;
      activeUI?.ruleModal?.querySelector?.('.tr-sf-confirm-tip')?.remove?.();
      return true;
    }
    pendingConfirm = { message: text, at: now };
    const tip = `${text}（5 秒内再次点击即可确认）`;
    activeUI?.say(tip, true);
    if (activeUI?.ruleModal?.open) {
      const body = activeUI.ruleModal.querySelector('.tr-modal-body');
      if (body) {
        let box = body.querySelector('.tr-sf-confirm-tip');
        if (!box) { box = document.createElement('p'); box.className = 'tr-sf-confirm-tip'; body.prepend(box); }
        box.textContent = tip;
      }
    }
    globalThis.toast?.('warning', tip);
    return false;
  };

  if (typeof document !== 'undefined') {
    let sizer = document.getElementById('tr-sf-sizer');
    if (!sizer) {
      sizer = document.createElement('div');
      sizer.id = 'tr-sf-sizer';
      sizer.setAttribute('aria-hidden', 'true');
      sizer.textContent = '\u00a0';
      document.body.append(sizer);
    }
    const sw = Number(globalThis.screen?.width) || 0;
    const sh = Number(globalThis.screen?.height) || 0;
    const targetW = sw >= 300 ? Math.min(464, Math.max(320, Math.floor(sw - 28))) : 464;
    const targetH = sh >= 400 ? Math.min(640, Math.max(480, Math.floor(sh - 140))) : 640;
    sizer.style.width = `${targetW}px`;
    sizer.style.height = `${targetH}px`;
  }

  const host = createStarfallHost();
  const c = new RevisionController(() => host.context, host.verifyStarfallSave, { verifyBatchSave: host.verifyStarfallBatchSave });
  host.setHasPendingConflict(chatId => Boolean(
    c.pendingByChat.has(JSON.stringify([host.context.groupId ?? null, host.context.characterId ?? null, chatId]))
  ));
  c.resolvePendingWithServer = async () => {
    if (c.busy) throw new Error('正在处理，请稍候。');
    const pending = c.pendingSave;
    if (!pending || pending.chatKey !== chatKey(host.context)) throw new Error('当前聊天没有待解除的保存冲突。');
    c.busy = true;
    c.onChange({ type: 'busy' });
    try {
      await host.syncChat({ strict: true });
      if (chatKey(host.context) !== pending.chatKey) {
        throw new Error('当前聊天已切换，无法解除保存冲突。');
      }
      host.reconcileMetadataAfterConflict(host.context.chatId);
      c.runtimeRounds.clear();
      c.resetBaseline(host.context);
      c.pendingSave = null;
      c.savePendingState();
      return { reloaded: false };
    } finally {
      c.busy = false;
      c.onChange();
    }
  };
  const ui = new RevisionUI(c, {
    floorSwitcher: true,
    batchReview: true,
    cleanup: true,
    includeUserMessages: true,
    bodyPresets: true,
  });
  activeUI = ui;

  ui.dialog.addEventListener('cancel', e => e.preventDefault());
  const { modal: exportModal, openExport } = setupExportModal(ui);
  ui.exportRules = openExport;

  for (const dialog of [ui.dialog, ui.recoveryModal, ui.ruleModal, ui.groupModal, ui.importModal, ui.scopeModal, ui.sourceModal, ui.presetModal, exportModal]) {
    useNonModalDialog(dialog);
  }

  const isCollapsed = () => Boolean(
    document.hidden ||
    (typeof globalThis.innerWidth === 'number' && globalThis.innerWidth < 50) ||
    (typeof globalThis.innerHeight === 'number' && globalThis.innerHeight < 50)
  );
  const hasOpenSubmodal = () => Boolean(ui.recoveryModal?.open || ui.ruleModal?.open || ui.groupModal?.open || ui.importModal?.open || ui.scopeModal?.open || ui.sourceModal?.open || ui.presetModal?.open || exportModal?.open);
  ui.isMainOpen = () => !isCollapsed() && Boolean(ui.edit || ui.screen !== 'review' || ui.reviewMode !== 'single' || hasOpenSubmodal());

  const originalOpenDetected = ui.openDetected.bind(ui);
  ui.openDetected = async round => {
    if (ui.c.settings().enabled === false) return false;
    let shown;
    if (isCollapsed() && ui.screen === 'review' && ui.reviewMode === 'single' && !ui.edit && !hasOpenSubmodal()) {
      await ui.open(undefined, { force: false, round });
      shown = true;
    } else {
      shown = await originalOpenDetected(round);
    }
    if (shown && isCollapsed() && round?.count && !round.reviewed) {
      globalThis.toast?.('info', `词句修订：检测到 ${round.count} 处可修订内容`);
    }
    return shown;
  };

  const originalRender = ui.render.bind(ui);
  ui.render = () => {
    originalRender();
    injectSyncNavButton(ui);
    if (!ui.isMainOpen() && ui.screen === 'review') ui.onMainClosed?.();
  };

  ui.dialog.addEventListener('click', e => {
    const btn = e.target.closest?.('button');
    const action = btn?.dataset?.action;
    if (!btn || !action) return;
    if (action === 'export-rules') {
      e.preventDefault();
      e.stopPropagation();
      ui.closePopoverMenu?.(false);
      ui.run(() => openExport());
      return;
    }
    if (action === 'sf-sync') {
      e.preventDefault();
      e.stopPropagation();
      ui.run(async () => {
        const prev = ui.targetFloor();
        await host.syncChat();
        if (ui.batchSession) ui.batchSession.snapshotDirty = true;
        if (ui.cleanupSession) ui.cleanupSession.snapshotDirty = true;
        if (ui.reviewMode === 'single') {
          const includeUser = c.includeUserFor('single');
          const prevOk = prev !== null && prev >= 0 && c.isInspectableMessage(host.context.chat[prev], { mode: 'single', includeUser });
          const target = prevOk ? prev : c.latestEligibleMessage('single', { allowUndoable: true });
          await ui.open(target >= 0 ? target : undefined, { force: false });
        } else {
          ui.render();
        }
        ui.say('已同步星落最新对话。');
      });
      return;
    }
    if (action === 'switch-mode' && (btn.dataset.mode === 'batch' || btn.dataset.mode === 'cleanup')) {
      if (ui.reviewMode !== btn.dataset.mode) {
        if (ui.batchSession) ui.batchSession.snapshotDirty = true;
        if (ui.cleanupSession) ui.cleanupSession.snapshotDirty = true;
        host.syncChat().catch(() => { });
      }
      return;
    }
    if (action === 'scan' || action === 'scan-latest') {
      e.preventDefault();
      e.stopPropagation();
      ui.run(async () => {
        await host.syncChat();
        const includeUser = c.includeUserFor('single');
        if (action === 'scan-latest') {
          const latest = c.latestEligibleMessage('single');
          if (latest < 0) throw new Error(includeUser ? '当前没有可检测的消息。' : '当前没有可检测的 AI 回复。');
          ui.panelTarget = c.captureTarget(latest, { includeUser });
          ui.panelRoundId = null;
        } else {
          if (!ui.panelTarget) throw new Error('本次面板没有可重新检测的楼层。');
        }
        ui.edit = null;
        await ui.detectPanelTarget();
      });
    }
  }, true);

  ui.autoDetection = attachAutoDetection(c, ui);

  let eventTail = Promise.resolve();
  const enqueueEvent = (eventKey, fn) => {
    const eventName = host.context.eventTypes[eventKey];
    if (!eventName || typeof globalThis.eventOn !== 'function') return;
    globalThis.eventOn(eventName, (...args) => {
      eventTail = eventTail.then(() => fn(eventName, ...args)).catch(() => { });
    });
  };
  const waitForWrites = async () => {
    while (c.busy) {
      await c.writeTail.catch(() => { });
      if (c.busy) await sleep(20);
    }
    await c.writeTail.catch(() => { });
  };
  const snapshotMessages = () => (host.context.chat ?? []).map(m => (m ? `${m.__sfUidKey}\0${m.mes}` : ''));

  enqueueEvent('GENERATION_STARTED', async (ev, ...args) => {
    await host.context.eventSource.emit(ev, ...args);
  });
  for (const key of ['CHAT_CHANGED', 'CHAT_LOADED']) {
    const eventName = host.context.eventTypes[key];
    if (!eventName || typeof globalThis.eventOn !== 'function') continue;
    globalThis.eventOn(eventName, (...args) => {
      if (c.generation) c.endGeneration();
      eventTail = eventTail.then(async () => {
        await waitForWrites();
        await host.syncChat();
        await host.context.eventSource.emit(host.context.eventTypes.CHAT_CHANGED, ...args);
        try { await ui.open(); } catch (err) { if (c.pendingSave) ui.say(err.message, true); }
      }).catch(() => { });
    });
  }
  for (const key of ['GENERATION_ENDED', 'GENERATION_STOPPED']) {
    const eventName = host.context.eventTypes[key];
    if (!eventName || typeof globalThis.eventOn !== 'function') continue;
    globalThis.eventOn(eventName, (...args) => {
      c.endGeneration();
      eventTail = eventTail.then(async () => {
        await waitForWrites();
        await host.syncChat();
        if (ui.batchSession) ui.batchSession.snapshotDirty = true;
        if (ui.cleanupSession) ui.cleanupSession.snapshotDirty = true;
        await host.context.eventSource.emit(eventName, ...args);
      }).catch(() => { });
    });
  }
  for (const key of ['CHARACTER_MESSAGE_RENDERED', 'MESSAGE_RECEIVED', 'MESSAGE_SWIPED', 'MESSAGE_EDITED', 'MESSAGE_UPDATED', 'MESSAGE_DELETED']) {
    enqueueEvent(key, async (ev, ...args) => {
      await waitForWrites();
      const beforeSnap = key === 'MESSAGE_UPDATED' ? snapshotMessages() : null;
      await host.syncChat();
      const changed = beforeSnap !== null && JSON.stringify(beforeSnap) !== JSON.stringify(snapshotMessages());
      if (ui.batchSession) ui.batchSession.snapshotDirty = true;
      if (ui.cleanupSession) ui.cleanupSession.snapshotDirty = true;
      let mappedArgs = args;
      if (['CHARACTER_MESSAGE_RENDERED', 'MESSAGE_RECEIVED', 'MESSAGE_SWIPED'].includes(key) && args[0] === undefined) {
        const latest = c.latestReply();
        if (latest >= 0) mappedArgs = [latest];
      }
      await host.context.eventSource.emit(ev, ...mappedArgs);
      if (key === 'MESSAGE_UPDATED' && changed && !c.busy) c.onChange();
    });
  }

  if (typeof globalThis.replaceScriptButtons === 'function') {
    try { globalThis.replaceScriptButtons([]); } catch { }
  }

  const flushOnLeave = () => host.storage.flush(true);
  const flushOnVisibility = () => { if (document?.hidden) host.storage.flush(true); };
  globalThis.addEventListener?.('pagehide', flushOnLeave);
  globalThis.addEventListener?.('beforeunload', flushOnLeave);
  if (typeof document !== 'undefined') document.addEventListener?.('visibilitychange', flushOnVisibility);

  await host.syncChat();
  try {
    await ui.open();
  } catch (err) {
    if (!c.pendingSave) throw err;
    ui.say(err.message, true);
  }

  const instance = { host, controller: c, ui };
  globalThis.__TR_STARFALL_INSTANCE__ = instance;
  return instance;
}

if (typeof document !== 'undefined' && !globalThis.__TR_STARFALL_NO_AUTO_INIT__) {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { initStarfall().catch(console.error); }, { once: true });
  } else {
    initStarfall().catch(console.error);
  }
}
