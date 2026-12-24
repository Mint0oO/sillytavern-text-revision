// Batch past-floor review panel state, rendering, inline editing, and event handlers.
import { inlineHTML, proposal, ready, hasUnappliedManualEdits } from './engine.js';
import { changedInput, stageEdit, discardEdits } from './ui-drafts.js';
import { clone, isDetectionCancelled, isAmbiguousSwipeBaseline } from './controller.js';
import {
  inspectBatchFloors, createInitialBatchSelection, reconcileBatchSelection, rememberSelectionRefs,
  applyBatchPreset, applyBatchRecent, applyBatchRange, toggleBatchAll, batchAllCheckState,
  toggleBatchSkipReviewed, toggleBatchFloor, selectedBatchFloors, formatFloorRangeLabel,
  countEffectiveBodyRules, batchEditable, scanBatchFloors,
  allBatchGroups, locateBatchGroup, batchSectionSelectionState,
} from './batch-scan.js';
import { renderBatchSetup, renderBatchReview } from './batch-view.js';
import { button } from './ui-primitives.js';
import { renderPendingSaveBanner } from './ui-review-panel.js';
import { normalizeScope, scopeKey } from './engine.js';
import { chatKey, rulesKey } from './controller.js';

export function createEmptyBatchSession() {
  return {
    phase: 'setup',
    snapshot: null,
    snapshotDirty: false,
    selection: null,
    selectedRefs: null,
    scan: null,
    edit: null,
    collapsedSections: new Set(),
    undoBatch: null,
    detection: null,
    epoch: 0,
    progress: null,
  };
}

export function resetBatchSession(ui) {
  const prev = ui.batchSession;
  if (prev?.detection) prev.detection.abort();
  ui.batchSession = createEmptyBatchSession();
  if (prev) ui.batchSession.epoch = (prev.epoch ?? 0) + 1;
  ui.batchSelectionMap = null;
}

export function hasUnappliedBatchEdits(ui) {
  const session = ui.batchSession;
  if (!session) return false;
  if (session.edit && changedInput(session.edit, locateBatchGroup(session.scan, session.edit.reviewId)?.group)) return true;
  if (session.scan && hasUnappliedManualEdits(allBatchGroups(session.scan))) return true;
  return false;
}

export function loadBatchSnapshot(ui) {
  const session = ui.batchSession;
  const prevSnapshot = session.snapshot;
  const remembered = prevSnapshot && session.selection ? rememberSelectionRefs(prevSnapshot, session.selection) : null;
  const prevSelection = session.selection ? { ...session.selection, prevFloors: remembered?.prevFloors ?? [], selectedRefs: remembered } : null;
  const snapshot = inspectBatchFloors(ui.c);
  const sameChat = prevSnapshot && prevSnapshot.chatKey === snapshot.chatKey;
  session.snapshot = snapshot;
  session.snapshotDirty = false;
  session.selection = sameChat ? reconcileBatchSelection(snapshot, prevSelection) : createInitialBatchSelection(snapshot);
  session.phase = 'setup';
  ui.batchSelectionMap = null;
}

function isBatchSnapshotStale(ui) {
  const session = ui.batchSession;
  const snap = session?.snapshot;
  if (!snap || session.snapshotDirty) return true;
  const ctx = ui.c.context?.();
  const s = ui.c.settings();
  if (!ctx || snap.chatKey !== chatKey(ctx)) return true;
  if (snap.rulesKey !== rulesKey(s)) return true;
  if (Boolean(snap.includeUser) !== Boolean(ui.c.includeUserFor?.('batch'))) return true;
  try {
    if (snap.scopeKey !== scopeKey(normalizeScope(s))) return true;
  } catch {
    if (snap.scopeKey !== '') return true;
  }
  return false;
}

