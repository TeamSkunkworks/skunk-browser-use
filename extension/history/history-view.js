import { bindCodeCopyButtons } from '../ui/copy-feedback.js';
import { replayDownloadAction } from './replay-download.js';
import { t } from '../shared/i18n.js';
import { icon } from '../ui/ui-icons.js';
import { renderMarkdown } from '../ui/markdown.js';
import { buildMetricsTable } from './metrics-table.js';
import { describeTokenSuffix, formatDuration } from '../agent/run-metrics.js';
import { HISTORY_INDEX_KEY, OUTCOME_LABELS, formatDateTime, outcomeLabel, searchThreads, summarizeThread } from './run-history.js';
import { focusFirstAvailable, syncBackgroundInert, trapTabFocus } from '../ui/drawer-focus.js';
import { formatHistoryExport } from './history-export.js';
import { normalizeReplayPath } from '../agent/replay.js';
import { normalizeLimitOutcome } from '../shared/limit-outcomes.js';
import { subscribeStorageChanges } from '../shared/storage-hub.js';

const SEARCH_DEBOUNCE_MS = 150;
const LIST_BATCH_SIZE = 50;
const DAY_MS = 86_400_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

function element(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function iconButton(doc, name, label, onClick) {
  const button = element(doc, 'button', 'icon-btn');
  button.type = 'button';
  button.setAttribute('aria-label', label);
  button.title = label;
  button.innerHTML = icon(name, 16);
  button.onclick = onClick;
  return button;
}

function outcomePill(doc, outcome, label) {
  if (outcome === 'running') return element(doc, 'span', 'history-outcome', t('history.batchRow.running'));
  const normalized = normalizeLimitOutcome(outcome);
  const pill = element(doc, 'span', 'history-outcome', label || outcomeLabel(normalized));
  pill.dataset.tone = normalized in OUTCOME_LABELS ? normalized : 'error';
  return pill;
}

export function createHistoryView({
  store,
  elements,
  renderStep,
  onReuseGoal,
  onSaveShortcut,
  onRetryStep,
  onHistoryDeleted,
  canRetryStep = () => true,
  downloadBlob,
  prepareExport = (threads) => threads,
  confirmExport = (message) => globalThis.confirm(message),
  confirmClear = (message) => globalThis.confirm(message),
  confirmSaveScript,
  onDrawerToggle = () => {},
  doc = document,
}) {
  const {
    drawer, title, btnBack, btnClear, search, listView, list, openNotice, detailView, detailScroll, opener,
    outcomeFilter, periodFilter, dateRange, dateFrom, dateTo, dateError,
  } = elements;
  const copyStatus = doc.getElementById('copyStatus');
  const copyStatusHome = copyStatus?.parentElement;
  let openThreadId = null;
  let drawerOpener = null;
  let listThreadId = null;
  let batchReturn = null;
  let renderSeq = 0;
  let listFrame = null;
  let pendingListFocus = null;
  let detailSeq = 0;
  let searchTimer = null;
  let expiryTimer = null;
  let indexPromise = null;
  let pendingDetailSeq = null;
  let selectedOutcome = 'all';
  let selectedPeriod = 'all';

  function currentFilters() {
    return {
      outcome: selectedOutcome,
      period: selectedPeriod,
      dateFrom: selectedPeriod === 'custom' ? dateFrom.value : '',
      dateTo: selectedPeriod === 'custom' ? dateTo.value : '',
    };
  }

  function syncDateRangeError() {
    const invalid = selectedPeriod === 'custom' && Boolean(dateFrom.value && dateTo.value && dateFrom.value > dateTo.value);
    dateError.textContent = invalid ? t('history.dateRangeInvalid') : '';
    dateError.classList.toggle('hidden', !invalid);
    if (invalid) {
      dateFrom.setAttribute('aria-invalid', 'true');
      dateTo.setAttribute('aria-invalid', 'true');
    } else {
      dateFrom.removeAttribute('aria-invalid');
      dateTo.removeAttribute('aria-invalid');
    }
    return invalid;
  }

  function exportActions(getThreads, listMode = false, captureArgs = () => []) {
    const actions = element(doc, 'div', 'history-detail-actions');
    const status = element(doc, 'p', 'history-note');
    status.setAttribute('role', 'status');
    const buttons = ['markdown', 'json'].map((format) => {
      const label = format === 'json' ? t('history.saveJson') : t('history.saveMarkdown');
      const button = element(doc, 'button', 'btn btn-secondary btn-sm', listMode ? t('history.saveResults', { label }) : label);
      button.type = 'button';
      button.onclick = async () => {
        if (!confirmExport(t('history.exportConfirm'))) return;
        const args = captureArgs();
        buttons.forEach((item) => { item.disabled = true; });
        status.textContent = '';
        try {
          const threads = await getThreads(...args);
          if (!threads.length) {
            status.textContent = t('history.exportEmpty');
            return;
          }
          const content = formatHistoryExport(prepareExport(threads), format);
          const type = format === 'json' ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8';
          const extension = format === 'json' ? 'json' : 'md';
          downloadBlob(new Blob([content], { type }), `agy-history-${Date.now()}.${extension}`);
        } catch {
          status.textContent = t('history.exportFailed');
        } finally {
          buttons.forEach((item) => { item.disabled = false; });
        }
      };
      return button;
    });
    actions.append(...buttons, status);
    return actions;
  }

  function invalidateRetainedIndex() {
    indexPromise = null;
    clearTimeout(expiryTimer);
    expiryTimer = null;
  }

  function retainedIndex() {
    if (indexPromise) return indexPromise;
    const pending = store.getSettings().then(async ({ maxDays }) => {
      if (indexPromise !== pending) return;
      const now = Date.now();
      const index = await store.prune(now);
      if (indexPromise === pending) {
        let nextExpiry = Infinity;
        for (const { updatedAt } of index) {
          const expiresAt = Number(updatedAt) + maxDays * DAY_MS + 1;
          if (expiresAt > now) nextExpiry = Math.min(nextExpiry, expiresAt);
        }
        if (Number.isFinite(nextExpiry)) {
          expiryTimer = setTimeout(refreshRetainedHistory,
            Math.min(MAX_TIMEOUT_MS, Math.max(1, nextExpiry - Date.now())));
        }
      }
      return index;
    }).catch((error) => {
      if (indexPromise === pending) invalidateRetainedIndex();
      throw error;
    });
    indexPromise = pending;
    return pending;
  }

  async function retainedThread(id, seq) {
    while (seq === detailSeq && isOpen()) {
      const pending = retainedIndex();
      const index = await pending;
      if (pending !== indexPromise) continue;
      if (seq !== detailSeq) break;
      const thread = index.some((entry) => entry.id === id) ? await store.get(id) : null;
      if (pending === indexPromise) return thread;
    }
    return null;
  }

  async function listExportThreads(query, filters) {
    const index = await store.prune();
    return store.readExportThreads(index, searchThreads(index, query, filters));
  }

  function captureListExportArgs() {
    return [search.value, { ...currentFilters(), now: Date.now() }];
  }

  let listExports = exportActions(listExportThreads, true, captureListExportArgs);
  listView.insertBefore(listExports, list);

  function isOpen() {
    return !drawer.classList.contains('hidden');
  }

  async function deleteHistory(operation) {
    try {
      await operation();
      invalidateRetainedIndex();
      onHistoryDeleted?.();
      return true;
    } catch {
      globalThis.alert(t('history.deleteFailed'));
      return false;
    }
  }

  async function removeEntry(id) {
    if (!globalThis.confirm(t('history.deleteConfirm'))) return false;
    return deleteHistory(() => store.remove(id));
  }

  function buildListItem(summary) {
    const item = element(doc, 'li', 'history-item');

    const open = element(doc, 'button', 'history-open');
    open.type = 'button';
    open.dataset.threadId = summary.id;
    open.dataset.rowAction = 'open';
    open.onclick = () => showDetail(summary.id, { listEntry: true });

    const head = element(doc, 'span', 'history-head');
    head.appendChild(element(doc, 'span', 'history-goal', summary.goal));
    head.appendChild(outcomePill(doc, summary.outcome, summary.outcome === 'done' ? '' : summary.label));

    const meta = [
      formatDateTime(summary.updatedAt),
      t('history.stepCount', { count: summary.stepCount }),
      formatDuration(summary.durationMs),
      summary.turnCount > 1 ? t('history.turnCount', { count: summary.turnCount }) : '',
    ].filter(Boolean).join(' · ');
    const metaLine = element(doc, 'span', 'history-meta', meta);
    if (summary.scheduled) metaLine.prepend(element(doc, 'span', 'history-tag', t('history.scheduledTag')));
    if (summary.isBatch) metaLine.prepend(element(doc, 'span', 'history-tag', t('history.batchTag', { count: summary.batchTotal })));

    open.append(head, metaLine);
    const remove = iconButton(doc, 'trash', t('history.deleteEntry', { goal: summary.goal }), async () => {
      if (!(await removeEntry(summary.id))) return;
      await renderList();
    });
    remove.classList.add('history-delete');
    remove.dataset.threadId = summary.id;
    remove.dataset.rowAction = 'delete';
    item.append(open, remove);
    return item;
  }

  function captureFocusedListControl() {
    const active = doc.activeElement;
    if (!list.contains(active)) return null;
    const button = active.closest?.('button') || active;
    const threadId = button?.dataset?.threadId ?? null;
    const row = button?.closest?.('.history-item') ?? null;
    const index = row ? Array.prototype.indexOf.call(list.children, row) : -1;
    return {
      threadId,
      action: button?.dataset?.rowAction || 'open',
      index,
    };
  }

  function cancelListRender() {
    renderSeq += 1;
    clearTimeout(searchTimer);
    searchTimer = null;
    if (listFrame !== null) {
      doc.defaultView.cancelAnimationFrame(listFrame);
      listFrame = null;
    }
  }

  async function renderList() {
    cancelListRender();
    if (!isOpen() || listView.classList.contains('hidden')) return;
    const seq = renderSeq;
    const invalidDates = syncDateRangeError();
    const pending = retainedIndex();
    const index = await pending;
    if (seq !== renderSeq || pending !== indexPromise) return;
    const threads = searchThreads(index, search.value, currentFilters());
    const focused = captureFocusedListControl() ?? (doc.activeElement === search ? pendingListFocus : null);
    pendingListFocus = null;
    listExports.querySelectorAll('button').forEach((button) => { button.disabled = !threads.length; });
    if (!threads.length) {
      const emptyText = invalidDates
        ? t('history.emptyDateInvalid')
        : searchThreads(index, '').length ? t('history.emptySearch') : t('history.emptyAll');
      list.replaceChildren(element(doc, 'li', 'shortcut-empty', emptyText));
      if (focused) search.focus();
      return;
    }

    const match = focused?.threadId ? threads.findIndex(({ id }) => id === focused.threadId) : -1;
    const focusIndex = match >= 0 ? match : focused?.index;
    const focusSelector = match >= 0 && focused.action === 'delete' ? '.history-delete' : '.history-open';
    if (focusIndex >= LIST_BATCH_SIZE && focusIndex < threads.length) pendingListFocus = focused;
    let offset = 0;
    function appendBatch() {
      if (seq !== renderSeq) return;
      const first = offset === 0;
      const end = Math.min(offset + LIST_BATCH_SIZE, threads.length);
      const fragment = doc.createDocumentFragment();
      let focusTarget;
      for (; offset < end; offset += 1) {
        const item = buildListItem(threads[offset]);
        fragment.appendChild(item);
        if (offset === focusIndex) focusTarget = item.querySelector(focusSelector);
      }
      if (first) {
        list.replaceChildren(fragment);
        if (focused) focusFirstAvailable(focusTarget, search);
      } else {
        list.appendChild(fragment);
        if (focusTarget) {
          pendingListFocus = null;
          if (doc.activeElement === search) focusFirstAvailable(focusTarget);
        }
      }
      if (seq === renderSeq && offset < threads.length) {
        listFrame = doc.defaultView.requestAnimationFrame(() => {
          listFrame = null;
          appendBatch();
        });
      }
    }
    appendBatch();
  }

  function buildFold(label, content, key) {
    const fold = element(doc, 'details', 'history-fold');
    fold.dataset.foldKey = key;
    const summary = element(doc, 'summary', '', label);
    summary.dataset.focusKey = key;
    fold.appendChild(summary);
    fold.appendChild(content);
    return fold;
  }

  function buildTurn(turn, key) {
    const section = element(doc, 'section', 'history-turn');
    section.appendChild(element(doc, 'div', 'user-msg', turn.goal));

    const meta = element(doc, 'div', 'history-turn-meta');
    meta.appendChild(outcomePill(doc, turn.outcome, turn.outcome === 'done' ? '' : turn.label));
    const tokens = describeTokenSuffix(turn.metrics?.totals);
    const validationPart = turn.structured?.ok === true
      ? `${t('history.markdown.schemaValidation')}: ${t('history.markdown.schemaValidationPassed')}`
      : turn.structured?.ok !== false && turn.resultSchema
        ? `${t('history.markdown.schemaValidation')}: ${t('history.markdown.notRecorded')}`
        : '';
    const parts = [t('history.stepCount', { count: turn.stepCount }), formatDuration(turn.durationMs), tokens, validationPart, turn.model].filter(Boolean);
    meta.appendChild(element(doc, 'span', 'history-meta', parts.join(' · ')));
    section.appendChild(meta);
    const replayPath = turn.outcome === 'done' ? normalizeReplayPath(turn.replayPath) : null;
    const downloadScript = replayPath && replayDownloadAction(replayPath, {
      downloadBlob,
      stoppedMessageKey: 'history.saveScriptStopped',
      confirm: confirmSaveScript,
    });
    if (downloadScript) {
      const actions = element(doc, 'div', 'history-detail-actions');
      if (onSaveShortcut) {
        const shortcut = element(doc, 'button', 'btn btn-secondary btn-sm history-save-shortcut', t('history.saveShortcut'));
        shortcut.type = 'button';
        shortcut.dataset.focusKey = `${key}:save-shortcut`;
        shortcut.onclick = () => {
          close();
          onSaveShortcut({ prompt: turn.goal, replayPath, resultSchema: turn.resultSchema });
        };
        actions.appendChild(shortcut);
      }
      const script = element(doc, 'button', 'btn btn-secondary btn-sm history-save-script', t('history.saveScript'));
      script.type = 'button';
      script.dataset.focusKey = `${key}:save-script`;
      script.onclick = downloadScript;
      actions.appendChild(script);
      section.appendChild(actions);
    }
    if (turn.structured?.ok === false) {
      const reason = typeof turn.structured.reason === 'string' ? turn.structured.reason : '';
      const badge = element(doc, 'div', 'turn-schema-error', reason ? `${t('turn.schemaValidationFailed')}: ${reason}` : t('turn.schemaValidationFailed'));
      badge.setAttribute('role', 'status');
      section.appendChild(badge);
    }
    if (turn.result) {
      if (turn.outcome === 'done') {
        const answer = element(doc, 'div', 'turn-answer');
        answer.replaceChildren(renderMarkdown(turn.result, doc));
        bindCodeCopyButtons(answer);
        answer.querySelectorAll('a[href], button').forEach((control, index) => {
          control.dataset.focusKey = `${key}:answer:${index}`;
        });
        section.appendChild(answer);
      } else if (turn.outcome === 'incomplete') {
        const error = element(doc, 'div', 'history-turn-error is-markdown');
        error.replaceChildren(renderMarkdown(turn.result, doc));
        bindCodeCopyButtons(error);
        error.querySelectorAll('a[href], button').forEach((control, index) => {
          control.dataset.focusKey = `${key}:answer:${index}`;
        });
        section.appendChild(error);
      } else {
        section.appendChild(element(doc, 'p', 'history-turn-error', turn.result));
      }
    }

    if (turn.steps.length) {
      const steps = element(doc, 'ol', 'step-list');
      const seenSteps = new Set();
      const retryAllowed = canRetryStep();
      for (const entry of turn.steps) {
        const item = renderStep(entry);
        if (Number.isInteger(entry.step) && entry.step > 0 && !seenSteps.has(entry.step)) {
          seenSteps.add(entry.step);
          const retry = element(doc, 'button', 'btn btn-secondary btn-sm history-retry-step', t('history.retryStep'));
          retry.type = 'button';
          retry.dataset.focusKey = `${key}:step:${entry.step}`;
          retry.disabled = !retryAllowed;
          retry.onclick = () => {
            if (!canRetryStep()) return;
            close();
            onRetryStep?.(turn, entry);
          };
          item.appendChild(retry);
        }
        steps.appendChild(item);
      }
      const truncated = turn.stepCount > turn.steps.length ? t('history.lastStepsOnly', { count: turn.steps.length }) : '';
      section.appendChild(buildFold(t('history.stepTimeline', { count: turn.stepCount }) + truncated, steps, `${key}:steps`));
    }

    if (turn.metrics?.steps?.length) {
      const scroll = element(doc, 'div', 'metrics-scroll');
      const table = buildMetricsTable(turn.metrics, doc);
      table.querySelectorAll('tr').forEach((row) => {
        const fold = row.querySelector('details');
        if (!fold) return;
        const tokenKey = `${key}:tokens:${row.parentElement.tagName}:${row.cells[0].textContent}`;
        fold.dataset.foldKey = tokenKey;
        fold.firstElementChild.dataset.focusKey = tokenKey;
      });
      scroll.appendChild(table);
      section.appendChild(buildFold(t('history.stepMetrics'), scroll, `${key}:metrics`));
    }

    if (turn.masked) {
      section.appendChild(element(doc, 'p', 'history-note', t('history.maskedNote')));
    }
    return section;
  }

  function buildComparison(comparison) {
    const section = element(doc, 'section', 'history-comparison');
    section.appendChild(element(doc, 'h4', '', t('history.comparisonTitle')));
    if (comparison?.status === 'changed') {
      const lines = element(doc, 'pre', 'history-comparison-lines');
      lines.style.whiteSpace = 'pre-wrap';
      lines.textContent = comparison.lines.map((line) => `${line.type === 'removed' ? '−' : '+'} ${line.text}`).join('\n');
      section.appendChild(lines);
    } else {
      section.appendChild(element(doc, 'p', 'history-note',
        comparison?.status === 'unchanged' ? t('history.comparisonUnchanged') : t('history.comparisonNone')));
    }
    return section;
  }

  function buildBatchRows(batch) {
    const rows = Array.isArray(batch?.rows) ? batch.rows : [];
    const section = element(doc, 'section', 'history-batch');
    section.appendChild(element(doc, 'h4', 'history-batch-title', t('history.batchRowsTitle', { count: batch.totalRows || rows.length })));
    const listEl = element(doc, 'ol', 'history-batch-rows');
    for (const row of rows) {
      const item = element(doc, 'li', 'history-batch-row');
      const header = element(doc, 'div', 'history-batch-row-head');
      header.appendChild(element(doc, 'span', 'history-batch-index', `#${row.index}`));
      header.appendChild(element(doc, 'span', 'history-batch-input', row.input));
      const label = ['cancelled', 'running', 'interrupted', 'not_started'].includes(row.status)
        ? t(`history.batchRow.${row.status}`) : '';
      const tone = row.outcome || (row.status === 'cancelled' ? 'stopped' : row.status);
      header.appendChild(outcomePill(doc, tone, label));
      item.appendChild(header);
      if (row.result) {
        item.appendChild(element(doc, 'p', row.status === 'done' ? 'history-batch-result' : 'history-turn-error', row.result));
      }
      if (row.threadId) {
        const openRow = element(doc, 'button', 'btn btn-secondary btn-sm history-batch-open', t('history.batchOpenRow'));
        openRow.type = 'button';
        openRow.dataset.focusKey = `batch:${row.index}:${row.threadId}`;
        openRow.onclick = () => showDetail(row.threadId, { batchTrigger: openRow });
        item.appendChild(openRow);
      }
      listEl.appendChild(item);
    }
    section.appendChild(listEl);
    return section;
  }

  function buildDetail(thread) {
    const summary = summarizeThread(thread);
    const wrapper = element(doc, 'div', 'history-detail');

    const head = element(doc, 'div', 'history-detail-head');
    const heading = element(doc, 'h3', 'history-detail-goal', summary.goal);
    heading.tabIndex = -1;
    heading.dataset.focusKey = 'heading';
    head.appendChild(heading);
    const meta = element(doc, 'span', 'history-meta', formatDateTime(summary.startedAt));
    if (summary.scheduled) meta.prepend(element(doc, 'span', 'history-tag', t('history.scheduledTag')));
    if (summary.isBatch) meta.prepend(element(doc, 'span', 'history-tag', t('history.batchTag', { count: summary.batchTotal })));
    head.appendChild(meta);

    const actions = element(doc, 'div', 'history-detail-actions');
    if (!summary.isBatch) {
      const reuse = element(doc, 'button', 'btn btn-secondary btn-sm', t('history.reuse'));
      reuse.type = 'button';
      reuse.dataset.focusKey = 'reuse';
      reuse.onclick = () => {
        close();
        onReuseGoal?.(summary.goal);
      };
      actions.append(reuse);
    }
    if (!thread?.batchMeta && !summary.isBatchChild) {
      const remove = element(doc, 'button', 'btn btn-secondary btn-sm', t('history.delete'));
      remove.type = 'button';
      remove.dataset.focusKey = 'delete';
      remove.onclick = async () => {
        if (!(await removeEntry(summary.id))) return;
        if (isOpen() && openThreadId === summary.id) await showList();
      };
      actions.append(remove);
    }
    head.appendChild(actions);
    const exports = exportActions(async () => {
      const index = await store.prune();
      return store.readExportThreads(index, index.filter(({ id }) => id === thread.id));
    });
    exports.querySelectorAll('button').forEach((button, index) => {
      button.dataset.focusKey = `export:${index}`;
    });
    head.appendChild(exports);
    wrapper.appendChild(head);

    if (thread.batch) wrapper.appendChild(buildBatchRows(thread.batch));
    const turnCounts = new Map();
    for (const turn of thread.turns || []) {
      const stamp = `${turn.startedAt}:${turn.endedAt}`;
      const occurrence = turnCounts.get(stamp) || 0;
      turnCounts.set(stamp, occurrence + 1);
      wrapper.appendChild(buildTurn(turn, `turn:${stamp}:${occurrence}`));
    }
    if (summary.scheduled && summary.outcome === 'done') wrapper.appendChild(buildComparison(thread.comparison));
    return wrapper;
  }

  function renderDetail(thread, { preserve = false, focusKey = 'heading' } = {}) {
    const content = buildDetail(thread);
    const scrollTop = preserve ? detailScroll.scrollTop : 0;
    if (preserve) {
      const expanded = new Set([...detailView.querySelectorAll('details[open][data-fold-key]')]
        .map((fold) => fold.dataset.foldKey));
      for (const fold of content.querySelectorAll('[data-fold-key]')) {
        fold.open = expanded.has(fold.dataset.foldKey);
      }
      const active = doc.activeElement;
      focusKey = detailView.contains(active) ? active.dataset.focusKey || 'heading' : null;
    }
    detailView.replaceChildren(content);
    detailView.classList.remove('hidden');
    detailScroll.scrollTop = scrollTop;
    if (focusKey) {
      const target = [...content.querySelectorAll('[data-focus-key]')]
        .find((control) => control.dataset.focusKey === focusKey);
      focusFirstAvailable(target, content.querySelector('.history-detail-goal'));
      if (!preserve && focusKey !== 'heading') target?.scrollIntoView({ block: 'nearest' });
    }
  }

  async function showList(notice = '') {
    detailSeq += 1;
    openThreadId = null;
    pendingListFocus = listThreadId ? { threadId: listThreadId, action: 'open', index: -1 } : null;
    listThreadId = null;
    batchReturn = null;
    title.textContent = t('history.title');
    detailView.classList.add('hidden');
    detailView.replaceChildren();
    openNotice.textContent = notice;
    openNotice.classList.toggle('hidden', !notice);
    listView.classList.remove('hidden');
    btnClear.classList.remove('hidden');
    search.focus();
    await renderList();
  }

  async function showDetail(id, { listEntry = false, batchTrigger, missingNotice = '', focusKey } = {}) {
    const seq = ++detailSeq;
    pendingDetailSeq = seq;
    const thread = await retainedThread(id, seq).finally(() => {
      if (pendingDetailSeq === seq) pendingDetailSeq = null;
    });
    if (seq !== detailSeq || !isOpen()) return;
    if (!thread) {
      if (batchTrigger?.isConnected) {
        const hint = element(doc, 'span', 'history-batch-missing', t('history.batchRowMissing'));
        hint.setAttribute('role', 'status');
        const restoreFocus = doc.activeElement === batchTrigger;
        batchTrigger.replaceWith(hint);
        if (restoreFocus) focusFirstAvailable(detailView.querySelector('.history-detail-goal'), btnBack);
        return;
      }
      await showList(missingNotice);
      return;
    }
    if (listEntry) listThreadId = id;
    if (batchTrigger) batchReturn = { id: openThreadId, focusKey: batchTrigger.dataset.focusKey };
    openThreadId = id;
    title.textContent = t('history.detailTitle');
    pendingListFocus = null;
    cancelListRender();
    listView.classList.add('hidden');
    btnClear.classList.add('hidden');
    renderDetail(thread, { focusKey });
  }

  function refreshExportActions() {
    const nextExports = exportActions(listExportThreads, true, captureListExportArgs);
    listExports.replaceWith(nextExports);
    listExports = nextExports;
  }

  async function open({ threadId = null, notice = '', trigger = opener } = {}) {
    drawerOpener = trigger;
    drawer.classList.remove('hidden');
    if (copyStatus) {
      copyStatus.textContent = '';
      drawer.append(copyStatus);
    }
    refreshExportActions();
    syncBackgroundInert(drawer);
    onDrawerToggle();
    if (threadId) {
      cancelListRender();
      listThreadId = null;
      batchReturn = null;
      openThreadId = null;
      listView.classList.add('hidden');
      detailView.classList.add('hidden');
      btnClear.classList.add('hidden');
      btnBack.focus();
      await showDetail(threadId, { missingNotice: notice });
      return;
    }
    await showList(notice);
  }

  function close() {
    drawer.classList.add('hidden');
    invalidateRetainedIndex();
    pendingListFocus = null;
    cancelListRender();
    list.replaceChildren();
    if (copyStatus) {
      copyStatus.textContent = '';
      copyStatusHome.append(copyStatus);
    }
    openThreadId = null;
    detailSeq += 1;
    syncBackgroundInert(drawer);
    onDrawerToggle();
    focusFirstAvailable(drawerOpener, opener);
    drawerOpener = null;
  }

  async function back() {
    if (batchReturn) {
      const { id, focusKey } = batchReturn;
      batchReturn = null;
      await showDetail(id, { focusKey });
    } else if (openThreadId && listThreadId) {
      await showList();
    } else {
      close();
    }
  }

  async function clearAll() {
    if (!confirmClear(t('history.clearConfirm'))) return false;
    if (!(await deleteHistory(() => store.clear()))) return false;
    if (isOpen()) await showList();
    return true;
  }

  search.addEventListener('input', () => {
    pendingListFocus = null;
    cancelListRender();
    searchTimer = setTimeout(renderList, SEARCH_DEBOUNCE_MS);
  });
  outcomeFilter.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-outcome]');
    if (!button) return;
    selectedOutcome = button.dataset.outcome || 'all';
    for (const chip of outcomeFilter.querySelectorAll('button[data-outcome]')) {
      chip.setAttribute('aria-pressed', String(chip.dataset.outcome === selectedOutcome));
    }
    renderList();
  });
  periodFilter.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-period]');
    if (!button) return;
    selectedPeriod = button.dataset.period || 'all';
    for (const chip of periodFilter.querySelectorAll('button[data-period]')) {
      chip.setAttribute('aria-pressed', String(chip.dataset.period === selectedPeriod));
    }
    dateRange.classList.toggle('hidden', selectedPeriod !== 'custom');
    renderList();
  });
  const onDateChange = () => {
    if (selectedPeriod !== 'custom') return;
    renderList();
  };
  dateFrom.addEventListener('change', onDateChange);
  dateTo.addEventListener('change', onDateChange);
  btnBack.onclick = back;
  btnClear.onclick = clearAll;
  drawer.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    }
    trapTabFocus(drawer, event);
  });

  function refreshRetainedHistory() {
    invalidateRetainedIndex();
    refreshVisibleHistory();
  }

  function refreshVisibleHistory() {
    if (!isOpen()) return;
    if (!openThreadId) {
      renderList();
      return;
    }
    if (pendingDetailSeq === detailSeq) return;
    const id = openThreadId;
    const seq = ++detailSeq;
    retainedThread(id, seq).then((thread) => {
      if (seq !== detailSeq || !isOpen() || openThreadId !== id) return;
      if (!thread) {
        showList();
        return;
      }
      renderDetail(thread, { preserve: true });
    });
  }

  subscribeStorageChanges((changes, area) => {
    if (area === 'local' && (changes[HISTORY_INDEX_KEY] || changes.historyMaxDays || changes.historyMaxEntries)) {
      refreshRetainedHistory();
    }
  });

  function syncRetryState() {
    const disabled = !canRetryStep();
    for (const button of detailView.querySelectorAll('.history-retry-step')) {
      button.disabled = disabled;
    }
  }

  function refresh() {
    refreshExportActions();
    if (!isOpen()) return;
    syncDateRangeError();
    if (openThreadId) {
      refreshVisibleHistory();
    } else {
      title.textContent = t('history.title');
      renderList();
    }
    syncRetryState();
  }

  return { open, close, back, clearAll, isOpen, refresh, syncRetryState };
}
