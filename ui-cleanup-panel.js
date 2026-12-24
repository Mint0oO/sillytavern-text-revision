// Tag/wrapper cleanup panel state, rendering, and event handlers.
import { newId } from './engine.js';
import {
  ensureCleanupSettings, listCleanupRules, effectiveCleanupRules, cleanupAllowedRoles, cleanupRulesKey,
  defaultRoleForCustomPair, validateCleanupPair, findCleanupBlocks, buildCleanupText,
  cleanupFloorSelectionState, cleanupSummaryForScan,
} from './cleanup-engine.js';
import {
  objectToken, createInitialBatchSelection, reconcileBatchSelection, rememberSelectionRefs,
  applyBatchRecent, applyBatchRange, toggleBatchAll, batchAllCheckState, toggleBatchFloor,
  selectedBatchFloors, formatFloorRangeLabel,
} from './batch-scan.js';
import { renderCleanupSetup, renderCleanupPreview } from './cleanup-view.js';
import { button } from './ui-primitives.js';
import { renderPendingSaveBanner } from './ui-review-panel.js';
import { KEY, chatKey, hasActiveChat, messageRole, detectSwipeMode, isEligibleMessage, swipeId, messageVersionKey, hasConsistentSwipe } from './controller.js';

const floorPreview = text => {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > 26 ? `${flat.slice(0, 26)}…` : flat;
};

export function inspectCleanupFloors(c) {
  const ctx = c.context();
  const settings = c.settings();
  ensureCleanupSettings(settings);
  const key = chatKey(ctx);
  const cKey = cleanupRulesKey(settings);
  const includeUser = Boolean(c.includeUserFor?.('cleanup'));
  const allowedRoles = cleanupAllowedRoles(settings);
  if (!hasActiveChat(ctx)) {
    return { chatKey: key, cleanupKey: cKey, includeUser, allowedRoles: [...allowedRoles], floors: [] };
  }
  const chat = ctx.chat ?? [];
  const uidCounts = new Map();
  for (let i = 0; i < chat.length; i++) {
    const uid = chat[i]?.extra?.[KEY]?.id;
    if (uid) uidCounts.set(uid, (uidCounts.get(uid) ?? 0) + 1);
  }
  const floors = [];
  for (let i = 0; i < chat.length; i++) {
    const msg = chat[i];
    if (!isEligibleMessage(msg, { includeUser })) continue;
    const role = messageRole(msg);
    if (allowedRoles.size && !allowedRoles.has(role)) continue;
    const uid = msg.extra?.[KEY]?.id ?? null;
    const uidConflict = Boolean(uid && (uidCounts.get(uid) ?? 0) > 1);
    const objKey = objectToken(msg);
    const token = uid && !uidConflict ? `uid:${uid}` : objKey;
    const sid = swipeId(msg);
    floors.push({
      key: token,
      objKey,
      message: msg,
      messageUid: uid,
      uidConflict,
      role,
      swipeMode: detectSwipeMode(msg),
      floorId: i,
      swipeId: sid,
      versionKey: messageVersionKey(msg, sid),
      text: msg.mes,
      preview: floorPreview(msg.mes),
      length: msg.mes.trim().length,
      isGreeting: i === 0 && role === 'assistant',
      reviewed: false,
    });
  }
  return { chatKey: key, cleanupKey: cKey, includeUser, allowedRoles: [...allowedRoles], floors };
}

