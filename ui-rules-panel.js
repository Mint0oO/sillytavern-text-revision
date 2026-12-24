// Rules & character-rules screens, rule/group/import modals, and their event handlers.
import { escapeHTML as esc, inlineHTML, validateRule, newId } from './engine.js';
import { clone, rulesKey } from './controller.js';
import { createRuleDraft, simpleRule, isLegacyRule } from './rule-editor.js';
import { renderRulesView, renderRulesList } from './rules-view.js';
import { renderRuleForm } from './rule-form.js';
import { scanPrepared } from './scanner.js';
import { stringifyRuleSet, parseRuleSet, applyRuleSet, MAX_RULE_SET_BYTES } from './rule-transfer.js';
import { normalizeRuleGroups } from './rule-groups.js';
import { setCharacterBodyGroupOverride, setCharacterBodyRuleOverride, resetCharacterBodyRules } from './character-scan.js';
import {
  ensureBodyPresets, findBodyPreset, installBodyPreset, switchBodyPreset, createBodyPreset, duplicateBodyPreset,
  renameBodyPreset, deleteBodyPreset, prunePresetCharacterOverrides,
} from './body-presets.js';
import { button } from './ui-primitives.js';
import { discardEdits } from './ui-drafts.js';

export function activeRuleScope(ui) {
  return ui.screen === 'character-rules' ? 'character' : 'body';
}

export function ruleStore(ui, scope = activeRuleScope(ui)) {
  const s = ui.c.settings();
  if (scope === 'character') {
    s.characterRules ??= [];
    s.characterRuleGroups ??= [];
    ui.characterRuleFilters ??= { search: '' };
    ui.collapsedCharacterRuleGroups ??= new Set(['__body__']);
    return {
      scope: 'character',
      screen: 'character-rules',
      rules: s.characterRules,
      groups: s.characterRuleGroups,
      ungroupedEnabled: s.characterUngroupedEnabled !== false,
      setRules: next => { s.characterRules = next; },
      setGroups: next => { s.characterRuleGroups = next; },
      setUngroupedEnabled: value => { s.characterUngroupedEnabled = Boolean(value); },
      filters: ui.characterRuleFilters,
      collapsed: ui.collapsedCharacterRuleGroups,
      showExecution: false,
      exportPrefix: '词句修订-角色规则',
    };
  }
  return {
    scope: 'body',
    screen: 'rules',
    rules: s.rules,
    groups: s.ruleGroups,
    ungroupedEnabled: s.ungroupedEnabled !== false,
    setRules: next => { s.rules = next; },
    setGroups: next => { s.ruleGroups = next; },
    setUngroupedEnabled: value => { s.ungroupedEnabled = Boolean(value); },
    filters: ui.ruleFilters,
    collapsed: ui.collapsedRuleGroups,
    showExecution: true,
    exportPrefix: '词句修订-规则',
  };
}

function rulesViewArgs(ui) {
  const settings = ui.c.settings();
  const store = ruleStore(ui);
  ui.expandedBodyMirrorGroups ??= new Set();
  return [store.rules, store.filters, settings.ruleExecution, { active: ui.ruleDeleteMode, selectedIds: ui.ruleDeleteIds }, {
    ...settings,
    mode: store.scope,
    showBodyPresets: Boolean(ui.capabilities?.bodyPresets && store.scope === 'body'),
    ruleGroups: store.groups,
    ungroupedEnabled: store.ungroupedEnabled,
    collapsedRuleGroups: store.collapsed,
    expandedBodyMirrorGroups: ui.expandedBodyMirrorGroups,
    bodyRules: settings.rules,
    bodyRuleGroups: settings.ruleGroups,
    bodyUngroupedEnabled: settings.ungroupedEnabled !== false,
  }];
}

export function renderRulesPanel(ui) {
  ui.body(renderRulesView(...rulesViewArgs(ui)));
  if (ui.ruleDeleteMode) {
    const count = ui.ruleDeleteIds.size;
    ui.dialog.querySelector('.tr-foot').innerHTML = `<span class="tr-meta">${count ? `已选择 ${count} 条规则` : '请选择一条或多条规则'}</span><div>${button('取消', 'data-action="cancel-rule-delete"')}${button(`确定删除${count ? ` ${count}` : ''}`, `data-action="confirm-rule-delete" ${count ? '' : 'disabled'}`)}</div>`;
  }
}

export function refreshRulesList(ui) {
  const list = ui.dialog.querySelector?.('.tr-rules-list');
  if (!list) { ui.render(); return; }
  list.innerHTML = renderRulesList(...rulesViewArgs(ui));
  const clear = ui.dialog.querySelector?.('[data-action="clear-rule-search"]');
  if (clear) clear.disabled = !ruleStore(ui).filters.search;
  ui.updateBusyControls?.();
}

