// Main revision dialog shell, panel lifecycle, theming, popovers, and thin event routing.
import { processed, hasUnappliedManualEdits } from './engine.js';
import { isDetectionCancelled, chatKey, hasActiveChat, messageVersionKey, swipeId, KEY, isReply, messageRole } from './controller.js';
import { isLegacyRule } from './rule-editor.js';
import { ruleCountText, characterRuleCountText, renderRulesMoreMenu, renderBodyPresetMenu, renderPresetActions } from './rules-view.js';
import { listBodyPresets } from './body-presets.js';
import { button, icon, dismissActions, createSubmodal, renderChangeLog } from './ui-primitives.js';
import { createLauncher, syncLauncherTheme, syncLauncherBadge } from './ui-launcher.js';
import { DRAFT_STORAGE_KEY, loadReviewDrafts, saveReviewDrafts, matchDraftForRound, storeEditDraft } from './ui-drafts.js';
import {
  showRecovery, renderReviewPanel, renderModeButton, reviewSelectionState, renderReviewFooter, renderReviewRow,
  refreshReviewRows, updateReviewSelection, refreshReviewEditor, finishReviewEdit,
  handleReviewClick, handleReviewInput, handleReviewChange,
} from './ui-review-panel.js';
import {
  activeRuleScope, ruleStore, renderRulesPanel, exportRules, exportRawRules, openRuleImport, importRules,
  openRuleModal, closeRuleModal, openGroupModal, draftRule, previewRule,
  handleRuleChoiceSummaryClick, handleRulesClick, handleRulesInput, handleRulesChange, handleRulesSubmit,
} from './ui-rules-panel.js';
import {
  resetCharacterSession, characterRuleSummary, loadCharacterSnapshot, detectCharacter,
  characterSelectionState, characterFooter, syncCharacterSectionCheckboxes, renderCharacterPanel,
  refreshCharacterRows, updateCharacterSelection, openSourceModal, closeSourceModal, saveSourceModal,
  returnToCharacterSetup, refreshCharacterEditor, finishCharacterEdit, applyCharacterChanges,
  handleCharacterClick, handleCharacterInput, handleCharacterChange,
} from './ui-character-panel.js';
import {
  renderSlider, renderSettingsPanel, renderScopeModal, saveScope, renderHistoryPanel,
  handleSettingsHistoryClick, handleSettingsHistoryInput, handleSettingsHistoryChange,
} from './ui-settings-history.js';
import {
  createEmptyBatchSession, resetBatchSession, hasUnappliedBatchEdits, loadBatchSnapshot,
  renderBatchPanel, finalizeBatchCommit, handleBatchClick, handleBatchInput, handleBatchChange, handleBatchKeydown,
} from './ui-batch-panel.js';
import {
  createEmptyCleanupSession, resetCleanupSession, loadCleanupSnapshot,
  renderCleanupPanel, renderCleanupNoticeBanner, handleCleanupClick, handleCleanupInput, handleCleanupChange, handleCleanupKeydown,
} from './ui-cleanup-panel.js';

export { renderChangeLog };

