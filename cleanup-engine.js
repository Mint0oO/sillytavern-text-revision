// Pure tag/wrapper cleanup engine and rule management (no controller/UI imports — avoids cycles in Starfall bundle).
import { escapeRE, findProtectedRanges, computeSeamBlankLinePatches } from './engine.js';

export const CLEANUP_ENGINE_VERSION = 1;
const DEFAULT_THINK_TAGS = new Set(['think', 'thinking']);
const PAREN_PAIRS = new Set(['（）', '()', '【】', '〔〕', '［］', '[]', '〈〉', '《》']);

export const cleanupPairKey = (start, end) => JSON.stringify([String(start ?? ''), String(end ?? '')]);

export function parseStandardTagPair(start, end) {
  const m = String(start ?? '').trim().match(/^<([\p{L}_][\p{L}\p{N}_.: -]*)>$/u);
  if (!m) return null;
  const tagName = m[1].trim().toLowerCase();
  return String(end ?? '').trim().toLowerCase() === `</${tagName}>` ? tagName : null;
}

export function defaultRoleForCustomPair(start, end) {
  return PAREN_PAIRS.has(`${String(start ?? '').trim()}${String(end ?? '').trim()}`) ? 'user' : 'assistant';
}

export function validateCleanupPair(start, end) {
  const s = String(start ?? '').trim();
  const e = String(end ?? '').trim();
  if (!s || !e) throw new Error('请输入完整的开始和结束文字。');
  if (s.length > 256 || e.length > 256) throw new Error('开始或结束文字不能超过 256 字。');
  if (s === e) throw new Error('暂不支持开始与结束完全相同的边界符。');
  return { start: s, end: e };
}

export function ensureCleanupSettings(settings) {
  if (!settings || typeof settings !== 'object') return { initialized: true, exclusionSelections: {}, customRules: [] };
  if (!settings.cleanup || typeof settings.cleanup !== 'object') {
    settings.cleanup = { initialized: false, exclusionSelections: {}, customRules: [] };
  }
  const cleanup = settings.cleanup;
  if (!cleanup.exclusionSelections || typeof cleanup.exclusionSelections !== 'object') cleanup.exclusionSelections = {};
  if (!Array.isArray(cleanup.customRules)) cleanup.customRules = [];
  if (!cleanup.initialized) {
    for (const pair of settings.excludeRules ?? []) {
      const start = String(pair?.start ?? '');
      const end = String(pair?.end ?? '');
      if (!start.trim() || !end.trim()) continue;
      const key = cleanupPairKey(start, end);
      const tag = parseStandardTagPair(start, end);
      cleanup.exclusionSelections[key] ??= {
        enabled: Boolean(tag && DEFAULT_THINK_TAGS.has(tag)),
        role: 'assistant',
      };
    }
    cleanup.initialized = true;
  }
  return cleanup;
}

export function listCleanupRules(settings) {
  const cleanup = ensureCleanupSettings(settings);
  const allowUser = Boolean(settings?.includeUserMessages?.cleanup);
  const list = [];
  const seenKeys = new Set();

  for (const pair of settings?.excludeRules ?? []) {
    const start = String(pair?.start ?? '');
    const end = String(pair?.end ?? '');
    if (!start.trim() || !end.trim() || start === end) continue;
    const key = cleanupPairKey(start, end);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    const saved = cleanup.exclusionSelections[key] ?? {};
    const role = ['assistant', 'user', 'all'].includes(saved.role) ? saved.role : 'assistant';
    const enabled = Boolean(saved.enabled);
    const tag = parseStandardTagPair(start, end);
    list.push({
      id: `excl:${key}`,
      source: 'exclusion',
      key,
      kind: tag ? 'tag' : 'literal',
      tagName: tag,
      start,
      end,
      label: tag ? `<${tag}> … </${tag}>` : `${start} … ${end}`,
      enabled,
      role,
      pausedBySetting: !allowUser && role === 'user',
      effectiveRole: !allowUser && role === 'all' ? 'assistant' : role,
    });
  }

  for (const rule of cleanup.customRules) {
    const start = String(rule?.start ?? '');
    const end = String(rule?.end ?? '');
    if (!start.trim() || !end.trim() || start === end) continue;
    const role = ['assistant', 'user', 'all'].includes(rule?.role) ? rule.role : defaultRoleForCustomPair(start, end);
    const enabled = rule?.enabled !== false;
    const tag = parseStandardTagPair(start, end);
    list.push({
      id: String(rule.id),
      source: 'custom',
      key: cleanupPairKey(start, end),
      kind: tag ? 'tag' : 'literal',
      tagName: tag,
      start,
      end,
      label: tag ? `<${tag}> … </${tag}>` : `${start} … ${end}`,
      enabled,
      role,
      pausedBySetting: !allowUser && role === 'user',
      effectiveRole: !allowUser && role === 'all' ? 'assistant' : role,
    });
  }
  return list;
}

