import test from 'node:test';
import assert from 'node:assert/strict';
import { renderRulesView, renderRulesMoreMenu, renderBodyPresetMenu, renderPresetActions, summarizeRuleFind, ruleCountText, ruleExecutionStatus } from '../rules-view.js';

test('collapsed rule summaries hide regex group internals and preserve literal parentheses', () => {
  assert.equal(summarizeRuleFind('不是([^，。！？]+)，而是([^。！？]+)'), '不是*，而是*');
  assert.equal(summarizeRuleFind('甲(?:乙(丙)|丁)+戊'), '甲*戊');
  assert.equal(summarizeRuleFind('像.*?一样'), '像*一样');
  assert.equal(summarizeRuleFind('从[^。]+到达'), '从*到达');
  assert.equal(summarizeRuleFind('甲[\\s\\S]*?乙'), '甲*乙');
  assert.equal(summarizeRuleFind('极其\n极致'), '极其, 极致');
  assert.equal(summarizeRuleFind(String.raw`甲\(乙\)丙`), String.raw`甲\(乙\)丙`);
  assert.equal(summarizeRuleFind('甲[()]乙'), '甲[()]乙');
  assert.equal(summarizeRuleFind('甲([)])乙'), '甲*乙');
  assert.equal(summarizeRuleFind('甲(未闭合'), '甲(未闭合');
});