export class RevisionUI {
  constructor(controller, { floorSwitcher = false, batchReview = false, cleanup = false, includeUserMessages = false, bodyPresets = false } = {}) {
    this.c = controller;
    this.capabilities = {
      floorSwitcher: Boolean(floorSwitcher),
      batchReview: Boolean(batchReview),
      cleanup: Boolean(cleanup),
      includeUserMessages: Boolean(includeUserMessages),
      bodyPresets: Boolean(bodyPresets),
    };
    this.reviewMode = 'single';
    this.openMenu = null;
    this.scrollPositions = new Map();
    this.activeScrollKey = 'review:single';
    this.batchSession = createEmptyBatchSession();
    this.cleanupSession = createEmptyCleanupSession();
    this.cleanupNotice = null;
    this.batchSelectionMap = null;
    this.screen = 'review';
    this.edit = null;
    this.draftStorageKey = DRAFT_STORAGE_KEY;
    this.drafts = new Map();
    this.loadDrafts();
    this.ruleId = null;
    this.ruleFilters = { search: '' };
    this.ruleDeleteMode = false;
    this.ruleDeleteIds = new Set();
    this.collapsedRuleGroups = new Set();
    this.groupId = null;
    this.ruleDrafts = new Map();
    this.ruleOriginal = null;
    this.expandedRoundId = null;
    this.scopeDraft = null;
    this.scopeMode = null;
    this.ruleImport = null;
    this.returnFocus = null;
    this.panelTarget = null;
    this.panelRoundId = null;
    this.panelEpoch = 0;
    this.detecting = false;
    this.characterSnapshot = null;
    this.characterSelection = null;
    this.characterLoading = false;
    this.characterError = '';
    this.characterScan = null;
    this.characterDetecting = false;
    this.characterDetection = null;
    this.characterEdit = null;
    this.characterSelectionMap = null;
    this.collapsedCharacterSections = new Set();
    this.characterEpoch = 0;
    this.characterBusy = false;
    this.collapsedCharacterRuleGroups = new Set(['__body__']);
    this.expandedBodyMirrorGroups = new Set();
    this.characterRuleFilters = { search: '' };
    this.ruleScope = 'body';
    this.sourceDraft = null;
    this.onMainClosed = () => {};
    this.onPluginAvailabilityChange = () => {};

    if (this.c && typeof this.c === 'object') {
      this.c.getProtectedDraftFloors = () => this.protectedDraftFloors();
    }

    this.dialog = document.createElement('dialog');
    this.dialog.id = 'tr-root';
    this.dialog.setAttribute('aria-label', '词句修订');
    this.dialog.innerHTML = '<div class="tr-shell"><header class="tr-head"></header><main class="tr-main"></main><div class="tr-status" role="status" aria-live="polite"></div><footer class="tr-foot"></footer><div class="tr-popover-layer"></div></div>';
    document.body.append(this.dialog);

    const onEvent = {
      click: e => this.run(() => this.click(e)),
      input: e => this.input(e),
      change: e => this.run(() => this.change(e)),
      submit: e => this.run(() => this.submit(e)),
    };
    this.recoveryModal = createSubmodal(this.dialog, {
      id: 'tr-recovery-modal', title: '处理保存', closeLabel: '稍后处理', closeAction: 'defer-save', onEvent,
      onClose: () => { this.recoveryTicket = null; this.savePreview = null; },
    });
    this.ruleModal = createSubmodal(this.dialog, {
      id: 'tr-rule-modal', title: '规则', closeLabel: '关闭规则编辑', closeAction: 'cancel-rule', onEvent,
      onClose: () => { if (this.ruleId !== null) { this.ruleDrafts.delete(this.ruleId); this.ruleId = null; } this.ruleOriginal = null; },
      onCancel: e => { e.preventDefault(); this.run(() => this.closeRuleModal()); },
    });
    this.ruleModal.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.isComposing && e.target?.id === 'tr-rule-name') {
        e.preventDefault();
        this.ruleModal.querySelector('#tr-find')?.focus({ preventScroll: true });
        return;
      }
      if (e.key !== 'Escape') return;
      const openChoice = this.ruleModal.querySelector('.tr-rule-choice[open]');
      if (!openChoice) return;
      e.preventDefault(); e.stopPropagation();
      openChoice.open = false;
      openChoice.querySelector('summary')?.focus({ preventScroll: true });
    });
    this.groupModal = createSubmodal(this.dialog, {
      id: 'tr-group-modal', title: '分组', closeLabel: '关闭分组编辑', closeAction: 'cancel-group', onEvent,
      onClose: () => { this.groupId = null; },
      onCancel: e => { e.preventDefault(); this.groupModal.close(); },
    });
    this.groupModal.addEventListener('keydown', e => {
      if (e.key !== 'Enter' || e.isComposing || e.target?.tagName !== 'INPUT') return;
      e.preventDefault();
      this.run(() => this.submit({ target: { id: 'tr-group-form' } }));
    });
    this.importModal = createSubmodal(this.dialog, {
      id: 'tr-import-modal', title: '导入规则集', closeLabel: '关闭导入规则集', closeAction: 'cancel-import', onEvent,
      onClose: () => { this.ruleImport = null; this.ruleImportMeta = null; },
    });
    this.importModal.addEventListener('keydown', e => {
      if (e.key !== 'Enter' || e.isComposing || e.target?.id !== 'tr-import-name') return;
      e.preventDefault();
      const submit = this.importModal.querySelector('[data-action="import-replace"]');
      if (submit && !submit.disabled) this.run(() => importRules(this, 'replace'));
    });
    this.scopeModal = createSubmodal(this.dialog, {
      id: 'tr-scope-modal', title: '检测范围', closeLabel: '关闭检测范围设置', closeAction: 'cancel-scope', onEvent,
      onClose: () => { this.scopeDraft = null; this.scopeMode = null; },
      onCancel: e => { e.preventDefault(); this.scopeModal.close(); },
    });
    this.sourceModal = createSubmodal(this.dialog, {
      id: 'tr-source-modal', title: '查看原文', closeLabel: '关闭原文编辑', closeAction: 'cancel-source', onEvent,
      onClose: () => { this.sourceDraft = null; },
      onCancel: e => { e.preventDefault(); this.run(() => this.closeSourceModal()); },
    });
    this.presetModalMode = null;
    this.presetModal = createSubmodal(this.dialog, {
      id: 'tr-preset-modal', title: '规则预设', closeLabel: '关闭规则预设', closeAction: 'cancel-preset', onEvent,
      onClose: () => { this.presetModalMode = null; },
      onCancel: e => { e.preventDefault(); this.presetModal.close(); },
    });
    this.presetModal.addEventListener('keydown', e => {
      if (e.key !== 'Enter' || e.isComposing || e.target?.tagName !== 'INPUT') return;
      e.preventDefault();
      this.run(() => this.submit({ target: { id: 'tr-preset-form' } }));
    });

    this.launcher = createLauncher({ onOpen: () => this.run(() => this.open()) });

    this.dialog.addEventListener('pointerdown', e => this.pointerDown(e));
    this.dialog.addEventListener('click', e => this.run(() => this.click(e)));
    this.dialog.addEventListener('input', e => this.input(e));
    this.dialog.addEventListener('compositionend', e => {
      if (e.target?.dataset?.ruleFilter) this.input(e);
    });
    this.dialog.addEventListener('change', e => this.run(() => this.change(e)));
    this.dialog.addEventListener('submit', e => { e.preventDefault(); this.run(() => this.submit(e)); });
    this.dialog.addEventListener('keydown', e => {
      if (this.openMenu) {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          this.closePopoverMenu(true);
          return;
        }
        if (this.openMenu.kind === 'floor' && this.handleFloorWheelKeydown(e)) return;
      }
      if (this.screen === 'review' && this.reviewMode === 'batch' && this.capabilities?.batchReview) {
        this.run(() => { handleBatchKeydown(this, e); });
      } else if (this.screen === 'review' && this.reviewMode === 'cleanup' && this.capabilities?.cleanup) {
        this.run(() => { handleCleanupKeydown(this, e); });
      }
    });
    this.dialog.addEventListener('cancel', e => {
      if (this.openMenu) { e.preventDefault(); this.closePopoverMenu(true); return; }
      if (this.hasUnappliedBatchEdits() && !globalThis.confirm('当前批量审查还有未应用的手工修改，关闭面板会清空这些修改，确定关闭吗？')) {
        e.preventDefault();
      }
    });
    this.dialog.querySelector('.tr-main')?.addEventListener('scroll', () => { if (this.openMenu) this.closePopoverMenu(false); });
    this.dialog.addEventListener('close', () => {
      this.closePopoverMenu(false);
      this.scopeDraft = null;
      this.endPanelSession();
      document.documentElement.style.overflow = this.scrollLock?.html ?? '';
      document.body.style.overflow = this.scrollLock?.body ?? '';
      this.returnFocus?.focus?.();
      this.onMainClosed();
    });

    this.c.onChange = event => {
      if (event?.type === 'draft-storage-failed') { this.say('浏览器暂存失败，请在切换聊天前确认修改已保存。', true); return; }
      if (event?.type === 'waiting-generation') { this.say('正在生成新回复，生成完成后会继续保存。'); return; }
      if (event?.type === 'busy') { this.updateBusyControls(); return; }
      if (event?.type === 'pending-storage-failed') {
        this.say('浏览器无法保存待确认状态，刷新页面后可能无法恢复本次保护，请先完成重新确认。', true);
        return;
      }
      if (event?.type === 'record-save-failed') {
        this.say('检测记录尚未可靠保存，可重试。', true);
        if (this.dialog.open && this.screen === 'review' && !this.dialog.querySelector('[data-action="retry-record-save"]')) {
          this.dialog.querySelector('.tr-main')?.insertAdjacentHTML('afterbegin', `<div class="tr-save-pending">检测记录尚未可靠保存。${button('重试保存记录', 'data-action="retry-record-save"')}</div>`);
        }
        return;
      }
      this.badge();
      if (event?.type === 'detection' && this.panelRound()?.id !== event.round.id) return;
      if (this.edit && this.edit.roundId !== this.panelRound()?.id) this.edit = null;
      if (this.batchSession) this.batchSession.snapshotDirty = true;
      if (this.cleanupSession) this.cleanupSession.snapshotDirty = true;
      if (this.dialog.open && !['extract', 'exclude'].includes(this.screen) && !(['rules', 'character-rules'].includes(this.screen) && this.ruleId !== null) && !(this.screen === 'character' && this.characterEdit) && !(this.screen === 'review' && this.reviewMode === 'batch' && this.batchSession?.phase === 'detecting')) this.render();
    };

    this.viewport = () => {
      if (this.openMenu) this.closePopoverMenu(false);
      const height = window.visualViewport?.height ?? window.innerHeight;
      const top = window.visualViewport?.offsetTop ?? 0;
      this.dialog.style.setProperty('--tr-height', `${height}px`);
      this.dialog.style.setProperty('--tr-top', `${top}px`);
      this.dialog.style.setProperty('--tr-modal-top', `${top + height / 2}px`);
      this.dialog.style.setProperty('--tr-modal-height', `${Math.max(1, height - 32)}px`);
    };
    window.visualViewport?.addEventListener('resize', this.viewport);
    window.visualViewport?.addEventListener('scroll', this.viewport);
    window.addEventListener?.('resize', this.viewport);
    this.viewport();
    this.theme();
    this.badge();
  }

  async run(action) { try { await action(); } catch (error) { if (!isDetectionCancelled(error)) this.say(error.message, true); } }
  say(text, error = false) {
    const el = this.dialog.querySelector('.tr-status');
    const warning = this.c.historyWarning;
    if (warning && !error && text && warning.key === chatKey(this.c.context())) {
      text = warning.message;
      this.c.historyWarning = null;
    }
    const modals = [this.recoveryModal, this.ruleModal, this.groupModal, this.presetModal, this.scopeModal, this.importModal, this.sourceModal];
    el.textContent = error && modals.some(modal => modal?.open) ? '' : text;
    el.classList.toggle('tr-error', error);
    for (const modal of modals) {
      if (!modal) continue;
      const existing = modal.querySelector?.('.tr-modal-error');
      if (error && text && modal.open) {
        const body = modal.querySelector?.('.tr-modal-body');
        if (body && typeof document !== 'undefined' && typeof document.createElement === 'function') {
          let box = existing;
          if (!box) {
            box = document.createElement('div');
            box.className = 'tr-modal-error';
            box.setAttribute?.('role', 'alert');
            body.prepend?.(box);
          }
          box.textContent = text;
          body.scrollTop = 0;
        }
      } else {
        existing?.remove?.();
      }
    }
    if (error && !this.dialog.open) globalThis.toastr?.warning(text, '词句修订');
  }
  badge() {
    const round = this.c.current();
    const count = round && !round.reviewed && this.c.editable(round) ? round.count - processed(round) : 0;
    syncLauncherBadge(this.launcher, this.c.settings(), count);
  }
  launcherTheme() { syncLauncherTheme(this.launcher, this.dialog, this.c.settings()); }
  isMainOpen() { return Boolean(this.dialog.open); }

  loadDrafts() { this.drafts = loadReviewDrafts(this.draftStorageKey); }
  saveDrafts() { saveReviewDrafts(this.drafts, this.draftStorageKey, msg => this.say(msg, true)); }
  draftFor(round, groupId) { return matchDraftForRound(this.drafts, round, groupId); }
  storeEdit() { storeEditDraft(this.drafts, this.panelRound(), this.edit, this.draftStorageKey, msg => this.say(msg, true)); }

  protectedDraftFloors() {
    const floors = new Set();
    const ctx = this.c?.context?.();
    if (!ctx || !this.drafts?.size) return floors;
    const key = chatKey(ctx);
    const history = this.c.history?.() ?? [];
    for (const d of this.drafts.values()) {
      if (d.chatKey !== key || !d.messageUid) continue;
      const round = history.find(item => item.id === d.roundId);
      if (round && !round.logOnly && this.draftFor(round, d.groupId)) floors.add(d.messageUid);
    }
    return floors;
  }

  findPendingEditsForMessage(message) {
    const result = { hasDraft: false, hasManual: false, round: null };
    if (!message) return result;
    const ctx = this.c?.context?.();
    if (!ctx) return result;
    const key = chatKey(ctx);
    const uid = message.extra?.[KEY]?.id ?? null;
    const sid = swipeId(message);
    const vKey = messageVersionKey(message, sid);
    const history = this.c.history?.() ?? [];
    const round = uid ? history.findLast(item => !item.logOnly && item.messageUid === uid && item.versionKey === vKey) : null;
    if (round) {
      result.round = round;
      if (this.drafts?.size && round.groups?.some(g => this.draftFor(round, g.id))) result.hasDraft = true;
      if (hasUnappliedManualEdits(round.groups)) result.hasManual = true;
    }
    if (this.edit && round && this.edit.roundId === round.id) result.hasDraft = true;
    if (uid && this.drafts?.size && !result.hasDraft && round && !round.logOnly) {
      for (const d of this.drafts.values()) {
        if (d.chatKey === key && d.messageUid === uid && d.roundId === round.id && this.draftFor(round, d.groupId)) {
          result.hasDraft = true;
          break;
        }
      }
    }
    return result;
  }

  hasProtectedFloorEdits(message) {
    return this.getPendingEditsForTarget(message).hasAny;
  }

  getPendingEditsForTarget(message) {
    const st = this.findPendingEditsForMessage(message);
    let hasBatchDraft = false;
    let hasBatchManual = false;
    const bs = this.batchSession;
    if (bs?.scan && message) {
      const uid = message.extra?.[KEY]?.id ?? null;
      for (const section of bs.scan.sections ?? []) {
        const matches = (uid && section.target?.messageUid === uid) || section.message === message;
        if (!matches) continue;
        if (bs.edit?.sectionId === section.id) hasBatchDraft = true;
        if (hasUnappliedManualEdits(section.groups)) hasBatchManual = true;
      }
    }
    return {
      ...st,
      hasBatchDraft,
      hasBatchManual,
      hasAny: Boolean(st.hasDraft || st.hasManual || hasBatchDraft || hasBatchManual),
    };
  }

  hasUnappliedBatchEdits() {
    return hasUnappliedBatchEdits(this);
  }

  handlePluginDisabled() {
    this.closePopoverMenu(false);
    resetBatchSession(this);
    resetCleanupSession(this);
    this.reviewMode = 'single';
  }

  renderCleanupNotice() {
    return this.capabilities?.cleanup ? renderCleanupNoticeBanner(this) : '';
  }

  onBatchPendingConfirmed(result) {
    if (result?.status === 'saved' && result?.kind === 'batch') {
      finalizeBatchCommit(this, result);
    } else if (result?.status === 'saved' && result?.kind === 'cleanup') {
      if (this.cleanupSession) {
        this.cleanupSession.scan = null;
        this.cleanupSession.phase = 'setup';
        this.cleanupSession.snapshotDirty = true;
      }
      if (!result.plan?.undo && result.plan?.cleanupSummary) {
        this.cleanupNotice = { floorCount: result.plan.cleanupSummary.floorCount, blockCount: result.plan.cleanupSummary.blockCount };
      } else {
        this.cleanupNotice = null;
      }
    }
  }

  onPendingResolved() {
    if (this.batchSession) {
      this.batchSession.scan = null;
      this.batchSession.undoBatch = null;
      this.batchSession.edit = null;
      this.batchSession.phase = 'setup';
    }
    if (this.cleanupSession) {
      this.cleanupSession.scan = null;
      this.cleanupSession.phase = 'setup';
      this.cleanupSession.snapshotDirty = true;
    }
    this.cleanupNotice = null;
    this.panelRoundId = null;
  }

  panelRound() { return this.c.history().find(round => round.id === this.panelRoundId) ?? null; }
  targetFloor() {
    try { return this.panelTarget ? this.c.resolveTarget(this.panelTarget, { allowEmpty: true }) : null; }
    catch { return null; }
  }
  targetForRound(round) {
    const allowEmpty = round?.expected === '' && Boolean(round?.undo);
    const messageId = this.c.locateRound(round, { allowEmpty });
    if (messageId < 0) throw new Error('检测结果对应的楼层已不存在。');
    const includeUser = round?.role === 'user' || Boolean(this.c.includeUserFor?.('single'));
    return this.c.captureTarget(messageId, { allowUndoable: allowEmpty, includeUser });
  }
  endPanelSession() {
    if (this.recoveryModal?.open) this.recoveryModal.close();
    this.panelEpoch++;
    this.panelDetection?.abort();
    this.panelTarget = null;
    this.panelRoundId = null;
    this.detecting = false;
    this.edit = null;
    this.reviewSelection = null;
    this.reviewMode = 'single';
    this.closePopoverMenu(false);
    resetBatchSession(this);
    resetCleanupSession(this);
    this.resetCharacterSession();
  }
  resetChat() {
    this.endPanelSession();
    this.c.resetBaseline?.();
    this.say('');
    this.expandedRoundId = null;
    this.c.selectedId = null;
    this.screen = 'review';
    this.scrollPositions?.clear();
    this.activeScrollKey = 'review:single';
    this.c.onChange();
  }

  currentScrollKey() {
    if (this.screen === 'review') {
      if (this.reviewMode === 'batch' && this.capabilities?.batchReview) {
        return this.batchSession?.phase === 'review' ? 'review:batch-review' : 'review:batch-setup';
      }
      if (this.reviewMode === 'cleanup' && this.capabilities?.cleanup) {
        return this.cleanupSession?.phase === 'preview' ? 'review:cleanup-preview' : 'review:cleanup-setup';
      }
      return 'review:single';
    }
    return this.screen;
  }

  closePopoverMenu(returnFocus = false) {
    const prev = this.openMenu;
    if (prev?.settleTimer) clearTimeout(prev.settleTimer);
    this.openMenu = null;
    const layer = this.dialog?.querySelector?.('.tr-popover-layer');
    if (layer) layer.innerHTML = '';
    this.dialog?.querySelectorAll?.('.tr-floor-trigger, .tr-mode-trigger, .tr-rules-more-trigger, .tr-preset-trigger, .tr-preset-manage').forEach(btn => {
      btn.setAttribute('aria-expanded', 'false');
    });
    if (returnFocus && prev?.selector) {
      this.dialog?.querySelector?.(prev.selector)?.focus?.({ preventScroll: true });
    }
  }

  syncFloorWheelState(wheel, activeIdx) {
    if (!wheel) return;
    const rows = wheel.querySelectorAll('.tr-wheel-item');
    const style = wheel.parentElement?.style;
    style?.setProperty('--tr-gap-top', Math.max(0, 30 - activeIdx * 30) + 'px');
    style?.setProperty('--tr-gap-bottom', Math.max(0, 60 - (rows.length - 1 - activeIdx) * 30) + 'px');
    rows.forEach(item => {
      const idx = Number(item.dataset.wheelIndex);
      const dist = Math.abs(idx - activeIdx);
      item.dataset.wheelDist = String(Math.min(3, dist));
      item.setAttribute('aria-selected', String(idx === activeIdx));
    });
  }

  handleFloorWheelKeydown(e) {
    const menu = this.openMenu;
    if (!menu || menu.kind !== 'floor' || !menu.floors?.length) return false;
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      const nextIdx = Math.max(0, Math.min(menu.floors.length - 1, (menu.activeIdx ?? 0) + step));
      menu.activeIdx = nextIdx;
      menu.pendingFloorId = menu.floors[nextIdx];
      const wheel = this.dialog.querySelector('.tr-floor-wheel');
      if (wheel) {
        wheel.scrollTop = nextIdx * menu.rowHeight;
        this.syncFloorWheelState(wheel, nextIdx);
      }
      return true;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      const nextFloor = menu.pendingFloorId;
      const activeFloor = menu.activeFloor;
      this.closePopoverMenu(false);
      if (nextFloor !== activeFloor && nextFloor >= 0) {
        this.run(() => this.switchReviewFloor(nextFloor));
      }
      return true;
    }
    return false;
  }

  openPopoverMenu(kind, trigger) {
    if (!trigger) return;
    const wasSame = this.openMenu?.kind === kind;
    this.closePopoverMenu(false);
    // Close any open inline quick menu for mutual exclusion.
    this.dialog.querySelectorAll('.tr-quick-menu:not([hidden])').forEach(menu => {
      menu.hidden = true;
      menu.closest('.tr-row')?.querySelector('[data-quick-toggle]')?.setAttribute('aria-expanded', 'false');
    });
    if (wasSame) return;

    const layer = this.dialog.querySelector('.tr-popover-layer');
    const shell = this.dialog.querySelector('.tr-shell');
    if (!layer || !shell) return;

    const shield = '<div class="tr-popover-shield" data-popover-shield></div>';
    if (kind === 'floor') {
      const chat = this.c.context()?.chat ?? [];
      const includeUser = Boolean(this.c.includeUserFor?.('single'));
      const activeFloor = this.panelRound() ? this.c.locateRound(this.panelRound(), { allowEmpty: true }) : (this.targetFloor() ?? -1);
      const floors = [];
      for (let i = 0; i < chat.length; i++) {
        const msg = chat[i];
        const ok = this.c.isInspectableMessage
          ? this.c.isInspectableMessage(msg, { mode: 'single', includeUser })
          : (this.c.isInspectableReply ? this.c.isInspectableReply(msg) : isReply(msg));
        if (ok) floors.push({ id: i, role: messageRole(msg) });
      }
      if (!floors.length) return;
      let activeIdx = floors.findIndex(f => f.id === activeFloor);
      if (activeIdx < 0) activeIdx = floors.length - 1;
      const rowHeight = 30;
      const shellRect = shell.getBoundingClientRect();
      const trigRect = trigger.getBoundingClientRect();
      const shellH = shellRect.height || 500;
      const shellW = shellRect.width || 360;
      const compact = shellH < 164;
      const topPad = compact ? 30 : 45;
      const botPad = compact ? 60 : 75;
      const visibleHeight = topPad + rowHeight + botPad;
      const centerOffset = topPad + rowHeight / 2;
      const trigCenterY = (trigRect.top + trigRect.bottom) / 2 - shellRect.top;
      const trigCenterX = (trigRect.left + trigRect.right) / 2 - shellRect.left;
      const top = Math.max(4, Math.min(Math.round(trigCenterY - centerOffset), Math.max(4, Math.floor(shellH - visibleHeight - 4))));
      const left = Math.max(4, Math.min(Math.round(trigCenterX - 34), Math.max(4, Math.floor(shellW - 72))));
      const items = floors.map((f, idx) => `<button type="button" role="option" class="tr-wheel-item" data-action="wheel-floor" data-wheel-floor="${f.id}" data-wheel-index="${idx}" data-wheel-dist="${Math.min(3, Math.abs(idx - activeIdx))}"${f.role === 'user' ? ' data-role="user"' : ''} aria-selected="${idx === activeIdx}">${f.id}#</button>`).join('');
      layer.innerHTML = `${shield}<div class="tr-floor-wheel-wrap" style="top:${top}px;left:${left}px;--tr-wheel-h:${visibleHeight}px;--tr-wheel-top-pad:${topPad}px;--tr-wheel-bot-pad:${botPad}px;--tr-wheel-center:${topPad}px"><div class="tr-floor-wheel" role="listbox" aria-label="选择楼层" tabindex="0"><div class="tr-wheel-spacer-top" aria-hidden="true"></div>${items}<div class="tr-wheel-spacer-bottom" aria-hidden="true"></div></div></div>`;
      const wheel = layer.querySelector('.tr-floor-wheel');
      const floorIds = floors.map(f => f.id);
      const menuState = {
        kind: 'floor',
        selector: '.tr-floor-trigger',
        floors: floorIds,
        rowHeight,
        activeFloor: floorIds[activeIdx],
        activeIdx,
        pendingFloorId: floorIds[activeIdx],
        isScrolling: false,
        settleTimer: null,
      };
      this.openMenu = menuState;
      trigger.setAttribute('aria-expanded', 'true');
      if (wheel) {
        wheel.scrollTop = activeIdx * rowHeight;
        this.syncFloorWheelState(wheel, activeIdx);
        wheel.addEventListener('scroll', () => {
          if (this.openMenu !== menuState) return;
          const idx = Math.max(0, Math.min(floorIds.length - 1, Math.round(wheel.scrollTop / rowHeight)));
          menuState.activeIdx = idx;
          menuState.pendingFloorId = floorIds[idx];
          this.syncFloorWheelState(wheel, idx);
          menuState.isScrolling = true;
          if (menuState.settleTimer) clearTimeout(menuState.settleTimer);
          menuState.settleTimer = setTimeout(() => {
            if (this.openMenu === menuState) menuState.isScrolling = false;
          }, 120);
        });
        wheel.addEventListener('scrollend', () => {
          if (this.openMenu !== menuState) return;
          if (menuState.settleTimer) clearTimeout(menuState.settleTimer);
          menuState.isScrolling = false;
        });
      }
      return;
    }

    let html = '';
    let selector = '';
    if (kind === 'mode') {
      selector = '.tr-mode-trigger';
      const modes = [['single', '当前楼层'], ['batch', '批量审查'], ['cleanup', '清理标签']];
      const items = modes.filter(([mode]) => mode !== this.reviewMode &&
        (mode === 'single' || (mode === 'batch' ? this.capabilities.batchReview : this.capabilities.cleanup)))
        .map(([mode, name]) => button(name, `role="menuitem" class="tr-popover-item" data-action="switch-mode" data-mode="${mode}"`));
      if (this.capabilities.cleanup && this.c.undoCleanup?.chatKey === chatKey(this.c.context())) {
        items.push('<div class="tr-menu-divider" role="separator"></div>', button('撤销上次清理', 'role="menuitem" class="tr-popover-item" data-action="cleanup-undo"'));
      }
      html = `<div class="tr-inline-menu tr-mode-menu" role="menu" aria-label="切换审阅模式">${items.join('')}</div>`;
    } else if (kind === 'rules-more') {
      selector = '.tr-rules-more-trigger';
      const store = ruleStore(this);
      html = renderRulesMoreMenu({ presetMode: store.scope === 'body' && this.capabilities.bodyPresets, hasRules: store.rules.length > 0, hasUnsupported: store.rules.some(isLegacyRule) });
    } else if (kind === 'preset-actions') {
      selector = '.tr-preset-manage';
      html = renderPresetActions({ canDelete: listBodyPresets(this.c.settings()).length > 1, hasUnsupported: ruleStore(this).rules.some(isLegacyRule) });
    } else if (kind === 'body-preset') {
      selector = '.tr-preset-trigger';
      html = renderBodyPresetMenu(listBodyPresets(this.c.settings()));
    }
    if (!html) return;

    layer.innerHTML = `${shield}<div class="tr-menu-float">${html}</div>`;
    const float = layer.querySelector('.tr-menu-float');
    const menu = layer.querySelector('.tr-inline-menu');
    const bounds = shell.getBoundingClientRect();
    const anchor = trigger.getBoundingClientRect();
    const below = Math.floor(bounds.bottom - anchor.bottom - 12);
    const above = Math.floor(anchor.top - bounds.top - 12);
    const height = menu.offsetHeight || menu.getBoundingClientRect().height;
    const up = height > below && above > below;
    const bordered = kind === 'preset-actions' || kind === 'rules-more';
    const available = Math.max(44, (up ? above : below) - (bordered ? 14 : 0));
    const width = float.offsetWidth || menu.offsetWidth;
    let left = (anchor.left + anchor.right - width) / 2 - bounds.left;
    if (kind === 'body-preset') left = anchor.left - bounds.left - 4;
    if (kind === 'rules-more') left = anchor.right - bounds.left - width;
    left = Math.max(6, Math.min(left, bounds.width - width - 6));
    const offset = bordered ? 4 : kind === 'body-preset' ? 2 : -3;
    float.style.left = Math.round(left) + 'px';
    float.style[up ? 'bottom' : 'top'] = Math.round(up ? bounds.bottom - anchor.top : anchor.bottom - bounds.top) + offset + 'px';
    float.style.setProperty('--tr-origin', (anchor.left + anchor.right) / 2 - bounds.left - left + 'px');
    float.dataset.side = up ? 'up' : 'down';
    menu.style.maxHeight = available + 'px';
    trigger.setAttribute('aria-expanded', 'true');
    this.openMenu = { kind, selector };
  }

  async switchReviewFloor(messageId) {
    this.c.assertIdle();
    const currentRound = this.panelRound();
    if (this.edit || (currentRound && currentRound.groups?.some(g => this.draftFor(currentRound, g.id)))) {
      throw new Error('这句还有未完成的编辑，请先完成或取消编辑，再切换楼层。');
    }
    const msg = this.c.context()?.chat?.[messageId];
    const includeUser = Boolean(this.c.includeUserFor?.('single'));
    const targetOk = this.c.isInspectableMessage
      ? this.c.isInspectableMessage(msg, { mode: 'single', includeUser })
      : (this.c.isInspectableReply ? this.c.isInspectableReply(msg) : isReply(msg));
    if (!targetOk) throw new Error('所选楼层已不存在或不可检测。');
    const target = this.c.captureTarget(messageId, { allowUndoable: true, includeUser });
    this.panelTarget = target;
    this.edit = null;
    this.say('');
    const reusable = this.c.freshRound(target);
    if (reusable) {
      this.panelRoundId = reusable.id;
      this.c.selectedId = reusable.id;
      this.detecting = false;
      this.render();
      return;
    }
    this.panelRoundId = null;
    await this.detectPanelTarget({ skipManualConfirm: false });
  }

  async detectPanelTarget({ skipManualConfirm = false } = {}) {
    this.c.assertIdle();
    const curRound = this.panelRound();
    if (this.edit || curRound?.groups?.some(g => this.draftFor(curRound, g.id))) {
      throw new Error('这句还有未完成的编辑，请先完成或取消编辑，再重新检测。');
    }
    const msg = this.panelTarget?.message;
    if (msg) {
      const pending = this.findPendingEditsForMessage(msg);
      if (pending.hasDraft) throw new Error('这句还有未完成的编辑，请先完成或取消编辑，再重新检测。');
      if (!skipManualConfirm && pending.hasManual && !globalThis.confirm('该楼层还有未应用的手工修改，重新检测会覆盖这些修改，确定继续吗？')) {
        return null;
      }
    }
    this.panelDetection?.abort();
    const detection = new AbortController();
    this.panelDetection = detection;
    const epoch = this.panelEpoch, target = this.panelTarget;
    const messageId = this.c.resolveTarget(target);
    this.detecting = true;
    this.panelRoundId = null;
    this.edit = null;
    this.say('');
    this.render();
    try {
      const round = await this.c.detect(messageId, { signal: detection.signal, onReady: readyRound => {
        if (epoch !== this.panelEpoch || !this.dialog.open || !this.c.sameTarget(target, this.panelTarget)) return;
        this.panelTarget = this.targetForRound(readyRound);
        this.panelRoundId = readyRound.id;
        this.detecting = false;
      } });
      if (epoch !== this.panelEpoch || !this.dialog.open || !this.c.sameTarget(target, this.panelTarget)) return null;
      return round;
    } catch (error) {
      if (isDetectionCancelled(error) || epoch !== this.panelEpoch || !this.dialog.open) return null;
      throw error;
    } finally {
      if (epoch === this.panelEpoch && this.panelDetection === detection && this.detecting) { this.detecting = false; if (this.dialog.open) this.render(); }
    }
  }
  async open(messageId, { force = messageId !== undefined, round = null } = {}) {
    // Check target pending edits BEFORE clearing panelRoundId when force-re-detecting.
    if (force && messageId !== undefined && this.c.settings().enabled !== false) {
      const targetMsg = this.c.context()?.chat?.[messageId];
      const pending = this.findPendingEditsForMessage(targetMsg);
      if (pending.hasDraft) {
        if (!this.dialog.open) {
          this.panelEpoch++;
          this.returnFocus = document.activeElement;
          this.scrollLock = { html: document.documentElement.style.overflow, body: document.body.style.overflow };
          document.documentElement.style.overflow = 'hidden'; document.body.style.overflow = 'hidden';
          this.dialog.showModal();
        }
        this.screen = 'review';
        this.reviewMode = 'single';
        if (pending.round) { this.panelTarget = this.targetForRound(pending.round); this.panelRoundId = pending.round.id; }
        this.render();
        this.say('该楼层还有未完成的编辑，请先完成或取消编辑，再重新检测。', true);
        return;
      }
      if (pending.hasManual && !globalThis.confirm('该楼层还有未应用的手工修改，重新检测会覆盖这些修改，确定继续吗？')) {
        return;
      }
    }

    const opening = !this.dialog.open;
    if (opening) {
      this.panelEpoch++;
      this.panelTarget = null;
      this.panelRoundId = null;
      this.returnFocus = document.activeElement;
      this.scrollLock = { html: document.documentElement.style.overflow, body: document.body.style.overflow };
      document.documentElement.style.overflow = 'hidden'; document.body.style.overflow = 'hidden';
      this.dialog.showModal();
    }
    this.viewport();
    this.screen = this.c.settings().enabled === false ? 'settings' : 'review';
    this.reviewMode = 'single';
    this.edit = null;
    this.say('');
    if (this.c.settings().enabled !== false) {
      if (round) {
        this.panelTarget = this.targetForRound(round);
        this.panelRoundId = round.id;
        this.c.selectedId = round.id;
      } else if (messageId !== undefined) {
        const msg = this.c.context()?.chat?.[messageId];
        const allowUndoable = Boolean(this.c.hasUndoableRound?.(msg, { includeUser: true }));
        const includeUser = Boolean(this.c.includeUserFor?.('single'));
        this.panelTarget = this.c.captureTarget(messageId, { allowUndoable, includeUser });
        const reusable = !force ? this.c.freshRound(this.panelTarget) : null;
        this.panelRoundId = reusable ? reusable.id : null;
        if (reusable) this.c.selectedId = reusable.id;
      } else if (opening || !this.panelTarget) {
        if (hasActiveChat(this.c.context())) {
          const includeUser = Boolean(this.c.includeUserFor?.('single'));
          const latest = this.c.latestEligibleMessage ? this.c.latestEligibleMessage('single', { allowUndoable: true }) : this.c.latestReply({ allowUndoable: true });
          if (latest >= 0) {
            this.panelTarget = this.c.captureTarget(latest, { allowUndoable: true, includeUser });
            const reusable = this.c.freshRound(this.panelTarget);
            if (reusable) { this.panelRoundId = reusable.id; this.c.selectedId = reusable.id; }
          }
        } else {
          this.panelTarget = null;
          this.panelRoundId = null;
        }
      }
    }
    this.render();
    if (!force && this.panelRound()) {
      const draft = this.panelRound().groups.map(g => this.draftFor(this.panelRound(), g.id)).find(Boolean);
      if (draft) { this.edit = draft; this.render(); }
    }
    if (!this.c.pendingSave && this.c.settings().enabled !== false && this.panelTarget && (force || !this.panelRound())) {
      const msg = this.panelTarget.message;
      const includeUser = Boolean(this.c.includeUserFor?.('single'));
      if (!isReply(msg) && !(includeUser && msg?.is_user && !msg?.is_system && typeof msg?.mes === 'string' && msg.mes.trim()) && this.c.hasUndoableRound?.(msg, { includeUser: true })) return;
      await this.detectPanelTarget({ skipManualConfirm: force });
    }
  }
  async openDetected(round) {
    if (this.c.settings().enabled === false) return false;
    const target = this.targetForRound(round);
    // A result finishing in the background must not replace another active floor, batch/cleanup session, or settings draft.
    if (this.dialog.open && (this.screen !== 'review' || this.reviewMode !== 'single' || !this.c.sameTarget(target, this.panelTarget))) return false;
    await this.open(undefined, { force: false, round });
    return true;
  }

  theme() {
    const s = this.c.settings();
    this.dialog.dataset.theme = s.theme;
    this.dialog.dataset.palette = s.palette;
    const transparency = Math.max(0, Math.min(100, Number(s.transparency ?? 5) || 0));
    this.dialog.style.setProperty('--tr-alpha', String(1 - transparency / 100));
    this.launcher.dataset.theme = s.theme;
    if (s.appearance) { this.dialog.dataset.appearance = s.appearance; this.launcher.dataset.appearance = s.appearance; }
    else { delete this.dialog.dataset.appearance; delete this.launcher.dataset.appearance; }
    this.launcherTheme();
  }
  render() {
    const main = this.dialog.querySelector('.tr-main');
    const prevKey = this.activeScrollKey ?? 'review:single';
    if (this.scrollPositions && main) this.scrollPositions.set(prevKey, main.scrollTop);
    const worldScroll = this.dialog.querySelector('.tr-world-list')?.scrollTop ?? 0;
    this.closePopoverMenu?.(false);
    this.theme();
    const s = this.c.settings();
    const title = { review: '词句修订', character: '角色', 'character-rules': '角色规则', rules: '规则', settings: '设置', extract: '标签提取', exclude: '内容排除', history: '检测记录' }[this.screen];
    const parent = ['extract', 'exclude'].includes(this.screen) ? ['settings', '设置'] : this.screen === 'character-rules' ? ['character', '角色'] : ['review', '修订'];
    const showCharacter = s.characterRevisionEnabled !== false;
    const inCharacterResult = this.screen === 'character' && (this.characterDetecting || this.characterScan);
    const nav = this.screen === 'review'
      ? (showCharacter ? button('角色', 'data-screen="character"') : '') + button('规则', 'data-screen="rules"') + button('记录', 'data-screen="history"') + button('设置', 'data-screen="settings"')
      : inCharacterResult
        ? button('‹ 角色', 'data-action="char-back-setup"')
        : button(`‹ ${parent[1]}`, `data-screen="${parent[0]}"`);
    const count = this.screen === 'rules'
      ? `<span class="tr-head-count">${ruleCountText(s.rules, s.ruleGroups, s.ungroupedEnabled !== false)}</span>`
      : this.screen === 'character-rules'
        ? `<span class="tr-head-count">${characterRuleCountText(s)}</span>`
        : '';
    this.dialog.querySelector('.tr-head').innerHTML = `<div class="tr-head-title"><h2>${title}</h2>${count}</div><nav>${nav}${icon('xmark', '关闭修订面板', 'data-action="close"')}</nav>`;
    this.dialog.querySelector('.tr-foot').innerHTML = '';
    const draw = { review: 'review', character: 'characterView', 'character-rules': 'rulesView', rules: 'rulesView', settings: 'settingsView', extract: 'scopeView', exclude: 'scopeView', history: 'historyView' }[this.screen];
    this[draw]();
    const pending = this.c.pendingSave;
    if (pending && this.screen === 'review') {
      const locked = '[data-action="apply"],[data-action="undo"],[data-action="finish-review"],[data-action="scan"],[data-action="scan-latest"],[data-action="batch-apply"],[data-action="batch-undo"],[data-action="cleanup-scan"],[data-action="cleanup-apply"],[data-action="cleanup-undo"],[data-edit],[data-toggle],[data-quick-toggle],[data-all]';
      this.dialog.querySelectorAll(locked).forEach(el => { el.disabled = true; });
      if (pending.status === 'unconfirmed' && this.promptedSave !== pending && !this.c.busy && !this.edit && this.dialog.open && !this.dialog.querySelector('.tr-submodal[open]')) {
        this.promptedSave = pending;
        Promise.resolve().then(async () => {
          if (this.c.pendingSave !== pending || this.c.busy || this.screen !== 'review' || this.edit) return;
          try {
            const res = await this.c.confirmPendingSave({ clearOnUnsaved: true });
            if (res?.kind === 'batch' || res?.kind === 'cleanup') this.onBatchPendingConfirmed?.(res);
            this.render();
            this.say(res?.status === 'old' ? '上次修改未保存，已恢复原状，可重新应用。' : '已确认保存。');
          } catch {
            if (this.dialog.open) this.render();
          }
        });
      }
    }
    this.updateBusyControls();
    const nextKey = this.currentScrollKey();
    this.activeScrollKey = nextKey;
    if (main) main.scrollTop = this.scrollPositions?.get(nextKey) ?? 0;
    const worldList = this.dialog.querySelector('.tr-world-list');
    if (worldList) worldList.scrollTop = worldScroll;
    this.badge();
  }
  body(html) { this.dialog.querySelector('.tr-main').innerHTML = html; }
  updateBusyControls() {
    this.savingControls ??= new Map();
    for (const [el, disabled] of this.savingControls) { el.disabled = disabled; el.removeAttribute('data-tr-saving'); }
    this.savingControls.clear();
    if (!this.c.busy && !this.characterBusy) return;
    this.dialog.querySelectorAll('button, input, select, textarea').forEach(el => {
      if (dismissActions.has(el.dataset.action) || el.dataset.screen) return;
      this.savingControls.set(el, el.disabled);
      if (!el.disabled) el.setAttribute('data-tr-saving', '');
      el.disabled = true;
    });
  }
  legend() { return '<div class="tr-legend"><del>删除</del><ins>新增</ins><mark>待改</mark></div>'; }

  // Panel delegations (thin prototype facade for external callers & unit tests).
  review() {
    if (this.reviewMode === 'batch' && this.capabilities?.batchReview) {
      renderBatchPanel(this, renderModeButton(this));
      return;
    }
    if (this.reviewMode === 'cleanup' && this.capabilities?.cleanup) {
      renderCleanupPanel(this, renderModeButton(this));
      return;
    }
    renderReviewPanel(this);
  }
  selectionState(r) { return reviewSelectionState(this, r); }
  reviewFooter(r, editable) { renderReviewFooter(this, r, editable); }
  row(g, editable, options) { return renderReviewRow(this, g, editable, options); }
  refreshReviewRows(r, ids) { refreshReviewRows(this, r, ids); }
  updateReviewSelection(r, changed) { updateReviewSelection(this, r, changed); }
  refreshEditor() { refreshReviewEditor(this); }
  finishEdit(text) { return finishReviewEdit(this, text); }

  resetCharacterSession() { resetCharacterSession(this); }
  characterRuleSummary() { return characterRuleSummary(this); }
  loadCharacterSnapshot() { return loadCharacterSnapshot(this); }
  detectCharacter() { return detectCharacter(this); }
  characterSelectionState(scan) { return characterSelectionState(this, scan); }
  characterFooter(scan) { characterFooter(this, scan); }
  syncCharacterSectionCheckboxes(scan) { syncCharacterSectionCheckboxes(this, scan); }
  characterView() { renderCharacterPanel(this); }
  refreshCharacterRows(ids) { refreshCharacterRows(this, ids); }
  updateCharacterSelection(changed) { updateCharacterSelection(this, changed); }
  openSourceModal(targetId) { openSourceModal(this, targetId); }
  closeSourceModal(force) { closeSourceModal(this, force); }
  saveSourceModal() { return saveSourceModal(this); }
  returnToCharacterSetup() { return returnToCharacterSetup(this); }
  refreshCharacterEditor() { refreshCharacterEditor(this); }
  finishCharacterEdit(text) { finishCharacterEdit(this, text); }
  applyCharacterChanges(undo) { return applyCharacterChanges(this, undo); }

  activeRuleScope() { return activeRuleScope(this); }
  ruleStore(scope) { return ruleStore(this, scope); }
  rulesView() { renderRulesPanel(this); }
  exportRules() { exportRules(this); }
  exportRawRules() { exportRawRules(this); }
  openRuleImport(file) { return openRuleImport(this, file); }
  importRules(mode) { importRules(this, mode); }
  openRuleModal(ruleId) { openRuleModal(this, ruleId); }
  closeRuleModal(force) { closeRuleModal(this, force); }
  openGroupModal(groupId) { openGroupModal(this, groupId); }
  draftRule() { return draftRule(this); }
  previewRule() { return previewRule(this); }

  slider(id, label, value, max) { return renderSlider(id, label, value, max); }
  settingsView() { renderSettingsPanel(this); }
  scopeView() { renderScopeModal(this); }
  saveScope() { saveScope(this); }
  historyView() { renderHistoryPanel(this); }

  // Thin event dispatchers.
  pointerDown(e) {
    const b = e.target.closest?.('button');
    if (e.button === 0 && (dismissActions.has(b?.dataset.action) || b?.dataset.action === 'clear-rule-search')) e.preventDefault();
  }
  async click(e) {
    if (handleRuleChoiceSummaryClick(this, e)) return;
    if (this.openMenu && e.target.closest?.('[data-popover-shield]')) {
      e.preventDefault();
      e.stopPropagation();
      const prev = this.openMenu;
      this.closePopoverMenu(false);
      if (prev.kind === 'floor' && prev.pendingFloorId !== prev.activeFloor && prev.pendingFloorId >= 0) {
        await this.switchReviewFloor(prev.pendingFloorId);
      }
      return;
    }
    const b = e.target.closest('button');
    if (this.openMenu && !e.target.closest?.('.tr-inline-menu, .tr-floor-wheel-wrap') && !['toggle-floor-menu', 'toggle-mode-menu', 'toggle-rules-more', 'toggle-preset-menu', 'toggle-preset-actions'].includes(b?.dataset?.action)) {
      this.closePopoverMenu(false);
    }
    if (!b || b.disabled || b.type === 'submit') return;
    const data = b.dataset;

    if (['rules-more', 'body-preset', 'preset-actions'].includes(this.openMenu?.kind) && e.target.closest?.('.tr-inline-menu')) {
      this.closePopoverMenu(false);
    }

    if (data.action === 'defer-save') {
      this.recoveryModal.close();
      if (this.c.pendingSave?.storageFailed) this.say('暂存失败，刷新前请保存或复制修改稿。', true);
      else if (this.c.pendingSave) this.say('本标签页已暂存修改稿。可点「处理保存」继续。');
      return;
    }
    if (data.action === 'close') {
      if (this.hasUnappliedBatchEdits?.() && !globalThis.confirm('当前批量审查还有未应用的手工修改，关闭面板会清空这些修改，确定关闭吗？')) return;
      this.dialog.close();
      return;
    }
    if (data.action === 'cancel-rule' && this.ruleModal?.open) { this.closeRuleModal(); return; }
    if (data.action === 'cancel-group' && this.groupModal?.open) { this.groupModal.close(); return; }
    if (data.action === 'cancel-import') { this.importModal.close(); return; }
    if (data.action === 'cancel-scope') { this.scopeModal.close(); return; }
    if (data.action === 'cancel-source' && this.sourceModal?.open) { this.closeSourceModal(); return; }
    if (data.action === 'cancel-preset' && this.presetModal?.open) { this.presetModal.close(); return; }
    if ((this.c.busy || this.characterBusy) && !data.screen) return;

    if (data.action === 'toggle-floor-menu' && this.capabilities?.floorSwitcher) {
      this.openPopoverMenu('floor', b);
      return;
    }
    if (data.action === 'toggle-mode-menu' && (this.capabilities?.batchReview || this.capabilities?.cleanup)) {
      this.openPopoverMenu('mode', b);
      return;
    }
    if (data.action === 'toggle-rules-more') {
      this.openPopoverMenu('rules-more', b);
      return;
    }
    if (data.action === 'toggle-preset-actions' && this.capabilities?.bodyPresets) {
      this.openPopoverMenu('preset-actions', b);
      return;
    }
    if (data.action === 'toggle-preset-menu' && this.capabilities?.bodyPresets) {
      this.openPopoverMenu('body-preset', b);
      return;
    }
    if (data.action === 'wheel-floor' && this.capabilities?.floorSwitcher) {
      if (this.openMenu?.kind === 'floor' && this.openMenu.isScrolling) {
        const wheel = this.dialog.querySelector('.tr-floor-wheel');
        if (wheel) wheel.scrollTop = (this.openMenu.activeIdx ?? 0) * (this.openMenu.rowHeight ?? 30);
        this.openMenu.isScrolling = false;
        return;
      }
      const floorId = Number(data.wheelFloor);
      const activeFloor = this.openMenu?.activeFloor;
      this.closePopoverMenu(false);
      if (floorId !== activeFloor && floorId >= 0) await this.switchReviewFloor(floorId);
      return;
    }
    if (data.action === 'switch-floor' && this.capabilities?.floorSwitcher) {
      const floorId = Number(data.floorId);
      this.closePopoverMenu(false);
      await this.switchReviewFloor(floorId);
      return;
    }
    if (data.action === 'switch-mode' && (this.capabilities?.batchReview || this.capabilities?.cleanup)) {
      const nextMode = data.mode === 'batch' ? 'batch' : data.mode === 'cleanup' ? 'cleanup' : 'single';
      this.closePopoverMenu(false);
      if (nextMode === 'batch' && !this.capabilities?.batchReview) return;
      if (nextMode === 'cleanup' && !this.capabilities?.cleanup) return;
      if (nextMode === this.reviewMode) return;
      if (this.reviewMode === 'single') {
        const curRound = this.panelRound();
        if (this.edit || (curRound && curRound.groups?.some(g => this.draftFor(curRound, g.id)))) {
          throw new Error('这句还有未完成的编辑，请先完成或取消编辑，再切换模式。');
        }
      } else if (this.reviewMode === 'batch' && this.batchSession?.edit) {
        throw new Error('这句还有未完成的编辑，请先完成或取消编辑，再切换模式。');
      }
      this.reviewMode = nextMode;
      this.say('');
      if (nextMode === 'batch' && !this.batchSession.snapshot && this.batchSession.phase === 'setup') {
        loadBatchSnapshot(this);
      } else if (nextMode === 'cleanup' && !this.cleanupSession.snapshot && this.cleanupSession.phase === 'setup') {
        loadCleanupSnapshot(this);
      }
      this.render();
      return;
    }

    if (data.quickToggle !== undefined) {
      this.closePopoverMenu?.(false);
      const row = b.closest('.tr-row'), menu = row?.querySelector(`[data-quick-menu="${CSS.escape(String(data.quickToggle))}"]`);
      if (!menu) return;
      this.dialog.querySelectorAll('.tr-quick-menu:not([hidden])').forEach(other => {
        if (other === menu) return;
        other.hidden = true;
        other.closest('.tr-row')?.querySelector('[data-quick-toggle]')?.setAttribute('aria-expanded', 'false');
      });
      menu.hidden = !menu.hidden;
      b.setAttribute('aria-expanded', String(!menu.hidden));
      return;
    }
    if (data.screen) {
      const previousScreen = this.screen;
      this.scopeDraft = null;
      this.closePopoverMenu?.(false);
      if (!['rules', 'character-rules'].includes(data.screen)) { this.ruleDeleteMode = false; this.ruleDeleteIds.clear(); }
      this.screen = data.screen; this.say('');
      if (previousScreen !== data.screen && this.scrollPositions) {
        const key = this.currentScrollKey();
        if (key === data.screen) this.scrollPositions.set(key, 0);
      }
      if (data.screen === 'character' && (previousScreen !== 'character-rules' || !this.characterSnapshot)) await this.loadCharacterSnapshot();
      else this.render();
      return;
    }

    if (this.capabilities?.cleanup && (data.action === 'cleanup-undo' || data.action === 'dismiss-cleanup-notice')) {
      this.closePopoverMenu(false);
      if (await handleCleanupClick(this, data)) return;
    }
    if (this.screen === 'review' && this.reviewMode === 'cleanup' && this.capabilities?.cleanup) {
      if (await handleCleanupClick(this, data)) return;
    }
    if (this.screen === 'review' && this.reviewMode === 'batch' && this.capabilities?.batchReview) {
      if (await handleBatchClick(this, data, b, e)) return;
    }
    if (await handleCharacterClick(this, data, b, e)) return;
    if (await handleRulesClick(this, data, b)) return;
    if (await handleSettingsHistoryClick(this, data)) return;
    await handleReviewClick(this, data, b, e);
  }
  input(e) {
    const el = e.target;
    if (el?.closest?.('.tr-submodal')) {
      el.closest('.tr-submodal').querySelector?.('.tr-modal-error')?.remove?.();
    }
    if (this.screen === 'review' && this.reviewMode === 'cleanup' && this.capabilities?.cleanup) {
      if (handleCleanupInput(this, el)) return;
    }
    if (this.screen === 'review' && this.reviewMode === 'batch' && this.capabilities?.batchReview) {
      if (handleBatchInput(this, el)) return;
    }
    if (handleRulesInput(this, el, e)) return;
    if (handleCharacterInput(this, el)) return;
    if (handleSettingsHistoryInput(this, el)) return;
    handleReviewInput(this, el);
  }
  async change(e) {
    const el = e.target;
    if (this.screen === 'review' && this.reviewMode === 'cleanup' && this.capabilities?.cleanup) {
      if (handleCleanupChange(this, el)) return;
    }
    if (this.screen === 'review' && this.reviewMode === 'batch' && this.capabilities?.batchReview) {
      if (handleBatchChange(this, el)) return;
    }
    if (await handleRulesChange(this, el, e)) return;
    if (handleCharacterChange(this, el)) return;
    if (handleSettingsHistoryChange(this, el)) return;
    handleReviewChange(this, el);
  }
  submit(e) {
    handleRulesSubmit(this, e.target);
  }
}
