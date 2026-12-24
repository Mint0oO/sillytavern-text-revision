import { escapeHTML as esc } from './engine.js';
import { isLegacyRule } from './rule-editor.js';
import { effectiveRules, PRIORITY_LABELS } from './rule-groups.js';
import { bodyRuleOverrideState } from './character-scan.js';
const button = (text, attrs) => `<button type="button" ${attrs}>${text}</button>`;
const chevronIcon = closed => `<svg class="tr-group-chevron ${closed ? 'tr-chevron-closed' : ''}" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>`;

// Keep collapsed rules readable on narrow screens. Regex groups often contain
// implementation details rather than words a reader needs while browsing.
export function summarizeRuleFind(find) {
  const original = String(find ?? '');
  const source = original.replace(/\r?\n+/g, ', ');
  let summary = '', replaced = source !== original;
  for (let i = 0; i < source.length;) {
    if (source[i] === '\\') {
      summary += source.slice(i, i + 2);
      i += Math.min(2, source.length - i);
      continue;
    }
    if (source[i] === '[') {
      let end = i + 1;
      for (; end < source.length; end++) {
        if (source[end] === '\\') end++;
        else if (source[end] === ']') { end++; break; }
      }
      const characterClass = source.slice(i, end);
      const quantifier = source.slice(end).match(/^(?:[*+]|{\d+(?:,\d*)?})\??/);
      if (quantifier && (characterClass.startsWith('[^') || characterClass === '[\\s\\S]')) {
        summary += '*';
        replaced = true;
        end += quantifier[0].length;
      } else summary += characterClass;
      i = end;
      continue;
    }
    if (source[i] === '.') {
      const quantifier = source.slice(i + 1).match(/^[*+]\??/);
      if (quantifier) {
        summary += '*';
        replaced = true;
        i += 1 + quantifier[0].length;
        continue;
      }
    }
    if (source[i] !== '(') {
      summary += source[i++];
      continue;
    }
    let depth = 1, inClass = false, end = i + 1;
    for (; end < source.length && depth; end++) {
      const char = source[end];
      if (char === '\\') { end++; continue; }
      if (char === '[') inClass = true;
      else if (char === ']' && inClass) inClass = false;
      else if (!inClass && char === '(') depth++;
      else if (!inClass && char === ')') depth--;
    }
    if (depth) {
      summary += source[i++];
      continue;
    }
    summary += '*';
    replaced = true;
    i = end;
    const quantifier = source.slice(i).match(/^(?:[?*+]|{\d+(?:,\d*)?\})\??/);
    if (quantifier) i += quantifier[0].length;
  }
  return replaced ? summary.replace(/\*{2,}/g, '*') : source;
}

export const ruleCountText = (rules, groups = [], ungroupedEnabled = true) => `生效 ${effectiveRules(rules, groups, ungroupedEnabled).length} / ${rules.length}`;

export function characterRuleCountText(settings = {}) {
  const charRules = settings.characterRules ?? [];
  const charGroups = settings.characterRuleGroups ?? [];
  const charActive = effectiveRules(charRules, charGroups, settings.characterUngroupedEnabled !== false).length;
  const bodyState = bodyRuleOverrideState(settings);
  if (bodyState.includeBody) {
    return `角色 ${charActive}/${charRules.length} · 正文 ${bodyState.effectiveCount}`;
  }
  return `生效 ${charActive} / ${charRules.length}`;
}

export function ruleExecutionStatus(execution, { enabled = true, autoScan = true } = {}) {
  if (!enabled) return '插件已停用';
  if (!autoScan) return '已关闭自动检测，可手动检测';
  return execution === 'auto' ? '自动检测并应用' : '自动检测，人工审查';
}

