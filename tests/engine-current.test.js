import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_RULES, applySelected, inlineHTML, parseRuleValues, formatRuleValues, proposal, validateRule } from '../engine.js';
import { RevisionController, KEY } from '../controller.js';
import { scanPrepared } from '../scanner.js';
import { scanFixture } from './scan-fixture.js';

const rule = (id, find, values = []) => validateRule({ id, kind: 'regex', editorVersion: 1, find, values, remove: !values.length, action: values.length ? 'replace' : 'delete' });

test('regex defaults preserve source order and unchecked fields through partial application', () => {
  const source = '你极其疲惫。\n\n空位极具吸引力。\n他极度不安，极其僵硬。';
  const round = scanFixture(source, DEFAULT_RULES, { random: () => 0 });
  assert.equal(round.count, 4);
  round.groups[1].selected = false;
  assert.equal(applySelected(round), 2);
  assert.equal(round.expected, '你疲惫。\n\n空位极具吸引力。\n他不安，僵硬。');
});

test('manual sentence editing cannot change neighboring text', () => {
  const round = scanFixture('他极其疲惫。\n天空放晴了。', DEFAULT_RULES);
  Object.assign(round.groups[0], { manual: true, draft: '他睡着了。', selected: true });
  applySelected(round);
  assert.equal(round.expected, '他睡着了。\n天空放晴了。');
});

test('overlapping regex deletions combine and replacement conflicts use priority', () => {
  let round = scanFixture('甲乙丙。', [rule('outer', '甲乙'), rule('inner', '乙')]);
  assert.equal(proposal(round.groups[0]), '丙。');
  round = scanFixture('甲乙。', [rule('remove', '甲乙'), { ...rule('replace', '乙', ['新']), priorityLevel: 1 }], { random: () => 0 });
  assert.equal(proposal(round.groups[0]), '甲新。');
  round = scanFixture('甲乙丙。', [{ ...rule('high', '甲乙', ['新']), priorityLevel: 1 }, { ...rule('low', '乙', ['旧']), priorityLevel: 3 }, rule('separate', '丙', ['好'])], { random: () => 0 });
  assert.equal(proposal(round.groups[0]), '新好。', 'only conflicting overlaps use the level');
});

test('candidate choice is stable within a round and HTML preview is escaped', () => {
  const round = scanFixture('测试。', [rule('replace', '测试', ['<img src=x>', '替换'])], { random: () => 0 });
  assert.equal(proposal(round.groups[0]), '<img src=x>。');
  assert.match(inlineHTML(round.groups[0]), /&lt;img src=x&gt;/);
  assert.equal(proposal(round.groups[0]), '<img src=x>。');
});

test('legacy rule shapes are rejected while capture replacement and priority remain supported', () => {
  assert.throws(() => validateRule({ kind: 'pattern', find: '像{A}一样' }), /旧版/);
  assert.throws(() => validateRule({ kind: 'regex', find: '极其', before: ['不'] }), /旧版/);
  assert.equal(validateRule({ kind: 'regex', find: '/(冷)冷/g', values: ['$1'], action: 'replace', priority: 10 }).priorityLevel, 1);
  assert.equal(validateRule({ kind: 'regex', find: '冷', values: [], remove: true, priority: 0 }).priorityLevel, 2);
  assert.throws(() => validateRule({ kind: 'regex', find: '冷', values: [], remove: true, priorityLevel: 4 }), /高、中或低/);
});

test('CSV candidate quoting stays lossless', () => {
  const values = ['甲,乙', '普通', 'A"B'];
  assert.deepEqual(parseRuleValues(formatRuleValues(values)), values);
});

test('default 3 rules stay valid, unique, and do not overwrite existing user rules', async () => {
  assert.equal(DEFAULT_RULES.length, 3);
  assert.deepEqual(DEFAULT_RULES.map(r => r.id), ['very', 'possess', 'extreme']);
  const ids = new Set();
  for (const raw of DEFAULT_RULES) {
    const validated = validateRule(raw);
    assert.equal(validated.execution, 'inherit');
    assert.equal(ids.has(validated.id), false, `duplicate rule id: ${validated.id}`);
    ids.add(validated.id);
  }

  const samples = [
    ['他极其冷静。', '他冷静。'],
    ['她极具魅力。', '她很有魅力。'],
    ['他极度紧张。', '他紧张。'],
  ];
  for (const [input, expected] of samples) {
    const round = await scanPrepared(input, DEFAULT_RULES, { random: () => 0 });
    assert.ok(round.count > 0, `expected default rules to match: ${input}`);
    applySelected(round);
    assert.equal(round.expected, expected, `unexpected proposal for: ${input}`);
  }

  const makeController = initial => {
    const ctx = {
      chatId: 'c1', characterId: 0, groupId: null, chat: [], chatMetadata: {},
      extensionSettings: initial === undefined ? {} : { [KEY]: initial },
      saveSettingsDebounced() {}, saveChat: async () => {},
    };
    return new RevisionController(() => ctx, async () => ({ metadata: {}, messages: [] }));
  };

  const fresh = makeController().settings();
  assert.deepEqual(fresh.rules, DEFAULT_RULES.map(r => ({ ...r, priorityLevel: 2 })));
  assert.deepEqual(fresh.ruleGroups, []);
  fresh.rules[0].find = '已修改';
  assert.notEqual(DEFAULT_RULES[0].find, '已修改');

  const emptyUser = makeController({ rules: [] }).settings();
  assert.deepEqual(emptyUser.rules, []);
  assert.deepEqual(emptyUser.ruleGroups, []);

  const customRule = {
    id: 'user-r1', kind: 'regex', editorVersion: 1, find: '自定义词',
    values: [], remove: true, action: 'delete', enabled: true, execution: 'inherit', priorityLevel: 2, groupId: null,
  };
  const existing = makeController({ rules: [structuredClone(customRule)], ruleExecution: 'auto' }).settings();
  assert.deepEqual(existing.rules.map(r => r.id), ['user-r1']);
  assert.deepEqual(existing.ruleGroups, []);
  assert.equal(existing.ruleExecution, 'auto');
});
