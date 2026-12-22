// Pure past-floor batch selection, isolated scanning, and review indexing logic.
import { ENGINE_VERSION, newId, normalizeScope, ready, scopeKey, textRanges } from './engine.js';
import { scanPrepared } from './scanner.js';
import { effectiveRules } from './rule-groups.js';
import { hasReviewedFingerprints, textKey } from './history-store.js';
import { KEY, chatKey, hasActiveChat, clone, messageRole, detectSwipeMode, isEligibleMessage, swipeId, rulesKey, messageVersionKey, hasConsistentSwipe } from './controller.js';

const msgObjTokens = new WeakMap();
let nextObjTokenSeq = 1;

export function objectToken(msg) {
  if (!msg || typeof msg !== 'object') return `obj:null:${nextObjTokenSeq++}`;
  let tok = msgObjTokens.get(msg);
  if (!tok) {
    tok = `obj:${nextObjTokenSeq++}`;
    msgObjTokens.set(msg, tok);
  }
  return tok;
}

const floorPreview = text => {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > 26 ? `${flat.slice(0, 26)}…` : flat;
};

export function summarizeBody(text, scope) {
  const source = String(text ?? '');
  let result;
  try {
    result = textRanges(source, scope);
  } catch {
    return { preview: '标签异常', length: 0, status: 'tag-error' };
  }
  if (result.notice) {
    return { preview: '未找到提取标签', length: 0, status: 'no-extract' };
  }
  // Join exact scannable slices directly (no synthetic newlines that inflate char counts or add phantom spaces around inline tags).
  const joined = result.ranges.map(([a, b]) => source.slice(a, b)).join('');
  const trimmed = joined.trim();
  if (!trimmed) {
    return { preview: '无可检测正文', length: 0, status: 'empty' };
  }
  return { preview: floorPreview(trimmed), length: trimmed.length, status: 'ok' };
}

export function formatFloorRangeLabel(allFloors, targetFloors) {
  if (!targetFloors?.length) return '0#';
  if (targetFloors.length === 1) return `${targetFloors[0].floorId}#`;
  const indexByFloor = new Map((allFloors ?? []).map((f, idx) => [f.floorId, idx]));
  const indices = [];
  for (const floor of targetFloors) {
    const idx = indexByFloor.get(floor.floorId);
    if (idx === undefined) return `已选${targetFloors.length}层`;
    indices.push(idx);
  }
  indices.sort((a, b) => a - b);
  for (let i = 1; i < indices.length; i++) {
    if (indices[i] !== indices[i - 1] + 1) return `已选${targetFloors.length}层`;
  }
  return `${allFloors[indices[0]].floorId}#-${allFloors[indices.at(-1)].floorId}#`;
}

export function summarizeScope(settings) {
  try {
    const scope = normalizeScope(settings);
    const parts = [];
    if (scope.extractTags.length) parts.push(`提取 ${scope.extractTags.length} 个标签`);
    else parts.push('全文');
    const excludedCount = scope.excludeTags.length + scope.excludeRanges.length;
    if (excludedCount) parts.push(`排除 ${excludedCount} 条`);
    return parts.join(' · ');
  } catch {
    return '检测范围待检查';
  }
}

