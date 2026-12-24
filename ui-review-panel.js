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

function pendingItems(p) {
  const id = (p.round ?? p.identity)?.messageId;
  return p.items?.length ? p.items : [{ floorLabel: id >= 0 ? `${id}#` : '本楼层', after: p.text, before: p.before }];
}

function pendingTitle(p, preview, error = '') {
  const items = pendingItems(p);
  const target = items.length > 1 ? `${items.length} 个楼层`
    : /^\d+#$/.test(items[0].floorLabel) ? `第 ${items[0].floorLabel.slice(0, -1)} 楼` : '当前楼层';
  if (error) return '暂时无法核对保存结果';
  if (preview?.reload) return '聊天内容有变化';
  if (preview?.changed) return `${target}内容有冲突`;
  if (p.status === 'unsaved') return p.mode === 'review-status' ? `${target}的审阅状态没存上` : `${target}的修改没存上`;
  return `${target}的保存结果待确认`;
}

export function renderPendingSaveBanner(ui) {
  const p = ui.c?.pendingSave;
  if (!p) return '';
  const ctx = ui.c.context?.();
  if (ctx && p.chatKey !== chatKey(ctx)) return '';
  const view = button('处理保存', 'data-action="inspect-save"');
  const ignore = button('忽略', 'data-action="discard-pending"');
  return `<div class="tr-save-pending" role="status"><span>${esc(pendingTitle(p))}</span><span>${view}${ignore}</span></div>`;
}

export function recoveryOptions(p, preview, error = '', retryFailed = false) {
  const rows = preview?.rows ?? pendingItems(p).map(item => ({ item }));
  const reload = preview?.reload;
  const isReview = p.mode === 'review-status';
  const blocked = preview && !preview.canRetry;
  const alreadyApplied = preview?.rows?.length && rows.every(({ item, saved }) => saved?.mes === item.after);
  const message = error ? '暂时没能读到酒馆里的内容。可以稍后点「重新核对」再确认。'
    : reload ? '其他楼层或顺序已变化，需要先重载聊天（会放弃这段聊天里未保存的修改）。'
    : blocked ? '楼层、回复版本或记录发生了变化，不能直接覆盖。请核对后选择保留酒馆里的内容。'
    : preview?.changed ? '酒馆里的正文和你的修改稿不一样，请选一个保留；也可以先关闭，稍后再决定。'
    : isReview ? '正文没变，点「重新保存」即可补存已审阅标记。'
    : alreadyApplied ? '酒馆正文已经是修改后的内容，只需再核对一下修订记录。'
    : retryFailed ? '刚才仍未保存成功，你的修改稿还留着。可以再试一次，或先关闭，稍后可点「处理保存」继续。'
    : p.status === 'unsaved' ? '酒馆里还是原文，你的修改稿还留着，没有丢。'
    : '你的修改稿还留着，可以再核对一次，或以酒馆里的正文为准。';
  const compare = rows.map(({ item, saved, local }) => {
    const field = (label, text) => `<label>${label}<textarea readonly rows="4">${esc(text ?? '')}</textarea></label>`;
    const third = local != null && local !== item.before && local !== item.after && local !== saved?.mes;
    const label = rows.length > 1 ? `${esc(item.floorLabel || '本楼层')} · ` : '';
    const compareNow = rows.length === 1 && (preview?.changed || third || p.storageFailed);
    return `<details class="tr-decision-details" ${compareNow ? 'open' : ''}>
      <summary>${label}${saved ? '对比正文' : '查看本地修改'}</summary>
      ${saved ? field('酒馆当前正文', saved.mes) : field('修改前', item.before)}
      ${third ? field('本地当前正文', local) : ''}${field('本次修改稿', item.after)}
    </details>`;
  }).join('');
  const retry = preview?.canRetry;
  const primary = retry ? button(preview.changed ? '使用修改稿' : '重新保存', 'class="tr-primary" data-action="retry-pending"')
    : button('重新核对', 'class="tr-primary" data-action="confirm-save"');
  const useServer = !error
    ? button(reload ? '重载聊天' : isReview ? '不保存标记' : '保留酒馆版本', 'data-action="resolve-pending-server"')
    : button('忽略锁定', 'data-action="discard-pending"');
  const warning = p.storageFailed ? '<p role="alert" class="tr-decision-note tr-attention">浏览器暂存失败，刷新前请先保存或复制修改稿。</p>' : '';
  const reason = error || (!preview?.canRetry && p.reason);
  const details = reason ? `<details class="tr-decision-details"><summary>查看原因</summary><p>${esc(reason)}</p></details>` : '';
  return `${warning}<p class="tr-decision-note">${esc(message)}</p>${isReview && !preview?.changed ? '' : compare}${details}
    <div class="tr-decision-actions">${button('先关闭', 'data-action="defer-save"')}${useServer}${primary}</div>`;
}