export function scanCleanupFloors(c, snapshot, selection) {
  c.assertIdle?.();
  const ctx = c.context();
  const settings = c.settings();
  ensureCleanupSettings(settings);
  if (settings.enabled === false) throw new Error('插件已停用，请先在设置中启用。');
  const startKey = chatKey(ctx);
  if (snapshot.chatKey !== startKey) throw new Error('聊天已切换，请重新选择楼层。');
  const rules = effectiveCleanupRules(settings);
  if (!rules.length) throw new Error('请至少启用一条清理规则。');
  const includeUser = Boolean(c.includeUserFor?.('cleanup'));
  const cKey = cleanupRulesKey(settings);
  const collapseBlankLines = settings.collapseBlankLines !== false;
  const selected = (snapshot.floors ?? []).filter(f => selection?.selectedKeys?.has(f.key));
  if (!selected.length) throw new Error('请至少选择一个要扫描的楼层。');

  const sections = [];
  let totalBlocks = 0;
  let nextIdx = 0;
  const frozen = [];
  for (const item of selected) {
    if (item.uidConflict) throw new Error(`${item.floorId}# 存在重复消息 ID，请先核对聊天数据。`);
    const idx = ctx.chat.indexOf(item.message);
    if (idx < 0 || !isEligibleMessage(item.message, { includeUser }) || messageRole(item.message) !== item.role) {
      throw new Error(`${item.floorId}# 已不存在或消息状态已变化，请刷新楼层列表。`);
    }
    const sid = swipeId(item.message);
    if (!hasConsistentSwipe(item.message, sid, item.message.mes)) {
      throw new Error(`${idx}# 正文与回复版本不一致，请核对后再扫描。`);
    }
    frozen.push({ key: item.key, floorId: idx, role: item.role });
    const { blocks, warnings } = findCleanupBlocks(item.message.mes, rules, item.role);
    if (!blocks.length && !warnings.length) continue;
    const mapped = blocks.map(b => ({ ...b, globalId: `c${nextIdx++}` }));
    const defaultCheck = buildCleanupText(item.message.mes, mapped, { collapseBlankLines });
    if (defaultCheck.becomesEmpty && mapped.some(b => b.selected)) {
      for (const b of mapped) b.selected = false;
    }
    totalBlocks += mapped.length;
    sections.push({
      id: `cleanup:${item.messageUid ?? `obj-${idx}-${nextIdx}`}`,
      key: item.key,
      floorId: idx,
      role: item.role,
      swipeMode: detectSwipeMode(item.message),
      message: item.message,
      target: { chatKey: startKey, message: item.message, messageUid: item.message.extra?.[KEY]?.id ?? null, role: item.role },
      swipeId: sid,
      versionKey: messageVersionKey(item.message, sid),
      text: item.message.mes,
      preview: floorPreview(item.message.mes),
      blocks: mapped,
      warnings,
      defaultEmptied: defaultCheck.becomesEmpty && mapped.length > 0,
    });
  }

  return {
    id: newId(),
    chatKey: startKey,
    cleanupKey: cKey,
    includeUser,
    collapseBlankLines,
    scannedCount: frozen.length,
    scannedFloors: frozen,
    matchedCount: sections.filter(s => s.blocks.length > 0).length,
    totalBlocks,
    sections,
  };
}

export function createEmptyCleanupSession() {
  return {
    phase: 'setup',
    snapshot: null,
    snapshotDirty: false,
    selection: null,
    scan: null,
    addDraft: { start: '', end: '' },
    collapsedSections: new Set(),
    expandedBlocks: new Set(),
  };
}

export function resetCleanupSession(ui) {
  ui.cleanupSession = createEmptyCleanupSession();
  ui.cleanupNotice = null;
}

export function loadCleanupSnapshot(ui) {
  const session = ui.cleanupSession;
  const prevSnapshot = session.snapshot;
  const remembered = prevSnapshot && session.selection ? rememberSelectionRefs(prevSnapshot, session.selection) : null;
  const prevSelection = session.selection ? { ...session.selection, prevFloors: remembered?.prevFloors ?? [], selectedRefs: remembered } : null;
  const snapshot = inspectCleanupFloors(ui.c);
  const sameChat = prevSnapshot && prevSnapshot.chatKey === snapshot.chatKey;
  session.snapshot = snapshot;
  session.snapshotDirty = false;
  session.selection = sameChat ? reconcileBatchSelection(snapshot, prevSelection) : createInitialBatchSelection(snapshot);
  session.phase = 'setup';
}

function isCleanupSnapshotStale(ui) {
  const session = ui.cleanupSession;
  const snap = session?.snapshot;
  if (!snap || session.snapshotDirty) return true;
  const ctx = ui.c.context?.();
  const s = ui.c.settings();
  if (!ctx || snap.chatKey !== chatKey(ctx)) return true;
  if (snap.cleanupKey !== cleanupRulesKey(s)) return true;
  if (Boolean(snap.includeUser) !== Boolean(ui.c.includeUserFor?.('cleanup'))) return true;
  return false;
}

export function cleanupEditable(ui, scan = ui.cleanupSession?.scan) {
  if (!scan) return false;
  const ctx = ui.c.context?.();
  const s = ui.c.settings();
  if (!ctx || scan.chatKey !== chatKey(ctx)) return false;
  if (s.enabled === false) return false;
  return scan.cleanupKey === cleanupRulesKey(s) && Boolean(scan.includeUser) === Boolean(ui.c.includeUserFor?.('cleanup'));
}