export function batchSelectionState(ui, scan = ui.batchSession?.scan) {
  if (ui.batchSelectionMap?.scan !== scan) {
    ui.batchSelectionMap = { scan, rows: new Map(allBatchGroups(scan).filter(ready).map(g => [g.reviewId, Boolean(g.selected)])) };
  }
  return ui.batchSelectionMap.rows;
}

export function syncBatchSectionCheckboxes(ui, scan = ui.batchSession?.scan, editable = batchEditable(ui.c, scan), sections = scan?.sections) {
  if (!scan) return;
  for (const section of sections) {
    const box = ui.dialog.querySelector(`[data-batch-section-all="${CSS.escape(section.id)}"]`);
    if (!box) continue;
    const st = batchSectionSelectionState(section);
    box.checked = st.checked;
    box.indeterminate = st.indeterminate;
    box.disabled = !editable || st.disabled;
  }
}

export function batchFooter(ui, scan = ui.batchSession?.scan, editable = scan && batchEditable(ui.c, scan)) {
  const foot = ui.dialog.querySelector('.tr-foot');
  if (!foot) return;
  if (ui.batchSession.phase === 'setup') {
    const snap = ui.batchSession.snapshot;
    const sel = ui.batchSession.selection;
    const floors = snap?.floors ?? [];
    if (!floors.length) { foot.innerHTML = ''; return; }
    const selectedCount = selectedBatchFloors(snap, sel).length;
    const ruleCount = countEffectiveBodyRules(ui.c.settings());
    const canScan = selectedCount > 0 && ruleCount > 0;
    foot.innerHTML = `<span class="tr-meta" data-batch-selected-count>已选 ${selectedCount} / ${floors.length} 层</span><div>${button('开始检测', `class="tr-primary" data-action="batch-scan" ${canScan ? '' : 'disabled'}`)}</div>`;
    return;
  }
  if (!scan || ui.batchSession.phase !== 'review') { foot.innerHTML = ''; return; }
  const rows = batchSelectionState(ui, scan);
  const selected = [...rows.values()].filter(Boolean).length;
  const canUndo = Boolean(ui.batchSession.undoBatch && ui.batchSession.undoBatch.scanId === scan.id);
  const undoBtn = canUndo ? button('撤销', 'data-action="batch-undo" title="仅在本次面板打开期间有效"') : '';
  foot.innerHTML = `<label class="tr-check"><input type="checkbox" data-all ${rows.size && rows.size === selected ? 'checked' : ''} ${!editable || !rows.size ? 'disabled' : ''}>全选</label><div>${undoBtn}${button(`应用所选 ${selected}`, `class="tr-primary" data-action="batch-apply" ${!editable || !selected || ui.batchSession.edit || ui.c.busy ? 'disabled' : ''}`)}</div>`;
}

export function syncBatchSetupControls(ui) {
  const session = ui.batchSession;
  if (!session?.snapshot || !session?.selection) return;
  const allBox = ui.dialog?.querySelector?.('[data-batch-all]');
  if (!allBox) return;
  const st = batchAllCheckState(session.snapshot, session.selection);
  allBox.checked = st.checked;
  allBox.indeterminate = st.indeterminate;
  allBox.disabled = st.disabled;
}