export function effectiveCleanupRules(settings) {
  return listCleanupRules(settings).filter(r => r.enabled && !r.pausedBySetting);
}

export function cleanupAllowedRoles(settings) {
  const active = effectiveCleanupRules(settings);
  const roles = new Set();
  for (const r of active) {
    if (r.effectiveRole === 'all') { roles.add('assistant'); roles.add('user'); }
    else roles.add(r.effectiveRole);
  }
  return roles;
}

export function cleanupRulesKey(settings) {
  const allowUser = Boolean(settings?.includeUserMessages?.cleanup);
  const collapse = settings?.collapseBlankLines !== false;
  const active = effectiveCleanupRules(settings)
    .map(r => [r.kind, r.start, r.end, r.effectiveRole])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const input = JSON.stringify([CLEANUP_ENGINE_VERSION, allowUser, collapse, active]);
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < input.length; i++) hash = BigInt.asUintN(64, (hash ^ BigInt(input.charCodeAt(i))) * 0x100000001b3n);
  return `${input.length}:${hash.toString(16)}`;
}

function mergeSpans(spans) {
  const out = [];
  for (const [s, e] of spans.sort((a, b) => a[0] - b[0] || b[1] - a[1])) {
    if (e <= s) continue;
    const prev = out.at(-1);
    if (prev && s <= prev[1]) prev[1] = Math.max(prev[1], e);
    else out.push([s, e]);
  }
  return out;
}

function isProtectedAt(merged, pos) {
  for (const [s, e] of merged) {
    if (s > pos) return null;
    if (s <= pos && pos < e) return [s, e];
  }
  return null;
}

function findTagRuleSpans(text, rule, protectedSpans) {
  const tagName = rule.tagName;
  const tokenRe = new RegExp(`<(\\/?)${escapeRE(tagName)}(?=[\\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>`, 'giu');
  const stack = [];
  const candidates = [];
  const warnings = [];
  for (const m of text.matchAll(tokenRe)) {
    const start = m.index;
    const end = start + m[0].length;
    if (isProtectedAt(protectedSpans, start)) continue;
    const isClose = Boolean(m[1]);
    const selfClosing = !isClose && /\/\s*>$/.test(m[0]);
    if (selfClosing) continue;
    if (!isClose) {
      stack.push({ start, end });
    } else if (stack.length) {
      const open = stack.pop();
      if (stack.length === 0) {
        candidates.push({ start: open.start, end, ruleId: rule.id, ruleLabel: rule.label, kind: 'tag', hasUnclosedAncestor: false });
      }
    } else {
      warnings.push(`存在多余的闭合标签 </${tagName}>，已跳过。`);
    }
  }
  if (stack.length) warnings.push(`存在未闭合标签 <${tagName}>，已跳过。`);
  return { candidates, warnings };
}