export function exportRules(ui) {
  const store = ruleStore(ui);
  const payload = store.scope === 'character'
    ? { rules: store.rules, ruleGroups: store.groups, ungroupedEnabled: store.ungroupedEnabled, ruleExecution: 'review' }
    : ui.c.settings();
  const text = stringifyRuleSet(payload);
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = payload.activeBodyPresetName
    ? `${payload.activeBodyPresetName.replace(/[\\/:*?"<>|]/g, '_')}.json`
    : `${store.exportPrefix}-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  ui.say(`已导出 ${store.rules.length} 条规则。文件不包含聊天、记录或其他设置。`);
}

export function exportRawRules(ui) {
  const store = ruleStore(ui);
  const data = { type: 'henge-legacy-rule-backup', exportedAt: new Date().toISOString(), rules: clone(store.rules) };
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' }));
  const link = document.createElement('a'); link.href = url; link.download = `${store.exportPrefix}-旧规则备份-${Date.now()}.json`;
  document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  ui.say('已发起旧规则原始备份下载；该备份仅用于保留资料，不能作为新版规则集导入。');
}

export async function openRuleImport(ui, file) {
  const storeBefore = ruleStore(ui);
  const lockedScope = storeBefore.scope;
  const lockedScreen = ui.screen;
  const lockedPresetId = ui.c.settings().activeBodyPresetId ?? null;
  const intent = lockedScope === 'body' && ui.capabilities?.bodyPresets ? (ui.importIntent ?? 'preset') : 'rules';
  ui.importIntent = null;
  let imported;
  try {
    if (file.size > MAX_RULE_SET_BYTES) throw new Error('文件超过 25 MB，请选择较小的规则文件。');
    imported = parseRuleSet(await file.text());
  } catch (error) {
    if (!ui.dialog.open || ui.screen !== lockedScreen || activeRuleScope(ui) !== lockedScope || lockedPresetId !== (ui.c.settings().activeBodyPresetId ?? null)) throw error;
    const modal = ui.importModal;
    const reason = error.message || '无法读取文件。';
    const message = reason.startsWith('JSON 格式无效') ? '文件格式有误，请重新导出后再试。'
      : reason.startsWith('这不是') ? '请选择由「词句修订」导出的规则文件。'
      : reason;
    const retry = intent === 'preset' ? 'import-preset' : 'import-rules';
    ui.ruleImport = ui.ruleImportMeta = null;
    modal.querySelector('h3').textContent = intent === 'preset' ? '预设未导入' : '规则未导入';
    modal.querySelector('.tr-modal-body').innerHTML = `<p class="tr-decision-note" role="alert">${esc(message)}</p>
      <details class="tr-decision-details"><summary>查看文件详情</summary><p>${esc(file.name)}</p>${message === reason ? '' : '<p>' + esc(reason) + '</p>'}</details>
      <div class="tr-decision-actions">${button('取消', 'data-action="cancel-import"')}${button('重新选文件', `class="tr-primary" data-action="${retry}"`)}</div>`;
    if (!modal.open) modal.showModal();
    return;
  }
  if (!ui.dialog.open) return;
  if (ui.screen !== lockedScreen || activeRuleScope(ui) !== lockedScope || lockedPresetId !== (ui.c.settings().activeBodyPresetId ?? null)) throw new Error('已切换预设或规则页面，请重新选择文件。');
  const store = ruleStore(ui, lockedScope);
  ui.ruleScope = lockedScope;
  ui.ruleImportMeta = { scope: lockedScope, presetId: lockedPresetId, intent };
  ui.ruleImport = imported;
  const preset = intent === 'preset';
  const name = (imported.presetName || file.name.replace(/\.json$/i, '').trim()).slice(0, 40);
  const samples = imported.rules.slice(0, 5).map(rule => `<li>${esc(rule.name || rule.find)}</li>`).join('');
  const migration = imported.priorityMigration.length > 1
    ? `<p class="tr-decision-note">旧优先级 ${imported.priorityMigration.join('、')} 将合并为「高」，部分规则的执行顺序可能改变。</p>` : '';
  const handling = preset ? (imported.ruleExecution === 'auto' ? '默认自动应用' : '默认人工审查')
    : store.showExecution ? '沿用当前设置' : '人工审查';
  const preview = `<details class="tr-decision-details">
    <summary>${imported.rules.length} 条规则 · ${imported.groups.length} 个分组 · ${handling}</summary>
    <p>${esc(file.name)}</p>
    ${samples ? `<ol class="tr-import-list">${samples}</ol>` : '<p>文件中没有规则。</p>'}
    ${imported.rules.length > 5 ? `<p>还有 ${imported.rules.length - 5} 条规则</p>` : ''}
  </details>`;
  const append = button('追加规则', `data-action="import-append" ${intent === 'append' ? 'class="tr-primary"' : ''} ${imported.rules.length || imported.groups.length ? '' : 'disabled'}`);
  const target = preset
    ? `<label class="tr-import-target">预设名称<input id="tr-import-name" maxlength="40" value="${esc(name)}" autocomplete="off" aria-describedby="tr-import-info"></label>
       <p class="tr-decision-note" id="tr-import-info" data-import-info aria-live="polite"></p>`
    : `<p class="tr-decision-note">${store.showExecution ? '将规则加入「' + esc(ui.c.settings().activeBodyPresetName ?? '当前预设') + '」。' : '导入到角色规则。'}追加时合并同名分组，跳过重复规则。</p>`;
  const actions = preset
    ? button('改名另存', 'data-action="import-copy"') + button('新建并切换', 'class="tr-primary" data-action="import-replace"')
    : append + (intent === 'append' ? '' : button('替换全部', 'class="tr-primary" data-action="import-replace"'));
  const emptyAppendNote = intent === 'append' && !imported.rules.length && !imported.groups.length
    ? '<p class="tr-decision-note tr-attention">文件中没有可追加的规则或分组。</p>' : '';
  const actionsClass = !preset && intent !== 'append' ? 'tr-decision-actions tr-decision-actions-stacked' : 'tr-decision-actions';
  ui.importModal.querySelector('h3').textContent = preset ? '导入新预设' : intent === 'append' ? '追加导入规则' : store.showExecution ? '导入规则' : '导入角色规则';
  ui.importModal.querySelector('.tr-modal-body').innerHTML = `${target}${emptyAppendNote}${preview}${migration}
    <div class="${actionsClass}">${button('取消', 'data-action="cancel-import"')}${actions}</div>`;
  if (preset) updateImportTarget(ui);
  if (!ui.importModal.open) ui.importModal.showModal();
}

function updateImportTarget(ui) {
  const modal = ui.importModal;
  const name = modal.querySelector('#tr-import-name').value.trim();
  const match = findBodyPreset(ui.c.settings(), name);
  ui.ruleImportMeta.replaceId = match?.id ?? null;
  const submit = modal.querySelector('[data-action="import-replace"]');
  submit.disabled = !name || name.length > 40;
  modal.querySelector('h3').textContent = match ? '已有同名预设' : '导入新预设';
  submit.textContent = match ? '替换原预设' : '新建并切换';
  modal.querySelector('[data-action="import-copy"]').hidden = !match;
  modal.querySelector('.tr-decision-actions')?.classList.toggle('tr-decision-actions-stacked', Boolean(match));
  const info = modal.querySelector('[data-import-info]');
  info.classList.toggle('tr-attention', Boolean(match) || submit.disabled);
  info.textContent = submit.disabled ? '请输入 1 至 40 字的预设名称。'
    : match ? `将替换原有的 ${match.ruleCount} 条规则及分组。${match.active ? '' : '当前预设不变。'}`
      : '导入后自动切换到新预设，原预设会保留。';
}

export function importRules(ui, mode) {
  if (!ui.ruleImport) throw new Error('请重新选择要导入的 JSON 文件。');
  const settings = ui.c.settings();
  const meta = ui.ruleImportMeta;
  if (meta?.scope === 'body' && meta.presetId && settings.activeBodyPresetId && meta.presetId !== settings.activeBodyPresetId) {
    throw new Error('读取文件期间规则预设已切换，请重新导入。');
  }
  const store = ruleStore(ui, meta?.scope ?? ui.ruleScope ?? activeRuleScope(ui));
  if (meta?.intent === 'preset') {
    if (mode !== 'replace') return;
    ensureBodyPresets(settings);
    const name = ui.importModal.querySelector('#tr-import-name').value.trim();
    if (!name) throw new Error('预设名称不能为空。');
    if (name.length > 40) throw new Error('预设名称最多 40 字。');
    const replaceId = meta.replaceId ?? null;
    const match = findBodyPreset(settings, name);
    if ((match?.id ?? null) !== replaceId) throw new Error('同名预设已变化，请重新核对导入目标。');
    const result = applyRuleSet(store.rules, ui.ruleImport, mode, store.groups, { forceReview: !store.showExecution });
    const touchesActive = !replaceId || replaceId === settings.activeBodyPresetId;
    if (touchesActive) {
      if (!assertPresetSwitchAllowed(ui, replaceId ? '替换当前预设' : '导入新预设')) return;
    } else {
      ui.c.assertIdle?.();
    }
    const id = installBodyPreset(settings, name, result, replaceId);
    ui.ruleImportMeta = null;
    ui.importModal.close();
    const message = `已${replaceId ? '替换' : '新建'}预设「${name}」，导入 ${result.added} 条规则${result.skipped ? '，跳过 ' + result.skipped + ' 条重复规则' : ''}。`;
    if (id === settings.activeBodyPresetId) afterBodyPresetChanged(ui, message);
    else { ui.c.saveSettings(); ui.render(); ui.say(message); }
    return;
  }
  if (meta?.intent === 'append' && mode !== 'append') throw new Error('请使用追加导入。');
  const result = applyRuleSet(store.rules, ui.ruleImport, mode, store.groups, { forceReview: !store.showExecution });
  const skipped = result.skipped ? `，跳过 ${result.skipped} 条重复规则` : '';
  if (mode === 'append' && !result.added && result.groups.length === store.groups.length) {
    ui.importModal.close();
    ui.say(`没有新规则或分组${skipped}。`);
    return;
  }
  if (store.scope === 'body' && !assertPresetSwitchAllowed(ui, '导入规则')) return;
  store.setRules(result.rules);
  store.setGroups(result.groups);
  if (mode === 'replace' && typeof result.ungroupedEnabled === 'boolean') {
    store.setUngroupedEnabled(result.ungroupedEnabled);
  }
  if (store.showExecution && result.ruleExecution) settings.ruleExecution = result.ruleExecution;
  if (store.scope === 'body' && mode === 'replace') prunePresetCharacterOverrides(settings);
  ui.ruleId = null;
  ui.ruleImportMeta = null;
  ui.ruleDrafts.clear();
  ui.importModal.close();
  const message = `${mode === 'append' ? '已追加' : '已替换'} ${result.added} 条规则${skipped}。重新检测后生效。`;
  if (store.scope === 'body') afterBodyPresetChanged(ui, message);
  else { ui.c.saveSettings(); ui.render(); ui.say(message); }
}

export function openRuleModal(ui, ruleId = 'new') {
  const store = ruleStore(ui);
  ui.ruleScope = store.scope;
  ui.ruleId = ruleId;
  if (!ui.ruleDrafts.has(ruleId)) ui.ruleDrafts.set(ruleId, createRuleDraft(store.rules.find(r => r.id === ruleId)));
  const draft = ui.ruleDrafts.get(ruleId);
  ui.ruleOriginal = JSON.stringify(draft);
  const prefix = ruleId === 'new' ? '新建' : '编辑';
  const nameValue = draft.name ?? '';
  ui.ruleModal.querySelector('h3').innerHTML = `<span class="tr-rule-modal-prefix">${prefix}</span><span class="tr-rule-name-wrap"><span class="tr-rule-name-sizer" aria-hidden="true">${esc(nameValue || '规则')}</span><input id="tr-rule-name" class="tr-rule-name-input" type="text" data-rule-field="name" maxlength="60" value="${esc(nameValue)}" placeholder="规则" aria-label="规则名称" title="点击修改规则名称" autocomplete="off" spellcheck="false"></span>`;
  ui.ruleModal.querySelector('.tr-modal-body').innerHTML = renderRuleForm(draft, { canDelete: ruleId !== 'new', groups: store.groups, showExecution: store.showExecution });
  if (!ui.ruleModal.open) ui.ruleModal.showModal();
  // Do not summon the phone keyboard just by opening an existing rule.
  const focus = matchMedia('(pointer:coarse)').matches ? '[data-action="cancel-rule"]' : '#tr-find';
  ui.ruleModal.querySelector(focus)?.focus({ preventScroll: true });
}

export function closeRuleModal(ui, force = false) {
  const draft = ui.ruleDrafts.get(ui.ruleId);
  const changed = draft && ui.ruleOriginal !== null && JSON.stringify(draft) !== ui.ruleOriginal;
  if (!force && changed && !globalThis.confirm('这条规则还有未保存的修改，确定放弃吗？')) return;
  ui.ruleModal.close();
}

export function openGroupModal(ui, groupId = null) {
  const store = ruleStore(ui);
  ui.ruleScope = store.scope;
  ui.groupId = groupId;
  const group = store.groups.find(item => item.id === groupId);
  const execution = group?.execution ?? 'inherit';
  const executionControl = store.showExecution
    ? `<label class="tr-field">处理方式<span class="tr-setting-select"><select id="tr-group-execution"><option value="inherit" ${execution === 'inherit' ? 'selected' : ''}>跟随全局</option><option value="auto" ${execution === 'auto' ? 'selected' : ''}>自动应用</option><option value="review" ${execution === 'review' ? 'selected' : ''}>人工审查</option></select><svg class="tr-select-arrow" viewBox="0 0 12 12" aria-hidden="true" focusable="false"><path d="m2 4 4 4 4-4"/></svg></span></label>`
    : '';
  ui.groupModal.querySelector('h3').textContent = group ? '编辑分组' : '新建分组';
  ui.groupModal.querySelector('.tr-modal-body').innerHTML = `<form id="tr-group-form" class="tr-rule-editor" novalidate><label class="tr-field">分组名称<input id="tr-group-name" required maxlength="40" value="${esc(group?.name ?? '')}" autocomplete="off"></label>${executionControl}<div class="tr-form-actions">${button('取消', 'data-action="cancel-group"')}<button type="button" class="tr-primary" data-action="save-group">保存分组</button></div></form>`;
  if (!ui.groupModal.open) ui.groupModal.showModal();
  ui.groupModal.querySelector('#tr-group-name')?.focus({ preventScroll: true });
}

export function draftRule(ui) {
  const store = ruleStore(ui, ui.ruleScope ?? activeRuleScope(ui));
  const rule = simpleRule(ui.ruleDrafts.get(ui.ruleId), store.rules.find(r => r.id === ui.ruleId));
  if (!store.showExecution) rule.execution = 'review';
  return rule;
}

export async function previewRule(ui) {
  const draft = ui.ruleDrafts.get(ui.ruleId), sample = draft.sample ?? '';
  if (!sample.trim()) throw new Error('请先填写测试文字。');
  if (sample.length > 8000) throw new Error('测试文字最多 8000 字。');
  const target = ui.dialog.querySelector('#tr-rule-preview');
  const inputSnapshot = JSON.stringify(draft), previewId = ui.previewId = (ui.previewId ?? 0) + 1;
  target.textContent = '正在检测…';
  try {
    const rule = { ...draftRule(ui), enabled: true };
    const round = await scanPrepared(sample, [rule], { context: ui.c.context() });
    if (!target.isConnected || !ui.ruleModal.open || ui.previewId !== previewId || JSON.stringify(draft) !== inputSnapshot) return;
    target.innerHTML = round.groups.map(g => `<p class="tr-sentence">${inlineHTML(g)}</p><p class="tr-meta">${g.matches.map(m => Object.entries(m.captures).map(([key, value]) => `${esc(key)} = ${esc(value)}`).join('；')).filter(Boolean).join('<br>')}</p>`).join('') || '<p class="tr-meta">没有命中这条规则。</p>';
  } catch (error) {
    if (target.isConnected && ui.ruleModal.open && ui.previewId === previewId && JSON.stringify(draft) === inputSnapshot) target.textContent = error.message;
  }
}

export function handleRuleChoiceSummaryClick(ui, e) {
  const choiceSummary = e.target.closest('.tr-rule-choice-summary');
  if (!choiceSummary?.classList?.contains('tr-rule-choice-summary')) return false;
  e.preventDefault();
  const selectedChoice = choiceSummary.parentElement;
  const opening = !selectedChoice.open;
  ui.ruleModal.querySelectorAll('.tr-rule-choice[open]').forEach(choice => { choice.open = false; });
  selectedChoice.classList.remove('tr-choice-up');
  selectedChoice.open = opening;
  if (opening) {
    const boundary = selectedChoice.closest('.tr-modal-body').getBoundingClientRect();
    const trigger = choiceSummary.getBoundingClientRect();
    const below = boundary.bottom - trigger.bottom, above = trigger.top - boundary.top;
    const menu = selectedChoice.querySelector('.tr-rule-choice-options');
    const openUp = below + 8 < menu.getBoundingClientRect().height && above > below;
    if (openUp) selectedChoice.classList.add('tr-choice-up');
    selectedChoice.style.setProperty('--tr-choice-space', `${Math.max(44, Math.floor((openUp ? above : below) + 2))}px`);
  }
  return true;
}

function afterBodyPresetChanged(ui, message) {
  if (ui.ruleFilters) ui.ruleFilters.search = '';
  ui.ruleDeleteMode = false;
  ui.ruleDeleteIds?.clear();
  ui.ruleDrafts?.clear();
  ui.ruleId = null;
  ui.ruleOriginal = null;
  ui.ruleImport = null;
  ui.ruleImportMeta = null;
  if (typeof ui.clearSingleEdits === 'function') {
    ui.clearSingleEdits();
  } else {
    const round = ui.panelRound?.();
    discardEdits(round?.groups);
    discardEdits(round?.undo?.groups);
    ui.edit = null;
    ui.reviewSelection = null;
  }
  ui.collapsedRuleGroups?.clear();
  ui.expandedBodyMirrorGroups?.clear();
  ui.previewId = (ui.previewId ?? 0) + 1;
  if (ui.batchSession) {
    ui.batchSession.detection?.abort?.();
    ui.batchSession.detection = null;
    for (const section of ui.batchSession.scan?.sections ?? []) discardEdits(section.groups);
    ui.batchSession.edit = null;
    ui.batchSession.scan = null;
    ui.batchSession.undoBatch = null;
    ui.batchSession.progress = null;
    ui.batchSession.phase = 'setup';
    ui.batchSession.snapshotDirty = true;
    ui.batchSession.collapsedSections?.clear?.();
    ui.batchSession.epoch = (ui.batchSession.epoch ?? 0) + 1;
  }
  if ('batchSelectionMap' in ui) ui.batchSelectionMap = null;
  ui.c.saveSettings();
  ui.render();
  if (message) ui.say(message);
}

function clearInvalidatedReviewEdits(ui, prevRulesKey) {
  if (rulesKey(ui.c.settings()) === prevRulesKey) return;
  if (typeof ui.clearAllInvalidatedEdits === 'function') {
    ui.clearAllInvalidatedEdits();
    return;
  }
  for (const round of ui.c?.runtimeRounds?.values?.() ?? []) {
    discardEdits(round?.groups);
    discardEdits(round?.undo?.groups);
  }
  if (typeof ui.clearSingleEdits === 'function') ui.clearSingleEdits();
  else {
    const round = ui.panelRound?.();
    discardEdits(round?.groups);
    discardEdits(round?.undo?.groups);
    ui.edit = null;
    ui.reviewSelection = null;
  }
  if (ui.batchSession) {
    ui.batchSession.edit = null;
    for (const section of ui.batchSession.scan?.sections ?? []) discardEdits(section.groups);
  }
  ui.viewport?.();
}

function assertPresetSwitchAllowed(ui) {
  ui.c.assertIdle?.();
  if (ui.ruleModal?.open) throw new Error('请先完成或取消当前规则编辑。');
  return true;
}

export function openPresetModal(ui, mode) {
  const s = ui.c.settings();
  ensureBodyPresets(s);
  ui.presetModalMode = mode;
  const title = mode === 'create' ? '新建预设' : mode === 'duplicate' ? '复制预设' : '重命名预设';
  let defaultValue = mode === 'create' ? '新预设' : s.activeBodyPresetName;
  if (mode === 'duplicate') {
    const base = String(s.activeBodyPresetName ?? '').trim().slice(0, 32) || '预设';
    let n = 1;
    do { defaultValue = base + ' 副本' + (n === 1 ? '' : n); n++; } while (findBodyPreset(s, defaultValue));
  }
  ui.presetModal.querySelector('h3').textContent = title;
  ui.presetModal.querySelector('.tr-modal-body').innerHTML = `<form id="tr-preset-form" class="tr-rule-editor" novalidate><label class="tr-field">预设名称<input id="tr-preset-name" required maxlength="40" value="${esc(defaultValue)}" autocomplete="off"></label><div class="tr-form-actions">${button('取消', 'data-action="cancel-preset"')}<button type="button" class="tr-primary" data-action="save-preset">确定</button></div></form>`;
  if (!ui.presetModal.open) ui.presetModal.showModal();
  const input = ui.presetModal.querySelector('#tr-preset-name');
  input?.focus?.({ preventScroll: true });
  input?.select?.();
}

export async function handleRulesClick(ui, data, b) {
  if (data.action === 'switch-body-preset' && data.presetId) {
    const s = ui.c.settings();
    ensureBodyPresets(s);
    if (data.presetId === s.activeBodyPresetId) return true;
    if (!s.inactiveBodyPresets.some(p => p.id === data.presetId)) throw new Error('目标预设不存在。');
    if (!assertPresetSwitchAllowed(ui, '切换预设')) return true;
    if (switchBodyPreset(s, data.presetId)) {
      afterBodyPresetChanged(ui, `已切换到预设「${s.activeBodyPresetName}」。`);
    }
    return true;
  }
  if (data.action === 'create-body-preset') {
    ui.c.assertIdle?.();
    if (ui.ruleModal?.open) throw new Error('请先完成或取消当前规则编辑。');
    openPresetModal(ui, 'create');
    return true;
  }
  if (data.action === 'duplicate-body-preset') {
    ui.c.assertIdle?.();
    if (ui.ruleModal?.open) throw new Error('请先完成或取消当前规则编辑。');
    openPresetModal(ui, 'duplicate');
    return true;
  }
  if (data.action === 'rename-body-preset') {
    openPresetModal(ui, 'rename');
    return true;
  }
  if (data.action === 'delete-body-preset') {
    ui.c.assertIdle?.();
    if (ui.ruleModal?.open) throw new Error('请先完成或取消当前规则编辑。');
    const s = ui.c.settings();
    ensureBodyPresets(s);
    if (!s.inactiveBodyPresets.length) throw new Error('至少需要保留一个规则预设。');
    const delName = s.activeBodyPresetName;
    if (!globalThis.confirm(`确定删除当前预设「${delName}」及其角色覆盖吗？此操作无法撤销。`)) return true;
    deleteBodyPreset(s, s.activeBodyPresetId);
    afterBodyPresetChanged(ui, `已删除预设「${delName}」，当前为「${s.activeBodyPresetName}」。`);
    return true;
  }
  if (data.ruleChoiceValue !== undefined) {
    const choice = b.closest('[data-rule-choice]');
    if (!choice || !ui.ruleDrafts.has(ui.ruleId)) return true;
    const field = choice.dataset.ruleChoice;
    ui.ruleDrafts.get(ui.ruleId)[field] = field === 'priorityLevel' ? Number(data.ruleChoiceValue) : data.ruleChoiceValue;
    choice.querySelectorAll('[data-rule-choice-value]').forEach(option => option.setAttribute('aria-pressed', String(option === b)));
    const summary = choice.querySelector('summary');
    summary.querySelector('.tr-rule-choice-current').textContent = b.textContent;
    summary.setAttribute('aria-label', `${choice.parentElement.querySelector('.tr-rule-choice-label').textContent}：${b.textContent}`);
    choice.open = false;
    summary.focus({ preventScroll: true });
    const preview = ui.ruleModal.querySelector('#tr-rule-preview');
    if (preview) preview.textContent = '';
    return true;
  }
  if (data.action === 'clear-rule-search') {
    const filters = ui.screen === 'character-rules' ? (ui.characterRuleFilters ??= { search: '' }) : ui.ruleFilters;
    filters.search = ''; ui.render();
    ui.dialog.querySelector('[data-rule-filter="search"]')?.focus({ preventScroll: true });
    return true;
  }
  if (data.groupCollapse !== undefined) {
    const collapsed = ui.screen === 'character-rules' ? (ui.collapsedCharacterRuleGroups ??= new Set(['__body__'])) : ui.collapsedRuleGroups;
    if (collapsed.has(data.groupCollapse)) collapsed.delete(data.groupCollapse);
    else collapsed.add(data.groupCollapse);
    ui.render();
    ui.dialog.querySelector(`[data-group-collapse="${CSS.escape(data.groupCollapse)}"]`)?.focus({ preventScroll: true });
    return true;
  }
  if (data.bodyGroupCollapse !== undefined) {
    ui.expandedBodyMirrorGroups ??= new Set();
    if (ui.expandedBodyMirrorGroups.has(data.bodyGroupCollapse)) ui.expandedBodyMirrorGroups.delete(data.bodyGroupCollapse);
    else ui.expandedBodyMirrorGroups.add(data.bodyGroupCollapse);
    ui.render();
    ui.dialog.querySelector(`[data-body-group-collapse="${CSS.escape(data.bodyGroupCollapse)}"]`)?.focus({ preventScroll: true });
    return true;
  }
  if (data.ruleDelete !== undefined) {
    if (ui.ruleDeleteIds.has(data.ruleDelete)) ui.ruleDeleteIds.delete(data.ruleDelete);
    else ui.ruleDeleteIds.add(data.ruleDelete);
    ui.render();
    return true;
  }
  if (data.rule) { ui.say(''); ui.openRuleModal(data.rule); return true; }

  switch (data.action) {
    case 'char-reset-body-rules':
      resetCharacterBodyRules(ui.c.settings());
      ui.c.saveSettings(); ui.render();
      ui.say('正文规则已恢复默认，与正文修订保持同步。');
      return true;
    case 'new-group':
      if (ruleStore(ui).groups.length >= 50) throw new Error('分组最多 50 个。');
      ui.openGroupModal(); return true;
    case 'edit-group': ui.openGroupModal(data.groupId); return true;
    case 'delete-group': {
      const store = ruleStore(ui), group = store.groups.find(item => item.id === data.groupId);
      if (!group || !globalThis.confirm(`删除分组“${group.name}”？组内规则会移到“未分组”。`)) return true;
      const prevKey = store.scope === 'body' ? rulesKey(ui.c.settings()) : null;
      store.setRules(store.rules.map(rule => rule.groupId === group.id ? { ...rule, groupId: null } : rule));
      store.setGroups(store.groups.filter(item => item.id !== group.id));
      store.collapsed.delete(group.id);
      if (store.scope === 'body') {
        prunePresetCharacterOverrides(ui.c.settings());
        clearInvalidatedReviewEdits(ui, prevKey);
      }
      ui.c.saveSettings(); ui.render(); ui.say('分组已删除，组内规则已移到“未分组”。重新检测后生效。');
      return true;
    }
    case 'dismiss-priority-notice': delete ui.c.settings().priorityMigrationNotice; ui.c.saveSettings(); ui.render(); return true;
    case 'begin-rule-delete': ui.ruleDeleteMode = true; ui.ruleDeleteIds.clear(); ui.say(''); ui.render(); return true;
    case 'cancel-rule-delete': ui.ruleDeleteMode = false; ui.ruleDeleteIds.clear(); ui.say(''); ui.render(); return true;
    case 'confirm-rule-delete': {
      if (!ui.ruleDeleteIds.size) return true;
      const store = ruleStore(ui), count = ui.ruleDeleteIds.size;
      const prevKey = store.scope === 'body' ? rulesKey(ui.c.settings()) : null;
      store.setRules(store.rules.filter(rule => !ui.ruleDeleteIds.has(rule.id)));
      ui.ruleDeleteIds.forEach(id => ui.ruleDrafts.delete(id));
      ui.ruleDeleteMode = false; ui.ruleDeleteIds.clear();
      if (store.scope === 'body') {
        prunePresetCharacterOverrides(ui.c.settings());
        clearInvalidatedReviewEdits(ui, prevKey);
      }
      ui.c.saveSettings(); ui.render(); ui.say(`已删除 ${count} 条规则，重新检测后生效。`);
      return true;
    }
    case 'export-rules': exportRules(ui); return true;
    case 'export-rules-raw': exportRawRules(ui); return true;
    case 'import-preset':
    case 'import-rules':
      if (ui.importModal.open) ui.importModal.close();
      ui.importIntent = data.action === 'import-preset' ? 'preset' : 'append';
      ui.dialog.querySelector('#tr-rule-import-file')?.click();
      return true;
    case 'import-copy': {
      const input = ui.importModal.querySelector('#tr-import-name');
      const base = input.value.trim().slice(0, 32);
      let n = 1;
      do { input.value = base + ' 副本' + (n === 1 ? '' : n); n++; } while (findBodyPreset(ui.c.settings(), input.value));
      updateImportTarget(ui);
      input.focus(); input.select();
      return true;
    }
    case 'import-append': importRules(ui, 'append'); return true;
    case 'import-replace': importRules(ui, 'replace'); return true;
    case 'preview-rule': await previewRule(ui); return true;
    case 'new-rule': ui.openRuleModal(); return true;
    case 'cancel-rule':
      if (ui.ruleModal.open) ui.closeRuleModal();
      else { ui.ruleDrafts.delete(ui.ruleId); ui.ruleId = null; ui.render(); }
      return true;
    case 'save-rule': handleRulesSubmit(ui, { id: 'tr-rule-form' }); return true;
    case 'save-group': handleRulesSubmit(ui, { id: 'tr-group-form' }); return true;
    case 'save-preset': handleRulesSubmit(ui, { id: 'tr-preset-form' }); return true;
    case 'delete-current-rule': {
      const store = ruleStore(ui, ui.ruleScope ?? activeRuleScope(ui));
      const rule = store.rules.find(r => r.id === ui.ruleId);
      if (!rule || !globalThis.confirm('确定删除这条规则吗？此操作无法撤销。')) return true;
      const prevKey = store.scope === 'body' ? rulesKey(ui.c.settings()) : null;
      store.setRules(store.rules.filter(r => r.id !== rule.id));
      if (store.scope === 'body') {
        prunePresetCharacterOverrides(ui.c.settings());
        clearInvalidatedReviewEdits(ui, prevKey);
      }
      ui.c.saveSettings(); ui.ruleDrafts.delete(rule.id); ui.ruleId = null; ui.ruleOriginal = null;
      ui.ruleModal.close(); ui.render(); ui.say('已删除此规则，重新检测后生效。');
      return true;
    }
    default: return false;
  }
}

export function handleRulesInput(ui, el, event) {
  if (el.id === 'tr-import-name') { updateImportTarget(ui); return true; }
  if (el.dataset.ruleFilter) {
    if (event?.type === 'input' && event.isComposing) return true;
    const key = el.dataset.ruleFilter;
    const filters = ui.screen === 'character-rules' ? (ui.characterRuleFilters ??= { search: '' }) : ui.ruleFilters;
    if (event?.type === 'change' && filters[key] === el.value) return true;
    filters[key] = el.value;
    refreshRulesList(ui);
    return true;
  }
  if (el.dataset.ruleField) {
    ui.ruleDrafts.get(ui.ruleId)[el.dataset.ruleField] = el.type === 'checkbox' ? el.checked : el.value;
    if (el.dataset.ruleField === 'name') {
      const sizer = ui.ruleModal?.querySelector?.('.tr-rule-name-sizer');
      if (sizer) sizer.textContent = el.value || '规则';
    }
    const preview = ui.dialog.querySelector('#tr-rule-preview');
    if (preview) preview.textContent = '';
    return true;
  }
  return false;
}

export async function handleRulesChange(ui, el, event) {
  if (el.id === 'tr-rule-import-file') {
    const file = el.files?.[0];
    el.value = '';
    if (file) await openRuleImport(ui, file);
    return true;
  }
  if (el.id === 'tr-import-name' || el.dataset.ruleField || el.dataset.ruleFilter) {
    handleRulesInput(ui, el, event);
    return true;
  }
  if (el.dataset.charIncludeBody !== undefined) {
    ui.c.settings().characterIncludeBodyRules = el.checked;
    ui.c.saveSettings(); ui.render();
    ui.dialog.querySelector('[data-char-include-body]')?.focus({ preventScroll: true });
    return true;
  }
  if (el.dataset.charBodyGroup !== undefined) {
    setCharacterBodyGroupOverride(ui.c.settings(), el.dataset.charBodyGroup, el.checked);
    ui.c.saveSettings(); ui.render();
    ui.dialog.querySelector(`[data-char-body-group="${CSS.escape(el.dataset.charBodyGroup)}"]`)?.focus({ preventScroll: true });
    return true;
  }
  if (el.dataset.charBodyRule !== undefined) {
    setCharacterBodyRuleOverride(ui.c.settings(), el.dataset.charBodyRule, el.checked);
    ui.c.saveSettings(); ui.render();
    ui.dialog.querySelector(`[data-char-body-rule="${CSS.escape(el.dataset.charBodyRule)}"]`)?.focus({ preventScroll: true });
    return true;
  }
  if (el.hasAttribute('data-ungrouped-enabled')) {
    const store = ruleStore(ui);
    const prevKey = store.scope === 'body' ? rulesKey(ui.c.settings()) : null;
    store.setUngroupedEnabled(el.checked);
    if (store.scope === 'body') clearInvalidatedReviewEdits(ui, prevKey);
    ui.c.saveSettings(); ui.render();
    ui.dialog.querySelector('[data-ungrouped-enabled]')?.focus({ preventScroll: true });
    return true;
  }
  if (el.dataset.ruleDeleteCheck !== undefined) {
    if (el.checked) ui.ruleDeleteIds.add(el.dataset.ruleDeleteCheck);
    else ui.ruleDeleteIds.delete(el.dataset.ruleDeleteCheck);
    ui.render();
    return true;
  }
  if (el.dataset.ruleEnabled) {
    const store = ruleStore(ui);
    const prevKey = store.scope === 'body' ? rulesKey(ui.c.settings()) : null;
    store.rules.find(r => r.id === el.dataset.ruleEnabled).enabled = el.checked;
    if (store.scope === 'body') clearInvalidatedReviewEdits(ui, prevKey);
    ui.c.saveSettings(); ui.render();
    ui.dialog.querySelector(`[data-rule-enabled="${CSS.escape(el.dataset.ruleEnabled)}"]`)?.focus({ preventScroll: true });
    return true;
  }
  if (el.dataset.groupEnabled !== undefined) {
    const store = ruleStore(ui);
    const group = store.groups.find(item => item.id === el.dataset.groupEnabled);
    if (!group) throw new Error('分组已不存在，请重新打开规则页。');
    const prevKey = store.scope === 'body' ? rulesKey(ui.c.settings()) : null;
    group.enabled = el.checked;
    if (store.scope === 'body') clearInvalidatedReviewEdits(ui, prevKey);
    ui.c.saveSettings(); ui.render();
    ui.dialog.querySelector(`[data-group-enabled="${CSS.escape(group.id)}"]`)?.focus({ preventScroll: true });
    return true;
  }
  return false;
}

export function handleRulesSubmit(ui, form) {
  if (form.id === 'tr-preset-form') {
    const mode = ui.presetModalMode;
    const rawName = ui.presetModal?.querySelector?.('#tr-preset-name')?.value ?? '';
    const s = ui.c.settings();
    ensureBodyPresets(s);
    if (mode === 'create' || mode === 'duplicate') {
      const name = String(rawName).trim();
      if (!name) throw new Error('预设名称不能为空。');
      if (name.length > 40) throw new Error('预设名称最多 40 字。');
      if (findBodyPreset(s, name)) throw new Error(`已存在名为「${name}」的预设。`);
      if (!assertPresetSwitchAllowed(ui, mode === 'create' ? '新建预设' : '复制预设')) return true;
      if (mode === 'create') createBodyPreset(s, name);
      else duplicateBodyPreset(s, name);
      ui.presetModal.close();
      afterBodyPresetChanged(ui, `已${mode === 'create' ? '创建' : '复制'}并切换到预设「${s.activeBodyPresetName}」。`);
    } else if (mode === 'rename') {
      renameBodyPreset(s, s.activeBodyPresetId, rawName);
      ui.presetModal.close();
      ui.c.saveSettings();
      ui.render();
      ui.say(`预设已重命名为「${s.activeBodyPresetName}」。`);
    }
    return true;
  }
  if (form.id === 'tr-group-form') {
    const store = ruleStore(ui, ui.ruleScope ?? activeRuleScope(ui));
    const name = ui.groupModal.querySelector('#tr-group-name')?.value.trim();
    const execution = store.showExecution ? (ui.groupModal.querySelector('#tr-group-execution')?.value ?? 'inherit') : 'review';
    const current = store.groups.find(item => item.id === ui.groupId);
    const prevKey = store.scope === 'body' ? rulesKey(ui.c.settings()) : null;
    const updated = current ? store.groups.map(item => item.id === current.id ? { ...item, name, execution } : item)
      : [...store.groups, { id: newId(), name, enabled: true, execution }];
    store.setGroups(normalizeRuleGroups(updated));
    if (store.scope === 'body') clearInvalidatedReviewEdits(ui, prevKey);
    ui.c.saveSettings(); ui.groupModal.close(); ui.render(); ui.say('分组已保存，重新检测后生效。');
    return true;
  }
  if (form.id !== 'tr-rule-form') return false;
  const store = ruleStore(ui, ui.ruleScope ?? activeRuleScope(ui));
  const old = store.rules.find(r => r.id === ui.ruleId);
  const rule = draftRule(ui);
  if (rule.groupId && !store.groups.some(group => group.id === rule.groupId)) throw new Error('所属分组已不存在，请重新选择。');
  const rules = store.rules;
  const signature = r => {
    try { const { id, enabled, name, ...content } = validateRule(r); return JSON.stringify(content); }
    catch { return null; }
  };
  const nextSig = signature(rule);
  if (nextSig !== null && rules.some(r => r.id !== rule.id && !isLegacyRule(r) && signature(r) === nextSig)) throw new Error('已经有完全相同的规则。');
  const prevKey = store.scope === 'body' ? rulesKey(ui.c.settings()) : null;
  if (old) rules.splice(rules.indexOf(old), 1, rule);
  else { if (rules.length >= 200) throw new Error('最多保存 200 条规则。'); rules.push(rule); }
  if (store.scope === 'body') clearInvalidatedReviewEdits(ui, prevKey);
  const inModal = ui.ruleModal.open;
  ui.c.saveSettings(); ui.ruleDrafts.delete(ui.ruleId); ui.ruleId = null; ui.ruleOriginal = null; ui.screen = store.screen;
  if (inModal) ui.ruleModal.close();
  ui.render(); ui.say('规则已保存，下次检测生效。');
  return true;
}