export function syncBatchSelectionDOM(ui) {
  const session = ui.batchSession;
  const snapshot = session?.snapshot;
  const selection = session?.selection;
  if (!snapshot || !selection || !ui.dialog) return;
  const floors = snapshot.floors ?? [];
  const selected = selectedBatchFloors(snapshot, selection);
  const selectedCount = selected.length;
  const total = floors.length;
  const ruleCount = countEffectiveBodyRules(ui.c.settings());
  const canScan = selectedCount > 0 && ruleCount > 0;
  const floorByKey = new Map(floors.map(f => [f.key, f]));

  ui.dialog.querySelectorAll?.('[data-batch-floor]')?.forEach(input => {
    const floor = floorByKey.get(input.dataset.batchFloor);
    if (!floor) return;
    const checked = selection.selectedKeys.has(floor.key);
    input.checked = checked;
    const entry = input.closest?.('.tr-batch-entry');
    if (entry) entry.classList.toggle('tr-batch-entry-reviewed', Boolean(selection.skipReviewed && floor.reviewed && !checked));
  });
  syncBatchSetupControls(ui);
  const rangeEl = ui.dialog.querySelector?.('.tr-bar-range');
  if (rangeEl) rangeEl.textContent = total ? formatFloorRangeLabel(floors, selected) : '0#';
  const topCountEl = ui.dialog.querySelector?.('[data-batch-top-count]');
  if (topCountEl) topCountEl.textContent = `已选${selectedCount}/${total}层`;
  const footCountEl = ui.dialog.querySelector?.('[data-batch-selected-count]');
  if (footCountEl) footCountEl.textContent = `已选 ${selectedCount} / ${total} 层`;
  const reasonEl = ui.dialog.querySelector?.('[data-batch-reason]');
  if (reasonEl) {
    const reason = ruleCount <= 0
      ? '当前没有生效的正文规则，请先在「规则」中启用至少一条规则。'
      : !selectedCount ? '请至少选择一个要检测的楼层。' : '';
    reasonEl.textContent = reason;
    reasonEl.hidden = !reason;
  }
  ui.dialog.querySelectorAll?.('[data-action="batch-scan"]')?.forEach(btn => {
    btn.disabled = !canScan || Boolean(ui.c.busy);
  });
}

function commitRecentInput(ui, raw, { inPlace = false } = {}) {
  const session = ui.batchSession;
  const inputEl = ui.dialog?.querySelector?.('[data-batch-recent-input]');
  try {
    applyBatchRecent(session.snapshot, session.selection, raw);
  } catch (error) {
    if (inputEl) inputEl.value = String(session.selection.recentCount ?? 10);
    throw error;
  }
  ui.say('');
  if (inPlace) syncBatchSelectionDOM(ui);
  else ui.render();
}

export function renderBatchPanel(ui, modeButtonHtml = '') {
  const session = ui.batchSession;
  ui.batchSelectionMap = null;
  const pendingHtml = renderPendingSaveBanner(ui) + (ui.renderCleanupNotice?.() ?? '');
  if (ui.c.settings().enabled === false) {
    ui.body(`${pendingHtml}<div class="tr-empty">插件已停用。可以在“设置”中重新启用。</div>`);
    return;
  }
  if (session.phase === 'detecting' || (session.phase === 'review' && session.scan)) {
    const editable = session.scan ? batchEditable(ui.c, session.scan) : false;
    const html = renderBatchReview({
      scan: session.scan,
      detecting: session.phase === 'detecting',
      progress: session.progress,
      editable,
      collapsedSections: session.collapsedSections,
      modeButtonHtml,
      renderRow: (g, isEditable) => ui.row(g, isEditable, {
        rowId: g.reviewId,
        editState: session.edit,
        isEditing: session.edit?.reviewId === g.reviewId && isEditable,
      }),
    });
    ui.body(`${pendingHtml}${html}`);
    if (session.phase === 'review' && session.scan) {
      syncBatchSectionCheckboxes(ui, session.scan, editable);
      batchFooter(ui, session.scan, editable);
    }
    return;
  }
  if (isBatchSnapshotStale(ui)) loadBatchSnapshot(ui);
  const settings = ui.c.settings();
  const html = renderBatchSetup({
    snapshot: session.snapshot,
    selection: session.selection,
    ruleCount: countEffectiveBodyRules(settings),
    modeButtonHtml,
  });
  ui.body(`${pendingHtml}${html}`);
  syncBatchSetupControls(ui);
  batchFooter(ui, null);
}

