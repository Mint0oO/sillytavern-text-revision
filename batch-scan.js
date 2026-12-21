// Pure past-floor batch selection, isolated scanning, and review indexing logic.
import { ENGINE_VERSION, newId, normalizeScope, ready, scopeKey } from './engine.js';
import { scanPrepared } from './scanner.js';
import { effectiveRules } from './rule-groups.js';
import { hasReviewedFingerprints, textKey } from './history-store.js';
import { KEY, chatKey, clone, isReply, swipeId, rulesKey, messageVersionKey, hasConsistentSwipe } from './controller.js';

const floorPreview = text => {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > 26 ? `${flat.slice(0, 26)}…` : flat;
};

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

export function inspectBatchFloors(c) {
  const ctx = c.context();
  const settings = c.settings();
  const key = chatKey(ctx);
  const rKey = rulesKey(settings);
  let sKey = '';
  try { sKey = scopeKey(normalizeScope(settings)); } catch { sKey = ''; }
  const history = c.history();
  const floors = [];
  const chat = ctx.chat ?? [];

  for (let i = 0; i < chat.length; i++) {
    const msg = chat[i];
    if (!isReply(msg)) continue;
    const sid = swipeId(msg);
    const vKey = messageVersionKey(msg, sid);
    const uid = msg.extra?.[KEY]?.id ?? null;
    const token = uid ? `uid:${uid}` : `ref:${i}`;
    let reviewed = false;
    if (uid && sKey) {
      const latest = history.findLast(item => item.messageUid === uid && item.versionKey === vKey);
      if (latest) {
        if (hasReviewedFingerprints(latest) && latest.engineVersion === ENGINE_VERSION && latest.reviewedRulesKey === rKey && latest.reviewedScopeKey === sKey && latest.expectedKey === textKey(msg.mes)) {
          reviewed = true;
        } else if (!latest.logOnly && latest.reviewed === true && latest.engineVersion === ENGINE_VERSION && latest.rulesKey === rKey && latest.scope && scopeKey(latest.scope) === sKey && latest.expected === msg.mes) {
          reviewed = true;
        }
      }
    }
    floors.push({
      key: token,
      message: msg,
      messageUid: uid,
      floorId: i,
      swipeId: sid,
      versionKey: vKey,
      text: msg.mes,
      preview: floorPreview(msg.mes),
      length: msg.mes.length,
      isGreeting: i === 0,
      reviewed,
    });
  }
  return { chatKey: key, rulesKey: rKey, scopeKey: sKey, floors };
}

export function createInitialBatchSelection(snapshot) {
  const selectedKeys = new Set();
  const nonGreeting = (snapshot?.floors ?? []).filter(f => !f.isGreeting);
  for (const floor of nonGreeting.slice(-10)) selectedKeys.add(floor.key);
  return {
    selectedKeys,
    skipReviewed: false,
    rangeFrom: '',
    rangeTo: '',
  };
}

export function reconcileBatchSelection(snapshot, previous) {
  if (!previous) return createInitialBatchSelection(snapshot);
  const selectedKeys = new Set();
  for (const floor of snapshot?.floors ?? []) {
    if (previous.selectedKeys?.has(floor.key)) selectedKeys.add(floor.key);
    else if (!floor.messageUid && previous.selectedRefs?.has(floor.message)) selectedKeys.add(floor.key);
  }
  const next = {
    selectedKeys,
    skipReviewed: Boolean(previous.skipReviewed),
    rangeFrom: previous.rangeFrom ?? '',
    rangeTo: previous.rangeTo ?? '',
  };
  if (next.skipReviewed) {
    for (const floor of snapshot?.floors ?? []) {
      if (floor.reviewed) next.selectedKeys.delete(floor.key);
    }
  }
  return next;
}

export function rememberSelectionRefs(snapshot, selection) {
  const refs = new Set();
  for (const floor of snapshot?.floors ?? []) {
    if (selection?.selectedKeys?.has(floor.key)) refs.add(floor.message);
  }
  return refs;
}

