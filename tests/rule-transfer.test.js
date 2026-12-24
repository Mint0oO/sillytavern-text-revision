import test from 'node:test';
import assert from 'node:assert/strict';
import { validateRule } from '../engine.js';
import { createRuleSet, stringifyRuleSet, parseRuleSet, applyRuleSet, RULE_SET_TYPE } from '../rule-transfer.js';

const regexRule = (find = '极其', values = ['很']) => validateRule({ kind: 'regex', editorVersion: 1, find, values, action: values.length ? 'replace' : 'delete', remove: !values.length, replacementMode: 'candidates', execution: 'inherit' });

test('rule-set JSON contains only portable rules and their shared execution mode', () => {
  const settings = { ruleExecution: 'auto', rules: [regexRule()], theme: 'dark', extractTags: ['content'], secret: 'never export' };
  const data = createRuleSet(settings, new Date('2026-09-06T00:00:00.000Z'));
  assert.deepEqual(Object.keys(data), ['type', 'formatVersion', 'exportedAt', 'ruleExecution', 'groups', 'rules']);
  assert.equal(data.type, RULE_SET_TYPE);
  assert.equal(data.ruleExecution, 'auto');
  assert.equal(data.exportedAt, '2026-09-06T00:00:00.000Z');
  assert.equal(JSON.stringify(data).includes('never export'), false);
  assert.deepEqual(parseRuleSet(stringifyRuleSet(settings, new Date('2026-09-06T00:00:00.000Z'))), { ruleExecution: 'auto', groups: [], rules: data.rules, priorityMigration: [], priorityMigrationRules: [] });
});

test('invalid, foreign, future and oversized rule sets fail before changing settings', () => {
  assert.throws(() => parseRuleSet(''), /空/);
  assert.throws(() => parseRuleSet('{'), /JSON 格式无效/);
  assert.throws(() => parseRuleSet('{"type":"other","formatVersion":1,"rules":[]}'), /不是词句修订/);
  assert.throws(() => parseRuleSet('{"type":"henge-rule-set","formatVersion":4,"rules":[]}'), /不支持/);
  assert.throws(() => parseRuleSet('{"type":"henge-rule-set","formatVersion":1,"rules":[{"kind":"pattern","find":"像{A}一样"}]}'), /旧版/);
  assert.equal(parseRuleSet(JSON.stringify({ type: RULE_SET_TYPE, formatVersion: 1, rules: [regexRule()] })).rules.length, 1);
  const tooMany = JSON.stringify({ type: RULE_SET_TYPE, formatVersion: 1, rules: Array.from({ length: 201 }, () => regexRule()) });
  assert.throws(() => parseRuleSet(tooMany), /最多包含 200/);
  assert.throws(() => parseRuleSet(JSON.stringify({ type: RULE_SET_TYPE, formatVersion: 1, rules: [{ kind: 'regex', find: '[', values: [] }] })), /第 1 条规则无效/);
});

test('append deduplicates without changing execution; replace adopts the imported mode', () => {
  const existing = [regexRule('极其', ['很'])];
  const imported = { ruleExecution: 'auto', rules: [structuredClone(existing[0]), regexRule('死死地?', [])] };
  const appended = applyRuleSet(existing, imported, 'append');
  assert.equal(appended.rules.length, 2);
  assert.equal(appended.added, 1);
  assert.equal(appended.skipped, 1);
  assert.equal(appended.ruleExecution, null);
  assert.notEqual(appended.rules[1].id, imported.rules[1].id);

  const replaced = applyRuleSet(existing, imported, 'replace');
  assert.equal(replaced.rules.length, 2);
  assert.equal(replaced.ruleExecution, 'auto');
  assert.ok(replaced.rules.every((rule, index) => rule.id !== imported.rules[index].id));
  assert.throws(() => applyRuleSet(Array.from({ length: 200 }, (_, i) => regexRule(`词${i}`)), { ruleExecution: 'review', rules: [regexRule('新增')] }, 'append'), /超过 200/);
});