export function refreshBatchRows(ui, ids) {
  const scan = ui.batchSession?.scan;
  if (!scan) return;
  const editable = batchEditable(ui.c, scan);
  const rows = batchSelectionState(ui, scan);
  for (const id of new Set(ids)) {
    if (id === undefined || id === null) continue;
    const found = locateBatchGroup(scan, id);
    if (!found) continue;
    const { group } = found;
    if (ready(group)) rows.set(group.reviewId, Boolean(group.selected));
    else rows.delete(group.reviewId);
    const row = ui.dialog.querySelector(`.tr-rows > [data-group="${CSS.escape(String(id))}"]`);
    if (row) {
      row.outerHTML = ui.row(group, editable, {
        rowId: group.reviewId,
        editState: ui.batchSession.edit,
        isEditing: ui.batchSession.edit?.reviewId === group.reviewId && editable,
      });
    }
  }
  syncBatchSectionCheckboxes(ui, scan, editable, new Set(ids.map(id => locateBatchGroup(scan, id)?.section).filter(Boolean)));
  batchFooter(ui, scan, editable);
}

export function updateBatchSelection(ui, changed = allBatchGroups(ui.batchSession?.scan)) {
  const scan = ui.batchSession?.scan;
  if (!scan) return;
  const editable = batchEditable(ui.c, scan);
  const rows = batchSelectionState(ui, scan);
  for (const g of changed) {
    const eligible = ready(g);
    const selected = Boolean(g.selected && eligible);
    if (eligible) rows.set(g.reviewId, selected);
    else rows.delete(g.reviewId);
    const control = ui.dialog.querySelector(`[data-toggle="${CSS.escape(String(g.reviewId))}"]`);
    if (!control) continue;
    control.setAttribute('aria-pressed', String(selected));
    control.setAttribute('aria-label', `${selected ? '取消选择' : '选择'}第${g.reviewId + 1}字段：${proposal(g)}`);
    control.closest('.tr-row')?.classList.toggle('tr-selected', selected);
  }
  syncBatchSectionCheckboxes(ui, scan, editable, new Set(changed.map(g => locateBatchGroup(scan, g.reviewId)?.section).filter(Boolean)));
  const selected = [...rows.values()].filter(Boolean).length;
  const all = ui.dialog.querySelector('[data-all]');
  if (all) all.checked = Boolean(rows.size && rows.size === selected);
  const apply = ui.dialog.querySelector('[data-action="batch-apply"]');
  if (apply) {
    apply.textContent = `应用所选 ${selected}`;
    apply.disabled = !editable || !selected || Boolean(ui.batchSession.edit) || ui.c.busy;
  }
}

export async function detectBatch(ui, { skipConfirm = false } = {}) {
  const session = ui.batchSession;
  ui.c.assertIdle();
  if (!skipConfirm && hasUnappliedBatchEdits(ui)) {
    if (!globalThis.confirm('当前批量结果中还有未应用的手工修改，重新检测会清空这些修改，确定继续吗？')) return null;
  }
  if (!session.snapshot) loadBatchSnapshot(ui);
  session.detection?.abort();
  const detection = new AbortController();
  session.detection = detection;
  const epoch = ++session.epoch;
  session.phase = 'detecting';
  session.progress = null;
  ui.say('');
  ui.render();
  try {
    const result = await scanBatchFloors(ui.c, session.snapshot, session.selection, {
      signal: detection.signal,
      onProgress: info => {
        if (epoch !== session.epoch || session.phase !== 'detecting') return;
        session.progress = info;
        const el = ui.dialog.querySelector('[data-batch-progress]');
        if (el) el.textContent = `正在检测 ${info.index} / ${info.total} 层（${info.floorId}#）……`;
      },
    });
    if (!result || epoch !== session.epoch || !ui.dialog.open) return null;
    session.scan = result;
    session.edit = null;
    session.undoBatch = null;
    session.collapsedSections = new Set(result.sections.slice(1).map(s => s.id));
    session.phase = 'review';
    ui.batchSelectionMap = null;
    ui.render();
    return result;
  } catch (error) {
    if (epoch !== session.epoch) return null;
    session.phase = session.scan ? 'review' : 'setup';
    session.progress = null;
    if (ui.dialog.open) ui.render();
    if (!isDetectionCancelled(error)) throw error;
    return null;
  } finally {
    if (session.detection === detection) session.detection = null;
  }
}

