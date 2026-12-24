// Body-review screen, shared inline revision row/editor, and body-review event handlers.
import { escapeHTML as esc, inlineHTML, proposal, ready, hasUnappliedManualEdits } from './engine.js';
import { clone, chatKey, hasActiveChat } from './controller.js';
import { button, glyph, icon, renderChangeLog } from './ui-primitives.js';

export function renderModeButton(ui, { disabled = false } = {}) {
  if (!ui.capabilities?.batchReview && !ui.capabilities?.cleanup) return '';
  const expanded = ui.openMenu?.kind === 'mode';
  const label = ui.reviewMode === 'batch' ? '批量审查' : ui.reviewMode === 'cleanup' ? '清理标签' : '当前楼层';
  return button(label, `class="tr-bar-btn tr-mode-trigger" data-action="toggle-mode-menu" aria-haspopup="menu" aria-expanded="${expanded}"${disabled ? ' disabled' : ''}`);
}

export function renderFloorButton(ui, floor, { disabled = false } = {}) {
  if (floor === null || floor === undefined || floor < 0) return '';
  if (!ui.capabilities?.floorSwitcher) return `　${floor}#`;
  const expanded = ui.openMenu?.kind === 'floor';
  return button(`${floor}#`, `class="tr-bar-btn tr-floor-trigger" data-action="toggle-floor-menu" aria-haspopup="listbox" aria-expanded="${expanded}" aria-label="切换楼层，当前 ${floor}#"${disabled ? ' disabled' : ''}`);
}

function renderReviewBar(ui, { count = 0, fieldCount = 0, floor = -1, floorInteractive = true, modeDisabled = false, scanAction = 'scan', scanLabel = '重新检测', scanDisabled = false } = {}) {
  const showFloor = floor !== null && floor !== undefined && floor >= 0;
  const floorHtml = showFloor
    ? (floorInteractive ? renderFloorButton(ui, floor) : renderFloorButton(ui, floor, { disabled: true }))
    : '';
  const metaHtml = ui.capabilities?.floorSwitcher
    ? `<div class="tr-review-meta"><span title="字段按可独立修订的句段计数">${count}处问题/${fieldCount}字段</span>${floorHtml}</div>`
    : `<span title="字段按可独立修订的句段计数">${count}处问题/${fieldCount}字段${showFloor ? `　${floor}#` : ''}</span>`;
  const actionsHtml = ui.capabilities?.batchReview || ui.capabilities?.cleanup
    ? `<div class="tr-review-actions">${renderModeButton(ui, { disabled: modeDisabled })}${button(scanLabel, `class="tr-bar-btn" data-action="${scanAction}"${scanDisabled ? ' disabled' : ''}`)}</div>`
    : button(scanLabel, `data-action="${scanAction}"${scanDisabled ? ' disabled' : ''}`);
  return `<div class="tr-review-bar">${metaHtml}${actionsHtml}</div>`;
}

export function renderPendingSaveBanner(ui) {
  const pending = ui.c?.pendingSave;
  if (!pending) return '';
  const ctx = ui.c.context?.();
  const currentKey = ctx ? chatKey(ctx) : null;
  if (currentKey !== null && pending.chatKey !== currentKey) {
    return '<div class="tr-save-pending" role="alert"><span>另一个聊天仍有未确认的保存，请返回对应聊天处理。</span></div>';
  }
  const items = Array.isArray(pending.items) && pending.items.length
    ? pending.items
    : (typeof pending.text === 'string' ? [{ floorLabel: pending.round?.messageId >= 0 ? `${pending.round.messageId}#` : '本楼层', after: pending.text }] : []);
  const copies = items.length
    ? `<details><summary>复制本地修改${items.length > 1 ? `（${items.length} 层）` : ''}</summary>${items.map(it => `<label>${esc(it.floorLabel || '修改稿')}<textarea readonly rows="3">${esc(it.after ?? '')}</textarea></label>`).join('')}</details>`
    : '';
  const msg = pending.status === 'diverged'
    ? '服务器正文发生冲突，请在酒馆中核对。'
    : '保存结果尚未确认，当前修改暂不能继续应用。';
  const resolveBtn = pending.status === 'diverged' && typeof ui.c.resolvePendingWithServer === 'function'
    ? button('以服务器正文为准并解除锁定', 'data-action="resolve-pending-server"')
    : '';
  return `<div class="tr-save-pending" role="alert"><span>${msg}</span><div>${button('重新确认', 'data-action="confirm-save"')}${resolveBtn}</div>${copies}</div>`;
}