export function inspectBatchFloors(c, { includeUser = Boolean(c.includeUserFor?.('batch')) } = {}) {
  const ctx = c.context();
  const settings = c.settings();
  const key = chatKey(ctx);
  const rKey = rulesKey(settings);
  let scope = null;
  let sKey = '';
  try {
    scope = normalizeScope(settings);
    sKey = scopeKey(scope);
  } catch {
    scope = null;
    sKey = '';
  }
  if (!hasActiveChat(ctx)) {
    return { chatKey: key, rulesKey: rKey, scopeKey: sKey, includeUser: Boolean(includeUser), floors: [] };
  }
  const history = c.history();
  const floors = [];
  const chat = ctx.chat ?? [];

  // Detect duplicate UIDs across the entire chat before building selectable keys.
  const uidCounts = new Map();
  for (let i = 0; i < chat.length; i++) {
    const uid = chat[i]?.extra?.[KEY]?.id;
    if (uid) uidCounts.set(uid, (uidCounts.get(uid) ?? 0) + 1);
  }

  for (let i = 0; i < chat.length; i++) {
    const msg = chat[i];
    if (!isEligibleMessage(msg, { includeUser })) continue;
    const role = messageRole(msg);
    const sMode = detectSwipeMode(msg);
    const sid = swipeId(msg);
    const vKey = messageVersionKey(msg, sid);
    const uid = msg.extra?.[KEY]?.id ?? null;
    const uidConflict = Boolean(uid && (uidCounts.get(uid) ?? 0) > 1);
    const objKey = objectToken(msg);
    const token = uid && !uidConflict ? `uid:${uid}` : objKey;
    let reviewed = false;
    if (uid && !uidConflict && sKey) {
      const latest = history.findLast(item => item.messageUid === uid && item.versionKey === vKey);
      if (latest) {
        if (hasReviewedFingerprints(latest) && latest.engineVersion === ENGINE_VERSION && latest.reviewedRulesKey === rKey && latest.reviewedScopeKey === sKey && latest.expectedKey === textKey(msg.mes)) {
          reviewed = true;
        } else if (!latest.logOnly && latest.reviewed === true && latest.engineVersion === ENGINE_VERSION && latest.rulesKey === rKey && latest.scope && scopeKey(latest.scope) === sKey && latest.expected === msg.mes) {
          reviewed = true;
        }
      }
    }
    const summary = role === 'user'
      ? { preview: floorPreview(msg.mes), length: msg.mes.trim().length }
      : (scope ? summarizeBody(msg.mes, scope) : { preview: '检测范围待检查', length: 0 });
    floors.push({
      key: token,
      objKey,
      message: msg,
      messageUid: uid,
      uidConflict,
      role,
      swipeMode: sMode,
      floorId: i,
      swipeId: sid,
      versionKey: vKey,
      text: msg.mes,
      preview: summary.preview,
      length: summary.length,
      isGreeting: i === 0 && role === 'assistant',
      reviewed,
    });
  }
  return { chatKey: key, rulesKey: rKey, scopeKey: sKey, includeUser: Boolean(includeUser), floors };
}

function syncDerivedSelection(snapshot, selection) {
  selection.baseSelectedKeys ??= new Set();
  selection.manualIncludeKeys ??= new Set();
  selection.selectedKeys ??= new Set();
  selection.selectedKeys.clear();
  for (const floor of snapshot?.floors ?? []) {
    if (floor.uidConflict) continue;
    if (!selection.skipReviewed) {
      if (selection.baseSelectedKeys.has(floor.key)) selection.selectedKeys.add(floor.key);
    } else if ((selection.baseSelectedKeys.has(floor.key) && !floor.reviewed) || selection.manualIncludeKeys.has(floor.key)) {
      selection.selectedKeys.add(floor.key);
    }
  }
}

export function createInitialBatchSelection(snapshot) {
  const baseSelectedKeys = new Set();
  const nonGreeting = (snapshot?.floors ?? []).filter(f => !f.isGreeting && !f.uidConflict);
  for (const floor of nonGreeting.slice(-10)) baseSelectedKeys.add(floor.key);
  const selection = {
    baseSelectedKeys,
    manualIncludeKeys: new Set(),
    selectedKeys: new Set(),
    recentCount: 10,
    skipReviewed: false,
    rangeFrom: '',
    rangeTo: '',
  };
  syncDerivedSelection(snapshot, selection);
  return selection;
}

export function reconcileBatchSelection(snapshot, previous) {
  if (!previous) return createInitialBatchSelection(snapshot);
  const prevBase = previous.baseSelectedKeys ?? previous.selectedKeys ?? new Set();
  const prevManual = previous.manualIncludeKeys ?? new Set();
  const prevObjHadUid = new Map();
  if (Array.isArray(previous.prevFloors)) {
    for (const pf of previous.prevFloors) {
      if (pf?.objKey) prevObjHadUid.set(pf.objKey, Boolean(pf.messageUid));
    }
  }
  const baseSelectedKeys = new Set();
  const manualIncludeKeys = new Set();
  const matchesPrev = (prevSet, floor) => {
    if (floor.uidConflict) return false;
    if (floor.messageUid) {
      if (prevSet.has(floor.key)) return true;
      // Allow identity migration ONLY when the exact same object previously had NO UID and just acquired one.
      if (prevObjHadUid.get(floor.objKey) === false && prevSet.has(floor.objKey)) return true;
      return false;
    }
    return prevSet.has(floor.objKey);
  };
  for (const floor of snapshot?.floors ?? []) {
    if (matchesPrev(prevBase, floor)) baseSelectedKeys.add(floor.key);
    if (matchesPrev(prevManual, floor)) manualIncludeKeys.add(floor.key);
  }
  const next = {
    baseSelectedKeys,
    manualIncludeKeys,
    selectedKeys: new Set(),
    recentCount: Number.isInteger(previous.recentCount) && previous.recentCount >= 1 ? previous.recentCount : 10,
    skipReviewed: Boolean(previous.skipReviewed),
    rangeFrom: previous.rangeFrom ?? '',
    rangeTo: previous.rangeTo ?? '',
  };
  syncDerivedSelection(snapshot, next);
  return next;
}