export function finalizeBatchCommit(ui, result) {
  const session = ui.batchSession;
  const plan = result?.plan;
  if (!plan || !session?.scan || plan.scanId !== session.scan.id) return;
  const scan = session.scan;
  if (plan.undo) {
    for (const item of plan.items ?? []) {
      const section = scan.sections.find(s => s.id === item.sectionId);
      if (!section) continue;
      if (!isAmbiguousSwipeBaseline(section.swipeBaseline)) section.swipeBaseline = null;
      section.round.expected = item.after;
      section.round.groups = clone(item.previousGroups);
      discardEdits(section.round.groups);
      section.round.reviewed = Boolean(item.previousReviewed);
      section.round.blankLinePatches = clone(item.previousBlankLinePatches ?? []);
      section.groups = section.round.groups;
      for (const g of section.groups) {
        if (g.reviewId !== undefined) scan.groupMap.set(g.reviewId, { section, group: g });
      }
      section.count = section.round.count;
    }
    session.undoBatch = null;
  } else {
    const undoItems = [];
    for (const item of plan.items ?? []) {
      const section = scan.sections.find(s => s.id === item.sectionId);
      if (!section) continue;
      if (!isAmbiguousSwipeBaseline(section.swipeBaseline)) section.swipeBaseline = null;
      if (item.messageUid) {
        section.target.messageUid = item.messageUid;
        if (session.snapshot) {
          const snapFloor = session.snapshot.floors.find(f => f.key === section.key);
          if (snapFloor) snapFloor.messageUid = item.messageUid;
        }
      }
      if (item.nextRound) {
        const nextRound = item.nextRound;
        nextRound.groups.forEach((g, idx) => { g.reviewId = section.groups[idx]?.reviewId ?? g.reviewId; });
        section.round = nextRound;
        section.groups = nextRound.groups;
        for (const g of section.groups) {
          if (g.reviewId !== undefined) scan.groupMap.set(g.reviewId, { section, group: g });
        }
      }
      undoItems.push({
        sectionId: item.sectionId,
        target: clone(section.target),
        messageUid: item.messageUid,
        swipeId: item.swipeId,
        versionKey: item.versionKey,
        before: item.before,
        after: item.after,
        prevReviewState: clone(item.prevReviewState),
        previousGroups: clone(item.previousGroups),
        previousReviewed: item.previousReviewed,
        previousBlankLinePatches: clone(item.previousBlankLinePatches ?? []),
        floorLabel: item.floorLabel,
        reversals: item.reversals,
        summary: item.summary,
      });
    }
    session.undoBatch = { scanId: scan.id, items: undoItems };
  }
  ui.batchSelectionMap = null;
  // Invalidate single-floor round if it was modified by this batch.
  const panelRound = ui.panelRound();
  if (panelRound) {
    const touched = new Set((plan.items ?? []).map(it => it.messageUid).filter(Boolean));
    if (touched.has(panelRound.messageUid)) {
      panelRound.undo = null;
    }
  }
}

export async function applyBatchChanges(ui, undo = false) {
  const session = ui.batchSession;
  if (session.edit) {
    const found = locateBatchGroup(session.scan, session.edit.reviewId);
    if (changedInput(session.edit, found?.group)) throw new Error('请先完成或取消当前编辑。');
    session.edit = null;
    ui.viewport?.();
  }
  if (!session.scan) throw new Error('请先进行批量检测。');

  if (undo && session.undoBatch) {
    const affectedSections = session.scan.sections.filter(s => session.undoBatch.items.some(it => it.sectionId === s.id));
    if (affectedSections.some(s => hasUnappliedManualEdits(s.groups))) {
      if (!globalThis.confirm('上次应用后部分楼层又有新的未应用手改，撤销会覆盖这些手改，确定继续吗？')) return;
    }
  }

  ui.say(undo ? '正在撤销批量修改并保存……' : '正在批量应用并保存……');
  const result = await ui.c.commitBatch(session.scan, { undo, undoBatch: session.undoBatch });
  if (!result?.changed) { ui.say('没有需要应用的修改。'); return; }
  finalizeBatchCommit(ui, result);
  ui.render();
  ui.say(undo ? `已撤销 ${result.changed} 层批量修改并确认保存。` : `已批量应用 ${result.changed} 层修改并确认保存。`);
}

