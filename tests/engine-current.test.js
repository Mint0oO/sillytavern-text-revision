import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_RULES, DEFAULT_RULE_GROUPS, applySelected, inlineHTML, parseRuleValues, formatRuleValues, proposal, validateRule } from '../engine.js';
import { normalizeRuleGroups } from '../rule-groups.js';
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

test('built-in default rule groups and 22 rules are valid, unique, and match key AI clichés', async () => {
  const groups = normalizeRuleGroups(DEFAULT_RULE_GROUPS);
  assert.deepEqual(groups.map(g => g.name), ['常见可开自动', '字词', '表达式']);
  assert.ok(groups.every(g => g.enabled === true && g.execution === 'inherit'));
  const groupIds = new Set(groups.map(g => g.id));

  assert.equal(DEFAULT_RULES.length, 22);
  const ids = new Set();
  const signatures = new Set();
  for (const raw of DEFAULT_RULES) {
    const validated = validateRule(raw);
    assert.equal(validated.execution, 'inherit');
    assert.ok(groupIds.has(validated.groupId), `rule ${validated.id} must belong to a default group`);
    assert.equal(ids.has(validated.id), false, `duplicate rule id: ${validated.id}`);
    ids.add(validated.id);
    const { id, enabled, name, ...content } = validated;
    const sig = JSON.stringify(content);
    assert.equal(signatures.has(sig), false, `duplicate rule content: ${validated.id}`);
    signatures.add(sig);
  }

  const samples = [
    ['他伸出骨节分明的手。', '他伸出手。'],
    ['太累了，累得动不了。', '累得动不了。'],
    ['他猛地抬头。', '他抬头。'],
    ['他说话，语气平淡。', '他说话。'],
    ['他说话，不带一丝情绪。', '他说话。'],
    ['他说话，语气不带什么起伏。', '他说话。'],
    ['他说话，声音里满是疲惫。', '他说话。'],
    ['不是讨厌，而是害怕。', '害怕。'],
    ['她站在那里，像木偶一样。', '她站在那里。'],
    ['这是一种无声的警告。', ''],
    ['他指节泛白。', ''],
    ['他累极了。', '他很累。'],
    ['他唇角勾起一抹弧度。', '他唇角微扬。'],
    ['他停顿了一下，像是在陈述一个事实。', '他停顿了一下。'],
  ];
  for (const [input, expected] of samples) {
    const round = await scanPrepared(input, DEFAULT_RULES, { random: () => 0 });
    assert.ok(round.count > 0, `expected default rules to match: ${input}`);
    applySelected(round);
    assert.equal(round.expected, expected, `unexpected proposal for: ${input}`);
  }
});