test('rules stay compact and expose modal editing controls', () => {
  const find = '不是([^，。！？]+)，而是([^。！？]+)';
  const rule = { id: 'sentence', kind: 'regex', editorVersion: 1, find, values: ['$2'], action: 'replace' };
  const collapsed = renderRulesView([rule], { search: '' }, 'review');
  assert.match(collapsed, />不是\*，而是\*</);
  assert.match(collapsed, /data-action="new-rule"/);
  assert.match(collapsed, /data-action="toggle-rules-more"/);
  assert.doesNotMatch(collapsed, /fa-file-export|fa-file-import/);
  assert.match(collapsed, /id="tr-rule-import-file"/);
  assert.match(collapsed, />新增</);
  assert.match(collapsed, />⋯</);
  assert.doesNotMatch(collapsed, /＋ 新增/);
  assert.match(collapsed, /自动检测，人工审查/);
  assert.doesNotMatch(collapsed, /data-screen="settings"|处理方式：/);
  assert.doesNotMatch(collapsed, /<select/);
  assert.equal(ruleCountText([rule]), '生效 1 / 1');
  assert.match(collapsed, /placeholder="搜索规则"/);
  assert.match(collapsed, new RegExp(`title="${find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
  assert.doesNotMatch(collapsed, />不是\(\[\^/);
  assert.doesNotMatch(collapsed, /完整表单|批量添加|新格式规则的处理方式/);

  const moreMenu = renderRulesMoreMenu({ hasRules: true, hasUnsupported: false });
  assert.ok(moreMenu.indexOf('data-action="new-group"') < moreMenu.indexOf('data-action="begin-rule-delete"'));
  assert.ok(moreMenu.indexOf('data-action="begin-rule-delete"') < moreMenu.indexOf('data-action="import-rules"'));
  assert.ok(moreMenu.indexOf('data-action="import-rules"') < moreMenu.indexOf('data-action="export-rules"'));
  const legacyMoreMenu = renderRulesMoreMenu({ hasRules: true, hasUnsupported: true });
  assert.match(legacyMoreMenu, /data-action="export-rules-raw"/);
});

test('rule deletion is a separate multi-select confirmation mode', () => {
  const rules = [
    { id: 'one', kind: 'regex', editorVersion: 1, find: '极其', values: [], action: 'delete' },
    { id: 'two', kind: 'regex', editorVersion: 1, find: '极具', values: ['很有'], action: 'replace' },
  ];
  const html = renderRulesView(rules, { search: '' }, 'review', { active: true, selectedIds: new Set(['two']) });
  assert.doesNotMatch(html, /data-action="cancel-rule-delete"|data-action="confirm-rule-delete"/);
  assert.match(html, /data-rule-delete="two" aria-pressed="true"/);
  assert.match(html, /data-rule-delete-check="two"[^>]*checked/);
  assert.doesNotMatch(html, /data-action="new-rule"|data-rule-enabled=/);
});

test('rule counter reports enabled rules rather than search matches', () => {
  const rules = [
    { id: 'one', kind: 'regex', editorVersion: 1, find: '极其', values: [], action: 'delete', enabled: false },
    { id: 'two', kind: 'regex', editorVersion: 1, find: '极具', values: ['很有'], action: 'replace', enabled: true },
  ];
  renderRulesView(rules, { search: '极其' }, 'review');
  assert.equal(ruleCountText(rules), '生效 1 / 2');
});

test('group switch changes effective counts without changing rule switches', () => {
  const rules = [
    { id: 'one', kind: 'regex', find: '极其', values: [], action: 'delete', enabled: true, groupId: 'style', priorityLevel: 1 },
    { id: 'two', kind: 'regex', find: '极具', values: [], action: 'delete', enabled: false, groupId: 'style', priorityLevel: 3 },
    { id: 'three', kind: 'regex', find: '极度', values: [], action: 'delete', enabled: true },
  ];
  const groups = [{ id: 'style', name: '描写', enabled: false }];
  const html = renderRulesView(rules, { search: '' }, 'review', {}, { ruleGroups: groups });
  assert.equal(ruleCountText(rules, groups), '生效 1 / 3');
  assert.match(html, /data-group-enabled="style"/);
  assert.match(html, /高 · 删除/);
  assert.match(html, /低 · 删除/);
  assert.match(html, /描写/);
  assert.doesNotMatch(html, /tr-group-toolbar/);
  const collapsed = renderRulesView(rules, { search: '' }, 'review', {}, { ruleGroups: groups, collapsedRuleGroups: new Set(['style']) });
  assert.match(collapsed, /class="tr-group-chevron tr-chevron-closed"/);
  assert.match(html, /class="tr-group-chevron "[^>]*><path d="m6 9 6 6 6-6"/);
  assert.match(collapsed, /<path d="m6 9 6 6 6-6"/);
  assert.match(collapsed, /data-group-collapse="style" aria-expanded="false"/);
  assert.equal(rules[0].enabled, true, 'closing a group must retain its members’ switches');
});

test('group and rule execution overrides are shown compactly in the rules list', () => {
  const rules = [
    { id: 'one', kind: 'regex', find: '极其', values: [], action: 'delete', enabled: true, groupId: 'words', priorityLevel: 2, execution: 'inherit' },
    { id: 'two', kind: 'regex', find: '猛地', values: [], action: 'delete', enabled: true, groupId: 'words', priorityLevel: 2, execution: 'review' },
    { id: 'three', kind: 'regex', find: '极度', values: ['很'], action: 'replace', enabled: true, priorityLevel: 1, execution: 'auto' },
  ];
  const groups = [{ id: 'words', name: '字词', enabled: true, execution: 'auto' }];
  const html = renderRulesView(rules, { search: '' }, 'review', {}, { ruleGroups: groups });
  assert.match(html, /自动 · 生效 2 \/ 2/);
  assert.match(html, /data-action="edit-group"[^>]*>编辑<\/button>/);
  assert.match(html, /中 · 删除 ›/);
  assert.match(html, /中 · 审查删除 ›/);
  assert.match(html, /高 · 自动替换 ›/);
});

test('rules status distinguishes automatic triggering, execution and disabled plugin', () => {
  assert.equal(ruleExecutionStatus('review'), '自动检测，人工审查');
  assert.equal(ruleExecutionStatus('auto'), '自动检测并应用');
  assert.equal(ruleExecutionStatus('auto', { autoScan: false }), '已关闭自动检测，可手动检测');
  assert.equal(ruleExecutionStatus('review', { enabled: false, autoScan: false }), '插件已停用');
});

test('named rules display their name while preserving regex tooltip and search matching', () => {
  const find = '不是([^，。！？]+)，而是([^。！？]+)';
  const named = { id: 'named', kind: 'regex', editorVersion: 1, name: '转折句式', find, values: ['$2'], action: 'replace', enabled: true };
  const unnamed = { id: 'unnamed', kind: 'regex', editorVersion: 1, find: '死死地?', values: [], action: 'delete', enabled: true };

  const html = renderRulesView([named, unnamed], { search: '' }, 'review');
  assert.match(html, />转折句式</);
  assert.match(html, />死死地\?</);
  assert.match(html, new RegExp(`title="${find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
  assert.match(html, /aria-label="编辑规则：转折句式"/);
  assert.match(html, /aria-label="启用规则：转折句式"/);

  const byName = renderRulesView([named, unnamed], { search: '转折' }, 'review');
  assert.match(byName, />转折句式</);
  assert.doesNotMatch(byName, />死死地\?</);

  const charHtml = renderRulesView([], { search: '' }, 'review', {}, {
    mode: 'character',
    characterIncludeBodyRules: true,
    bodyRules: [named, unnamed],
    bodyRuleGroups: [],
    collapsedRuleGroups: new Set(),
    expandedBodyMirrorGroups: new Set(['']),
  });
  assert.match(charHtml, />转折句式</);
  assert.match(charHtml, />死死地\?</);
});

test('preset bar separates switch and manage menus, shows rule counts, and switches more-menu to append-only in preset mode', () => {
  const bar = renderRulesView([], { search: '' }, 'review', {}, { showBodyPresets: true, activeBodyPresetName: '测试预设' });
  assert.match(bar, /class="tr-bar tr-preset-bar"/);
  assert.match(bar, /class="tr-preset-tools"/);
  assert.match(bar, /class="tr-bar-btn tr-preset-trigger" data-action="toggle-preset-menu"/);
  assert.match(bar, /class="tr-bar-btn tr-preset-manage" data-action="toggle-preset-actions"/);

  const presetMenu = renderBodyPresetMenu([
    { id: 'p1', name: '测试预设', active: true, ruleCount: 5 },
    { id: 'p2', name: '备用预设', active: false, ruleCount: 0 },
  ]);
  assert.match(presetMenu, /class="tr-inline-menu tr-preset-menu"/);
  assert.match(presetMenu, /role="menuitemradio"[^>]*data-preset-id="p1" aria-checked="true"[^>]*>.*<small>5 条<\/small>/);
  assert.match(presetMenu, /role="menuitemradio"[^>]*data-preset-id="p2" aria-checked="false"[^>]*>.*<small>0 条<\/small>/);

  const actionsDisabled = renderPresetActions({ canDelete: false, hasUnsupported: true });
  assert.match(actionsDisabled, /class="tr-inline-menu tr-preset-actions"/);
  assert.match(actionsDisabled, /data-action="import-preset"/);
  assert.match(actionsDisabled, /data-action="export-rules-raw"/);
  assert.match(actionsDisabled, /data-action="delete-body-preset" disabled/);

  const presetMore = renderRulesMoreMenu({ presetMode: true, hasRules: true, hasUnsupported: false });
  assert.match(presetMore, />追加导入规则</);
  assert.doesNotMatch(presetMore, /data-action="export-rules"/);
});