export function renderReviewPanel(ui) {
  ui.reviewSelection = null;
  const pendingHtml = renderPendingSaveBanner(ui) + (ui.renderCleanupNotice?.() ?? '');
  if (ui.c.settings().enabled === false) {
    ui.body(`${pendingHtml}<div class="tr-empty">插件已停用。可以在“设置”中重新启用。</div>`);
    return;
  }
  const ctx = ui.c.context?.();
  const activeChat = hasActiveChat(ctx);
  const includeUser = Boolean(ui.c.includeUserFor?.('single'));
  const hasAnyFloor = Boolean(activeChat && ui.capabilities?.floorSwitcher && Array.isArray(ctx?.chat) && ctx.chat.some(m => ui.c.isInspectableMessage ? ui.c.isInspectableMessage(m, { mode: 'single', includeUser }) : (ui.c.isInspectableReply ? ui.c.isInspectableReply(m) : (m && !m.is_user && !m.is_system && typeof m.mes === 'string' && m.mes.trim()))));
  if (ui.detecting) {
    const floor = ui.targetFloor?.() ?? null;
    const bar = ui.capabilities?.batchReview
      ? renderReviewBar(ui, { count: 0, fieldCount: 0, floor: floor !== null && floor >= 0 ? floor : 0, floorInteractive: false, modeDisabled: false, scanAction: 'scan', scanLabel: '检测中', scanDisabled: true })
      : '';
    ui.body(`${pendingHtml}${bar}<div class="tr-empty">正在检测${floor === null || floor < 0 ? '所选楼层' : ` ${floor}#`}……</div>`);
    return;
  }
  const r = ui.panelRound();
  if (!r) {
    if (ui.capabilities?.batchReview || ui.capabilities?.floorSwitcher) {
      const targetFloorId = ui.panelTarget ? (ui.targetFloor?.() ?? -1) : -1;
      const fallbackFloor = activeChat && hasAnyFloor
        ? (ui.c.latestEligibleMessage ? ui.c.latestEligibleMessage('single', { allowUndoable: true }) : (ui.c.latestReply?.({ allowUndoable: true }) ?? 0))
        : 0;
      const shownFloor = targetFloorId >= 0 ? targetFloorId : fallbackFloor;
      const bar = renderReviewBar(ui, {
        count: 0,
        fieldCount: 0,
        floor: shownFloor >= 0 ? shownFloor : 0,
        floorInteractive: activeChat && hasAnyFloor,
        modeDisabled: !activeChat,
        scanAction: ui.panelTarget ? 'scan' : 'scan-latest',
        scanLabel: '重新检测',
        scanDisabled: !activeChat || (!ui.panelTarget && !hasAnyFloor),
      });
      const message = !activeChat
        ? '请先打开一个聊天后再开始检测。'
        : ui.panelTarget ? '尚未获得所选楼层的检测结果。' : '打开一条消息后开始检测。';
      ui.body(`${pendingHtml}${bar}<div class="tr-empty">${message}</div>`);
      return;
    }
    ui.body(`${pendingHtml}<div class="tr-empty">${ui.panelTarget ? '尚未获得所选楼层的检测结果。' : '打开一条 AI 回复后开始检测。'}${button(ui.panelTarget ? '重新检测' : '检测最新回复', `data-action="${ui.panelTarget ? 'scan' : 'scan-latest'}"`)}</div>`);
    return;
  }
  const editable = ui.c.editable(r);
  const canUndo = typeof ui.c.canUndoRound === 'function' ? ui.c.canUndoRound(r) : Boolean(r.undo && editable);
  const floor = ui.c.locateRound(r, { allowEmpty: r.expected === '' && Boolean(r.undo) });
  const stale = [...(ui.drafts?.values() ?? [])].filter(d => d.chatKey === r.chatKey && d.messageUid === r.messageUid && !ui.draftFor(r, d.groupId));
  const staleDrafts = stale.length
    ? `<details class="tr-stale-drafts"><summary>${stale.length} 份旧草稿需人工核对</summary>${stale.map(d => `<div class="tr-stale-draft-item"><label>旧草稿<textarea readonly rows="3">${esc(d.text)}</textarea></label>${button('放弃此旧草稿', `data-action="discard-stale-draft" data-draft-key="${esc(d.key)}"`)}</div>`).join('')}</details>`
    : '';
  const uneditableEdits = !editable && hasUnappliedManualEdits(r.groups)
    ? `<div class="tr-save-pending"><span>当前记录已过期，还有未应用的手动修改。可以先复制保留，或直接放弃。</span>${button('放弃未应用手改', `data-action="discard-round-edits" data-round-id="${esc(r.id)}"`)}<details><summary>复制未应用手改</summary>${r.groups.filter(g => ((g.manual && g.draft != null) || g.userEdited) && ready(g)).map(g => `<textarea readonly rows="2">${esc(proposal(g))}</textarea>`).join('')}</details></div>`
    : '';
  const recordFailure = ui.c.recordSaveError ? `<div class="tr-save-pending">检测记录尚未可靠保存。${button('重试保存记录', 'data-action="retry-record-save"')}</div>` : '';
  const barHtml = renderReviewBar(ui, {
    count: r.count,
    fieldCount: r.groups.length,
    floor,
    floorInteractive: floor >= 0,
    modeDisabled: false,
    scanAction: 'scan',
    scanLabel: '重新检测',
    scanDisabled: false,
  });
  ui.body(`${pendingHtml}${barHtml}${recordFailure}${uneditableEdits}${staleDrafts}${!editable && !canUndo ? `<p class="tr-meta">${floor < 0 ? '所选楼层已不存在或身份无法确认，请重新选择该楼层。' : '正文或检测范围已变化，请重新检测。'}</p>` : ''}<div class="tr-rows">${r.groups.map(g => ui.row(g, editable)).join('') || `<p class="tr-empty">${esc(r.notice || '未发现匹配的问题。')}</p>`}</div>`);
  if (r.log?.length) ui.dialog.querySelector('.tr-main')?.insertAdjacentHTML('beforeend', renderChangeLog(r.log));
  ui.reviewFooter(r, editable);
}

export function reviewSelectionState(ui, r) {
  if (ui.reviewSelection?.round !== r) {
    ui.reviewSelection = { round: r, rows: new Map(r.groups.filter(ready).map(g => [g.id, Boolean(g.selected)])) };
  }
  return ui.reviewSelection.rows;
}

export function renderReviewFooter(ui, r, editable) {
  const rows = reviewSelectionState(ui, r), n = [...rows.values()].filter(Boolean).length;
  const canUndo = typeof ui.c.canUndoRound === 'function' ? ui.c.canUndoRound(r) : Boolean(r.undo && editable);
  ui.dialog.querySelector('.tr-foot').innerHTML = `<label class="tr-check"><input type="checkbox" data-all ${rows.size && rows.size === n ? 'checked' : ''} ${!editable || !rows.size ? 'disabled' : ''}>全选</label><div>${editable && !r.reviewed && !ui.edit ? button('完成审阅', 'data-action="finish-review"') : ''}${canUndo ? button('撤销', 'data-action="undo"') : ''}${button(`应用所选 ${n}`, `class="tr-primary" data-action="apply" ${!editable || !n || ui.edit || ui.c.busy ? 'disabled' : ''}`)}</div>`;
}

export function renderReviewRow(ui, g, editable, options = {}) {
  const rowId = options.rowId ?? g.id;
  const editState = options.editState !== undefined ? options.editState : ui.edit;
  const editing = options.isEditing !== undefined ? options.isEditing : (ui.edit?.groupId === g.id && ui.edit.roundId === ui.panelRound()?.id && editable);
  const selected = g.selected && ready(g);
  const preview = editing ? inlineHTML({ ...g, kept: false, manual: true, draft: editState.text }) : inlineHTML(g);
  const state = !editing && (g.kept || g.matches.every(m => m.done) && !ready(g)) ? (g.kept ? '已保留' : '已应用') : '';
  const content = editable && ready(g) && !editing
    ? button(`<span class="tr-sentence">${preview}</span>`, `class="tr-row-toggle" data-toggle="${rowId}" aria-pressed="${selected}" aria-label="${selected ? '取消选择' : '选择'}第${rowId + 1}字段：${esc(proposal(g))}"`)
    : `<div class="tr-row-text ${editing ? 'tr-edit-preview' : ''}" ${editing ? `data-edit-preview="${rowId}"` : ''}><p class="tr-sentence">${preview}</p></div>`;
  let editor = '';
  if (editing) {
    const d = editState;
    editor = `<div class="tr-inline-editor"><label class="tr-edit-field"><span class="tr-label">修改后</span><textarea id="tr-edit" aria-label="编辑整句" rows="3">${esc(d.text)}</textarea></label><details class="tr-candidates" ${d.expanded ? 'open' : ''}><summary>替换候选</summary>${d.matches.filter(m => m.options.length || m.remove).map(m => `<div class="tr-candidate"><label for="tr-option-${m.id}">${esc(m.old)}</label><div class="tr-replace">${m.options.length ? `<select id="tr-option-${m.id}" data-option="${m.id}"><option value="" disabled ${m.value === null || m.value === '' ? 'selected' : ''}>替换为…</option>${m.options.map((v, i) => `<option value="${i}" ${m.value === v ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select>${m.options.length > 1 ? button('换一个', `data-random="${m.id}"`) : ''}` : '<span class="tr-meta">未设置替换词</span>'}</div>${button('删除', `class="tr-delete" data-delete-match="${m.id}" aria-pressed="${m.value === ''}"`)}</div>`).join('') || '<p class="tr-meta">请直接编辑整句。</p>'}</details><div class="tr-edit-actions"><div>${button('不改这句', `data-keep="${rowId}"`)}${button('删除整句', 'class="tr-delete-sentence" data-action="delete-sentence"')}</div><div>${button('取消', 'data-action="cancel-edit"')}${button('完成', 'data-action="finish-edit"')}</div></div></div>`;
  }
  const actions = editable && !editing ? `<div class="tr-row-actions">${icon('pencil', `编辑第${rowId + 1}句`, `data-edit="${rowId}"`)}<button type="button" class="tr-icon tr-more" aria-label="展开第${rowId + 1}句快捷操作" aria-expanded="false" data-quick-toggle="${rowId}">${glyph('more')}</button><div class="tr-quick-menu" data-quick-menu="${rowId}" hidden><button type="button" data-quick="restore" data-quick-group="${rowId}">恢复</button><button type="button" class="tr-delete" data-quick="delete" data-quick-group="${rowId}">删除</button></div></div>` : '';
  return `<section data-group="${rowId}" class="tr-row ${selected ? 'tr-selected' : ''} ${editable ? 'tr-row-editable' : ''} ${editing ? 'tr-row-editing' : ''} ${state === '已应用' ? 'tr-state-applied' : state === '已保留' ? 'tr-state-kept' : ''}">${content}${state ? `<span class="tr-sr-only">${state}</span>` : ''}${actions}${editor}</section>`;
}

export function refreshReviewRows(ui, r, ids) {
  const editable = ui.c.editable(r), rows = reviewSelectionState(ui, r);
  for (const id of new Set(ids)) {
    const g = r.groups[id];
    if (!g) continue;
    if (ready(g)) rows.set(g.id, Boolean(g.selected)); else rows.delete(g.id);
    const row = ui.dialog.querySelector(`.tr-rows > [data-group="${CSS.escape(String(id))}"]`);
    if (row) row.outerHTML = ui.row(g, editable);
  }
  ui.reviewFooter(r, editable);
}

export function updateReviewSelection(ui, r, changed = r.groups) {
  const rows = reviewSelectionState(ui, r);
  for (const g of changed) {
    const eligible = ready(g), selected = Boolean(g.selected && eligible);
    if (eligible) rows.set(g.id, selected); else rows.delete(g.id);
    const control = ui.dialog.querySelector(`[data-toggle="${CSS.escape(String(g.id))}"]`);
    if (!control) continue;
    control.setAttribute('aria-pressed', String(selected));
    control.setAttribute('aria-label', `${selected ? '取消选择' : '选择'}第${g.id + 1}字段：${proposal(g)}`);
    control.closest('.tr-row')?.classList.toggle('tr-selected', selected);
  }
  const selected = [...rows.values()].filter(Boolean).length;
  const all = ui.dialog.querySelector('[data-all]');
  if (all) all.checked = Boolean(rows.size && rows.size === selected);
  const apply = ui.dialog.querySelector('[data-action="apply"]');
  if (apply) {
    apply.textContent = `应用所选 ${selected}`;
    apply.disabled = !selected || Boolean(ui.edit) || ui.c.busy;
  }
}

export function refreshReviewEditor(ui) {
  const g = ui.panelRound().groups[ui.edit.groupId];
  ui.edit.text = proposal({ ...g, kept: false, matches: ui.edit.matches, manual: false });
  ui.edit.expanded = true;
  ui.storeEdit();
  ui.refreshReviewRows(ui.panelRound(), [g.id]);
}

export async function finishReviewEdit(ui, text = ui.edit.text) {
  const r = ui.panelRound(); ui.c.target(r);
  const g = r.groups[ui.edit.groupId];
  g.matches = clone(ui.edit.matches);
  g.manual = false;
  g.kept = false;
  g.manual = text !== proposal(g);
  g.draft = text;
  g.userEdited = true;
  g.selected = ready(g);
  ui.drafts.delete(ui.edit.key);
  ui.saveDrafts();
  ui.edit = null;
  ui.say('');
  ui.refreshReviewRows(r, [g.id]);
  ui.badge();
  await ui.c.persistDraft();
}

export async function handleReviewClick(ui, data, b, e) {
  if (data.toggle !== undefined) {
    const r = ui.panelRound();
    ui.c.target(r);
    if (!ui.c.editable(r)) throw new Error('正文或检测范围已变化，请重新检测。');
    const g = r.groups[Number(data.toggle)];
    if (ready(g)) g.selected = !g.selected;
    ui.updateReviewSelection(r, [g]);
    if (e.detail === 0) b.focus({ preventScroll: true });
    return true;
  }
  if (data.quick !== undefined) {
    const r = ui.panelRound(), id = Number(data.quickGroup), g = r?.groups[id];
    ui.c.target(r); ui.c.assertIdle();
    if (!g || !ui.c.editable(r)) throw new Error('正文或检测范围已变化，请重新检测。');
    if (ui.edit && ui.edit.groupId !== id) throw new Error('请先完成或取消当前编辑。');
    if (data.quick === 'restore') { g.kept = true; g.manual = false; g.draft = null; g.userEdited = false; g.selected = false; g.matches.forEach(m => { m.done = true; }); }
    else if (data.quick === 'delete') { g.kept = false; g.manual = true; g.draft = ''; g.userEdited = true; g.selected = true; }
    ui.edit = null;
    ui.refreshReviewRows(r, [id]); ui.badge(); await ui.c.persistDraft();
    return true;
  }
  if (data.edit !== undefined) {
    const r = ui.panelRound(); ui.c.target(r); ui.c.assertIdle();
    const previousId = ui.edit?.groupId;
    const id = Number(data.edit), g = r.groups[id], key = `${r.id}:${id}`;
    const protectedFloors = new Set([...ui.drafts.values()].map(d => `${d.chatKey}:${d.messageUid}`));
    if (!ui.drafts.has(key) && !protectedFloors.has(`${r.chatKey}:${r.messageUid}`) && protectedFloors.size >= 10) throw new Error('已保护 10 个楼层的未完成草稿，请先完成或取消其中一个。');
    ui.edit = ui.draftFor(r, id) ?? { roundId: r.id, groupId: id, key, text: proposal(g), matches: clone(g.matches), expanded: false };
    ui.say('');
    ui.storeEdit(); ui.refreshReviewRows(r, [previousId, id]); ui.dialog.querySelector('#tr-edit').focus();
    return true;
  }
  if (data.random !== undefined || data.deleteMatch !== undefined) {
    const m = ui.edit.matches.find(item => item.id === Number(data.random ?? data.deleteMatch));
    if (data.deleteMatch !== undefined) m.value = m.value === '' ? null : '';
    else { const values = m.options.filter(v => v !== m.value); m.value = values[Math.floor(Math.random() * values.length)]; }
    ui.refreshEditor();
    return true;
  }
  if (data.keep !== undefined) {
    const r = ui.panelRound(), g = r.groups[Number(data.keep)];
    g.kept = true; g.userEdited = false; g.selected = false; g.matches.forEach(m => { m.done = true; });
    ui.drafts.delete(ui.edit?.key); ui.saveDrafts(); ui.edit = null;
    ui.refreshReviewRows(r, [g.id]); ui.badge(); await ui.c.persistDraft();
    return true;
  }
  if (data.action === 'discard-stale-draft' && data.draftKey) {
    if (!globalThis.confirm('确定放弃这份旧草稿吗？放弃前建议先复制需要保留的内容。')) return true;
    ui.drafts.delete(data.draftKey);
    ui.saveDrafts();
    ui.render();
    ui.say('已放弃旧草稿。');
    return true;
  }
  if (data.action === 'discard-round-edits' && data.roundId) {
    if (!globalThis.confirm('确定放弃这条记录中未应用的手工修改吗？放弃前建议先复制需要保留的内容。')) return true;
    await ui.c.discardRoundEdits(data.roundId);
    ui.render();
    ui.say('已放弃未应用手改并释放容量。');
    return true;
  }
  switch (data.action) {
    case 'retry-record-save': await ui.c.persistDraft(); ui.render(); ui.say('检测记录已重新提交保存。'); return true;
    case 'confirm-save': {
      const result = await ui.c.confirmPendingSave();
      const status = typeof result === 'string' ? result : result?.status;
      if (result?.kind === 'batch' && status === 'saved') {
        ui.onBatchPendingConfirmed?.(result);
      }
      ui.render();
      ui.say(status === 'saved' ? '服务器已确认保存。' : '服务器仍是原文；本地建议已恢复，可重新应用。');
      return true;
    }
    case 'resolve-pending-server': {
      if (!globalThis.confirm('确定以服务器当前正文与历史为准，并解除锁定吗？未保存到服务器的本地修改将不会自动写回。')) return true;
      const res = await ui.c.resolvePendingWithServer();
      ui.onPendingResolved?.(res);
      ui.render();
      ui.say(res?.reloaded ? '已按服务器状态重载聊天并解除锁定。请检查最新对话。' : '已同步服务器正文与历史并解除锁定。');
      return true;
    }
    case 'finish-review': await ui.c.finishReview(ui.panelRound()); ui.say('本轮已完成，未应用的内容保留，不再提醒。'); return true;
    case 'scan-latest': {
      const latest = ui.c.latestEligibleMessage ? ui.c.latestEligibleMessage('single') : ui.c.latestReply();
      if (latest < 0) throw new Error('当前没有可检测的消息。');
      const includeUser = Boolean(ui.c.includeUserFor?.('single'));
      ui.panelTarget = ui.c.captureTarget(latest, { includeUser }); ui.panelRoundId = null; ui.edit = null;
      await ui.detectPanelTarget(); return true;
    }
    case 'scan': {
      if (!ui.panelTarget) throw new Error('本次面板没有可重新检测的楼层。');
      await ui.detectPanelTarget(); return true;
    }
    case 'cancel-edit': {
      const id = ui.edit.groupId;
      ui.drafts.delete(ui.edit.key); ui.saveDrafts(); ui.edit = null;
      ui.say('');
      ui.refreshReviewRows(ui.panelRound(), [id]); return true;
    }
    case 'delete-sentence': await ui.finishEdit(''); return true;
    case 'finish-edit': await ui.finishEdit(); return true;
    case 'apply': ui.say('正在应用并保存……'); await ui.c.commit(ui.panelRound()); ui.say('已应用并确认保存，后续上下文将使用修改稿。'); return true;
    case 'undo': {
      const r = ui.panelRound();
      if (ui.edit) throw new Error('请先完成或取消当前编辑。');
      if (r && r.groups?.some(g => ui.draftFor(r, g.id))) throw new Error('本楼层还有未完成的编辑草稿，请先完成或取消编辑。');
      if (r && hasUnappliedManualEdits(r.groups) && !globalThis.confirm('本轮还有尚未应用的手工修改，撤销会恢复到上次应用前状态，确定继续吗？')) return true;
      ui.say('正在撤销并保存……');
      await ui.c.commit(r, { undo: true });
      ui.say('已撤销上次应用并确认保存。');
      return true;
    }
    default: return false;
  }
}

export function handleReviewInput(ui, el) {
  if (el.id !== 'tr-edit' || !ui.edit) return false;
  ui.edit.text = el.value;
  ui.storeEdit();
  const g = ui.panelRound().groups[ui.edit.groupId];
  const preview = ui.dialog.querySelector(`[data-edit-preview="${g.id}"] .tr-sentence`);
  if (preview) preview.innerHTML = inlineHTML({ ...g, kept: false, manual: true, draft: ui.edit.text });
  return true;
}

export function handleReviewChange(ui, el) {
  if (el.hasAttribute('data-all')) {
    const r = ui.panelRound();
    r.groups.filter(ready).forEach(g => { g.selected = el.checked; });
    ui.updateReviewSelection(r);
    return true;
  }
  if (el.dataset.option !== undefined) {
    const m = ui.edit.matches.find(item => item.id === Number(el.dataset.option));
    m.value = m.options[Number(el.value)];
    ui.refreshEditor();
    return true;
  }
  return false;
}