export function applyBatchPreset(snapshot, selection, preset) {
  if (!snapshot || !selection) return;
  selection.selectedKeys.clear();
  if (preset === 'clear') return;
  const eligible = snapshot.floors.filter(f => !f.isGreeting && (!selection.skipReviewed || !f.reviewed));
  const picked = preset === 'last5' ? eligible.slice(-5)
    : preset === 'last10' ? eligible.slice(-10)
      : preset === 'last20' ? eligible.slice(-20)
        : preset === 'all' ? eligible
          : [];
  for (const floor of picked) selection.selectedKeys.add(floor.key);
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
  selection.selectedKeys.clear();
  let matched = 0;
  for (const floor of snapshot?.floors ?? []) {
    if (floor.floorId < from || floor.floorId > to) continue;
    if (selection.skipReviewed && floor.reviewed) continue;
    selection.selectedKeys.add(floor.key);
    matched++;
  }
  return matched;
}

export function toggleBatchSkipReviewed(snapshot, selection, checked) {
  selection.skipReviewed = Boolean(checked);
  if (selection.skipReviewed) {
    for (const floor of snapshot?.floors ?? []) {
      if (floor.reviewed) selection.selectedKeys.delete(floor.key);
    }
  }
}

export function toggleBatchFloor(selection, key, checked) {
  if (checked) selection.selectedKeys.add(key);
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
  const rules = clone(effectiveRules(settings.rules, settings.ruleGroups, settings.ungroupedEnabled !== false));
  if (!rules.length) throw new Error('当前没有生效的正文规则。');
  const scope = normalizeScope(settings);
  const rKey = rulesKey(settings);
  const sKey = scopeKey(scope);
  const selected = selectedBatchFloors(snapshot, selection);
  if (!selected.length) throw new Error('请至少选择一个要检测的楼层。');

  // Freeze per-floor snapshots up front (zero mutation to chat/history/UID).
  const frozen = selected.map(item => {
    const idx = ctx.chat.indexOf(item.message);
    if (idx < 0 || !isReply(item.message)) throw new Error(`${item.floorId}# 已不存在或不可检测，请刷新楼层列表。`);
    const sid = swipeId(item.message);
    if (!hasConsistentSwipe(item.message, sid, item.message.mes)) throw new Error(`${idx}# 正文与回复版本不一致，请核对后再检测。`);
    return {
      key: item.key,
      message: item.message,
      target: { chatKey: startChatKey, message: item.message, messageUid: item.message.extra?.[KEY]?.id ?? null },
      floorId: idx,
      swipeId: sid,
      versionKey: messageVersionKey(item.message, sid),
      text: item.message.mes,
      preview: floorPreview(item.message.mes),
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
    if (chatKey(nowCtx) !== startChatKey || nowSettings.enabled === false || rulesKey(nowSettings) !== rKey || scopeKey(normalizeScope(nowSettings)) !== sKey) {
      throw new Error('扫描期间聊天、规则或检测范围已变化，已中止本次扫描。');
    }
    const item = frozen[i];
    onProgress({ index: i + 1, total: frozen.length, floorId: item.floorId });
    let round;
    try {
      round = await scanPrepared(item.text, rules, {
        scope,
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
      id: `floor:${item.target.messageUid ?? `idx-${item.floorId}-${i}`}`,
      key: item.key,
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
  if (chatKey(endCtx) !== startChatKey || endSettings.enabled === false || rulesKey(endSettings) !== rKey || scopeKey(normalizeScope(endSettings)) !== sKey) {
    throw new Error('扫描期间聊天、规则或检测范围已变化，已中止本次扫描。');
  }

  return {
    id: newId(),
    chatKey: startChatKey,
    engineVersion: ENGINE_VERSION,
    rulesKey: rKey,
    scopeKey: sKey,
    scannedCount: frozen.length,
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
