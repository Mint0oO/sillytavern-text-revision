// Strict top-level-authoritative body rule preset management.
// Active preset lives ONLY in settings.{rules, ruleGroups, ungroupedEnabled, ruleExecution}.
// Inactive presets live in settings.inactiveBodyPresets (invariant: active ID never appears there).
// Per-preset character body-rule mirror overrides live in settings.characterBodyOverridesByPreset[id].
import { newId } from './engine.js';

export const BODY_PRESET_VERSION = 1;
const DEFAULT_PRESET_ID = 'default';
const DEFAULT_PRESET_NAME = '默认预设';
const clone = value => structuredClone(value);

const normalizeName = raw => {
  const name = String(raw ?? '').trim();
  if (!name) throw new Error('预设名称不能为空。');
  if (name.length > 40) throw new Error('预设名称最多 40 字。');
  return name;
};

const snapshotActive = settings => ({
  id: String(settings.activeBodyPresetId),
  name: String(settings.activeBodyPresetName || DEFAULT_PRESET_NAME),
  rules: clone(Array.isArray(settings.rules) ? settings.rules : []),
  ruleGroups: clone(Array.isArray(settings.ruleGroups) ? settings.ruleGroups : []),
  ungroupedEnabled: settings.ungroupedEnabled !== false,
  ruleExecution: settings.ruleExecution === 'auto' ? 'auto' : 'review',
});

export function ensureBodyPresets(settings) {
  if (!settings || typeof settings !== 'object') return settings;
  if (!settings.bodyPresetVersion) {
    const id = DEFAULT_PRESET_ID;
    const legacyOv = settings.characterBodyOverrides && typeof settings.characterBodyOverrides === 'object'
      ? clone({ groups: settings.characterBodyOverrides.groups ?? {}, rules: settings.characterBodyOverrides.rules ?? {} })
      : { groups: {}, rules: {} };
    settings.bodyPresetVersion = BODY_PRESET_VERSION;
    settings.activeBodyPresetId = id;
    settings.activeBodyPresetName = DEFAULT_PRESET_NAME;
    settings.inactiveBodyPresets = [];
    settings.characterBodyOverridesByPreset = { [id]: legacyOv };
    delete settings.characterBodyOverrides;
    return settings;
  }
  settings.activeBodyPresetId ||= DEFAULT_PRESET_ID;
  settings.activeBodyPresetName ||= DEFAULT_PRESET_NAME;
  if (!Array.isArray(settings.inactiveBodyPresets)) settings.inactiveBodyPresets = [];
  // Enforce invariant: active ID must never exist in inactiveBodyPresets.
  settings.inactiveBodyPresets = settings.inactiveBodyPresets.filter(p => p && p.id && p.id !== settings.activeBodyPresetId);
  if (!settings.characterBodyOverridesByPreset || typeof settings.characterBodyOverridesByPreset !== 'object') {
    settings.characterBodyOverridesByPreset = {};
  }
  if (!settings.characterBodyOverridesByPreset[settings.activeBodyPresetId]) {
    settings.characterBodyOverridesByPreset[settings.activeBodyPresetId] = { groups: {}, rules: {} };
  }
  delete settings.characterBodyOverrides;
  return settings;
}

export function listBodyPresets(settings) {
  ensureBodyPresets(settings);
  const active = {
    id: settings.activeBodyPresetId,
    name: settings.activeBodyPresetName,
    active: true,
    ruleCount: Array.isArray(settings.rules) ? settings.rules.length : 0,
  };
  const rest = settings.inactiveBodyPresets.map(p => ({
    id: p.id,
    name: p.name,
    active: false,
    ruleCount: Array.isArray(p.rules) ? p.rules.length : 0,
  }));
  return [active, ...rest];
}

function assertUniqueName(settings, name, ignoreId = null) {
  const lower = name.toLocaleLowerCase();
  const clashActive = settings.activeBodyPresetId !== ignoreId && settings.activeBodyPresetName.toLocaleLowerCase() === lower;
  const clashInactive = settings.inactiveBodyPresets.some(p => p.id !== ignoreId && String(p.name ?? '').toLocaleLowerCase() === lower);
  if (clashActive || clashInactive) throw new Error(`已存在名为「${name}」的预设。`);
}

export function switchBodyPreset(settings, targetId) {
  ensureBodyPresets(settings);
  if (targetId === settings.activeBodyPresetId) return false;
  const idx = settings.inactiveBodyPresets.findIndex(p => p.id === targetId);
  if (idx < 0) throw new Error('目标预设不存在。');

  // Build complete swapped state in temp variables before touching settings.
  const outgoing = snapshotActive(settings);
  const incomingRaw = settings.inactiveBodyPresets[idx];
  const incoming = {
    id: incomingRaw.id,
    name: String(incomingRaw.name || DEFAULT_PRESET_NAME),
    rules: clone(Array.isArray(incomingRaw.rules) ? incomingRaw.rules : []),
    ruleGroups: clone(Array.isArray(incomingRaw.ruleGroups) ? incomingRaw.ruleGroups : []),
    ungroupedEnabled: incomingRaw.ungroupedEnabled !== false,
    ruleExecution: incomingRaw.ruleExecution === 'auto' ? 'auto' : 'review',
  };
  const nextInactive = settings.inactiveBodyPresets.filter((_, i) => i !== idx);
  nextInactive.push(outgoing);
  const nextOv = settings.characterBodyOverridesByPreset[incoming.id]
    ? clone(settings.characterBodyOverridesByPreset[incoming.id])
    : { groups: {}, rules: {} };

  // Atomic swap commit.
  settings.activeBodyPresetId = incoming.id;
  settings.activeBodyPresetName = incoming.name;
  settings.rules = incoming.rules;
  settings.ruleGroups = incoming.ruleGroups;
  settings.ungroupedEnabled = incoming.ungroupedEnabled;
  settings.ruleExecution = incoming.ruleExecution;
  settings.inactiveBodyPresets = nextInactive;
  settings.characterBodyOverridesByPreset[incoming.id] = nextOv;
  return true;
}

