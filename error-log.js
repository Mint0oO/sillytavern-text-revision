export const PLUGIN_VERSION = '1.0.0';
export const ERROR_LOG_STORAGE_KEY = 'text-revision-error-log-v1';

const MAX_ENTRIES_PER_SESSION = 30;
const MAX_MESSAGE_LEN = 400;
const MAX_STACK_LEN = 1200;
const MAX_STACK_LINES = 12;
const MAX_META_VALUE_LEN = 120;
const MAX_META_KEYS = 8;
const MAX_UA_LEN = 200;

const IGNORED_ERROR_NAMES = new Set(['DetectionCancelledError', 'AutoCommitDeferredError']);
const UNEXPECTED_RUNTIME_ERROR_NAMES = new Set(['TypeError', 'ReferenceError', 'RangeError', 'URIError', 'EvalError', 'DOMException']);
const SENSITIVE_META_KEY = /token|auth|cookie|header|secret|password|key|body|content|text|mes|before|after|base|prompt|worlddata|payload/i;

const loggedErrors = new WeakSet();
let sessionSeq = 0;
let entrySeq = 0;

function defaultGetStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function defaultGetNow() {
  return Date.now();
}

function toIso(nowValue) {
  const date = typeof nowValue === 'number' ? new Date(nowValue) : nowValue instanceof Date ? nowValue : new Date();
  if (Number.isNaN(date.getTime())) return new Date().toISOString();
  return date.toISOString();
}

function truncate(value, maxLen) {
  const str = String(value ?? '');
  if (str.length <= maxLen) return str;
  return `${str.slice(0, maxLen - 1)}…`;
}

function normalizeStack(stack) {
  if (typeof stack !== 'string' || !stack) return '';
  const lines = stack.split(/\r?\n/).slice(0, MAX_STACK_LINES).join('\n');
  return truncate(lines, MAX_STACK_LEN);
}

function sanitizeMeta(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(meta)) {
    if (count >= MAX_META_KEYS) break;
    if (!k || SENSITIVE_META_KEY.test(k)) continue;
    if (v === null || v === undefined) continue;
    if (typeof v === 'string') {
      out[k] = truncate(v, MAX_META_VALUE_LEN);
      count += 1;
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
      count += 1;
    } else if (typeof v === 'boolean') {
      out[k] = v;
      count += 1;
    }
  }
  return count > 0 ? out : null;
}

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const source = typeof raw.source === 'string' && raw.source ? truncate(raw.source, 80) : 'unknown';
  const name = typeof raw.name === 'string' && raw.name ? truncate(raw.name, 80) : 'Error';
  const message = truncate(raw.message ?? '', MAX_MESSAGE_LEN);
  const stack = normalizeStack(raw.stack ?? '');
  const time = typeof raw.time === 'string' && raw.time ? raw.time : '';
  const id = typeof raw.id === 'string' && raw.id ? raw.id : `err-${++entrySeq}`;
  const meta = sanitizeMeta(raw.meta);
  return { id, time, source, name, message, stack, meta };
}

function normalizeSession(raw, fallbackVersion) {
  if (!raw || typeof raw !== 'object') return null;
  const entries = Array.isArray(raw.entries)
    ? raw.entries.map(normalizeEntry).filter(Boolean).slice(0, MAX_ENTRIES_PER_SESSION)
    : [];
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : `sess-${++sessionSeq}`,
    startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : '',
    env: typeof raw.env === 'string' && raw.env ? raw.env : 'unknown',
    pluginVersion: typeof raw.pluginVersion === 'string' && raw.pluginVersion ? raw.pluginVersion : fallbackVersion,
    entries,
  };
}

function formatEnvLabel(env) {
  if (env === 'sillytavern') return '酒馆原生 (sillytavern)';
  if (env === 'starfall') return '星落酒馆助手 (starfall)';
  return env || 'unknown';
}

export function isUnexpectedRuntimeError(error) {
  if (!error || typeof error !== 'object') return false;
  const name = error.name;
  if (IGNORED_ERROR_NAMES.has(name) || name === 'AbortError') return false;
  return UNEXPECTED_RUNTIME_ERROR_NAMES.has(name);
}

export function markErrorLogged(error) {
  if (error && (typeof error === 'object' || typeof error === 'function')) {
    try {
      loggedErrors.add(error);
    } catch { }
  }
}

export function isErrorLogged(error) {
  if (!error || (typeof error !== 'object' && typeof error !== 'function')) return false;
  try {
    return loggedErrors.has(error);
  } catch {
    return false;
  }
}

