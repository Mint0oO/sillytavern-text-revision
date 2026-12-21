// History is grouped by message identity and source version. A detection run is
// not a new history slot, and candidate arrays never belong in persisted data.
import { hasUnappliedManualEdits, newId, scopeKey } from './engine.js';
export const HISTORY_FORMAT_VERSION = 2;
export const utf8Bytes = value => new TextEncoder().encode(JSON.stringify(value)).length;
export function textKey(input) {
  if (typeof input !== 'string') return null;
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < input.length; i++) hash = BigInt.asUintN(64, (hash ^ BigInt(input.charCodeAt(i))) * 0x100000001b3n);
  return `${input.length}:${hash.toString(16)}`;
}

export function restoreBase(expected, groups, baseKey, blankLinePatches = []) {
  let current = expected;
  if (Array.isArray(blankLinePatches) && blankLinePatches.length) {
    for (const patch of [...blankLinePatches].sort((a, b) => a.start - b.start)) {
      const inserted = String(patch.inserted ?? '');
      const removed = String(patch.removed ?? '');
      if (current.slice(patch.start, patch.start + inserted.length) !== inserted) return null;
      current = current.slice(0, patch.start) + removed + current.slice(patch.start + inserted.length);
    }
  }
  let cursor = 0, offset = 0, base = '';
  for (const group of [...(groups ?? [])].sort((a, b) => a.start - b.start)) {
    const start = group.start + offset;
    const replacement = group.applied == null ? group.original : group.applied;
    if (start < cursor || current.slice(start, start + replacement.length) !== replacement) return null;
    base += current.slice(cursor, start) + group.original;
    cursor = start + replacement.length;
    offset += replacement.length - (group.end - group.start);
  }
  base += current.slice(cursor);
  return !baseKey || textKey(base) === baseKey ? base : null;
}

export function stampReviewedMeta(round, { engineVersion, rulesKey, scopeKey: sKey, expectedKey } = {}) {
  if (!round) return round;
  if (engineVersion !== undefined) round.engineVersion = engineVersion;
  if (rulesKey !== undefined) round.reviewedRulesKey = rulesKey;
  if (sKey !== undefined) round.reviewedScopeKey = sKey;
  if (expectedKey !== undefined) round.expectedKey = expectedKey;
  return round;
}

export function hasReviewedFingerprints(record) {
  return Boolean(
    record &&
    record.reviewed === true &&
    record.engineVersion !== undefined && record.engineVersion !== null &&
    typeof record.reviewedRulesKey === 'string' && record.reviewedRulesKey.length > 0 &&
    typeof record.reviewedScopeKey === 'string' && record.reviewedScopeKey.length > 0 &&
    typeof record.expectedKey === 'string' && record.expectedKey.length > 0
  );
}

export function compactRound(round) {
  const copy = structuredClone(round);
  if (typeof copy.base === 'string') copy.baseKey = textKey(copy.base);
  if (typeof copy.expected === 'string') copy.expectedKey = textKey(copy.expected);
  delete copy.base;
  delete copy.expected;
  if (Array.isArray(copy.blankLinePatches) && !copy.blankLinePatches.length) delete copy.blankLinePatches;
  if (copy.undo?.groups) {
    copy.undo.patches = copy.undo.groups.flatMap((previous, index) => {
      const current = copy.groups?.[index];
      if (!current) return [];
      const groupChanged = previous.applied !== current.applied ||
        previous.selected !== current.selected ||
        Boolean(previous.manual) !== Boolean(current.manual) ||
        (previous.draft ?? null) !== (current.draft ?? null) ||
        Boolean(previous.kept) !== Boolean(current.kept) ||
        Boolean(previous.userEdited) !== Boolean(current.userEdited);
      const matchesChanged = previous.matches.length === current.matches.length && previous.matches.some((match, i) => {
        const cur = current.matches[i];
        return match.done !== cur.done || match.appliedValue !== cur.appliedValue || match.value !== cur.value;
      });
      if (!groupChanged && !matchesChanged) return [];
      return [{
        index,
        applied: previous.applied,
        selected: previous.selected,
        manual: Boolean(previous.manual),
        draft: previous.draft ?? null,
        kept: Boolean(previous.kept),
        userEdited: Boolean(previous.userEdited),
        matches: previous.matches.map(match => ({
          done: match.done,
          appliedValue: match.appliedValue,
          value: match.value,
        })),
      }];
    });
    delete copy.undo.groups;
  }
  if (copy.undo && Array.isArray(copy.undo.blankLinePatches) && !copy.undo.blankLinePatches.length) delete copy.undo.blankLinePatches;
  delete copy.undo?.text;
  const trim = groups => {
    for (const group of groups ?? []) {
      if (!group.userEdited) delete group.userEdited;
      for (const match of group.matches ?? []) {
        match.options = match.value == null ? [] : [match.value];
        delete match.captures;
        delete match.ruleFind;
      }
    }
  };
  trim(copy.groups);
  delete copy.segmented;
  return copy;
}