function findLiteralRuleSpans(text, rule, protectedSpans) {
  const { start: openTok, end: closeTok } = rule;
  const events = [];
  let cursor = 0;
  while (cursor < text.length) {
    const oi = text.indexOf(openTok, cursor);
    const ci = text.indexOf(closeTok, cursor);
    if (oi < 0 && ci < 0) break;
    let isOpen, pos, len;
    if (oi >= 0 && (ci < 0 || oi <= ci)) { isOpen = true; pos = oi; len = openTok.length; }
    else { isOpen = false; pos = ci; len = closeTok.length; }
    const prot = isProtectedAt(protectedSpans, pos);
    if (prot) { cursor = prot[1]; continue; }
    events.push({ isOpen, start: pos, end: pos + len });
    cursor = pos + len;
  }

  const stack = [];
  const rawClosed = [];
  const warnings = [];
  for (const ev of events) {
    if (ev.isOpen) {
      stack.push(ev);
    } else if (stack.length) {
      const open = stack.pop();
      rawClosed.push({ start: open.start, end: ev.end, depth: stack.length });
    } else {
      warnings.push(`存在多余的结束符「${closeTok}」，已跳过。`);
    }
  }
  if (stack.length) warnings.push(`存在未闭合的「${openTok}」，已跳过。`);
  const unclosedStarts = stack.map(item => item.start);
  const minUnclosed = unclosedStarts.length ? Math.min(...unclosedStarts) : Infinity;

  // Keep outermost closed pairs; any pair enclosed inside an unclosed opener gets flagged and unchecked.
  const sorted = rawClosed.sort((a, b) => a.start - b.start || b.end - a.end);
  const outer = [];
  for (const item of sorted) {
    const prev = outer.at(-1);
    if (prev && item.start >= prev.start && item.end <= prev.end) continue;
    const insideUnclosed = item.start > minUnclosed;
    outer.push({
      start: item.start,
      end: item.end,
      ruleId: rule.id,
      ruleLabel: rule.label,
      kind: 'literal',
      hasUnclosedAncestor: insideUnclosed,
    });
  }
  return { candidates: outer, warnings };
}

const previewBlock = text => {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > 80 ? `${flat.slice(0, 80)}…` : flat;
};

export function findCleanupBlocks(text, rules, role) {
  const source = String(text ?? '');
  const applicable = (rules ?? []).filter(r => r.enabled && !r.pausedBySetting && (r.effectiveRole === 'all' || r.effectiveRole === role));
  if (!applicable.length) return { blocks: [], warnings: [] };

  const tagProtected = mergeSpans(findProtectedRanges(source, { includeMarkdownLinks: false, includeHtmlAttrs: false }));
  const literalProtected = mergeSpans(findProtectedRanges(source, { includeMarkdownLinks: true, includeHtmlAttrs: true }));

  const candidates = [];
  const warningSet = new Set();
  for (const rule of applicable) {
    const res = rule.kind === 'tag'
      ? findTagRuleSpans(source, rule, tagProtected)
      : findLiteralRuleSpans(source, rule, literalProtected);
    candidates.push(...res.candidates);
    for (const w of res.warnings) warningSet.add(w);
  }
  if (!candidates.length) return { blocks: [], warnings: [...warningSet] };

  // Reconcile across rules:
  // - exact same [start, end]: merge ruleIds/labels
  // - strict containment: keep outermost, annotate inner rule labels
  // - adjacent non-overlapping: keep independent
  // - partial crossing: mark both conflict & disable selection
  candidates.sort((a, b) => a.start - b.start || b.end - a.end);
  const blocks = [];
  for (const c of candidates) {
    const exact = blocks.find(b => b.start === c.start && b.end === c.end);
    if (exact) {
      if (!exact.ruleIds.includes(c.ruleId)) exact.ruleIds.push(c.ruleId);
      if (!exact.ruleLabels.includes(c.ruleLabel)) exact.ruleLabels.push(c.ruleLabel);
      if (c.hasUnclosedAncestor) exact.hasUnclosedAncestor = true;
      continue;
    }
    const container = blocks.find(b => b.start <= c.start && b.end >= c.end);
    if (container) {
      if (!container.ruleIds.includes(c.ruleId)) container.ruleIds.push(c.ruleId);
      if (!container.ruleLabels.includes(c.ruleLabel)) container.ruleLabels.push(c.ruleLabel);
      if (c.hasUnclosedAncestor) container.hasUnclosedAncestor = true;
      continue;
    }
    blocks.push({
      start: c.start,
      end: c.end,
      kind: c.kind,
      ruleIds: [c.ruleId],
      ruleLabels: [c.ruleLabel],
      hasUnclosedAncestor: Boolean(c.hasUnclosedAncestor),
      conflict: false,
    });
  }

  for (let i = 0; i < blocks.length; i++) {
    for (let j = i + 1; j < blocks.length; j++) {
      const a = blocks[i], b = blocks[j];
      if (b.start >= a.end) break;
      if (a.start < b.start && b.start < a.end && a.end < b.end) {
        a.conflict = true;
        b.conflict = true;
      }
    }
  }

  const finalBlocks = blocks.map((b, idx) => {
    const raw = source.slice(b.start, b.end);
    const hasBlankLine = /\r?\n[ \t]*\r?\n/.test(raw);
    const warnings = [];
    if (b.conflict) warnings.push('区间交叉，无法直接清理');
    if (b.hasUnclosedAncestor) warnings.push('外层存在未闭合边界，请确认');
    if (b.kind === 'literal' && hasBlankLine) warnings.push('跨段落，请确认');
    const selected = !b.conflict && !b.hasUnclosedAncestor && !(b.kind === 'literal' && hasBlankLine);
    const isLong = raw.length > 80 || b.kind === 'tag';
    const ctxBefore = source.slice(Math.max(0, b.start - 20), b.start);
    const ctxAfter = source.slice(b.end, Math.min(source.length, b.end + 20));
    return {
      id: `b${idx}`,
      ruleIds: b.ruleIds,
      ruleLabels: b.ruleLabels,
      start: b.start,
      end: b.end,
      kind: b.kind,
      text: raw,
      preview: isLong ? `${b.ruleLabels[0]} · ${raw.length} 字` : previewBlock(raw),
      contextBefore: ctxBefore,
      contextAfter: ctxAfter,
      length: raw.length,
      isLong,
      conflict: b.conflict,
      warning: warnings.join('；'),
      selected,
    };
  });

  return { blocks: finalBlocks, warnings: [...warningSet] };
}