function finishBatchEdit(ui, text = ui.batchSession.edit.text) {
  const session = ui.batchSession;
  const found = locateBatchGroup(session.scan, session.edit.reviewId);
  if (!found) return;
  const { group } = found;
  stageEdit(group, text, session.edit.matches);
  session.edit = null;
  ui.viewport?.();
  ui.say('');
  refreshBatchRows(ui, [group.reviewId]);
}

function refreshBatchEditor(ui) {
  const session = ui.batchSession;
  const found = locateBatchGroup(session.scan, session.edit.reviewId);
  if (!found) return;
  const { group } = found;
  session.edit.text = proposal({ ...group, kept: false, matches: session.edit.matches, manual: false });
  session.edit.expanded = true;
  refreshBatchRows(ui, [group.reviewId]);
}

export async function handleBatchClick(ui, data, b, e) {
  const session = ui.batchSession;
  if (data.batchPreset !== undefined && session.snapshot && session.selection) {
    applyBatchPreset(session.snapshot, session.selection, data.batchPreset);
    ui.render();
    return true;
  }
  if (data.action === 'batch-apply-recent' && session.snapshot && session.selection) {
    const inputEl = ui.dialog?.querySelector?.('[data-batch-recent-input]');
    const raw = inputEl ? inputEl.value : session.selection.recentCount;
    commitRecentInput(ui, raw, { inPlace: true });
    return true;
  }
  if (data.action === 'batch-apply-range' && session.snapshot && session.selection) {
    const matched = applyBatchRange(session.snapshot, session.selection, session.selection.rangeFrom, session.selection.rangeTo);
    syncBatchSelectionDOM(ui);
    ui.say(matched ? `已选中区间内 ${matched} 条消息。` : '所选区间内没有符合条件的消息。');
    return true;
  }
  if (data.action === 'batch-scan') {
    await detectBatch(ui);
    return true;
  }
  if (data.action === 'batch-cancel-scan') {
    session.epoch++;
    session.detection?.abort();
    session.detection = null;
    session.progress = null;
    session.scan = null;
    session.edit = null;
    session.undoBatch = null;
    session.phase = 'setup';
    ui.viewport?.();
    ui.render();
    ui.say('已取消批量检测。');
    return true;
  }
  if (data.action === 'batch-back-setup') {
    session.scan = null;
    session.edit = null;
    session.undoBatch = null;
    ui.viewport?.();
    loadBatchSnapshot(ui);
    ui.render();
    return true;
  }
  if (data.action === 'batch-apply') {
    await applyBatchChanges(ui, false);
    return true;
  }
  if (data.action === 'batch-undo') {
    await applyBatchChanges(ui, true);
    return true;
  }
  if (data.batchSectionCollapse !== undefined) {
    const id = data.batchSectionCollapse;
    const section = session.scan?.sections.find(s => s.id === id);
    const card = b.closest('[data-batch-section]');
    if (!section || !card) return true;
    const opening = session.collapsedSections.has(id);
    if (opening) {
      session.collapsedSections.delete(id);
      const editable = batchEditable(ui.c, session.scan);
      const rows = section.groups.map(g => ui.row(g, editable, {
        rowId: g.reviewId, editState: session.edit, isEditing: false,
      })).join('');
      card.insertAdjacentHTML('beforeend', `<div class="tr-rows">${rows}</div>`);
    } else {
      if (session.edit?.sectionId === id) finishBatchEdit(ui);
      session.collapsedSections.add(id);
      card.querySelector('.tr-rows')?.remove();
    }
    card.classList.toggle('tr-char-section-collapsed', !opening);
    b.querySelector('.tr-group-chevron')?.classList.toggle('tr-chevron-closed', !opening);
    b.setAttribute('aria-expanded', String(opening));
    b.setAttribute('aria-label', `${opening ? '收起' : '展开'} ${section.floorId}#`);
    b.focus({ preventScroll: true });
    return true;
  }

  if (session.phase !== 'review' || !session.scan) return false;
  if (data.toggle !== undefined) {
    const found = locateBatchGroup(session.scan, data.toggle);
    if (!found) return true;
    if (!batchEditable(ui.c, session.scan)) throw new Error('规则或检测范围已变化，请重新检测。');
    if (ready(found.group)) found.group.selected = !found.group.selected;
    updateBatchSelection(ui, [found.group]);
    if (e.detail === 0) b.focus({ preventScroll: true });
    return true;
  }
  if (data.quick !== undefined) {
    const id = Number(data.quickGroup), found = locateBatchGroup(session.scan, id);
    if (!found) return true;
    if (!batchEditable(ui.c, session.scan)) throw new Error('规则或检测范围已变化，请重新检测。');
    if (session.edit && session.edit.reviewId !== id) finishBatchEdit(ui);
    const g = found.group;
    if (data.quick === 'restore') {
      discardEdits([g]);
      g.kept = true; g.manual = false; g.draft = null; g.userEdited = false; g.selected = false;
      g.matches.forEach(m => { m.done = true; });
    } else if (data.quick === 'delete') {
      stageEdit(g, '');
    }
    session.edit = null;
    ui.viewport?.();
    refreshBatchRows(ui, [id]);
    return true;
  }
  if (data.edit !== undefined) {
    const id = Number(data.edit), found = locateBatchGroup(session.scan, id);
    if (!found) return true;
    if (!batchEditable(ui.c, session.scan)) throw new Error('规则或检测范围已变化，请重新检测。');
    if (session.edit) finishBatchEdit(ui);
    ui.say('');
    session.edit = { reviewId: id, sectionId: found.section.id, text: proposal(found.group), matches: clone(found.group.matches), expanded: false };
    refreshBatchRows(ui, [id]);
    ui.dialog.querySelector('#tr-edit')?.focus();
    return true;
  }
  if (data.random !== undefined || data.deleteMatch !== undefined) {
    const m = session.edit.matches.find(item => item.id === Number(data.random ?? data.deleteMatch));
    if (data.deleteMatch !== undefined) m.value = m.value === '' ? null : '';
    else { const values = m.options.filter(v => v !== m.value); m.value = values[Math.floor(Math.random() * values.length)]; }
    refreshBatchEditor(ui);
    return true;
  }
  if (data.keep !== undefined) {
    const found = locateBatchGroup(session.scan, data.keep);
    if (!found) return true;
    const g = found.group;
    discardEdits([g]);
    g.kept = true; g.userEdited = false; g.selected = false; g.matches.forEach(m => { m.done = true; });
    session.edit = null;
    ui.viewport?.();
    refreshBatchRows(ui, [g.reviewId]);
    return true;
  }
  if (data.action === 'cancel-edit' && session.edit) {
    const id = session.edit.reviewId;
    session.edit = null;
    ui.viewport?.();
    ui.say('');
    refreshBatchRows(ui, [id]);
    return true;
  }
  if (data.action === 'delete-sentence' && session.edit) { finishBatchEdit(ui, ''); return true; }
  if (data.action === 'finish-edit' && session.edit) { finishBatchEdit(ui); return true; }
  return false;
}