export function restoreUndoGroups(groups, patches) {
  const previous = structuredClone(groups);
  for (const patch of patches ?? []) {
    const group = previous[patch.index];
    if (!group || group.matches.length !== patch.matches.length) return null;
    group.applied = patch.applied;
    group.selected = patch.selected;
    if (Object.hasOwn(patch, 'manual')) group.manual = patch.manual;
    if (Object.hasOwn(patch, 'draft')) group.draft = patch.draft;
    if (Object.hasOwn(patch, 'kept')) group.kept = patch.kept;
    if (Object.hasOwn(patch, 'userEdited')) group.userEdited = patch.userEdited;
    group.matches.forEach((match, index) => {
      const patchMatch = patch.matches[index];
      match.done = patchMatch.done;
      match.appliedValue = patchMatch.appliedValue;
      if (Object.hasOwn(patchMatch, 'value')) match.value = patchMatch.value;
    });
  }
  return previous;
}

const floorKey = round => round.messageUid || `missing:${round.id}`;
const newest = (a, b) => (b.touchedAt ?? b.time ?? 0) - (a.touchedAt ?? a.time ?? 0);

export function pinnedFloorKeys(rounds = [], extraPinned = new Set()) {
  const pinned = new Set();
  for (const key of extraPinned ?? []) if (key) pinned.add(key);
  for (const round of rounds ?? []) {
    if (!round?.logOnly && hasUnappliedManualEdits(round?.groups)) pinned.add(floorKey(round));
  }
  return pinned;
}

export function boundHistory(rounds, { pinnedFloors = new Set() } = {}) {
  const floors = new Map();
  for (const round of rounds) {
    const key = floorKey(round);
    if (!floors.has(key)) floors.set(key, []);
    floors.get(key).push(round);
  }
  const latestOf = list => list.slice().sort(newest)[0];
  const orderedKeys = [...floors.entries()]
    .sort((a, b) => newest(latestOf(a[1]), latestOf(b[1])))
    .map(([key]) => key);

  const pinned = pinnedFloorKeys(rounds, pinnedFloors);
  const fullFloorKeys = new Set();
  for (const key of orderedKeys) {
    if (pinned.has(key)) fullFloorKeys.add(key);
  }
  const fullTarget = Math.max(10, fullFloorKeys.size);
  for (const key of orderedKeys) {
    if (fullFloorKeys.size >= fullTarget) break;
    if (floors.get(key).some(r => !r.logOnly)) fullFloorKeys.add(key);
  }

  const keepFloorKeys = new Set(fullFloorKeys);
  const keepTarget = Math.max(99, keepFloorKeys.size);
  for (const key of orderedKeys) {
    if (keepFloorKeys.size >= keepTarget) break;
    keepFloorKeys.add(key);
  }

  return rounds.filter(round => keepFloorKeys.has(floorKey(round))).map(round => {
    const copy = compactRound(round);
    if (!fullFloorKeys.has(floorKey(round))) {
      const fields = copy.logOnly ? (copy.summary?.fields ?? 0) : (copy.groups?.length ?? copy.summary?.fields ?? 0);
      const count = copy.logOnly ? (copy.summary?.count ?? copy.count ?? 0) : (copy.count ?? copy.summary?.count ?? 0);
      copy.summary = { count, fields };
      if (copy.reviewedRulesKey === undefined && typeof copy.rulesKey === 'string') copy.reviewedRulesKey = copy.rulesKey;
      if (copy.reviewedScopeKey === undefined && copy.scope !== undefined) {
        try { copy.reviewedScopeKey = scopeKey(copy.scope); } catch { /* ignore invalid legacy scope */ }
      }
      copy.groups = [];
      copy.logOnly = true;
      delete copy.undo;
      delete copy.rulesKey;
      delete copy.scope;
      delete copy.blankLinePatches;
    }
    return copy;
  });
}

