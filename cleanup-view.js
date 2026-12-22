// Pure HTML templates for the tag/wrapper cleanup page (setup & preview).
import { escapeHTML as esc } from './engine.js';
import { formatFloorRangeLabel, selectedBatchFloors, batchAllCheckState } from './batch-scan.js';
import { cleanupFloorSelectionState, buildCleanupText } from './cleanup-engine.js';

const button = (text, attrs = '') => `<button type="button" ${attrs}>${text}</button>`;
const chevronSvg = closed => `<svg class="tr-group-chevron ${closed ? 'tr-chevron-closed' : ''}" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>`;
const roleLabel = role => role === 'user' ? '仅用户' : role === 'all' ? '全部' : '仅 AI';

export function renderCleanupSetup({ snapshot, selection, rules = [], includeUser = false, addDraft = { start: '', end: '' }, modeButtonHtml = '' }) {
  const floors = snapshot?.floors ?? [];
  const selected = selectedBatchFloors(snapshot, selection);
  const total = floors.length;
  const selectedCount = selected.length;
  const rangeLabel = total ? formatFloorRangeLabel(floors, selected) : '0#';
  const bar = `<div class="tr-review-bar">
    <div class="tr-review-meta">
      <span>0处可清理/0层</span>
      <span class="tr-bar-range">${esc(rangeLabel)}</span>
    </div>
    <div class="tr-review-actions">
      ${modeButtonHtml}
      <span class="tr-bar-range" data-cleanup-top-count>已选${selectedCount}/${total}层</span>
    </div>
  </div>`;

  const ruleRows = rules.map(rule => {
    const note = rule.pausedBySetting
      ? '<span class="tr-cleanup-rule-note">未启用用户消息</span>'
      : '';
    const roleBtn = includeUser
      ? button(roleLabel(rule.role), `class="tr-cleanup-role-btn" data-action="cleanup-cycle-role" data-cleanup-rule-id="${esc(rule.id)}" title="点击切换作用对象"`)
      : '';
    const delBtn = rule.source === 'custom'
      ? button('×', `class="tr-cleanup-del-btn" data-action="cleanup-delete-rule" data-cleanup-rule-id="${esc(rule.id)}" aria-label="删除清理规则 ${esc(rule.label)}"`)
      : '';
    return `<div class="tr-cleanup-rule-row${rule.pausedBySetting ? ' tr-cleanup-rule-paused' : ''}">
      <label class="tr-cleanup-rule-main">
        <input type="checkbox" data-cleanup-rule-toggle="${esc(rule.id)}" ${rule.enabled ? 'checked' : ''}>
        <span class="tr-cleanup-rule-label" title="${esc(rule.label)}">${esc(rule.label)}</span>
      </label>
      ${note}${roleBtn}${delBtn}
    </div>`;
  }).join('');

  const addRow = `<div class="tr-cleanup-add-row">
    <input type="text" data-cleanup-add-field="start" aria-label="开始边界" placeholder="开始（如 （）" maxlength="256" value="${esc(addDraft.start ?? '')}">
    <span>到</span>
    <input type="text" data-cleanup-add-field="end" aria-label="结束边界" placeholder="结束（如 ））" maxlength="256" value="${esc(addDraft.end ?? '')}">
    ${button('添加', 'class="tr-batch-text-btn" data-action="cleanup-add-rule"')}
  </div>`;

  const rulesSection = `<div class="tr-cleanup-rules">
    <div class="tr-cleanup-section-label">清理规则（自定义规则不影响正文排除）</div>
    ${ruleRows || '<p class="tr-meta">暂无规则，可在下方直接添加。</p>'}
    ${addRow}
  </div>`;

  if (!total) {
    return `${bar}<div class="tr-batch-setup">${rulesSection}<div class="tr-empty">当前没有符合所选清理规则的消息。</div></div>`;
  }

  const allState = batchAllCheckState(snapshot, selection);
  const floorRows = floors.map(floor => {
    const checked = selection.selectedKeys.has(floor.key);
    const conflict = Boolean(floor.uidConflict);
    const badges = [
      floor.role === 'user' ? '<span class="tr-batch-badge tr-role-user">用户</span>' : '',
      floor.isGreeting ? '<span class="tr-batch-badge">开场白</span>' : '',
      conflict ? '<span class="tr-batch-badge tr-cleanup-conflict">ID冲突</span>' : '',
    ].filter(Boolean).join('');
    return `<label class="tr-batch-entry${conflict ? ' tr-batch-entry-conflict' : ''}">
      <input type="checkbox" data-cleanup-floor="${esc(floor.key)}" aria-label="选择 ${floor.floorId}#" ${checked ? 'checked' : ''}${conflict ? ' disabled' : ''}>
      <span class="tr-batch-floor-id">${floor.floorId}#</span>
      <span class="tr-batch-preview" title="${esc(floor.preview)}">${esc(floor.preview || '（空白）')}</span>
      ${badges}
      <span class="tr-batch-len">${floor.length} 字</span>
    </label>`;
  }).join('');

  return `${bar}<div class="tr-batch-setup">
    ${rulesSection}
    <div class="tr-batch-filters" role="group" aria-label="快捷选择楼层">
      <div class="tr-batch-filter-row">
        <div class="tr-batch-recent">
          ${button('最近', 'class="tr-batch-text-btn" data-action="cleanup-apply-recent"')}
          <input type="text" inputmode="numeric" class="tr-batch-num-input" data-cleanup-recent-input aria-label="最近层数" value="${esc(selection.recentCount ?? 10)}">
          ${button('层', 'class="tr-batch-text-btn" data-action="cleanup-apply-recent"')}
        </div>
        <div class="tr-batch-toggles">
          <label class="tr-batch-toggle"><input type="checkbox" data-cleanup-all ${allState.checked ? 'checked' : ''} ${allState.disabled ? 'disabled' : ''}><span>全部</span></label>
        </div>
      </div>
      <div class="tr-batch-range">
        <span>从</span>
        <input type="text" inputmode="numeric" class="tr-batch-num-input" data-cleanup-range-input="from" aria-label="起始楼层号" placeholder="起始" value="${esc(selection.rangeFrom ?? '')}">
        <span># 到</span>
        <input type="text" inputmode="numeric" class="tr-batch-num-input" data-cleanup-range-input="to" aria-label="结束楼层号" placeholder="结束" value="${esc(selection.rangeTo ?? '')}">
        <span>#</span>
        ${button('应用', 'class="tr-batch-text-btn tr-batch-range-apply" data-action="cleanup-apply-range"')}
      </div>
    </div>
    <div class="tr-batch-list">${floorRows}</div>
  </div>`;
}

