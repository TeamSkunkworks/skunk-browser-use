import { isSupportedScheduleType, positiveTokenBudget } from '../schedule/scheduler.js';
import { replayInputSlots } from '../agent/replay.js';
import { tokenUsageStatus } from '../agent/run-metrics.js';
import { slashQuery } from '../ui/slash-query.js';
import { parseShortcutTemplate, resolveShortcutPrompt, resolveShortcutReplayPath, shortcutReplayInputs } from '../schedule/shortcut-template.js';
import { createBatchTabTracker, formatBatchRefusalReason, prepareBatchRuns, resolveRowOutcome, runBatchSequentially, summarizeBatchOutcome } from '../schedule/shortcut-batch.js';
import { icon } from '../ui/ui-icons.js';
import { numberLocale, t } from '../shared/i18n.js';
import { USER_IMAGE_MAX_COUNT } from '../settings/user-images.js';
import { prepareUserImage } from '../settings/user-image-input.js';
import { parseAllowedHosts } from '../agent/risky-actions.js';
import { agentCliName } from '../shared/agent-backend.js';
import { imageAttachmentsAllowed } from '../shared/exec-scope.js';

export function createSlashBatchController({ state, dom, services, api }) {
  const WEEKDAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

  function describeSchedule(schedule) {
    if (schedule?.type === 'once') {
      const state = schedule.enabled ? '' : t(schedule.lastRunTimestamp != null ? 'sched.desc.onceAccepted' : 'sched.desc.onceOff');
      return t('sched.desc.once', { date: schedule.date, time: schedule.time, state });
    }
    if (!schedule) return t('sched.desc.none');
    if (!isSupportedScheduleType(schedule.type)) return t('sched.desc.unsupported');
    if (schedule.type === 'daily') return t('sched.desc.daily', { time: schedule.time });
    if (schedule.type === 'weekly') return t('sched.desc.weekly', { day: t(`day.${WEEKDAY_KEYS[schedule.dayOfWeek ?? 1]}`), time: schedule.time });
    if (schedule.type === 'monthly') return t('sched.desc.monthly', { day: schedule.dayOfMonth || 1, time: schedule.time });
    if (schedule.type === 'interval') return t('sched.desc.interval', { hours: schedule.intervalHours, start: schedule.startTime, end: schedule.endTime });
    if (schedule.type === 'watch') return t('sched.desc.watch', { minutes: schedule.intervalMinutes, action: t(schedule.mode === 'run' ? 'sched.desc.watchRun' : 'sched.desc.watchNotify') });
    return t('sched.desc.none');
  }

  function describeShortcutMeta(item) {
    const parts = [describeSchedule(item.schedule)];
    const budget = positiveTokenBudget(item.maxTokens);
    if (budget) parts.push(t('sched.meta.tokens', { count: budget.toLocaleString(numberLocale()) }));
    if (item.schedule?.enabled && item.closeTabsOnSuccess === true) parts.push(t('sched.meta.closeTabs'));
    if (item.notifyOnChangeOnly === true) parts.push(t('sched.notifyChanges'));
    if (item.saveOnComplete === true) parts.push(t('sched.saveFile'));
    if (item.schedule?.enabled && item.allowRisky === true) parts.push(t('risk.scheduleAllowed'));
    if (item.replayPath && !item.resultSchema) parts.push(t('sched.meta.replay'));
    return parts.join(' · ');
  }

  function resizePromptInput() {
    dom.promptInput.style.height = 'auto';
    dom.promptInput.style.height = Math.min(dom.promptInput.scrollHeight, 160) + 'px';
  }

  function clearComposerRetry() {
    if (!state.composerRetry) return;
    state.composerRetry = null;
    setAttachmentHint('');
  }

  function setAttachmentHint(message) {
    const text = message || (state.composerRetry ? t('history.retryNotice', { step: state.composerRetry.retryStep }) : '');
    dom.attachmentHint.textContent = text;
    dom.attachmentHint.classList.toggle('hidden', !text);
  }

  function renderAttachmentStrip() {
    dom.attachmentStrip.innerHTML = '';
    state.pendingImages.forEach((image, index) => {
      const item = document.createElement('div');
      item.className = 'attachment-item';
      const preview = document.createElement('img');
      preview.src = image.previewUrl;
      preview.alt = t('attach.alt', { n: index + 1 });
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'attachment-remove';
      remove.title = t('attach.remove');
      remove.setAttribute('aria-label', t('attach.removeAria', { n: index + 1 }));
      remove.innerHTML = icon('x', 12);
      remove.onclick = () => removePendingImage(image.id);
      item.append(preview, remove);
      dom.attachmentStrip.appendChild(item);
    });
    dom.attachmentStrip.classList.toggle('hidden', state.pendingImages.length === 0);
  }

  function removePendingImage(id) {
    const image = state.pendingImages.find((item) => item.id === id);
    if (!image) return;
    URL.revokeObjectURL(image.previewUrl);
    state.pendingImages = state.pendingImages.filter((item) => item.id !== id);
    setAttachmentHint('');
    renderAttachmentStrip();
    dom.promptInput.focus();
  }

  function clearPendingImages() {
    for (const image of state.pendingImages) URL.revokeObjectURL(image.previewUrl);
    state.pendingImages = [];
    setAttachmentHint('');
    renderAttachmentStrip();
  }

  async function addPendingImages(files, postHint = '') {
    const generation = state.chatGeneration;
    const draftGeneration = state.composerDraftGeneration;
    for (const file of files) {
      if (state.chatGeneration !== generation || state.composerDraftGeneration !== draftGeneration) return;
      if (state.pendingImages.length + state.preparingImageCount >= USER_IMAGE_MAX_COUNT) {
        setAttachmentHint(t('attach.max', { max: USER_IMAGE_MAX_COUNT }));
        return;
      }
      state.preparingImageCount += 1;
      try {
        const prepared = await prepareUserImage(file);
        if (state.chatGeneration !== generation || state.composerDraftGeneration !== draftGeneration) {
          URL.revokeObjectURL(prepared.previewUrl);
          return;
        }
        state.pendingImages = [...state.pendingImages, { ...prepared, id: crypto.randomUUID() }];
        setAttachmentHint(postHint);
        renderAttachmentStrip();
      } catch (err) {
        if (state.chatGeneration === generation && state.composerDraftGeneration === draftGeneration) {
          setAttachmentHint(err.message);
        }
      } finally {
        if (state.chatGeneration === generation && state.composerDraftGeneration === draftGeneration) {
          state.preparingImageCount = Math.max(0, state.preparingImageCount - 1);
        }
      }
    }
  }

  function attachmentBlockMessage() {
    if (state.currentAgentLoop?.isPaused) return t('attach.pausedTextOnly');
    if (state.agentState.supportsImages === false) {
      return t('attach.backendDenied', { cli: agentCliName(api.effectiveAgentBackend()) });
    }
    return '';
  }

  function attachmentWarningMessage() {
    if (state.secretVault?.entries?.length > 0) return t('attach.secretBlocked');
    if (state.execScope && !imageAttachmentsAllowed(state.execScope)) return t('attach.scopeDenied');
    return '';
  }

  function handleAttachFiles(files) {
    if (files.length === 0) return;
    const blocked = attachmentBlockMessage();
    if (blocked) {
      setAttachmentHint(blocked);
      return;
    }
    const warning = attachmentWarningMessage();
    if (warning) setAttachmentHint(warning);
    addPendingImages(files, warning);
  }

  function handlePromptPaste(e) {
    const files = [...(e.clipboardData?.items || [])]
      .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
      .map((item) => item.getAsFile())
      .filter(Boolean);
    handleAttachFiles(files);
  }

  function handlePromptImageInputChange(e) {
    const input = e.target;
    const files = [...(input?.files || [])].filter((file) => file && file.type.startsWith('image/'));
    if (input) input.value = '';
    handleAttachFiles(files);
  }

  function handlePromptDrop(e) {
    const files = [...(e.dataTransfer?.files || [])].filter((file) => file && file.type.startsWith('image/'));
    if (files.length === 0) return;
    e.preventDefault();
    handleAttachFiles(files);
  }

  async function handlePromptInput() {
    state.promptRevision += 1;
    if (state.runningUiState.pauseState !== 'paused') state.composerShortcut = null;
    resizePromptInput();
    if (state.runActive || state.currentAgentLoop?.isRunning) {
      hideSlashPopup();
      return;
    }
    const text = dom.promptInput.value;
    if (text.trim().length > 0) api.maybePrepareSession();
    await refreshSlashSearch();
  }

  async function refreshSlashSearch() {
    const query = slashQuery(dom.promptInput.value, dom.promptInput.selectionStart);
    if (!query) {
      hideSlashPopup();
      return;
    }

    resetSlashPopup();

    state.slashCurrentQuery = query;
    const requestSeq = state.slashSearchSeq;
    const matches = await services.scheduler.searchShortcuts(query);
    if (requestSeq !== state.slashSearchSeq) return;
    if (query !== slashQuery(dom.promptInput.value, dom.promptInput.selectionStart)) {
      hideSlashPopup();
      return;
    }
    renderSlashPopup(matches);
  }

  function renderSlashPopup(items) {
    if (!items || items.length === 0) {
      hideSlashPopup();
      return;
    }

    state.slashCurrentItems = items;
    state.slashSelectedIndex = 0;
    restoreSlashPopupChrome();
    dom.slashPopupList.innerHTML = '';

    items.forEach((item, idx) => {
      const option = document.createElement('button');
      option.type = 'button';
      option.id = `slash-option-${idx}`;
      option.tabIndex = -1;
      option.className = idx === 0 ? 'slash-item selected' : 'slash-item';
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', String(idx === 0));
      option.innerHTML = `
        <span class="slash-cmd">${api.escapeHtml(item.command)}</span>
        <span class="slash-title">${api.escapeHtml(item.title)}</span>
        ${item.schedule?.enabled ? `<span class="slash-sched">${icon('clock', 12)}${api.escapeHtml(describeSchedule(item.schedule))}</span>` : ''}
      `;
      option.onmousedown = (e) => e.preventDefault();
      option.onclick = () => selectSlashItem(item);
      dom.slashPopupList.appendChild(option);
    });

    dom.slashPopup.classList.remove('hidden');
    dom.promptInput.setAttribute('aria-expanded', 'true');
    dom.promptInput.setAttribute('aria-controls', dom.slashPopupList.id);
    dom.promptInput.setAttribute('aria-activedescendant', dom.slashPopupList.firstElementChild.id);
    setSlashListStatus('slash.listOpened');
  }

  function setSlashListStatus(key) {
    if (dom.slashPopupStatus.getAttribute('data-i18n') === key) return;
    dom.slashPopupStatus.setAttribute('data-i18n', key);
    dom.slashPopupStatus.textContent = t(key);
  }

  function selectSlashItem(item) {
    const cursorPos = dom.promptInput.selectionStart;
    const query = slashQuery(dom.promptInput.value, cursorPos);
    if (!query || query !== state.slashCurrentQuery || !state.slashCurrentItems.includes(item)) return;
    const range = { start: cursorPos - query.length, end: cursorPos };
    if (parseShortcutTemplate(item.prompt).slots.length > 0) {
      openSlashFill(item, range);
      return;
    }
    insertSlashPrompt(item.prompt, range, { replayPath: item.replayPath, resultSchema: item.resultSchema });
  }

  function insertSlashPrompt(text, range, meta) {
    const replayPath = typeof meta === 'string' ? meta : (meta?.replayPath || null);
    const resultSchema = typeof meta === 'object' ? (meta?.resultSchema || null) : null;
    const replayInputs = typeof meta === 'object' ? (meta?.replayInputs || {}) : {};
    dom.promptInput.setRangeText(text, range.start, range.end, 'end');
    state.composerShortcut = (replayPath || resultSchema)
      ? { prompt: String(text || '').trim(), replayPath, replayInputs, resultSchema }
      : null;
    clearComposerRetry();
    if (!state.composerShortcut && dom.promptInput.value.trim().length > 0) api.maybePrepareSession();
    resizePromptInput();
    hideSlashPopup();
    dom.promptInput.focus();
  }

  function updateSlashSelection() {
    const children = dom.slashPopupList.querySelectorAll('.slash-item');
    children.forEach((child, idx) => {
      const selected = idx === state.slashSelectedIndex;
      child.classList.toggle('selected', selected);
      child.setAttribute('aria-selected', String(selected));
      if (selected) {
        dom.promptInput.setAttribute('aria-activedescendant', child.id);
        child.scrollIntoView({ block: 'nearest' });
      }
    });
  }

  function hideSlashPopup() {
    resetSlashPopup();
    setSlashListStatus('slash.listClosed');
  }

  function resetSlashPopup() {
    state.slashSearchSeq += 1;
    state.slashCurrentQuery = null;
    dom.promptInput.removeAttribute('aria-activedescendant');
    dom.promptInput.removeAttribute('aria-controls');
    dom.promptInput.setAttribute('aria-expanded', 'false');
    state.slashSelectedIndex = -1;
    state.slashCurrentItems = [];
    restoreSlashPopupChrome();
    dom.slashPopup.classList.add('hidden');
  }

  async function runBatchShortcut(item, rows, options = {}) {
    if (api.submitBusy()) return;
    let allowedHosts = options.allowedHosts;
    if (allowedHosts === undefined && state.confirmRiskyActions && dom.allowedHostsInput) {
      try {
        allowedHosts = parseAllowedHosts(dom.allowedHostsInput.value);
        dom.allowedHostsInput.value = '';
      } catch (err) {
        setAttachmentHint(err.message);
        return;
      }
    }
    const batchId = `b_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const batchState = { cancelled: false };
    const batchTabTracker = createBatchTabTracker({
      onCurrentTabRemoved: () => {
        batchState.cancelled = true;
        if (state.runActive) api.stopAgentExecution(state.currentAgentLoop);
      },
    });
    const onBatchTabRemoved = (tabId) => {
      batchTabTracker.handleTabRemoved(tabId);
    };
    let batchStartedAt = 0;
    let batchEndedAt = 0;
    let batchPanelVisible = true;
    let batchOutcome = null;
    let batchThread = null;
    state.activeBatch = batchState;
    const executeBatch = async () => {
      api.setRunningUI(true);
      const createdAt = Date.now();
      batchStartedAt = createdAt;
      await api.refreshSecretVault().catch(() => {});
      const batchRows = rows.map((row) => ({
        index: row.index,
        input: state.secretVault.redact(row.input),
        status: 'cancelled',
        outcome: 'stopped',
      }));
      let lastSaveError = '';
      const saveBatch = async (inProgress, outcome) => {
        lastSaveError = '';
        try {
          const saved = await services.runHistoryStore.recordBatch({
            batchId,
            threadId: batchThread?.id ?? null,
            goal: t('slash.batchSummaryGoal', { command: item.command, count: rows.length }),
            command: item.command,
            totalRows: rows.length,
            rows: batchRows,
            outcome,
            inProgress,
            createdAt,
          });
          if (saved === false) return true;
          if (!saved && batchThread) return false;
          batchThread = saved;
          return true;
        } catch (err) {
          lastSaveError = err?.message || '';
          if (err?.message) setAttachmentHint(err.message);
          return false;
        }
      };
      if (!await saveBatch(true, 'stopped')) return;

      let results;
      let stopReason = null;
      let batchViewStarted = false;
      try {
        ({ results, stopReason } = await runBatchSequentially({
          rows,
          isCancelled: () => batchState.cancelled,
          onRowFinish: (row, i) => {
            batchRows[i] = { ...row, input: state.secretVault.redact(row.input), result: state.secretVault.redact(row.result) };
          },
          runRow: async (row, i) => {
            let reply = null;
            let savedThread = null;
            let refusedReason = null;
            let checkpointFailed = false;
            try {
              const started = await api.handleUserSubmit(row.prompt, {
                note: t('slash.batchRowNote', { command: item.command, row: row.index, total: rows.length }),
                allowedHosts,
                ...(item.resultSchema ? { resultSchema: item.resultSchema } : {}),
                forceNewThread: true,
                isolateConversation: true,
                clearViewOnStart: !batchViewStarted,
                beforeBatchRowStart: async () => {
                  if (batchState.cancelled) return false;
                  if (batchThread) {
                    batchRows[i].status = 'running';
                    checkpointFailed = !await saveBatch(true, 'stopped');
                  }
                  return !checkpointFailed && !batchState.cancelled;
                },
                batchMeta: {
                  batchId,
                  parentThreadId: batchThread?.id ?? null,
                  rowIndex: row.index,
                  totalRows: rows.length,
                  input: state.secretVault.redact(row.input),
                },
                onComplete: (info) => {
                  reply = info;
                  batchTabTracker.clearCurrentTabId();
                },
                onRefused: (reason) => { refusedReason = reason; },
                onSaved: (thread) => { savedThread = thread; },
                onAccepted: () => { batchViewStarted = true; },
                onTargetTabResolved: (tabId) => batchTabTracker.setCurrentTabId(tabId),
              });
              if (!started) {
                return {
                  ok: false,
                  outcome: batchState.cancelled || refusedReason === 'stopped' || reply?.outcome === 'stopped' ? 'stopped' : 'error',
                  status: checkpointFailed || (refusedReason && refusedReason !== 'stopped') ? 'error' : 'not_started',
                  text: reply?.text || (checkpointFailed ? lastSaveError : '') || formatBatchRefusalReason(refusedReason, agentCliName(api.effectiveAgentBackend())),
                  threadId: null,
                  abortBatch: true,
                };
              }
              const savedTurn = savedThread?.turns?.at(-1);
              const tokenTotals = savedTurn?.metrics?.totals;
              const hasTokens = Boolean(tokenTotals?.tokenReports) && Number.isFinite(tokenTotals.totalTokens);
              return {
                ok: Boolean(reply?.ok),
                outcome: resolveRowOutcome(reply, savedTurn),
                text: reply?.text || '',
                stepCount: savedTurn?.stepCount || 0,
                totalTokens: hasTokens ? tokenTotals.totalTokens : 0,
                totalTokensPartial: hasTokens && tokenUsageStatus(tokenTotals) === 'partial',
                hasTokens,
                threadId: savedThread?.id ?? null,
              };
            } finally {
              batchTabTracker.clearCurrentTabId();
            }
          },
        }));
      } finally {
        if (batchViewStarted) {
          state.chatHistory = {};
          state.pendingBatchViewReset = true;
        }
      }
      batchOutcome = summarizeBatchOutcome(results, stopReason);
      batchEndedAt = Date.now();
      batchPanelVisible = document.visibilityState === 'visible';
      if (batchThread) await saveBatch(false, batchOutcome);
    };
    chrome.tabs.onRemoved.addListener(onBatchTabRemoved);
    try {
      await services.runHistoryStore.withActiveBatch(batchId, executeBatch);
    } finally {
      chrome.tabs.onRemoved.removeListener(onBatchTabRemoved);
      if (state.activeBatch === batchState) {
        state.activeBatch = null;
        if (services.submitQueue.length && (batchOutcome !== 'done' || batchState.cancelled)) state.queueHeld = true;
        api.setRunningUI(false);
        if (batchOutcome === 'done' && !batchState.cancelled) void api.runQueuedSubmit();
      }
      if (batchOutcome && batchStartedAt) {
        api.notifyInteractiveRun({
          outcome: batchOutcome,
          threadId: batchThread?.id ?? null,
          durationMs: Math.max(0, batchEndedAt - batchStartedAt),
          panelVisible: batchPanelVisible,
        });
      }
    }
  }

  function openSlashFill(item, range) {
    const { slots } = parseShortcutTemplate(item.prompt);
    hideSlashPopup();
    state.slashFillOpen = true;
    dom.slashPopupLabel.textContent = t('slash.fillLabel', { command: item.command });
    dom.slashPopupList.setAttribute('role', 'group');
    dom.slashPopupList.setAttribute('aria-label', dom.slashPopupLabel.textContent);
    dom.slashPopupHints.classList.add('hidden');
    dom.slashPopupList.innerHTML = '';
    dom.slashPopup.classList.remove('hidden');

    const form = document.createElement('form');
    form.className = 'slash-fill';

    const modeRow = document.createElement('div');
    modeRow.className = 'slash-fill-mode';
    const batchLabel = document.createElement('label');
    batchLabel.className = 'slash-fill-toggle';
    const batchCheck = document.createElement('input');
    batchCheck.type = 'checkbox';
    batchCheck.className = 'slash-fill-batch-check';
    const batchText = document.createElement('span');
    batchText.textContent = t('slash.batchToggle');
    batchLabel.append(batchCheck, batchText);
    modeRow.appendChild(batchLabel);

    let batchSlotName = slots[0].name;
    let slotSelect = null;
    if (slots.length > 1) {
      slotSelect = document.createElement('select');
      slotSelect.className = 'field slash-fill-slot-select hidden';
      slotSelect.setAttribute('aria-label', t('slash.batchSlotLabel'));
      for (const slot of slots) {
        const opt = document.createElement('option');
        opt.value = slot.name;
        opt.textContent = `{{${slot.name}}}`;
        slotSelect.appendChild(opt);
      }
      modeRow.appendChild(slotSelect);
    }
    form.appendChild(modeRow);

    const controls = new Map();
    for (const slot of slots) {
      const field = document.createElement('label');
      field.className = 'slash-fill-field';
      const name = document.createElement('span');
      name.className = 'slash-fill-name';
      name.textContent = `{{${slot.name}}}`;
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'field';
      input.dataset.slot = slot.name;
      input.value = slot.defaultValue ?? '';
      if (slot.defaultValue === null) input.placeholder = t('slash.valuePlaceholder');
      field.append(name, input);
      form.appendChild(field);
      controls.set(slot.name, { field, slot, el: input });
    }

    const warning = document.createElement('p');
    warning.className = 'slash-fill-warning hidden';
    warning.setAttribute('role', 'status');
    warning.textContent = t('slash.batchRiskyWarning');

    const error = document.createElement('p');
    error.className = 'slash-fill-error';
    error.setAttribute('role', 'alert');
    const actions = document.createElement('div');
    actions.className = 'slash-fill-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'btn btn-secondary btn-sm';
    cancel.textContent = t('slash.cancel');
    cancel.onclick = closeSlashFill;
    const apply = document.createElement('button');
    apply.type = 'submit';
    apply.className = 'btn btn-primary btn-sm';
    apply.textContent = t('slash.insert');
    actions.append(cancel, apply);
    form.append(warning, error, actions);

    const setControlMode = (slotName, multiLine) => {
      const entry = controls.get(slotName);
      if (!entry) return;
      const isTextarea = entry.el.tagName === 'TEXTAREA';
      if (isTextarea === multiLine) return;
      const next = document.createElement(multiLine ? 'textarea' : 'input');
      if (multiLine) {
        entry.singleValue = entry.el.value;
        next.rows = 4;
        next.className = 'field slash-fill-textarea';
        next.placeholder = t('slash.batchPlaceholder');
        next.value = entry.batchValue ?? entry.singleValue;
      } else {
        entry.batchValue = entry.el.value;
        next.type = 'text';
        next.className = 'field';
        next.value = entry.singleValue;
        if (entry.slot.defaultValue === null) next.placeholder = t('slash.valuePlaceholder');
      }
      next.dataset.slot = slotName;
      entry.el.replaceWith(next);
      entry.el = next;
    };

    const syncBatchMode = () => {
      const batchMode = batchCheck.checked;
      if (slotSelect) slotSelect.classList.toggle('hidden', !batchMode);
      for (const [slotName] of controls) {
        setControlMode(slotName, batchMode && slotName === batchSlotName);
      }
      warning.classList.toggle('hidden', !(batchMode && state.confirmRiskyActions));
      apply.textContent = t(batchMode ? 'slash.runBatch' : 'slash.insert');
      error.textContent = '';
      controls.get(batchSlotName)?.el.focus();
    };

    batchCheck.onchange = syncBatchMode;
    if (slotSelect) {
      slotSelect.onchange = () => {
        batchSlotName = slotSelect.value;
        syncBatchMode();
      };
    }

    state.slashFillLocaleRefresh = () => {
      dom.slashPopupLabel.textContent = t('slash.fillLabel', { command: item.command });
      dom.slashPopupList.setAttribute('aria-label', dom.slashPopupLabel.textContent);
      batchText.textContent = t('slash.batchToggle');
      if (slotSelect) slotSelect.setAttribute('aria-label', t('slash.batchSlotLabel'));
      for (const entry of controls.values()) {
        if (entry.el.tagName === 'TEXTAREA') entry.el.placeholder = t('slash.batchPlaceholder');
        else if (entry.slot.defaultValue === null) entry.el.placeholder = t('slash.valuePlaceholder');
      }
      warning.textContent = t('slash.batchRiskyWarning');
      cancel.textContent = t('slash.cancel');
      apply.textContent = t(batchCheck.checked ? 'slash.runBatch' : 'slash.insert');
    };

    form.onkeydown = (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape') return;
      e.preventDefault();
      closeSlashFill();
    };
    form.oninput = () => {
      error.textContent = '';
    };
    form.onsubmit = (e) => {
      e.preventDefault();
      if (!batchCheck.checked) {
        const values = Object.fromEntries([...controls.entries()].map(([name, entry]) => [name, entry.el.value]));
        const resolved = resolveShortcutPrompt(item.prompt, values);
        if (!resolved.ok) {
          error.textContent = resolved.error;
          return;
        }
        const replayInputs = shortcutReplayInputs(item.prompt, values, replayInputSlots(item.replayPath));
        insertSlashPrompt(resolved.text, range, {
          replayPath: resolveShortcutReplayPath(item.prompt, resolved.text, item.replayPath, replayInputs),
          replayInputs,
          resultSchema: item.resultSchema,
        });
        return;
      }

      if (state.activeBatch || state.runActive || state.currentAgentLoop?.isRunning || state.activeSubmit) {
        error.textContent = t('refuse.busy');
        return;
      }

      const sharedValues = {};
      for (const [name, entry] of controls) {
        if (name !== batchSlotName) sharedValues[name] = entry.el.value;
      }
      const rawRowsText = controls.get(batchSlotName)?.el.value || '';
      const prepared = prepareBatchRuns({
        template: item.prompt,
        batchSlotName,
        rawRowsText,
        sharedValues,
      });
      if (!prepared.ok) {
        error.textContent = prepared.error;
        return;
      }
      let allowedHosts;
      if (state.confirmRiskyActions && dom.allowedHostsInput) {
        try {
          allowedHosts = parseAllowedHosts(dom.allowedHostsInput.value);
        } catch (err) {
          error.textContent = err.message;
          setAttachmentHint(err.message);
          return;
        }
        dom.allowedHostsInput.value = '';
      }
      dom.promptInput.setRangeText('', range.start, range.end, 'end');
      resizePromptInput();
      hideSlashPopup();
      void runBatchShortcut(item, prepared.rows, { allowedHosts }).catch(() => {});
    };
    dom.slashPopupList.appendChild(form);
    controls.get(slots[0].name)?.el.focus();
  }

  function closeSlashFill() {
    hideSlashPopup();
    dom.promptInput.focus();
  }

  function restoreSlashPopupChrome() {
    state.slashFillOpen = false;
    state.slashFillLocaleRefresh = null;
    dom.slashPopupLabel.textContent = t('slash.savedShortcuts');
    dom.slashPopupList.setAttribute('role', 'listbox');
    dom.slashPopupList.setAttribute('aria-label', t('slash.savedShortcuts'));
    dom.slashPopupHints.classList.remove('hidden');
  }

  function handlePromptKeydown(e) {
    if (e.isComposing || e.keyCode === 229) return;
    const plainKey = !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey;
    const isSubmitEnter = e.key === 'Enter' && !e.shiftKey;
    const usesModEnter = state.sendKey === 'mod-enter';
    const isModEnter = usesModEnter && isSubmitEnter && !e.altKey
      && (services.isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey);

    if (state.slashCurrentQuery && e.key === 'Escape' && plainKey) {
      e.preventDefault();
      hideSlashPopup();
      return;
    }
    if (state.slashCurrentQuery && state.slashCurrentQuery !== slashQuery(dom.promptInput.value, dom.promptInput.selectionStart)) {
      hideSlashPopup();
    }
    if (plainKey && state.slashCurrentItems.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        state.slashSelectedIndex = (state.slashSelectedIndex + 1) % state.slashCurrentItems.length;
        updateSlashSelection();
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        state.slashSelectedIndex = (state.slashSelectedIndex - 1 + state.slashCurrentItems.length) % state.slashCurrentItems.length;
        updateSlashSelection();
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        selectSlashItem(state.slashCurrentItems[state.slashSelectedIndex]);
        return;
      }
    }

    if (isSubmitEnter && (usesModEnter ? isModEnter : plainKey)) {
      e.preventDefault();
      if (state.currentAgentLoop?.isPaused) {
        api.resumeCurrentExecution();
        return;
      }
      api.handleUserSubmit();
    }
  }

  return {
    addPendingImages,
    clearComposerRetry,
    clearPendingImages,
    closeSlashFill,
    describeSchedule,
    describeShortcutMeta,
    handlePromptInput,
    handlePromptKeydown,
    handlePromptPaste,
    handlePromptImageInputChange,
    handlePromptDrop,
    hideSlashPopup,
    insertSlashPrompt,
    openSlashFill,
    refreshSlashSearch,
    renderAttachmentStrip,
    renderSlashPopup,
    resetSlashPopup,
    resizePromptInput,
    restoreSlashPopupChrome,
    runBatchShortcut,
    selectSlashItem,
    setAttachmentHint,
    setSlashListStatus,
    updateSlashSelection,
  };
}