export function renderCleanupNoticeBanner(ui) {
  const notice = ui.cleanupNotice;
  if (!notice || !ui.c?.undoCleanup || ui.c.undoCleanup.chatKey !== chatKey(ui.c.context())) return '';
  return `<div class="tr-cleanup-banner" role="status"><span>已清理 ${notice.floorCount} 层，共 ${notice.blockCount} 处包裹内容</span><div class="tr-cleanup-banner-actions">${button('撤销清理', 'data-action="cleanup-undo"')}${button('×', 'data-action="dismiss-cleanup-notice" aria-label="关闭提示"')}</div></div>`;
}

export function cleanupFooter(ui) {
  const foot = ui.dialog.querySelector('.tr-foot');
  if (!foot) return;
  const session = ui.cleanupSession;
  if (session.phase === 'setup') {
    const snap = session.snapshot;
    const sel = session.selection;
    const floors = snap?.floors ?? [];
    if (!floors.length) { foot.innerHTML = ''; return; }
    const selectedCount = selectedBatchFloors(snap, sel).length;
    const hasRules = effectiveCleanupRules(ui.c.settings()).length > 0;
    const canScan = selectedCount > 0 && hasRules;
    foot.innerHTML = `<span class="tr-meta" data-cleanup-selected-count>已选 ${selectedCount} / ${floors.length} 层</span><div>${button('开始扫描', `class="tr-primary" data-action="cleanup-scan" ${canScan ? '' : 'disabled'}`)}</div>`;
    return;
  }
  const scan = session.scan;
  if (!scan) { foot.innerHTML = ''; return; }
  const editable = cleanupEditable(ui, scan);
  const eligibleBlocks = scan.sections.flatMap(s => s.blocks.filter(b => !b.conflict));
  const selectedCount = eligibleBlocks.filter(b => b.selected).length;
  const allChecked = Boolean(eligibleBlocks.length && selectedCount === eligibleBlocks.length);
  foot.innerHTML = `<label class="tr-check"><input type="checkbox" data-cleanup-preview-all ${allChecked ? 'checked' : ''} ${!editable || !eligibleBlocks.length ? 'disabled' : ''}>全选</label><div>${button(`应用清理 ${selectedCount}`, `class="tr-primary" data-action="cleanup-apply" ${!editable || !selectedCount || ui.c.busy ? 'disabled' : ''}`)}</div>`;
  const allBox = foot.querySelector('[data-cleanup-preview-all]');
  if (allBox) allBox.indeterminate = selectedCount > 0 && selectedCount < eligibleBlocks.length;
}

export function syncCleanupSetupDOM(ui) {
  const session = ui.cleanupSession;
  const snap = session?.snapshot;
  const sel = session?.selection;
  if (!snap || !sel || !ui.dialog) return;
  const floors = snap.floors ?? [];
  const selected = selectedBatchFloors(snap, sel);
  const selectedCount = selected.length;
  const total = floors.length;
  const hasRules = effectiveCleanupRules(ui.c.settings()).length > 0;
  const canScan = selectedCount > 0 && hasRules;

  ui.dialog.querySelectorAll?.('[data-cleanup-floor]')?.forEach(input => {
    input.checked = sel.selectedKeys.has(input.dataset.cleanupFloor);
  });
  const allBox = ui.dialog.querySelector?.('[data-cleanup-all]');
  if (allBox) {
    const st = batchAllCheckState(snap, sel);
    allBox.checked = st.checked;
    allBox.indeterminate = st.indeterminate;
    allBox.disabled = st.disabled;
  }
  const rangeEl = ui.dialog.querySelector?.('.tr-bar-range');
  if (rangeEl) rangeEl.textContent = total ? formatFloorRangeLabel(floors, selected) : '0#';
  const topCount = ui.dialog.querySelector?.('[data-cleanup-top-count]');
  if (topCount) topCount.textContent = `已选${selectedCount}/${total}层`;
  const footCount = ui.dialog.querySelector?.('[data-cleanup-selected-count]');
  if (footCount) footCount.textContent = `已选 ${selectedCount} / ${total} 层`;
  ui.dialog.querySelectorAll?.('[data-action="cleanup-scan"]')?.forEach(btn => {
    btn.disabled = !canScan || Boolean(ui.c.busy);
  });
}