export function handleBatchInput(ui, el) {
  const session = ui.batchSession;
  if (el.dataset?.batchRangeInput && session.selection) {
    if (el.dataset.batchRangeInput === 'from') session.selection.rangeFrom = el.value;
    else session.selection.rangeTo = el.value;
    return true;
  }
  if (el.id === 'tr-edit' && session.phase === 'review' && session.edit) {
    session.edit.text = el.value;
    const found = locateBatchGroup(session.scan, session.edit.reviewId);
    const preview = found && ui.dialog.querySelector(`[data-edit-preview="${found.group.reviewId}"] .tr-sentence`);
    if (preview) preview.innerHTML = inlineHTML({ ...found.group, kept: false, manual: true, draft: session.edit.text });
    return true;
  }
  return false;
}

export function handleBatchKeydown(ui, e) {
  if (e.key !== 'Enter') return false;
  const el = e.target;
  const session = ui.batchSession;
  if (!session?.snapshot || !session?.selection) return false;
  if (el.hasAttribute?.('data-batch-recent-input')) {
    e.preventDefault();
    commitRecentInput(ui, el.value, { inPlace: false });
    ui.dialog?.querySelector?.('[data-batch-recent-input]')?.focus({ preventScroll: true });
    return true;
  }
  if (el.dataset?.batchRangeInput !== undefined) {
    e.preventDefault();
    const matched = applyBatchRange(session.snapshot, session.selection, session.selection.rangeFrom, session.selection.rangeTo);
    syncBatchSelectionDOM(ui);
    ui.say(matched ? `已选中区间内 ${matched} 条消息。` : '所选区间内没有符合条件的消息。');
    return true;
  }
  return false;
}