export function renderRulesList(all, f, execution = 'review', deletion = {}, settings = {}) {
  const isCharacterMode = settings.mode === 'character';
  const searchTerm = (f.search ?? '').toLowerCase();
  const matchesSearch = r => !searchTerm || [r.name ?? '', r.find, ...(r.values ?? [])].join(' ').toLowerCase().includes(searchTerm);
  const rules = all.filter(matchesSearch);
  const groups = settings.ruleGroups ?? [];
  const groupIds = new Set(groups.map(group => group.id));
  const ungroupedEnabled = settings.ungroupedEnabled !== false;
  const collapsed = settings.collapsedRuleGroups ?? new Set();
  const expandedBodyGroups = settings.expandedBodyMirrorGroups ?? new Set();
  const deleteMode = Boolean(deletion.active), selectedIds = deletion.selectedIds instanceof Set ? deletion.selectedIds : new Set(deletion.selectedIds ?? []);

  const row = r => {
    const visibleFind = r.name || summarizeRuleFind(r.find);
    const labelText = r.name || r.find;
    const action = r.action === 'delete' ? '删除' : r.action === 'review' ? '仅提示' : (r.values?.length > 1 ? '随机替换' : '替换');
    const override = isCharacterMode ? '' : (r.execution === 'auto' ? '自动' : r.execution === 'review' ? '审查' : '');
    const priority = PRIORITY_LABELS[r.priorityLevel ?? (Number(r.priority ?? 0) > 0 ? 1 : 2)] ?? '中';
    const selected = selectedIds.has(r.id);
    const rowAction = deleteMode
      ? `class="tr-rule" data-rule-delete="${esc(r.id)}" aria-pressed="${selected}" aria-label="${selected ? '取消选择' : '选择'}要删除的规则：${esc(labelText)}"`
      : `class="tr-rule" data-rule="${esc(r.id)}" aria-label="编辑规则：${esc(labelText)}"`;
    const rowControl = deleteMode
      ? `<label class="tr-select tr-rule-delete-check"><input type="checkbox" data-rule-delete-check="${esc(r.id)}" aria-label="选择要删除的规则：${esc(labelText)}" ${selected ? 'checked' : ''}></label>`
      : `<label class="tr-select"><input type="checkbox" data-rule-enabled="${esc(r.id)}" aria-label="启用规则：${esc(labelText)}" ${r.enabled !== false ? 'checked' : ''}></label>`;
    return `<section class="tr-rule-section ${selected ? 'tr-rule-delete-selected' : ''}"><div class="tr-rule-row">${button(`<span class="tr-rule-find" title="${esc(r.find)}">${esc(visibleFind)}</span><span class="tr-meta">${deleteMode ? (selected ? '已选择' : '选择') : `${priority} · ${override}${action} ›`}</span>`, rowAction)}${rowControl}</div></section>`;
  };
  const unsupported = rules.filter(isLegacyRule);

  const renderBodyMirrorGroup = () => {
    if (!isCharacterMode) return '';
    const bodyAll = settings.bodyRules ?? [];
    const bodyGroups = settings.bodyRuleGroups ?? [];
    const bodyGroupIds = new Set(bodyGroups.map(g => g.id));
    const bodyState = bodyRuleOverrideState({
      ...settings,
      rules: bodyAll,
      ruleGroups: bodyGroups,
      ungroupedEnabled: settings.bodyUngroupedEnabled !== false,
    });
    const filteredBody = bodyAll.filter(matchesSearch);
    if (searchTerm && !filteredBody.length) return '';
    const closed = !searchTerm && collapsed.has('__body__');
    const controls = deleteMode
      ? ''
      : `<label class="tr-select tr-group-switch" title="同时启用正文规则"><input type="checkbox" data-char-include-body aria-label="同时启用正文规则" ${bodyState.includeBody ? 'checked' : ''}></label>`;

    const renderBodySubgroup = group => {
      const id = group?.id ?? '';
      const allMembers = bodyAll.filter(r => group ? r.groupId === id : (!r.groupId || !bodyGroupIds.has(r.groupId)));
      const members = filteredBody.filter(r => group ? r.groupId === id : (!r.groupId || !bodyGroupIds.has(r.groupId)));
      if (searchTerm && !members.length) return '';
      if (!group && !allMembers.length) return '';
      const enabled = bodyState.groupEnabled(id);
      const activeCount = allMembers.filter(r => bodyState.isRuleEffective(r)).length;
      const subOpen = Boolean(searchTerm) || expandedBodyGroups.has(id);
      const name = group?.name ?? '未分组';
      const subControl = deleteMode
        ? ''
        : `<label class="tr-select tr-group-switch" title="在角色检测中启用正文「${esc(name)}」分组"><input type="checkbox" data-char-body-group="${esc(id)}" aria-label="在角色检测中启用正文${esc(name)}分组" ${enabled ? 'checked' : ''}></label>`;
      const memberRows = members.map(r => {
        const visibleFind = r.name || summarizeRuleFind(r.find);
        const labelText = r.name || r.find;
        const action = r.action === 'delete' ? '删除' : r.action === 'review' ? '仅提示' : (r.values?.length > 1 ? '随机替换' : '替换');
        const priority = PRIORITY_LABELS[r.priorityLevel ?? (Number(r.priority ?? 0) > 0 ? 1 : 2)] ?? '中';
        const checked = bodyState.ruleEnabled(r);
        const active = bodyState.isRuleEffective(r);
        const ruleControl = deleteMode
          ? ''
          : `<label class="tr-select"><input type="checkbox" data-char-body-rule="${esc(r.id)}" aria-label="在角色检测中启用正文规则：${esc(labelText)}" ${checked ? 'checked' : ''}></label>`;
        return `<section class="tr-rule-section"><div class="tr-rule-row tr-rule-readonly ${active ? '' : 'tr-rule-inactive'}"><div class="tr-rule tr-rule-static"><span class="tr-rule-find" title="${esc(r.find)}">${esc(visibleFind)}</span><span class="tr-meta">${priority} · ${action}</span></div>${ruleControl}</div></section>`;
      }).join('');
      return `<section class="tr-body-subgroup ${enabled ? '' : 'tr-group-disabled'}"><div class="tr-body-subgroup-head">${button(`${chevronIcon(!subOpen)}<span class="tr-body-subgroup-name">${esc(name)}</span><span class="tr-meta">生效 ${activeCount} / ${allMembers.length}</span>`, `class="tr-group-collapse" data-body-group-collapse="${esc(id)}" aria-expanded="${subOpen}" aria-label="${subOpen ? '收起' : '展开'}正文${esc(name)}分组" ${searchTerm ? 'disabled' : ''}`)}${subControl}</div>${subOpen ? `<div class="tr-body-subgroup-members">${memberRows || '<p class="tr-meta tr-group-empty">分组中还没有规则。</p>'}</div>` : ''}</section>`;
    };

    const subgroupsHtml = [renderBodySubgroup(null), ...bodyGroups.map(renderBodySubgroup)].join('');
    const toolbar = deleteMode
      ? ''
      : `<div class="tr-body-mirror-bar"><span class="tr-meta">勾选仅影响角色检测，不改动正文规则。</span>${button('正文规则恢复默认', `class="tr-body-reset-btn" data-action="char-reset-body-rules" ${bodyState.hasOverrides ? '' : 'disabled'}`)}</div>`;

    return `<section class="tr-rule-group tr-body-mirror-group ${bodyState.includeBody ? '' : 'tr-group-disabled'}"><div class="tr-group-heading">${button(`${chevronIcon(closed)}<strong>正文规则</strong><span class="tr-meta">生效 ${bodyState.effectiveCount} / ${bodyState.totalCount}${bodyState.hasOverrides ? ' · 已调整' : ''}</span>`, `class="tr-group-collapse" data-group-collapse="__body__" aria-expanded="${!closed}" aria-label="${closed ? '展开' : '收起'}正文规则" ${searchTerm ? 'disabled' : ''}`)}${controls}</div>${closed ? '' : `<div class="tr-group-members">${toolbar}${subgroupsHtml || '<p class="tr-meta tr-group-empty">正文规则为空。</p>'}</div>`}</section>`;
  };

  const renderGroup = group => {
    const id = group?.id ?? '';
    const members = rules.filter(rule => group ? rule.groupId === id : !rule.groupId || !groupIds.has(rule.groupId));
    if (searchTerm && !members.length) return '';
    const groupMembersAll = all.filter(rule => group ? rule.groupId === id : !rule.groupId || !groupIds.has(rule.groupId));
    const total = groupMembersAll.length;
    const isGroupEnabled = group ? group.enabled !== false : ungroupedEnabled;
    const active = isGroupEnabled ? groupMembersAll.filter(r => r.enabled !== false).length : 0;
    const closed = !searchTerm && collapsed.has(id);
    const name = group?.name ?? '未分组';
    const groupMode = isCharacterMode ? '' : (group?.execution === 'auto' ? '自动 · ' : group?.execution === 'review' ? '审查 · ' : '');
    const controls = deleteMode
      ? ''
      : group
        ? `<label class="tr-select tr-group-switch" title="${esc(name)}分组开关"><input type="checkbox" data-group-enabled="${esc(id)}" aria-label="启用${esc(name)}分组" ${isGroupEnabled ? 'checked' : ''}></label>${button('编辑', `class="tr-group-small" data-action="edit-group" data-group-id="${esc(id)}"`)}${button('删除', `class="tr-group-small" data-action="delete-group" data-group-id="${esc(id)}"`)}`
        : `<label class="tr-select tr-group-switch" title="未分组开关"><input type="checkbox" data-ungrouped-enabled aria-label="启用未分组规则" ${isGroupEnabled ? 'checked' : ''}></label>`;
    return `<section class="tr-rule-group ${isGroupEnabled ? '' : 'tr-group-disabled'}"><div class="tr-group-heading">${button(`${chevronIcon(closed)}<strong>${esc(name)}</strong><span class="tr-meta">${groupMode}生效 ${active} / ${total}</span>`, `class="tr-group-collapse" data-group-collapse="${esc(id)}" aria-expanded="${!closed}" aria-label="${closed ? '展开' : '收起'}${esc(name)}分组" ${searchTerm ? 'disabled' : ''}`)}${controls}</div>${closed ? '' : `<div class="tr-group-members">${members.map(row).join('') || '<p class="tr-meta tr-group-empty">分组中还没有规则。</p>'}</div>`}</section>`;
  };
  const migration = isCharacterMode ? null : settings.priorityMigrationNotice;
  const notice = migration?.values?.length ? `<div class="tr-save-pending">旧规则中的 ${migration.values.join('、')} 等数字优先级已归为“高”；不同旧数字之间的顺序可能变化。受影响规则：${migration.rules.slice(0, 5).map(rule => esc(rule.find)).join('、')}${migration.rules.length > 5 ? `等 ${migration.rules.length} 条` : ''}。${button('知道了', 'data-action="dismiss-priority-notice"')}</div>` : '';
  const bodyMirrorHtml = renderBodyMirrorGroup();
  const hasSearchHits = rules.length > 0 || Boolean(bodyMirrorHtml);
  return `${unsupported.length ? `<p class="tr-meta">检测到 ${unsupported.length} 条旧规则，当前引擎不再执行。请先备份规则，再删除或改写为正则。</p>` : ''}
    ${notice}
    ${bodyMirrorHtml}${renderGroup(null)}${groups.map(renderGroup).join('')}
    ${searchTerm && !hasSearchHits ? '<p class="tr-meta">没有符合搜索的规则。</p>' : ''}`;
}