export function migrateRounds(legacy = []) {
  const records = [];
  for (const old of legacy) {
    const key = floorKey(old), versionKey = old.versionKey ?? JSON.stringify([old.swipeId ?? 0, null]);
    const index = records.findIndex(item => floorKey(item) === key && item.versionKey === versionKey);
    const next = compactRound({ ...old, versionKey, version: old.version ?? 1, touchedAt: old.touchedAt ?? old.time ?? Date.now() });
    if (index < 0) { records.push(next); continue; }
    const previous = records[index];
    const priorLog = previous.log ?? [], laterLog = next.log ?? [];
    const inherited = priorLog.length <= laterLog.length && priorLog.every((entry, i) => JSON.stringify(entry) === JSON.stringify(laterLog[i]));
    next.log = inherited ? laterLog : [...priorLog, ...laterLog];
    next.version = previous.version;
    records[index] = next;
  }
  return boundHistory(records);
}

export function upsertRound(rounds, round, options = {}) {
  const oldIndex = rounds.findIndex(item => floorKey(item) === floorKey(round) && item.versionKey === round.versionKey);
  const previous = rounds[oldIndex];
  const next = { ...round, log: previous?.log ? structuredClone(previous.log) : round.log, touchedAt: Date.now() };
  const output = [...rounds];
  if (oldIndex >= 0) output.splice(oldIndex, 1);
  output.push(next);
  return boundHistory(output, options);
}

export function mergeBatchHistory(rounds, batchRecords = [], options = {}) {
  const output = structuredClone(rounds ?? []);
  for (const record of batchRecords) {
    if (!record) continue;
    const fKey = floorKey(record);
    const oldIndex = output.findIndex(item => floorKey(item) === fKey && item.versionKey === record.versionKey);
    const incomingLog = Array.isArray(record.log) ? structuredClone(record.log) : [];
    const now = record.touchedAt ?? Date.now();
    if (oldIndex >= 0) {
      const existing = output[oldIndex];
      const mergedLog = [...(existing.log ?? []), ...incomingLog];
      const fields = existing.logOnly ? (existing.summary?.fields ?? record.summary?.fields ?? 0) : (existing.groups?.length ?? existing.summary?.fields ?? record.summary?.fields ?? 0);
      const count = existing.logOnly ? (existing.summary?.count ?? existing.count ?? record.summary?.count ?? 0) : (existing.count ?? existing.summary?.count ?? record.summary?.count ?? 0);
      const updated = {
        ...existing,
        chatKey: record.chatKey ?? existing.chatKey,
        messageUid: record.messageUid ?? existing.messageUid,
        messageId: record.messageId ?? existing.messageId,
        swipeId: record.swipeId ?? existing.swipeId,
        versionKey: record.versionKey ?? existing.versionKey,
        expectedKey: record.expectedKey ?? existing.expectedKey,
        touchedAt: now,
        reviewed: Boolean(record.reviewed),
        engineVersion: record.engineVersion ?? null,
        reviewedRulesKey: record.reviewedRulesKey ?? null,
        reviewedScopeKey: record.reviewedScopeKey ?? null,
        summary: { count, fields },
        groups: [],
        logOnly: true,
        log: mergedLog,
      };
      delete updated.undo;
      delete updated.rulesKey;
      delete updated.scope;
      delete updated.blankLinePatches;
      output.splice(oldIndex, 1, updated);
    } else {
      const maxVersion = Math.max(0, ...output.filter(item => floorKey(item) === fKey).map(item => item.version ?? 1));
      const inserted = {
        id: record.id ?? newId(),
        chatKey: record.chatKey,
        messageUid: record.messageUid,
        messageId: record.messageId,
        swipeId: record.swipeId,
        versionKey: record.versionKey,
        version: record.version ?? (maxVersion + 1),
        time: record.time ?? now,
        touchedAt: now,
        reviewed: Boolean(record.reviewed),
        engineVersion: record.engineVersion ?? null,
        reviewedRulesKey: record.reviewedRulesKey ?? null,
        reviewedScopeKey: record.reviewedScopeKey ?? null,
        expectedKey: record.expectedKey,
        count: record.summary?.count ?? 0,
        summary: {
          count: record.summary?.count ?? 0,
          fields: record.summary?.fields ?? 0,
        },
        groups: [],
        logOnly: true,
        log: incomingLog,
      };
      output.push(inserted);
    }
  }
  return boundHistory(output, options);
}