test('groups, execution modes and levels survive export; append merges names and preserves existing group settings', () => {
  const existingGroups = [{ id: 'local', name: '描写', enabled: false, execution: 'review' }];
  const importedGroups = [{ id: 'foreign', name: '描写', enabled: true, execution: 'auto' }, { id: 'other', name: '动作', enabled: true, execution: 'auto' }];
  const incoming = [
    { ...regexRule('极其'), groupId: 'foreign', priorityLevel: 1, execution: 'auto' },
    { ...regexRule('极度'), groupId: 'other', priorityLevel: 3, execution: 'inherit' },
  ];
  const parsed = parseRuleSet(stringifyRuleSet({ rules: incoming, ruleGroups: importedGroups }));
  assert.deepEqual(parsed.groups, importedGroups);
  assert.deepEqual(parsed.rules.map(rule => [rule.priorityLevel, rule.execution]), [[1, 'auto'], [3, 'inherit']]);
  const result = applyRuleSet([], parsed, 'append', existingGroups);
  assert.deepEqual(result.groups.map(group => [group.name, group.enabled, group.execution]), [['描写', false, 'review'], ['动作', true, 'auto']]);
  assert.equal(result.rules[0].groupId, 'local');
  assert.equal(result.rules[1].groupId, 'other');
  assert.throws(() => parseRuleSet(JSON.stringify({ type: RULE_SET_TYPE, formatVersion: 3, groups: [], rules: incoming })), /所属分组不存在/);
  const legacyGroupJson = JSON.stringify({ type: RULE_SET_TYPE, formatVersion: 3, groups: [{ id: 'g1', name: '旧组', enabled: true }], rules: [] });
  assert.equal(parseRuleSet(legacyGroupJson).groups[0].execution, 'inherit');
});

test('legacy numeric priorities convert with a warning when distinct values collapse', () => {
  const legacy = [
    { ...regexRule('甲'), priority: 20 },
    { ...regexRule('乙'), priority: 10 },
    { ...regexRule('丙'), priority: 0 },
  ].map(({ priorityLevel, groupId, ...rule }) => rule);
  const imported = parseRuleSet(JSON.stringify({ type: RULE_SET_TYPE, formatVersion: 2, rules: legacy }));
  assert.deepEqual(imported.rules.map(rule => rule.priorityLevel), [1, 1, 2]);
  assert.deepEqual(imported.priorityMigration, [20, 10]);
  assert.deepEqual(imported.priorityMigrationRules.map(rule => rule.find), ['甲', '乙']);
});

test('optional rule names survive export/import and do not bypass deduplication', () => {
  const named = validateRule({ kind: 'regex', editorVersion: 1, name: '程度词', find: '极其', values: ['很'], action: 'replace', execution: 'inherit' });
  const unnamed = regexRule('死死地?', []);
  const json = stringifyRuleSet({ ruleExecution: 'review', rules: [named, unnamed] });
  const parsed = parseRuleSet(json);
  assert.equal(parsed.rules[0].name, '程度词');
  assert.equal(Object.hasOwn(parsed.rules[1], 'name'), false);

  const differentNameSameRule = { ...regexRule('极其', ['很']), name: '另一个名字' };
  const appended = applyRuleSet([named], { ruleExecution: 'review', rules: [differentNameSameRule] }, 'append');
  assert.equal(appended.added, 0);
  assert.equal(appended.skipped, 1);
  assert.equal(appended.rules[0].name, '程度词');
});

test('presetName round-trips in rule-set JSON and append merges same-name groups case-insensitively while ignoring legacy rules', () => {
  const exported = createRuleSet({ activeBodyPresetName: '小说常用', ruleExecution: 'review', rules: [], ruleGroups: [] });
  assert.equal(exported.presetName, '小说常用');
  assert.equal(parseRuleSet(JSON.stringify(exported)).presetName, '小说常用');
  assert.equal(Object.hasOwn(parseRuleSet(JSON.stringify({ ...exported, presetName: '   ' })), 'presetName'), false);

  const legacy = { id: 'legacy-1', kind: 'pattern', find: '像{A}一样', values: [], remove: true, enabled: true };
  const existingGroups = [{ id: 'g-local', name: 'Style', enabled: true, execution: 'review' }];
  const existing = [legacy, { ...regexRule('极其', ['很']), groupId: 'g-local' }];
  const imported = {
    ruleExecution: 'auto',
    groups: [{ id: 'g-foreign', name: 'style', enabled: true, execution: 'auto' }],
    rules: [
      { ...regexRule('极其', ['很']), groupId: 'g-foreign' },
      { ...regexRule('极度', []), groupId: 'g-foreign' },
    ],
  };
  const appended = applyRuleSet(existing, imported, 'append', existingGroups);
  assert.equal(appended.groups.length, 1);
  assert.equal(appended.groups[0].id, 'g-local');
  assert.equal(appended.added, 1);
  assert.equal(appended.skipped, 1);
  assert.equal(appended.rules.length, 3);
  assert.equal(appended.rules[0].id, 'legacy-1');
  assert.equal(appended.rules[2].groupId, 'g-local');
});