export function createErrorLog({ getStorage = defaultGetStorage, getNow = defaultGetNow, pluginVersion = PLUGIN_VERSION } = {}) {
  let state = {
    version: 1,
    current: {
      id: `sess-${Date.now()}-${++sessionSeq}`,
      startedAt: toIso(getNow()),
      env: 'unknown',
      pluginVersion,
      entries: [],
    },
    previous: null,
  };

  function readPersisted() {
    try {
      const storage = getStorage();
      if (!storage || typeof storage.getItem !== 'function') return null;
      const raw = storage.getItem(ERROR_LOG_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  function persist() {
    try {
      const storage = getStorage();
      if (!storage || typeof storage.setItem !== 'function') return;
      try {
        storage.setItem(ERROR_LOG_STORAGE_KEY, JSON.stringify(state));
      } catch {
        // Retry once after dropping previous session on quota errors.
        if (state.previous) {
          const reduced = { ...state, previous: null };
          try {
            storage.setItem(ERROR_LOG_STORAGE_KEY, JSON.stringify(reduced));
            state.previous = null;
          } catch { }
        }
      }
    } catch { }
  }

  function initSession({ env = 'unknown', version = pluginVersion } = {}) {
    const stored = readPersisted();
    const prevCandidate = stored ? normalizeSession(stored.current, version) : null;
    const previous = prevCandidate && prevCandidate.entries.length > 0 ? prevCandidate : null;
    const nowIso = toIso(getNow());
    state = {
      version: 1,
      current: {
        id: `sess-${getNow()}-${++sessionSeq}`,
        startedAt: nowIso,
        env: env || 'unknown',
        pluginVersion: version,
        entries: [],
      },
      previous,
    };
    persist();
    return getSnapshot();
  }

  function recordError(source, error, meta = null) {
    try {
      if (error === null || error === undefined) return null;
      if (typeof error === 'object' && IGNORED_ERROR_NAMES.has(error.name)) return null;
      if (isErrorLogged(error)) return null;
      markErrorLogged(error);

      let name = 'Error';
      let message = '';
      let stack = '';
      if (typeof error === 'string') {
        message = error;
      } else if (typeof error === 'object') {
        name = typeof error.name === 'string' && error.name ? error.name : 'Error';
        message = typeof error.message === 'string' ? error.message : String(error);
        stack = typeof error.stack === 'string' ? error.stack : '';
      } else {
        message = String(error);
      }

      const nowValue = getNow();
      const entry = {
        id: `err-${nowValue}-${++entrySeq}`,
        time: toIso(nowValue),
        source: typeof source === 'string' && source ? truncate(source, 80) : 'unknown',
        name: truncate(name, 80),
        message: truncate(message, MAX_MESSAGE_LEN),
        stack: normalizeStack(stack),
        meta: sanitizeMeta(meta),
      };

      state.current.entries = [entry, ...state.current.entries].slice(0, MAX_ENTRIES_PER_SESSION);
      persist();
      return entry;
    } catch {
      return null;
    }
  }

  function clear() {
    state.current.entries = [];
    state.previous = null;
    try {
      const storage = getStorage();
      if (storage && typeof storage.removeItem === 'function') {
        storage.removeItem(ERROR_LOG_STORAGE_KEY);
      }
    } catch { }
  }

  function getSnapshot() {
    const currentEntries = state.current.entries.map(item => ({ ...item, meta: item.meta ? { ...item.meta } : null }));
    const previous = state.previous
      ? {
          ...state.previous,
          entries: state.previous.entries.map(item => ({ ...item, meta: item.meta ? { ...item.meta } : null })),
        }
      : null;
    const prevCount = previous ? previous.entries.length : 0;
    return {
      pluginVersion: state.current.pluginVersion,
      env: state.current.env,
      current: { ...state.current, entries: currentEntries },
      previous,
      totalCount: currentEntries.length + prevCount,
    };
  }

  return { initSession, recordError, clear, getSnapshot };
}

function formatEntryLines(entry, idx) {
  const lines = [`${idx + 1}. [${entry.time || 'unknown'}] [${entry.source}] ${entry.name}: ${entry.message}`];
  if (entry.meta && Object.keys(entry.meta).length > 0) {
    lines.push(`   meta: ${JSON.stringify(entry.meta)}`);
  }
  if (entry.stack) {
    for (const line of entry.stack.split(/\r?\n/)) {
      lines.push(`   ${line}`);
    }
  }
  return lines;
}

export function formatErrorLogReport(snapshot, { now = Date.now(), userAgent } = {}) {
  const snap = snapshot ?? getErrorLogSnapshot();
  const uaRaw = userAgent !== undefined ? userAgent : (globalThis.navigator?.userAgent ?? '');
  const lines = [
    '=== 词句修订 报错日志 ===',
    `版本: ${snap.pluginVersion || PLUGIN_VERSION}`,
    `环境: ${formatEnvLabel(snap.env)}`,
    `导出时间: ${toIso(now)}`,
  ];
  if (uaRaw) lines.push(`UA: ${truncate(uaRaw, MAX_UA_LEN)}`);

  const sections = [];
  if (snap.current?.entries?.length > 0) {
    sections.push({ title: `[本次运行] (${snap.current.entries.length})`, entries: snap.current.entries });
  }
  if (snap.previous?.entries?.length > 0) {
    sections.push({ title: `[上次刷新前] (${snap.previous.entries.length})`, entries: snap.previous.entries });
  }

  if (sections.length === 0) {
    lines.push('', '暂无报错记录。');
    return lines.join('\n');
  }

  for (const section of sections) {
    lines.push('', section.title);
    section.entries.forEach((entry, idx) => {
      lines.push(...formatEntryLines(entry, idx));
    });
  }
  return lines.join('\n');
}

export const errorLog = createErrorLog();

export function initErrorLogSession(options) {
  return errorLog.initSession(options);
}

export function recordError(source, error, meta) {
  return errorLog.recordError(source, error, meta);
}

export function clearErrorLog() {
  return errorLog.clear();
}

export function getErrorLogSnapshot() {
  return errorLog.getSnapshot();
}