export function renderBodyPresetMenu(presets = []) {
  const items = presets.map(p => button(
    `<span class="tr-cleanup-rule-label">${esc(p.name)}</span><small>${p.ruleCount} 条</small>`,
    `role="menuitemradio" class="tr-popover-item" data-action="switch-body-preset" data-preset-id="${esc(p.id)}" aria-checked="${Boolean(p.active)}"`,
  )).join('');
  return `<div class="tr-inline-menu tr-preset-menu" role="menu" aria-label="选择规则预设">${items}</div>`;
}

export function renderPresetActions({ canDelete, hasUnsupported }) {
  return `<div class="tr-inline-menu tr-preset-actions" role="menu" aria-label="管理规则预设">
    ${button('新建预设', 'role="menuitem" class="tr-popover-item" data-action="create-body-preset"')}
    ${button('复制预设', 'role="menuitem" class="tr-popover-item" data-action="duplicate-body-preset"')}
    ${button('重命名', 'role="menuitem" class="tr-popover-item" data-action="rename-body-preset"')}
    <div class="tr-menu-divider" role="separator"></div>
    ${button('导入预设', 'role="menuitem" class="tr-popover-item" data-action="import-preset"')}
    ${hasUnsupported
      ? button('备份旧规则', 'role="menuitem" class="tr-popover-item" data-action="export-rules-raw"')
      : button('导出预设', 'role="menuitem" class="tr-popover-item" data-action="export-rules"')}
    <div class="tr-menu-divider" role="separator"></div>
    ${button('删除预设', `role="menuitem" class="tr-popover-item" data-action="delete-body-preset"${canDelete ? '' : ' disabled'}`)}
  </div>`;
}