export function renderCleanupPreview({ scan, editable = true, collapsedSections = new Set(), expandedBlocks = new Set(), modeButtonHtml = '' }) {
  if (!scan) return '';
  const rangeLabel = formatFloorRangeLabel(
    (scan.scannedFloors ?? []).map((f, i) => ({ ...f, idx: i })),
    scan.scannedFloors ?? [],
  );
  const bar = `<div class="tr-review-bar">
    <div class="tr-review-meta">
      <span>${scan.totalBlocks}处可清理/${scan.matchedCount}层</span>
      ${button(esc(rangeLabel), 'class="tr-bar-btn tr-range-trigger" data-action="cleanup-back-setup" title="返回重新选择"')}
    </div>
    <div class="tr-review-actions">
      ${modeButtonHtml}
      ${button('重新扫描', 'class="tr-bar-btn" data-action="cleanup-scan"')}
    </div>
  </div>`;

  const notices = [];
  if (!editable) notices.push('<p class="tr-meta">清理规则、用户消息权限、空行设置或插件状态已变化，请重新扫描后再应用。</p>');
  if (!scan.sections.length) {
    return `${bar}${notices.join('')}<div class="tr-empty">未在所选 ${scan.scannedCount} 层中发现可清理的包裹内容。</div>`;
  }

  const sectionsHtml = scan.sections.map(section => {
    const closed = collapsedSections.has(section.id);
    const st = cleanupFloorSelectionState(section);
    const selectedBlocks = section.blocks.filter(b => b.selected && !b.conflict);
    const check = selectedBlocks.length ? buildCleanupText(section.text, selectedBlocks, { collapseBlankLines: scan.collapseBlankLines }) : { becomesEmpty: false };
    const roleTag = section.role === 'user' ? ' 用户' : '';
    const floorWarns = [];
    if (check.becomesEmpty) floorWarns.push('当前勾选会清空整层正文，请确认。');
    else if (section.defaultEmptied && !selectedBlocks.length) floorWarns.push('默认全选会清空整层正文，已暂取消勾选。');
    for (const w of section.warnings ?? []) floorWarns.push(w);

    const blocksHtml = closed ? '' : section.blocks.map(b => {
      const expanded = expandedBlocks.has(b.globalId);
      const badge = b.conflict
        ? `<span class="tr-cleanup-conflict">${esc(b.warning || '区间交叉')}</span>`
        : b.warning
          ? `<span class="tr-cleanup-warning">${esc(b.warning)}</span>`
          : '';
      const toggleDetail = b.isLong || b.warning
        ? button(expanded ? '收起' : '展开', `class="tr-batch-text-btn" data-action="cleanup-toggle-block-detail" data-block-id="${esc(b.globalId)}"`)
        : '';
      const detail = expanded
        ? `<div class="tr-cleanup-block-detail">${esc(b.contextBefore)}<span class="tr-cleanup-block-ctx"><del>${esc(b.text)}</del></span>${esc(b.contextAfter)}</div>`
        : '';
      return `<div class="tr-cleanup-block">
        <div class="tr-cleanup-block-head">
          <input type="checkbox" data-cleanup-block="${esc(b.globalId)}" aria-label="选择删除 ${esc(b.preview)}" ${b.selected ? 'checked' : ''}${!editable || b.conflict ? ' disabled' : ''}>
          <span class="tr-cleanup-block-text">${esc(b.preview)} ${badge}</span>
          ${toggleDetail}
        </div>
        ${detail}
      </div>`;
    }).join('');

    const warnHtml = floorWarns.length
      ? floorWarns.map(w => `<p class="tr-cleanup-floor-warn">${esc(w)}</p>`).join('')
      : '';

    return `<section class="tr-char-section${closed ? ' tr-char-section-collapsed' : ''}" data-cleanup-section="${esc(section.id)}">
      <header class="tr-char-section-head">
        <button type="button" class="tr-char-section-toggle" data-cleanup-section-collapse="${esc(section.id)}" aria-expanded="${!closed}" aria-label="${closed ? '展开' : '收起'} ${section.floorId}#">
          ${chevronSvg(closed)}
          <h3>${section.floorId}#${roleTag} · ${esc(section.preview || '（空白）')}</h3>
          <span class="tr-meta">${section.blocks.length} 处</span>
        </button>
        <label class="tr-select tr-char-section-check" title="全选或取消全选 ${section.floorId}#">
          <input type="checkbox" data-cleanup-section-all="${esc(section.id)}" aria-label="全选 ${section.floorId}#" ${st.checked ? 'checked' : ''} ${!editable || st.disabled ? 'disabled' : ''}>
        </label>
      </header>
      ${warnHtml}
      ${closed ? '' : `<div class="tr-cleanup-blocks">${blocksHtml}</div>`}
    </section>`;
  }).join('');

  return `${bar}${notices.join('')}<div class="tr-char-results">${sectionsHtml}</div>`;
}