function syncCleanupPreviewDOM(ui) {
  const session = ui.cleanupSession;
  const scan = session?.scan;
  if (!scan) return;
  const editable = cleanupEditable(ui, scan);
  for (const section of scan.sections) {
    const box = ui.dialog.querySelector(`[data-cleanup-section-all="${CSS.escape(section.id)}"]`);
    if (!box) continue;
    const st = cleanupFloorSelectionState(section);
    box.checked = st.checked;
    box.indeterminate = st.indeterminate;
    box.disabled = !editable || st.disabled;
  }
  cleanupFooter(ui);
}

export function renderCleanupPanel(ui, modeButtonHtml = '') {
  const session = ui.cleanupSession;
  const pendingHtml = renderPendingSaveBanner(ui);
  const noticeHtml = renderCleanupNoticeBanner(ui);
  if (ui.c.settings().enabled === false) {
    ui.body(`${pendingHtml}<div class="tr-empty">插件已停用。可以在“设置”中重新启用。</div>`);
    return;
  }
  if (session.phase === 'preview' && session.scan) {
    const html = renderCleanupPreview({
      scan: session.scan,
      editable: cleanupEditable(ui, session.scan),
      collapsedSections: session.collapsedSections,
      expandedBlocks: session.expandedBlocks,
      modeButtonHtml,
    });
    ui.body(`${pendingHtml}${noticeHtml}${html}`);
    syncCleanupPreviewDOM(ui);
    return;
  }
  if (isCleanupSnapshotStale(ui)) loadCleanupSnapshot(ui);
  const s = ui.c.settings();
  const rules = listCleanupRules(s);
  const html = renderCleanupSetup({
    snapshot: session.snapshot,
    selection: session.selection,
    rules,
    includeUser: Boolean(ui.c.includeUserFor?.('cleanup')),
    addDraft: session.addDraft,
    modeButtonHtml,
  });
  ui.body(`${pendingHtml}${noticeHtml}${html}`);
  syncCleanupSetupDOM(ui);
  cleanupFooter(ui);
}

function commitCleanupRecent(ui, raw, { inPlace = false } = {}) {
  const session = ui.cleanupSession;
  const inputEl = ui.dialog?.querySelector?.('[data-cleanup-recent-input]');
  try {
    applyBatchRecent(session.snapshot, session.selection, raw);
  } catch (error) {
    if (inputEl) inputEl.value = String(session.selection.recentCount ?? 10);
    throw error;
  }
  ui.say('');
  if (inPlace) syncCleanupSetupDOM(ui);
  else ui.render();
}