export function renderRulesMoreMenu({ presetMode = false, hasRules = false, hasUnsupported = false } = {}) {
  return `<div class="tr-inline-menu tr-rules-more-menu" role="menu" aria-label="更多规则操作">
    ${button('新建分组', 'role="menuitem" class="tr-popover-item" data-action="new-group"')}
    ${button('批量删除', `role="menuitem" class="tr-popover-item" data-action="begin-rule-delete"${hasRules ? '' : ' disabled'}`)}
    <div class="tr-menu-divider" role="separator"></div>
    ${button(presetMode ? '追加导入规则' : '导入规则', 'role="menuitem" class="tr-popover-item" data-action="import-rules"')}
    ${presetMode ? '' : hasUnsupported
      ? button('备份旧规则', 'role="menuitem" class="tr-popover-item" data-action="export-rules-raw"')
      : button('导出规则', 'role="menuitem" class="tr-popover-item" data-action="export-rules"')}
  </div>`;
}

export function renderRulesView(all, f, execution = 'review', deletion = {}, settings = {}) {
  const isCharacterMode = settings.mode === 'character';
  const deleteMode = Boolean(deletion.active);
  const executionStatus = isCharacterMode
    ? `<div class="tr-execution-status"><span>角色检测仅手动触发并人工审查</span></div>`
    : `<div class="tr-execution-status"><span>${ruleExecutionStatus(execution, settings)}</span><span class="tr-execution-hint" aria-hidden="true">可前往设置修改</span></div>`;
  const presetName = settings.activeBodyPresetName || '默认预设';
  const manageIcon = '<svg width="15" height="15" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" aria-hidden="true"><path d="M2 5.5h3m4 0h7M2 12.5h7m4 0h3"/><circle cx="7" cy="5.5" r="2"/><circle cx="11" cy="12.5" r="2"/></svg>';
  const presetBtn = !isCharacterMode && !deleteMode && settings.showBodyPresets
    ? `<div class="tr-preset-tools">
        ${button(esc(presetName), `class="tr-bar-btn tr-preset-trigger" data-action="toggle-preset-menu" aria-haspopup="menu" aria-expanded="false" title="选择规则预设 · ${esc(presetName)}"`)}
        ${button(manageIcon, 'class="tr-bar-btn tr-preset-manage" data-action="toggle-preset-actions" aria-haspopup="menu" aria-expanded="false" aria-label="管理规则预设" title="管理规则预设"')}
      </div>`
    : '';
  const ruleTools = deleteMode
    ? ''
    : `<div class="tr-rule-tools">${button('新增', 'class="tr-bar-btn" data-action="new-rule"')}${button('⋯', 'class="tr-bar-btn tr-rules-more-trigger" data-action="toggle-rules-more" aria-haspopup="menu" aria-expanded="false" aria-label="更多规则操作" title="更多规则操作"')}</div>`;
  return `<div class="tr-bar ${deleteMode ? 'tr-rule-delete-bar' : presetBtn ? 'tr-preset-bar' : ''}">${presetBtn}<div class="tr-rule-search"><input data-rule-filter="search" aria-label="搜索规则" placeholder="搜索规则" value="${esc(f.search)}">${button('×', `class="tr-search-clear" data-action="clear-rule-search" aria-label="清空搜索" title="清空搜索" ${f.search ? '' : 'disabled'}`)}</div>${ruleTools}</div>${executionStatus}<input id="tr-rule-import-file" type="file" accept=".json,application/json" hidden><div class="tr-rules-list">${renderRulesList(all, f, execution, deletion, settings)}</div>`;
}