export function createBodyPreset(settings, rawName) {
  ensureBodyPresets(settings);
  const name = normalizeName(rawName);
  assertUniqueName(settings, name);
  const outgoing = snapshotActive(settings);
  const id = `preset-${newId()}`;
  const nextInactive = [...settings.inactiveBodyPresets, outgoing];

  settings.activeBodyPresetId = id;
  settings.activeBodyPresetName = name;
  settings.rules = [];
  settings.ruleGroups = [];
  settings.ungroupedEnabled = true;
  settings.ruleExecution = 'review';
  settings.inactiveBodyPresets = nextInactive;
  settings.characterBodyOverridesByPreset[id] = { groups: {}, rules: {} };
  return id;
}

export function duplicateBodyPreset(settings, rawName) {
  ensureBodyPresets(settings);
  const name = normalizeName(rawName);
  assertUniqueName(settings, name);
  const outgoing = snapshotActive(settings);
  // Deep-clone preserving internal rule IDs, group IDs, and character overrides (so rulesKey stays identical!).
  const copyRules = clone(outgoing.rules);
  const copyGroups = clone(outgoing.ruleGroups);
  const copyOv = clone(settings.characterBodyOverridesByPreset[outgoing.id] ?? { groups: {}, rules: {} });
  const id = `preset-${newId()}`;
  const nextInactive = [...settings.inactiveBodyPresets, outgoing];

  settings.activeBodyPresetId = id;
  settings.activeBodyPresetName = name;
  settings.rules = copyRules;
  settings.ruleGroups = copyGroups;
  settings.ungroupedEnabled = outgoing.ungroupedEnabled;
  settings.ruleExecution = outgoing.ruleExecution;
  settings.inactiveBodyPresets = nextInactive;
  settings.characterBodyOverridesByPreset[id] = copyOv;
  return id;
}

export function renameBodyPreset(settings, presetId, rawName) {
  ensureBodyPresets(settings);
  const name = normalizeName(rawName);
  assertUniqueName(settings, name, presetId);
  if (presetId === settings.activeBodyPresetId) {
    settings.activeBodyPresetName = name;
    return true;
  }
  const target = settings.inactiveBodyPresets.find(p => p.id === presetId);
  if (!target) throw new Error('目标预设不存在。');
  target.name = name;
  return true;
}

export function deleteBodyPreset(settings, presetId) {
  ensureBodyPresets(settings);
  const total = 1 + settings.inactiveBodyPresets.length;
  if (total <= 1) throw new Error('至少需要保留一个规则预设。');
  if (presetId === settings.activeBodyPresetId) {
    const next = settings.inactiveBodyPresets[0];
    switchBodyPreset(settings, next.id);
  }
  const before = settings.inactiveBodyPresets.length;
  settings.inactiveBodyPresets = settings.inactiveBodyPresets.filter(p => p.id !== presetId);
  if (settings.inactiveBodyPresets.length === before) throw new Error('目标预设不存在。');
  delete settings.characterBodyOverridesByPreset[presetId];
  return true;
}

export function prunePresetCharacterOverrides(settings, presetId = settings?.activeBodyPresetId) {
  ensureBodyPresets(settings);
  const ov = settings.characterBodyOverridesByPreset?.[presetId];
  if (!ov || typeof ov !== 'object') return;
  const preset = presetId === settings.activeBodyPresetId ? settings : settings.inactiveBodyPresets.find(p => p.id === presetId);
  if (!preset) return;
  const ruleIds = new Set((preset.rules ?? []).map(r => r.id));
  const groupIds = new Set((preset.ruleGroups ?? []).map(g => g.id));
  if (ov.rules && typeof ov.rules === 'object') {
    for (const id of Object.keys(ov.rules)) {
      if (!ruleIds.has(id)) delete ov.rules[id];
    }
  }
  if (ov.groups && typeof ov.groups === 'object') {
    for (const id of Object.keys(ov.groups)) {
      if (id !== '' && !groupIds.has(id)) delete ov.groups[id];
    }
  }
}

export function findBodyPreset(settings, name) {
  const key = String(name ?? '').trim().toLocaleLowerCase();
  return listBodyPresets(settings).find(p => p.name.toLocaleLowerCase() === key);
}

// The preview determines the only preset the user consented to replace.
export function installBodyPreset(settings, rawName, result, replaceId = null) {
  const name = normalizeName(rawName);
  const match = findBodyPreset(settings, name);
  if ((match?.id ?? null) !== replaceId) throw new Error('同名预设已变化，请重新核对导入目标。');
  const id = match?.id ?? createBodyPreset(settings, name);
  const target = id === settings.activeBodyPresetId ? settings : settings.inactiveBodyPresets.find(p => p.id === id);
  if (id === settings.activeBodyPresetId) settings.activeBodyPresetName = name;
  else target.name = name;
  Object.assign(target, {
    rules: clone(Array.isArray(result?.rules) ? result.rules : []),
    ruleGroups: clone(Array.isArray(result?.groups) ? result.groups : []),
    ruleExecution: result?.ruleExecution === 'auto' ? 'auto' : 'review',
    ungroupedEnabled: result?.ungroupedEnabled !== false,
  });
  prunePresetCharacterOverrides(settings, id);
  return id;
}