export async function showRecovery(ui, { recheck = false, retryFailed = false, error: initialError = '' } = {}) {
  const p = ui.c.pendingSave;
  if (!p || ui.c.busy || !ui.dialog.open) return;
  const modal = ui.recoveryModal;
  if (!initialError && ui.recoveryChecking === p && modal.open) return;
  ui.promptedSave = p;
  ui.say('');
  const body = modal.querySelector('.tr-modal-body');
  const ticket = ui.recoveryTicket = {};
  ui.savePreview = null;
  const display = (preview, error = '') => {
    modal.querySelector('h3').textContent = retryFailed && preview?.canRetry && !preview.changed ? '重试后仍未保存' : pendingTitle(p, preview, error);
    body.innerHTML = recoveryOptions(p, preview, error, retryFailed);
  };
  if (initialError) {
    display(null, initialError);
    if (!modal.open) modal.showModal();
    return;
  }
  ui.recoveryChecking = p;
  modal.querySelector('h3').textContent = '正在核对保存结果…';
  body.innerHTML = button('先关闭', 'data-action="defer-save"');
  if (!modal.open) modal.showModal();
  const active = () => ui.recoveryTicket === ticket && modal.open && ui.dialog.open && ui.c.pendingSave === p;
  try {
    if (recheck || p.status === 'unconfirmed') {
      try {
        const result = await ui.c.confirmPendingSave();
        finishRecovery(ui, result);
        return;
      } catch (error) {
        if (!active()) return;
        if (p.status === 'unconfirmed') {
          display(null, error.message);
          return;
        }
      }
    }
    if (!active()) return;
    try {
      const preview = await ui.c.inspectPending();
      if (!active()) return;
      ui.savePreview = preview;
      display(preview);
    } catch (error) {
      if (active()) display(null, error.message);
    }
  } finally {
    if (ui.recoveryTicket === ticket) ui.recoveryChecking = null;
  }
}

function finishRecovery(ui, result) {
  ui.recoveryModal?.close();
  if (result?.kind === 'batch' || result?.kind === 'cleanup') ui.onBatchPendingConfirmed?.(result);
  ui.render();
  ui.say(result?.status === 'old' ? '酒馆仍是原文，已恢复修改建议。' : '已确认保存。');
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
    case 'inspect-save': await showRecovery(ui); return true;
    case 'confirm-save': await showRecovery(ui, { recheck: true }); return true;
    case 'retry-pending': {
      if (ui.savePreview?.changed && !globalThis.confirm('确定用本次修改稿替换对比中显示的酒馆正文吗？')) return true;
      try { finishRecovery(ui, await ui.c.retryPendingSave(ui.savePreview)); }
      catch (error) {
        const pending = ui.c.pendingSave;
        if (!pending || !ui.recoveryModal.open || pending !== ui.savePreview?.pending) throw error;
        if (pending.status === 'unconfirmed') {
          await showRecovery(ui, { error: error.message });
          return true;
        }
        const retryFailed = pending.status === 'unsaved' && pending.reason === error.message;
        await showRecovery(ui, { retryFailed });
        if (!retryFailed && ui.c.pendingSave === pending && ui.recoveryModal.open) throw error;
      }
      return true;
    }
    case 'discard-pending': {
      if (!globalThis.confirm('确定忽略这次未确认的保存并解除锁定吗？')) return true;
      ui.recoveryModal?.close();
      ui.c.discardPendingSave();
      ui.onPendingResolved?.({ reloaded: false });
      ui.render();
      ui.say('已解除锁定，可继续使用。');
      return true;
    }
    case 'resolve-pending-server': {
      const reload = ui.savePreview?.reload;
      if (!globalThis.confirm(reload ? '重新载入整段聊天将放弃本地未保存的内容，确定继续吗？' : '确定保留酒馆版本并放弃本次未保存的修改吗？')) return true;
      const res = await ui.c.resolvePendingWithServer(ui.savePreview);
      ui.recoveryModal.close();
      ui.onPendingResolved?.(res);
      ui.render();
      ui.say('已保留酒馆版本，可继续修订。');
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