export async function applyCleanup(ui, undo = false) {
  if (undo) {
    if (!ui.c.undoCleanup) throw new Error('没有可撤销的清理记录。');
    const targetUids = new Set((ui.c.undoCleanup.items ?? []).map(it => it.messageUid).filter(Boolean));
    for (const msg of ui.c.context()?.chat ?? []) {
      if (targetUids.has(msg?.extra?.text_revision?.id) && ui.hasProtectedFloorEdits?.(msg)) {
        const idx = ui.c.context().chat.indexOf(msg);
        throw new Error(`${idx >= 0 ? `${idx}#` : '目标楼层'} 存在未完成的编辑草稿或未应用手改，请先处理后再撤销清理。`);
      }
    }
    ui.say('正在撤销上次清理并保存……');
    const res = await ui.c.commitCleanup(null, { undo: true, undoCleanup: ui.c.undoCleanup });
    ui.cleanupNotice = null;
    ui.render();
    ui.say(`已撤销 ${res.changed} 层的标签清理并确认保存。`);
    return;
  }

  const session = ui.cleanupSession;
  if (!session.scan) throw new Error('请先扫描待清理内容。');
  const affected = session.scan.sections.filter(s => s.blocks.some(b => b.selected && !b.conflict));
  if (!affected.length) { ui.say('请至少勾选一个要清理的包裹块。'); return; }
  for (const section of affected) {
    if (ui.hasProtectedFloorEdits?.(section.message)) {
      const idx = ui.c.context().chat.indexOf(section.message);
      throw new Error(`${idx >= 0 ? `${idx}#` : '目标楼层'} 存在未完成的草稿或未应用手改，请先处理后再清理。`);
    }
  }
  const summary = cleanupSummaryForScan(session.scan);
  ui.say('正在清理标签并保存……');
  const res = await ui.c.commitCleanup(session.scan);
  if (!res?.changed) { ui.say('没有需要清理的内容。'); return; }
  ui.cleanupNotice = { floorCount: summary.floorCount, blockCount: summary.blockCount };
  loadCleanupSnapshot(ui);
  session.scan = null;
  session.phase = 'setup';
  ui.render();
  ui.say(`已清理 ${summary.floorCount} 层，共 ${summary.blockCount} 处包裹内容并确认保存。`);
}

export async function handleCleanupClick(ui, data) {
  const session = ui.cleanupSession;
  if (data.action === 'dismiss-cleanup-notice') {
    ui.cleanupNotice = null;
    ui.render();
    return true;
  }
  if (data.action === 'cleanup-undo') {
    await applyCleanup(ui, true);
    return true;
  }
  if (data.action === 'cleanup-add-rule') {
    const pair = validateCleanupPair(session.addDraft.start, session.addDraft.end);
    const s = ui.c.settings();
    const cleanup = ensureCleanupSettings(s);
    const exists = listCleanupRules(s).some(r => r.start === pair.start && r.end === pair.end);
    if (exists) throw new Error('已存在相同的清理规则。');
    if (cleanup.customRules.length >= 50) throw new Error('自定义清理规则最多 50 条。');
    const role = defaultRoleForCustomPair(pair.start, pair.end);
    cleanup.customRules.push({ id: newId(), start: pair.start, end: pair.end, enabled: true, role });
    session.addDraft = { start: '', end: '' };
    session.snapshotDirty = true;
    ui.c.saveSettings();
    ui.render();
    ui.say(`已添加清理规则：${pair.start} … ${pair.end}`);
    return true;
  }
  if (data.action === 'cleanup-delete-rule' && data.cleanupRuleId) {
    const s = ui.c.settings();
    const cleanup = ensureCleanupSettings(s);
    cleanup.customRules = cleanup.customRules.filter(r => r.id !== data.cleanupRuleId);
    session.snapshotDirty = true;
    ui.c.saveSettings();
    ui.render();
    return true;
  }
  if (data.action === 'cleanup-cycle-role' && data.cleanupRuleId) {
    const s = ui.c.settings();
    const cleanup = ensureCleanupSettings(s);
    const order = ['assistant', 'user', 'all'];
    const custom = cleanup.customRules.find(r => r.id === data.cleanupRuleId);
    if (custom) {
      const next = order[(order.indexOf(custom.role) + 1) % order.length];
      custom.role = next;
    } else if (data.cleanupRuleId.startsWith('excl:')) {
      const key = data.cleanupRuleId.slice(5);
      const prev = cleanup.exclusionSelections[key] ?? { enabled: false, role: 'assistant' };
      prev.role = order[(order.indexOf(prev.role) + 1) % order.length];
      cleanup.exclusionSelections[key] = prev;
    }
    session.snapshotDirty = true;
    ui.c.saveSettings();
    ui.render();
    return true;
  }
  if (data.action === 'cleanup-apply-recent' && session.snapshot && session.selection) {
    const inputEl = ui.dialog?.querySelector?.('[data-cleanup-recent-input]');
    commitCleanupRecent(ui, inputEl ? inputEl.value : session.selection.recentCount, { inPlace: false });
    return true;
  }
  if (data.action === 'cleanup-apply-range' && session.snapshot && session.selection) {
    const matched = applyBatchRange(session.snapshot, session.selection, session.selection.rangeFrom, session.selection.rangeTo);
    ui.render();
    ui.say(matched ? `已选中区间内 ${matched} 条消息。` : '所选区间内没有符合条件的消息。');
    return true;
  }
  if (data.action === 'cleanup-scan') {
    if (isCleanupSnapshotStale(ui)) loadCleanupSnapshot(ui);
    const result = scanCleanupFloors(ui.c, session.snapshot, session.selection);
    session.scan = result;
    session.collapsedSections = new Set(result.sections.slice(1).map(s => s.id));
    session.expandedBlocks = new Set();
    session.phase = 'preview';
    ui.say('');
    ui.render();
    return true;
  }
  if (data.action === 'cleanup-back-setup') {
    loadCleanupSnapshot(ui);
    ui.render();
    return true;
  }
  if (data.action === 'cleanup-apply') {
    await applyCleanup(ui, false);
    return true;
  }
  if (data.action === 'cleanup-toggle-block-detail' && data.blockId) {
    if (session.expandedBlocks.has(data.blockId)) session.expandedBlocks.delete(data.blockId);
    else session.expandedBlocks.add(data.blockId);
    ui.render();
    return true;
  }
  if (data.cleanupSectionCollapse !== undefined) {
    const id = data.cleanupSectionCollapse;
    if (session.collapsedSections.has(id)) session.collapsedSections.delete(id);
    else session.collapsedSections.add(id);
    ui.render();
    return true;
  }
  return false;
}

export function handleCleanupInput(ui, el) {
  const session = ui.cleanupSession;
  if (el.dataset?.cleanupAddField) {
    session.addDraft[el.dataset.cleanupAddField] = el.value;
    return true;
  }
  if (el.dataset?.cleanupRangeInput && session.selection) {
    if (el.dataset.cleanupRangeInput === 'from') session.selection.rangeFrom = el.value;
    else session.selection.rangeTo = el.value;
    return true;
  }
  return false;
}

export function handleCleanupKeydown(ui, e) {
  if (e.key !== 'Enter') return false;
  const el = e.target;
  const session = ui.cleanupSession;
  if (el.hasAttribute?.('data-cleanup-recent-input') && session.snapshot && session.selection) {
    e.preventDefault();
    commitCleanupRecent(ui, el.value, { inPlace: false });
    ui.dialog?.querySelector?.('[data-cleanup-recent-input]')?.focus({ preventScroll: true });
    return true;
  }
  if (el.dataset?.cleanupRangeInput !== undefined && session.snapshot && session.selection) {
    e.preventDefault();
    const matched = applyBatchRange(session.snapshot, session.selection, session.selection.rangeFrom, session.selection.rangeTo);
    ui.render();
    ui.say(matched ? `已选中区间内 ${matched} 条消息。` : '所选区间内没有符合条件的消息。');
    return true;
  }
  return false;
}

export function handleCleanupChange(ui, el) {
  const session = ui.cleanupSession;
  if (el.dataset?.cleanupRuleToggle !== undefined) {
    const id = el.dataset.cleanupRuleToggle;
    const s = ui.c.settings();
    const cleanup = ensureCleanupSettings(s);
    const custom = cleanup.customRules.find(r => r.id === id);
    if (custom) {
      custom.enabled = el.checked;
    } else if (id.startsWith('excl:')) {
      const key = id.slice(5);
      const prev = cleanup.exclusionSelections[key] ?? { enabled: false, role: 'assistant' };
      prev.enabled = el.checked;
      cleanup.exclusionSelections[key] = prev;
    }
    session.snapshotDirty = true;
    ui.c.saveSettings();
    ui.render();
    return true;
  }
  if (el.hasAttribute?.('data-cleanup-recent-input') && session.snapshot && session.selection) {
    commitCleanupRecent(ui, el.value, { inPlace: true });
    return true;
  }
  if (el.hasAttribute?.('data-cleanup-all') && session.snapshot && session.selection) {
    toggleBatchAll(session.snapshot, session.selection, el.checked);
    ui.say('');
    ui.render();
    ui.dialog.querySelector('[data-cleanup-all]')?.focus({ preventScroll: true });
    return true;
  }
  if (el.dataset?.cleanupFloor !== undefined && session.selection) {
    toggleBatchFloor(session.snapshot, session.selection, el.dataset.cleanupFloor, el.checked);
    syncCleanupSetupDOM(ui);
    return true;
  }
  if (el.dataset?.cleanupSectionAll !== undefined && session.scan) {
    const section = session.scan.sections.find(s => s.id === el.dataset.cleanupSectionAll);
    if (section) {
      section.blocks.filter(b => !b.conflict).forEach(b => { b.selected = el.checked; });
      ui.render();
    }
    return true;
  }
  if (el.dataset?.cleanupBlock !== undefined && session.scan) {
    for (const section of session.scan.sections) {
      const block = section.blocks.find(b => b.globalId === el.dataset.cleanupBlock);
      if (block && !block.conflict) {
        block.selected = el.checked;
        ui.render();
        return true;
      }
    }
    return true;
  }
  if (el.hasAttribute?.('data-cleanup-preview-all') && session.scan) {
    for (const section of session.scan.sections) {
      section.blocks.filter(b => !b.conflict).forEach(b => { b.selected = el.checked; });
    }
    ui.render();
    return true;
  }
  return false;
}
