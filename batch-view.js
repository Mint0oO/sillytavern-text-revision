// Pure HTML templates for batch past-floor selection and review screens.
import { escapeHTML as esc } from './engine.js';
import { batchSectionSelectionState, selectedBatchFloors } from './batch-scan.js';

const button = (text, attrs = '') => `<button type="button" ${attrs}>${text}</button>`;

const chevronSvg = closed => `<svg class="tr-group-chevron ${closed ? 'tr-chevron-closed' : ''}" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>`;

export function renderBatchSetup({ snapshot, selection, ruleCount = 0, scopeSummary = '', modeButtonHtml = '' }) {
  const floors = snapshot?.floors ?? [];
  const selected = selectedBatchFloors(snapshot, selection);
  const total = floors.length;
  const selectedCount = selected.length;
  const bar = `<div class="tr-review-bar"><div class="tr-review-meta"><span>选择过往楼层（共 ${total} 条 AI 回复）</span></div><div class="tr-review-actions">${modeButtonHtml}</div></div>`;

  if (!total) {
    return `${bar}<div class="tr-empty">当前聊天暂无可检测的 AI 回复。</div>`;
  }

  const canScan = selectedCount > 0 && ruleCount > 0;
  const reason = ruleCount <= 0
    ? '当前没有生效的正文规则，请先在「规则」中启用至少一条规则。'
    : !selectedCount ? '请至少选择一个要检测的楼层。' : '';

  const rows = floors.map(floor => {
    const checked = selection.selectedKeys.has(floor.key);
    const badges = [
      floor.isGreeting ? '<span class="tr-batch-badge">开场白</span>' : '',
      floor.reviewed ? '<span class="tr-batch-badge">已审阅</span>' : '',
    ].filter(Boolean).join('');
    return `<label class="tr-batch-entry">
      <input type="checkbox" data-batch-floor="${esc(floor.key)}" aria-label="选择 ${floor.floorId}#" ${checked ? 'checked' : ''}>
      <span class="tr-batch-floor-id">${floor.floorId}#</span>
      <span class="tr-batch-preview" title="${esc(floor.preview)}">${esc(floor.preview || '（空白）')}</span>
      ${badges}
      <span class="tr-batch-len">${floor.length} 字</span>
    </label>`;
  }).join('');

  return `${bar}<div class="tr-batch-setup">
    <p class="tr-meta">使用正文规则 ${ruleCount} 条 · ${esc(scopeSummary)} · 仅人工审阅</p>
    <div class="tr-batch-filters" role="group" aria-label="快捷选择楼层">
      <div class="tr-batch-presets">
        ${button('最近 5 层', 'class="tr-batch-chip" data-batch-preset="last5"')}
        ${button('最近 10 层', 'class="tr-batch-chip" data-batch-preset="last10"')}
        ${button('最近 20 层', 'class="tr-batch-chip" data-batch-preset="last20"')}
        ${button('全部', 'class="tr-batch-chip" data-batch-preset="all"')}
        ${button('清空', 'class="tr-batch-chip" data-batch-preset="clear"')}
      </div>
      <div class="tr-batch-range">
        <span>从</span>
        <input type="text" inputmode="numeric" data-batch-range-input="from" aria-label="起始楼层号" placeholder="起始" value="${esc(selection.rangeFrom ?? '')}">
        <span># 到</span>
        <input type="text" inputmode="numeric" data-batch-range-input="to" aria-label="结束楼层号" placeholder="结束" value="${esc(selection.rangeTo ?? '')}">
        <span>#</span>
        ${button('应用区间', 'class="tr-batch-chip" data-action="batch-apply-range"')}
        <label class="tr-batch-skip"><input type="checkbox" data-batch-skip-reviewed ${selection.skipReviewed ? 'checked' : ''}><span>跳过已审阅</span></label>
      </div>
    </div>
    <div class="tr-batch-list">${rows}</div>
    ${reason ? `<p class="tr-meta">${esc(reason)}</p>` : ''}
    <div class="tr-batch-setup-actions">
      <span class="tr-meta">已选 ${selectedCount} / ${total} 层</span>
      ${button('开始检测', `class="tr-primary" data-action="batch-scan" ${canScan ? '' : 'disabled'}`)}
    </div>
  </div>`;
}

export function renderBatchReview({ scan, detecting = false, progress = null, editable = true, collapsedSections = new Set(), modeButtonHtml = '', renderRow }) {
  if (detecting) {
    const label = progress
      ? `正在检测 ${progress.index} / ${progress.total} 层（${progress.floorId}#）……`
      : '正在准备批量检测……';
    return `<div class="tr-review-bar"><div class="tr-review-meta"><span>批量检测中</span></div><div class="tr-review-actions">${modeButtonHtml}</div></div><div class="tr-empty"><span data-batch-progress>${esc(label)}</span>${button('取消', 'data-action="batch-cancel-scan"')}</div>`;
  }
  if (!scan) return '';
  const totalFields = scan.sections.reduce((sum, s) => sum + s.groups.length, 0);
  const bar = `<div class="tr-review-bar">
    <div class="tr-review-meta">
      <span title="字段按可独立修订的句段计数">${scan.count}处问题/${totalFields}字段</span>
      ${button(`已选${scan.scannedCount}层`, 'class="tr-bar-btn" data-action="batch-back-setup"')}
    </div>
    <div class="tr-review-actions">
      ${modeButtonHtml}
      ${button('重新检测', 'class="tr-bar-btn" data-action="batch-scan"')}
    </div>
  </div>`;

  const notices = [];
  if (!editable) notices.push('<p class="tr-meta">规则、检测范围或插件状态已变化，请重新检测后再应用（当前仍可撤销上次批量应用）。</p>');
  if (scan.noticeCount > 0) notices.push(`<p class="tr-meta">另有 ${scan.noticeCount} 层未检测到提取标签，未纳入问题统计。</p>`);
  const summaryMeta = `<p class="tr-meta">已检测 ${scan.scannedCount} 层，命中 ${scan.matchedCount} 层。</p>`;

  if (!scan.sections.length) {
    return `${bar}${notices.join('')}${summaryMeta}<div class="tr-empty">未发现匹配的问题。</div>`;
  }

  const sectionsHtml = scan.sections.map(section => {
    const closed = collapsedSections.has(section.id);
    const secState = batchSectionSelectionState(section);
    return `<section class="tr-char-section ${closed ? 'tr-char-section-collapsed' : ''}" data-batch-section="${esc(section.id)}">
      <header class="tr-char-section-head">
        <button type="button" class="tr-char-section-toggle" data-batch-section-collapse="${esc(section.id)}" aria-expanded="${!closed}" aria-label="${closed ? '展开' : '收起'} ${section.floorId}#">
          ${chevronSvg(closed)}
          <h3>${section.floorId}# · ${esc(section.preview || '（空白）')}</h3>
          <span class="tr-meta">${section.count} 处</span>
        </button>
        <label class="tr-select tr-char-section-check" title="全选或取消全选 ${section.floorId}#">
          <input type="checkbox" data-batch-section-all="${esc(section.id)}" aria-label="全选 ${section.floorId}#" ${secState.checked ? 'checked' : ''} ${!editable || secState.disabled ? 'disabled' : ''}>
        </label>
      </header>
      ${closed ? '' : `<div class="tr-rows">${section.groups.map(group => renderRow(group, editable)).join('')}</div>`}
    </section>`;
  }).join('');

  return `${bar}${notices.join('')}${summaryMeta}<div class="tr-char-results">${sectionsHtml}</div>`;
}