export function handleBatchChange(ui, el) {
  const session = ui.batchSession;
  if (el.hasAttribute?.('data-batch-recent-input') && session.snapshot && session.selection) {
    // Update selection DOM in place so blurring into a click on another control never drops that click.
    commitRecentInput(ui, el.value, { inPlace: true });
    return true;
  }
  if (el.hasAttribute?.('data-batch-all') && session.snapshot && session.selection) {
    toggleBatchAll(session.snapshot, session.selection, el.checked);
    ui.say('');
    syncBatchSelectionDOM(ui);
    ui.dialog.querySelector('[data-batch-all]')?.focus({ preventScroll: true });
    return true;
  }
  if (el.dataset?.batchFloor !== undefined && session.selection) {
    toggleBatchFloor(session.snapshot, session.selection, el.dataset.batchFloor, el.checked);
    syncBatchSelectionDOM(ui);
    ui.dialog.querySelector(`[data-batch-floor="${CSS.escape(el.dataset.batchFloor)}"]`)?.focus({ preventScroll: true });
    return true;
  }
  if (el.hasAttribute('data-batch-skip-reviewed') && session.snapshot && session.selection) {
    toggleBatchSkipReviewed(session.snapshot, session.selection, el.checked);
    syncBatchSelectionDOM(ui);
    ui.dialog.querySelector('[data-batch-skip-reviewed]')?.focus({ preventScroll: true });
    return true;
  }
  if (el.dataset?.batchSectionAll !== undefined && session.scan) {
    const section = session.scan.sections.find(s => s.id === el.dataset.batchSectionAll);
    if (section) {
      section.groups.filter(ready).forEach(g => { g.selected = el.checked; });
      updateBatchSelection(ui, section.groups);
    }
    return true;
  }
  if (session.phase === 'review' && session.scan) {
    if (el.hasAttribute('data-all')) {
      allBatchGroups(session.scan).filter(ready).forEach(g => { g.selected = el.checked; });
      updateBatchSelection(ui);
      return true;
    }
    if (el.dataset?.option !== undefined && session.edit) {
      const m = session.edit.matches.find(item => item.id === Number(el.dataset.option));
      m.value = m.options[Number(el.value)];
      refreshBatchEditor(ui);
      return true;
    }
  }
  return false;
}