export function buildCleanupText(text, selectedBlocks, { collapseBlankLines = true } = {}) {
  const source = String(text ?? '');
  const valid = (selectedBlocks ?? [])
    .filter(b => b && !b.conflict && b.selected && Number.isInteger(b.start) && Number.isInteger(b.end) && b.start >= 0 && b.end > b.start && b.end <= source.length)
    .sort((a, b) => a.start - b.start || b.end - a.end);
  if (!valid.length) return { after: source, removedCount: 0, removedChars: 0, becomesEmpty: source.trim() === '' };

  const merged = [];
  for (const b of valid) {
    const prev = merged.at(-1);
    if (prev && b.start <= prev.end) prev.end = Math.max(prev.end, b.end);
    else merged.push({ start: b.start, end: b.end });
  }

  let spliced = source;
  let removedChars = 0;
  for (let i = merged.length - 1; i >= 0; i--) {
    const { start, end } = merged[i];
    removedChars += end - start;
    spliced = spliced.slice(0, start) + spliced.slice(end);
  }

  let after = spliced;
  if (collapseBlankLines) {
    let delta = 0;
    const seams = [];
    for (const { start, end } of merged) {
      seams.push(start - delta);
      delta += end - start;
    }
    const patches = computeSeamBlankLinePatches(spliced, seams, { ranges: [[0, spliced.length]], trimEdges: true });
    for (const patch of [...patches].sort((a, b) => b.start - a.start)) {
      if (after.slice(patch.start, patch.start + patch.removed.length) === patch.removed) {
        after = after.slice(0, patch.start) + patch.inserted + after.slice(patch.start + patch.removed.length);
      }
    }
  }
  return { after, removedCount: valid.length, removedChars, becomesEmpty: after.trim() === '' };
}

export function cleanupFloorSelectionState(section) {
  const eligible = (section?.blocks ?? []).filter(b => !b.conflict);
  const selectedCount = eligible.filter(b => b.selected).length;
  return {
    total: eligible.length,
    selectedCount,
    checked: Boolean(eligible.length && selectedCount === eligible.length),
    indeterminate: Boolean(selectedCount > 0 && selectedCount < eligible.length),
    disabled: !eligible.length,
  };
}

export function cleanupSummaryForScan(scan, collapseBlankLines = scan?.collapseBlankLines !== false) {
  let selectedFloors = 0;
  let selectedBlocks = 0;
  let removedChars = 0;
  const byRule = new Map();
  for (const section of scan?.sections ?? []) {
    const picked = section.blocks.filter(b => b.selected && !b.conflict);
    if (!picked.length) continue;
    selectedFloors++;
    selectedBlocks += picked.length;
    const res = buildCleanupText(section.text, picked, { collapseBlankLines });
    removedChars += res.removedChars;
    for (const b of picked) {
      const name = b.ruleLabels[0] ?? '规则';
      byRule.set(name, (byRule.get(name) ?? 0) + 1);
    }
  }
  return {
    floorCount: selectedFloors,
    blockCount: selectedBlocks,
    removedChars,
    rules: [...byRule.entries()].map(([name, count]) => ({ name, count })),
  };
}
