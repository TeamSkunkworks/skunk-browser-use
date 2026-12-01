import { bindCodeCopyButtons } from './copy-feedback.js';
import { t } from './i18n.js';
import { icon } from './ui-icons.js';
import { renderMarkdown } from './markdown.js';
import { buildMetricsTable } from './metrics-table.js';
import { describeTokenSuffix, formatDuration } from './agent/run-metrics.js';
import { HISTORY_INDEX_KEY, OUTCOME_LABELS, formatDateTime, outcomeLabel, searchThreads, summarizeThread } from './run-history.js';
import { syncBackgroundInert, trapTabFocus } from './drawer-focus.js';
import { formatHistoryExport } from './history-export.js';

const SEARCH_DEBOUNCE_MS = 150;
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
  const pill = element(doc, 'span', 'history-outcome', label || outcomeLabel(outcome));
  pill.dataset.tone = outcome in OUTCOME_LABELS ? outcome : 'error';
  return pill;
}

export function createHistoryView({
  store,
  elements,
  renderStep,
  onReuseGoal,
  onRetryStep,
  canRetryStep = () => true,
  downloadBlob,
  prepareExport = (threads) => threads,
  confirmExport = (message) => globalThis.confirm(message),
  confirmClear = (message) => globalThis.confirm(message),
  doc = document,
}) {
  const {
    drawer, title, btnBack, btnClear, search, listView, list, openNotice, detailView, detailScroll, opener,
    outcomeFilter, periodFilter, dateRange, dateFrom, dateTo, dateError,
  } = elements;
  const copyStatus = doc.getElementById('copyStatus');
  const copyStatusHome = copyStatus?.parentElement;
  let openThreadId = null;
  let renderSeq = 0;
  let detailSeq = 0;
  let searchTimer = null;
  let expiryTimer = null;
  let expirySeq = 0;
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

  function exportActions(getThreads, listMode = false) {
    const actions = element(doc, 'div', 'history-detail-actions');
    const status = element(doc, 'p', 'history-note');
    status.setAttribute('role', 'status');
    const buttons = ['markdown', 'json'].map((format) => {
      const label = format === 'json' ? t('history.saveJson') : t('history.saveMarkdown');
      const button = element(doc, 'button', 'btn btn-secondary btn-sm', listMode ? t('history.saveResults', { label }) : label);
      button.type = 'button';
      button.onclick = async () => {
        if (!confirmExport(t('history.exportConfirm'))) return;
        buttons.forEach((item) => { item.disabled = true; });
        status.textContent = '';
        try {
          const threads = await getThreads();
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

  async function retainedIndex() {
    const seq = ++expirySeq;
    const { maxDays } = await store.getSettings();
    const index = await store.prune();
    if (seq === expirySeq && isOpen()) {
      clearTimeout(expiryTimer);
      let nextExpiry = Infinity;
      for (const { updatedAt } of index) {
        nextExpiry = Math.min(nextExpiry, Number(updatedAt) + maxDays * DAY_MS + 1);
      }
      if (Number.isFinite(nextExpiry)) {
        expiryTimer = setTimeout(refreshRetainedHistory,
          Math.min(MAX_TIMEOUT_MS, Math.max(1, nextExpiry - Date.now())));
      }
    }
    return index;
  }

  async function retainedThread(id) {
    const index = await retainedIndex();
    return index.some((entry) => entry.id === id) ? store.get(id) : null;
  }

  async function listExportThreads() {
    const summaries = searchThreads(await retainedIndex(), search.value, currentFilters());
    const threads = [];
    for (const summary of summaries) {
      const thread = await store.get(summary.id);
      if (thread) threads.push(thread);
    }
    if (!threads.length) return threads;
    const retainedIds = new Set((await retainedIndex()).map(({ id }) => id));
    return threads.filter(({ id }) => retainedIds.has(id));
  }

  let listExports = exportActions(listExportThreads, true);
  listView.insertBefore(listExports, list);

  function isOpen() {
    return !drawer.classList.contains('hidden');
  }

  async function deleteHistory(operation) {
    try {
      await operation();
      return true;
    } catch {
      globalThis.alert(t('history.deleteFailed'));
      return false;
    }
  }

  function buildListItem(summary) {
    const item = element(doc, 'li', 'history-item');

    const open = element(doc, 'button', 'history-open');
    open.type = 'button';
    open.onclick = () => showDetail(summary.id);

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
    item.append(
      open,
      iconButton(doc, 'trash', t('history.deleteEntry', { goal: summary.goal }), async () => {
        if (!(await deleteHistory(() => store.remove(summary.id)))) return;
        await renderList();
      }),
    );
    return item;
  }

  async function renderList() {
    const seq = ++renderSeq;
    const invalidDates = syncDateRangeError();
    const all = searchThreads(await retainedIndex(), '');
    if (seq !== renderSeq) return;
    const threads = searchThreads(all, search.value, currentFilters());
    list.replaceChildren();
    listExports.querySelectorAll('button').forEach((button) => { button.disabled = !threads.length; });
    if (!threads.length) {
      const emptyText = invalidDates
        ? t('history.emptyDateInvalid')
        : all.length ? t('history.emptySearch') : t('history.emptyAll');
      list.appendChild(element(doc, 'li', 'shortcut-empty', emptyText));
      return;
    }
    for (const thread of threads) list.appendChild(buildListItem(thread));
  }

  function buildFold(label, content) {
    const fold = element(doc, 'details', 'history-fold');
    fold.appendChild(element(doc, 'summary', '', label));
    fold.appendChild(content);
    return fold;
  }

  function buildTurn(turn) {
    const section = element(doc, 'section', 'history-turn');
    section.appendChild(element(doc, 'div', 'user-msg', turn.goal));

    const meta = element(doc, 'div', 'history-turn-meta');
    meta.appendChild(outcomePill(doc, turn.outcome, turn.outcome === 'done' ? '' : turn.label));
    const tokens = describeTokenSuffix(turn.metrics?.totals);
    const parts = [t('history.stepCount', { count: turn.stepCount }), formatDuration(turn.durationMs), tokens, turn.model].filter(Boolean);
    meta.appendChild(element(doc, 'span', 'history-meta', parts.join(' · ')));
    section.appendChild(meta);

    if (turn.result) {
      if (turn.outcome === 'done') {
        const answer = element(doc, 'div', 'turn-answer');
        answer.replaceChildren(renderMarkdown(turn.result, doc));
        bindCodeCopyButtons(answer);
        section.appendChild(answer);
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
      section.appendChild(buildFold(t('history.stepTimeline', { count: turn.stepCount }) + truncated, steps));
    }

    if (turn.metrics?.steps?.length) {
      const scroll = element(doc, 'div', 'metrics-scroll');
      scroll.appendChild(buildMetricsTable(turn.metrics, doc));
      section.appendChild(buildFold(t('history.stepMetrics'), scroll));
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
      const label = row.status === 'cancelled' ? t('history.batchCancelled') : '';
      const tone = row.outcome || (row.status === 'cancelled' ? 'stopped' : row.status);
      header.appendChild(outcomePill(doc, tone, label));
      item.appendChild(header);
      if (row.result) {
        item.appendChild(element(doc, 'p', row.status === 'done' ? 'history-batch-result' : 'history-turn-error', row.result));
      }
      if (row.threadId) {
        const openRow = element(doc, 'button', 'btn btn-secondary btn-sm history-batch-open', t('history.batchOpenRow'));
        openRow.type = 'button';
        openRow.onclick = () => showDetail(row.threadId, openRow);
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
    head.appendChild(element(doc, 'h3', 'history-detail-goal', summary.goal));
    const meta = element(doc, 'span', 'history-meta', formatDateTime(summary.startedAt));
    if (summary.scheduled) meta.prepend(element(doc, 'span', 'history-tag', t('history.scheduledTag')));
    if (summary.isBatch) meta.prepend(element(doc, 'span', 'history-tag', t('history.batchTag', { count: summary.batchTotal })));
    head.appendChild(meta);

    const actions = element(doc, 'div', 'history-detail-actions');
    if (!summary.isBatch) {
      const reuse = element(doc, 'button', 'btn btn-secondary btn-sm', t('history.reuse'));
      reuse.type = 'button';
      reuse.onclick = () => {
        close();
        onReuseGoal?.(summary.goal);
      };
      actions.append(reuse);
    }
    if (!thread?.batchMeta && !summary.isBatchChild) {
      const remove = element(doc, 'button', 'btn btn-secondary btn-sm', t('history.delete'));
      remove.type = 'button';
      remove.onclick = async () => {
        if (!(await deleteHistory(() => store.remove(summary.id)))) return;
        await showList();
      };
      actions.append(remove);
    }
    head.appendChild(actions);
    head.appendChild(exportActions(async () => {
      const current = await retainedThread(thread.id);
      return current ? [current] : [];
    }));
    wrapper.appendChild(head);

    if (thread.batch) wrapper.appendChild(buildBatchRows(thread.batch));
    for (const turn of thread.turns || []) wrapper.appendChild(buildTurn(turn));
    if (summary.scheduled && summary.outcome === 'done') wrapper.appendChild(buildComparison(thread.comparison));
    return wrapper;
  }

  async function showList(notice = '') {
    detailSeq += 1;
    openThreadId = null;
    title.textContent = t('history.title');
    detailView.classList.add('hidden');
    detailView.replaceChildren();
    openNotice.textContent = notice;
    openNotice.classList.toggle('hidden', !notice);
    listView.classList.remove('hidden');
    btnClear.classList.remove('hidden');
    await renderList();
  }

  async function showDetail(id, triggerEl = null, missingNotice = '') {
    const seq = ++detailSeq;
    pendingDetailSeq = seq;
    const thread = await retainedThread(id).finally(() => {
      if (pendingDetailSeq === seq) pendingDetailSeq = null;
    });
    if (seq !== detailSeq || !isOpen()) return;
    if (!thread) {
      if (triggerEl) {
        const hint = element(doc, 'span', 'history-batch-missing', t('history.batchRowMissing'));
        hint.setAttribute('role', 'status');
        triggerEl.replaceWith(hint);
        return;
      }
      await showList(missingNotice);
      return;
    }
    openThreadId = id;
    title.textContent = t('history.detailTitle');
    listView.classList.add('hidden');
    btnClear.classList.add('hidden');
    detailView.replaceChildren(buildDetail(thread));
    detailView.classList.remove('hidden');
    detailScroll.scrollTop = 0;
  }

  function refreshExportActions() {
    const nextExports = exportActions(listExportThreads, true);
    listExports.replaceWith(nextExports);
    listExports = nextExports;
  }

  async function open({ threadId = null, notice = '' } = {}) {
    drawer.classList.remove('hidden');
    if (copyStatus) {
      copyStatus.textContent = '';
      drawer.append(copyStatus);
    }
    refreshExportActions();
    syncBackgroundInert(drawer);
    if (threadId) {
      await showDetail(threadId, null, notice);
      return;
    }
    await showList(notice);
    search.focus();
  }

  function close() {
    drawer.classList.add('hidden');
    expirySeq += 1;
    clearTimeout(expiryTimer);
    if (copyStatus) {
      copyStatus.textContent = '';
      copyStatusHome.append(copyStatus);
    }
    openThreadId = null;
    renderSeq += 1;
    detailSeq += 1;
    syncBackgroundInert(drawer);
    opener?.focus();
  }

  async function back() {
    if (openThreadId) await showList();
    else close();
  }

  async function clearAll() {
    if (!confirmClear(t('history.clearConfirm'))) return false;
    if (!(await deleteHistory(() => store.clear()))) return false;
    if (isOpen()) await showList();
    return true;
  }

  search.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(renderList, SEARCH_DEBOUNCE_MS);
  });
  outcomeFilter.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-outcome]');
    if (!button) return;
    selectedOutcome = button.dataset.outcome || 'all';
    for (const chip of outcomeFilter.querySelectorAll('button[data-outcome]')) {
      chip.setAttribute('aria-pressed', String(chip.dataset.outcome === selectedOutcome));
    }
    clearTimeout(searchTimer);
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
    clearTimeout(searchTimer);
    renderList();
  });
  const onDateChange = () => {
    if (selectedPeriod !== 'custom') return;
    clearTimeout(searchTimer);
    renderList();
  };
  dateFrom.addEventListener('change', onDateChange);
  dateTo.addEventListener('change', onDateChange);
  btnBack.onclick = back;
  btnClear.onclick = clearAll;
  drawer.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') back();
    trapTabFocus(drawer, event);
  });

  function refreshRetainedHistory() {
    if (!isOpen()) return;
    if (!openThreadId) {
      renderList();
      return;
    }
    if (pendingDetailSeq === detailSeq) return;
    const id = openThreadId;
    const seq = ++detailSeq;
    retainedThread(id).then((thread) => {
      if (seq !== detailSeq || !isOpen() || openThreadId !== id) return;
      if (!thread) {
        showList();
        return;
      }
      const scrollTop = detailScroll.scrollTop;
      detailView.replaceChildren(buildDetail(thread));
      detailScroll.scrollTop = scrollTop;
    });
  }

  globalThis.chrome?.storage?.onChanged?.addListener((changes, area) => {
    if (area === 'local' && (changes[HISTORY_INDEX_KEY] || changes.historyMaxDays)) refreshRetainedHistory();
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
      showDetail(openThreadId);
    } else {
      title.textContent = t('history.title');
      renderList();
    }
    syncRetryState();
  }

  return { open, close, back, clearAll, isOpen, refresh, syncRetryState };
}
