// Inline edits belong to the current panel. Keep the previous proposal for
// partial applies, history snapshots, and leaving the panel without applying.
import { proposal, ready } from './engine.js';

function restoreProposal(group) {
  const previous = group.beforeEdit;
  for (const key of Object.keys(group)) if (!Object.hasOwn(previous, key)) delete group[key];
  Object.assign(group, previous);
}

export function stageEdit(group, text, matches = group.matches) {
  if (text === proposal(group)) {
    if (ready(group)) group.selected = true;
    return;
  }
  if (text === (group.applied ?? group.original)) {
    if (group.beforeEdit) restoreProposal(group);
    group.kept = true;
    group.manual = false;
    group.draft = null;
    group.userEdited = false;
    group.selected = false;
    group.matches.forEach(m => { m.done = true; });
    delete group.beforeEdit;
    return;
  }
  group.beforeEdit ??= structuredClone(group);
  const previous = group.beforeEdit;
  if (text === proposal(previous)) {
    restoreProposal(group);
    return;
  }
  group.matches = structuredClone(matches);
  group.kept = false;
  group.manual = text !== proposal(group);
  group.draft = text;
  group.userEdited = true;
  group.selected = ready(group);
}

export function discardEdits(groups = [], { legacy = true } = {}) {
  for (const g of groups) {
    if (g.beforeEdit) {
      restoreProposal(g);
    } else if (legacy && (g.userEdited || (g.manual && g.draft !== (g.applied ?? g.original)))) {
      // Older records could contain an unfinished edit with no original proposal.
      g.userEdited = false;
      g.manual = g.applied != null;
      g.draft = g.applied ?? null;
      g.selected = false;
      g.kept = true;
    }
  }
}

export function changedInput(edit, group) {
  return Boolean(edit && group && edit.text !== proposal(group));
}