export function rememberSelectionRefs(snapshot, selection) {
  // Retained as a thin helper for callers; WeakMap objKey now tracks identity without positional ref:i keys.
  const prevFloors = (snapshot?.floors ?? []).map(f => ({ objKey: f.objKey, messageUid: f.messageUid }));
  const baseRefs = new Set();
  const manualRefs = new Set();
  for (const floor of snapshot?.floors ?? []) {
    if (selection?.baseSelectedKeys?.has(floor.key)) baseRefs.add(floor.message);
    if (selection?.manualIncludeKeys?.has(floor.key)) manualRefs.add(floor.message);
  }
  return { prevFloors, baseRefs, manualRefs };
}

export function applyBatchRecent(snapshot, selection, countRaw) {
  if (!snapshot || !selection) return;
  const str = String(countRaw ?? '').trim();
  if (!/^\d+$/.test(str)) throw new Error('请输入大于 0 的整数层数。');
  const count = Number(str);
  if (!Number.isSafeInteger(count) || count < 1) throw new Error('请输入大于 0 的整数层数。');
  selection.recentCount = count;
  selection.baseSelectedKeys ??= new Set();
  selection.manualIncludeKeys ??= new Set();
  selection.baseSelectedKeys.clear();
  selection.manualIncludeKeys.clear();
  const nonGreeting = (snapshot.floors ?? []).filter(f => !f.isGreeting && !f.uidConflict);
  for (const floor of nonGreeting.slice(-count)) selection.baseSelectedKeys.add(floor.key);
  syncDerivedSelection(snapshot, selection);
}

export function applyBatchPreset(snapshot, selection, preset) {
  if (!snapshot || !selection) return;
  if (preset === 'last5') { applyBatchRecent(snapshot, selection, 5); return; }
  if (preset === 'last10') { applyBatchRecent(snapshot, selection, 10); return; }
  if (preset === 'last20') { applyBatchRecent(snapshot, selection, 20); return; }
  selection.baseSelectedKeys ??= new Set();
  selection.manualIncludeKeys ??= new Set();
  selection.baseSelectedKeys.clear();
  selection.manualIncludeKeys.clear();
  if (preset === 'all') {
    for (const floor of snapshot.floors ?? []) {
      if (!floor.isGreeting && !floor.uidConflict) selection.baseSelectedKeys.add(floor.key);
    }
  }
  syncDerivedSelection(snapshot, selection);
}

export function toggleBatchAll(snapshot, selection, checked) {
  applyBatchPreset(snapshot, selection, checked ? 'all' : 'clear');
}

export function batchAllCheckState(snapshot, selection) {
  const floors = snapshot?.floors ?? [];
  const eligible = floors.filter(f => !f.isGreeting && !f.uidConflict && (!selection?.skipReviewed || !f.reviewed));
  const selectedEligible = eligible.filter(f => selection?.selectedKeys?.has(f.key)).length;
  const totalSelected = selection?.selectedKeys?.size ?? 0;
  const checked = eligible.length > 0 && selectedEligible === eligible.length;
  const indeterminate = !checked && totalSelected > 0;
  const disabled = eligible.length === 0 && totalSelected === 0;
  return { checked, indeterminate, disabled };
}

export function applyBatchRange(snapshot, selection, fromRaw, toRaw) {
  const fromStr = String(fromRaw ?? '').trim();
  const toStr = String(toRaw ?? '').trim();
  if (!fromStr || !toStr) throw new Error('请输入完整的起始和结束楼层号。');
  if (!/^\d+$/.test(fromStr) || !/^\d+$/.test(toStr)) throw new Error('楼层号只能输入非负整数。');
  const from = Number(fromStr), to = Number(toStr);
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < 0) throw new Error('请输入有效的楼层号。');
  if (from > to) throw new Error('起始楼层不能大于结束楼层。');
  selection.rangeFrom = fromStr;
  selection.rangeTo = toStr;
  selection.baseSelectedKeys ??= new Set();
  selection.manualIncludeKeys ??= new Set();
  selection.baseSelectedKeys.clear();
  selection.manualIncludeKeys.clear();
  for (const floor of snapshot?.floors ?? []) {
    if (floor.uidConflict) continue;
    if (floor.floorId < from || floor.floorId > to) continue;
    selection.baseSelectedKeys.add(floor.key);
  }
  syncDerivedSelection(snapshot, selection);
  return selection.selectedKeys.size;
}

export function toggleBatchSkipReviewed(snapshot, selection, checked) {
  selection.skipReviewed = Boolean(checked);
  selection.manualIncludeKeys ??= new Set();
  selection.manualIncludeKeys.clear();
  syncDerivedSelection(snapshot, selection);
}

export function toggleBatchFloor(snapshotOrSelection, selectionOrKey, keyOrChecked, maybeChecked) {
  const hasSnapshot = typeof keyOrChecked === 'string';
  const snapshot = hasSnapshot ? snapshotOrSelection : null;
  const selection = hasSnapshot ? selectionOrKey : snapshotOrSelection;
  const key = hasSnapshot ? keyOrChecked : selectionOrKey;
  const checked = Boolean(hasSnapshot ? maybeChecked : keyOrChecked);
  if (!selection) return;
  selection.baseSelectedKeys ??= new Set();
  selection.manualIncludeKeys ??= new Set();
  selection.selectedKeys ??= new Set();
  if (checked) {
    selection.baseSelectedKeys.add(key);
    const floor = snapshot?.floors?.find(f => f.key === key);
    if (selection.skipReviewed && floor?.reviewed) selection.manualIncludeKeys.add(key);
  } else {
    selection.baseSelectedKeys.delete(key);
    selection.manualIncludeKeys.delete(key);
  }
  if (snapshot) syncDerivedSelection(snapshot, selection);
  else if (checked) selection.selectedKeys.add(key);
  else selection.selectedKeys.delete(key);
}

export function selectedBatchFloors(snapshot, selection) {
  return (snapshot?.floors ?? []).filter(f => selection?.selectedKeys?.has(f.key));
}

export function countEffectiveBodyRules(settings) {
  try {
    return effectiveRules(settings.rules, settings.ruleGroups, settings.ungroupedEnabled !== false).length;
  } catch {
    return 0;
  }
}

export function batchEditable(c, scan) {
  if (!scan) return false;
  const ctx = c.context();
  const settings = c.settings();
  if (scan.chatKey !== chatKey(ctx)) return false;
  if (settings.enabled === false) return false;
  if (Boolean(scan.includeUser) !== Boolean(c.includeUserFor?.('batch'))) return false;
  try {
    return scan.engineVersion === ENGINE_VERSION &&
      scan.rulesKey === rulesKey(settings) &&
      scan.scopeKey === scopeKey(normalizeScope(settings));
  } catch {
    return false;
  }
}

export async function scanBatchFloors(c, snapshot, selection, { signal, onProgress = () => {} } = {}) {
  const ctx = c.context();
  const settings = c.settings();
  if (settings.enabled === false) throw new Error('插件已停用，请先在设置中启用。');
  const startChatKey = chatKey(ctx);
  if (snapshot.chatKey !== startChatKey) throw new Error('聊天已切换，请重新选择楼层。');
  const includeUser = Boolean(snapshot.includeUser);
  if (includeUser !== Boolean(c.includeUserFor?.('batch'))) throw new Error('用户消息设置已变化，请刷新楼层列表。');
  const rules = clone(effectiveRules(settings.rules, settings.ruleGroups, settings.ungroupedEnabled !== false));
  if (!rules.length) throw new Error('当前没有生效的正文规则。');
  const scope = normalizeScope(settings);
  const rKey = rulesKey(settings);
  const sKey = scopeKey(scope);
  const selected = selectedBatchFloors(snapshot, selection);
  if (!selected.length) throw new Error('请至少选择一个要检测的楼层。');

  // Freeze per-floor snapshots up front (zero mutation to chat/history/UID).
  const frozen = selected.map(item => {
    if (item.uidConflict) throw new Error(`${item.floorId}# 存在重复消息 ID，请先核对聊天数据。`);
    const idx = ctx.chat.indexOf(item.message);
    const expectedRole = item.role ?? messageRole(item.message);
    if (idx < 0 || !isEligibleMessage(item.message, { includeUser }) || messageRole(item.message) !== expectedRole) {
      throw new Error(`${item.floorId}# 已不存在或不可检测，请刷新楼层列表。`);
    }
    const sid = swipeId(item.message);
    if (!hasConsistentSwipe(item.message, sid, item.message.mes)) throw new Error(`${idx}# 正文与回复版本不一致，请核对后再检测。`);
    const sMode = detectSwipeMode(item.message);
    return {
      key: item.key,
      message: item.message,
      role: expectedRole,
      swipeMode: sMode,
      target: { chatKey: startChatKey, message: item.message, messageUid: item.message.extra?.[KEY]?.id ?? null, role: expectedRole },
      floorId: idx,
      swipeId: sid,
      versionKey: messageVersionKey(item.message, sid),
      text: item.message.mes,
      preview: expectedRole === 'user' ? floorPreview(item.message.mes) : summarizeBody(item.message.mes, scope).preview,
    };
  });

  const sections = [];
  const groupMap = new Map();
  let nextReviewId = 0;
  let totalCount = 0;
  let noticeCount = 0;

  for (let i = 0; i < frozen.length; i++) {
    if (signal?.aborted) return null;
    const nowCtx = c.context();
    const nowSettings = c.settings();
    if (chatKey(nowCtx) !== startChatKey || nowSettings.enabled === false || rulesKey(nowSettings) !== rKey || scopeKey(normalizeScope(nowSettings)) !== sKey || Boolean(c.includeUserFor?.('batch')) !== includeUser) {
      throw new Error('扫描期间聊天、规则或检测范围已变化，已中止本次扫描。');
    }
    const item = frozen[i];
    onProgress({ index: i + 1, total: frozen.length, floorId: item.floorId });
    let round;
    try {
      const scanScope = item.role === 'user' ? { extractTags: [], excludeTags: [], excludeRanges: [] } : scope;
      round = await scanPrepared(item.text, rules, {
        scope: scanScope,
        context: nowCtx,
        executionDefault: 'review',
        groups: nowSettings.ruleGroups,
      });
    } catch (error) {
      if (signal?.aborted) return null;
      throw new Error(`${item.floorId}# 检测失败：${error.message}`);
    }
    if (signal?.aborted) return null;
    if (round.notice) noticeCount++;
    if (!round.groups.length) continue;

    round.reviewIds = [];
    for (const group of round.groups) {
      group.reviewId = nextReviewId++;
      round.reviewIds.push(group.reviewId);
    }
    const section = {
      id: `floor:${item.target.messageUid ?? `obj-${i}-${item.floorId}`}`,
      key: item.key,
      role: item.role,
      swipeMode: item.swipeMode,
      floorId: item.floorId,
      preview: item.preview,
      message: item.message,
      target: item.target,
      swipeId: item.swipeId,
      versionKey: item.versionKey,
      count: round.count,
      round,
      groups: round.groups,
    };
    for (const group of section.groups) groupMap.set(group.reviewId, { section, group });
    totalCount += round.count;
    sections.push(section);
  }

  if (signal?.aborted) return null;
  // Final consistency check before returning results.
  const endCtx = c.context();
  const endSettings = c.settings();
  if (chatKey(endCtx) !== startChatKey || endSettings.enabled === false || rulesKey(endSettings) !== rKey || scopeKey(normalizeScope(endSettings)) !== sKey || Boolean(c.includeUserFor?.('batch')) !== includeUser) {
    throw new Error('扫描期间聊天、规则或检测范围已变化，已中止本次扫描。');
  }

  return {
    id: newId(),
    chatKey: startChatKey,
    includeUser,
    engineVersion: ENGINE_VERSION,
    rulesKey: rKey,
    scopeKey: sKey,
    scannedCount: frozen.length,
    scannedFloors: frozen.map(item => ({ key: item.key, floorId: item.floorId, role: item.role })),
    rangeLabel: formatFloorRangeLabel(snapshot.floors, frozen),
    matchedCount: sections.length,
    noticeCount,
    count: totalCount,
    sections,
    groupMap,
  };
}

export function allBatchGroups(scan) {
  return (scan?.sections ?? []).flatMap(s => s.groups ?? []);
}

export function locateBatchGroup(scan, reviewId) {
  if (!scan) return null;
  const numId = Number(reviewId);
  if (scan.groupMap instanceof Map && scan.groupMap.has(numId)) return scan.groupMap.get(numId);
  for (const section of scan.sections ?? []) {
    const group = section.groups?.find(g => g.reviewId === numId);
    if (group) return { section, group };
  }
  return null;
}

export function batchSectionSelectionState(section) {
  const eligible = (section?.groups ?? []).filter(ready);
  const selectedCount = eligible.filter(g => g.selected).length;
  return {
    total: eligible.length,
    selectedCount,
    checked: Boolean(eligible.length && selectedCount === eligible.length),
    indeterminate: Boolean(selectedCount > 0 && selectedCount < eligible.length),
    disabled: !eligible.length,
  };
}
