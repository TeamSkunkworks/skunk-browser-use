import { bindCodeCopyButtons } from './copy-feedback.js';
import { icon } from './ui-icons.js';
import { renderMarkdown } from './markdown.js';
import { buildMetricsTable } from './metrics-table.js';
import { describeTokenSuffix, formatDuration } from './agent/run-metrics.js';
import { HISTORY_INDEX_KEY, OUTCOME_LABELS, formatDateTime, searchThreads, summarizeThread } from './run-history.js';
import { syncBackgroundInert, trapTabFocus } from './drawer-focus.js';
import { formatHistoryExport } from './history-export.js';

const CLEAR_CONFIRM = '저장된 기록을 모두 삭제할까요? 되돌릴 수 없습니다.';
const EXPORT_CONFIRM = '목표와 답변에는 페이지에서 읽은 개인정보가 포함될 수 있습니다. 저장된 입력값·URL 가림은 유지되지만 파일 공유와 보관에 주의해 주세요. 기록을 내보낼까요?';
const SEARCH_DEBOUNCE_MS = 150;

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
  const fallback = outcome === 'needs_confirm' ? '확인 필요' : OUTCOME_LABELS.error;
  const pill = element(doc, 'span', 'history-outcome', label || OUTCOME_LABELS[outcome] || fallback);
  pill.dataset.tone = outcome === 'needs_confirm' ? 'needs_confirm' : (outcome in OUTCOME_LABELS ? outcome : 'error');
  return pill;
}

export function createHistoryView({
  store,
  elements,
  renderStep,
  onReuseGoal,
  downloadBlob,
  prepareExport = (threads) => threads,
  confirmExport = (message) => globalThis.confirm(message),
  confirmClear = (message) => globalThis.confirm(message),
  doc = document,
}) {
  const {
    drawer, title, btnBack, btnClear, search, listView, list, detailView, detailScroll, opener,
    outcomeFilter, periodFilter, dateRange, dateFrom, dateTo, dateError,
  } = elements;
  let openThreadId = null;
  let renderSeq = 0;
  let detailSeq = 0;
  let searchTimer = null;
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
    dateError.textContent = invalid ? '시작일은 종료일보다 늦을 수 없습니다.' : '';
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
      const label = format === 'json' ? 'JSON 저장' : 'Markdown 저장';
      const button = element(doc, 'button', 'btn btn-secondary btn-sm', listMode ? `검색 결과 ${label}` : label);
      button.type = 'button';
      button.onclick = async () => {
        if (!confirmExport(EXPORT_CONFIRM)) return;
        buttons.forEach((item) => { item.disabled = true; });
        status.textContent = '';
        try {
          const threads = await getThreads();
          if (!threads.length) {
            status.textContent = '내보낼 기록이 없습니다.';
            return;
          }
          const content = formatHistoryExport(prepareExport(threads), format);
          const type = format === 'json' ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8';
          const extension = format === 'json' ? 'json' : 'md';
          downloadBlob(new Blob([content], { type }), `agy-history-${Date.now()}.${extension}`);
        } catch (_) {
          status.textContent = '기록을 내보내지 못했습니다. 다시 시도해 주세요.';
        } finally {
          buttons.forEach((item) => { item.disabled = false; });
        }
      };
      return button;
    });
    actions.append(...buttons, status);
    return actions;
  }

  const listExports = exportActions(async () => {
    const summaries = searchThreads(await store.list(), search.value, currentFilters());
    const threads = [];
    for (const summary of summaries) {
      const thread = await store.get(summary.id);
      if (thread) threads.push(thread);
    }
    return threads;
  }, true);
  listView.insertBefore(listExports, list);

  function isOpen() {
    return !drawer.classList.contains('hidden');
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
      `${summary.stepCount}단계`,
      formatDuration(summary.durationMs),
      summary.turnCount > 1 ? `${summary.turnCount}턴` : '',
    ].filter(Boolean).join(' · ');
    const metaLine = element(doc, 'span', 'history-meta', meta);
    if (summary.scheduled) metaLine.prepend(element(doc, 'span', 'history-tag', '예약'));

    open.append(head, metaLine);
    item.append(
      open,
      iconButton(doc, 'trash', `${summary.goal} 기록 삭제`, async () => {
        await store.remove(summary.id);
        await renderList();
      }),
    );
    return item;
  }

  async function renderList() {
    const seq = ++renderSeq;
    const invalidDates = syncDateRangeError();
    const all = await store.list();
    if (seq !== renderSeq) return;
    const threads = searchThreads(all, search.value, currentFilters());
    list.replaceChildren();
    listExports.querySelectorAll('button').forEach((button) => { button.disabled = !threads.length; });
    if (!threads.length) {
      const emptyText = invalidDates
        ? '시작일이 종료일보다 늦어 표시할 기록이 없습니다.'
        : all.length ? '검색 결과가 없습니다.' : '저장된 기록이 없습니다.';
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
    const parts = [`${turn.stepCount}단계`, formatDuration(turn.durationMs), tokens, turn.model].filter(Boolean);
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
      for (const entry of turn.steps) steps.appendChild(renderStep(entry));
      const truncated = turn.stepCount > turn.steps.length ? ` · 마지막 ${turn.steps.length}개만 저장됨` : '';
      section.appendChild(buildFold(`스텝 타임라인 (${turn.stepCount})${truncated}`, steps));
    }

    if (turn.metrics?.steps?.length) {
      const scroll = element(doc, 'div', 'metrics-scroll');
      scroll.appendChild(buildMetricsTable(turn.metrics, doc));
      section.appendChild(buildFold('스텝별 지표', scroll));
    }

    if (turn.masked) {
      section.appendChild(element(doc, 'p', 'history-note', '입력값은 ••• 로 가려서 저장했어요.'));
    }
    return section;
  }

  function buildComparison(comparison) {
    const section = element(doc, 'section', 'history-comparison');
    section.appendChild(element(doc, 'h4', '', '이전 회차와 비교'));
    if (comparison?.status === 'changed') {
      const lines = element(doc, 'pre', 'history-comparison-lines');
      lines.style.whiteSpace = 'pre-wrap';
      lines.textContent = comparison.lines.map((line) => `${line.type === 'removed' ? '−' : '+'} ${line.text}`).join('\n');
      section.appendChild(lines);
    } else {
      section.appendChild(element(doc, 'p', 'history-note',
        comparison?.status === 'unchanged' ? '변화 없음' : '비교할 이전 회차 없음'));
    }
    return section;
  }

  function buildDetail(thread) {
    const summary = summarizeThread(thread);
    const wrapper = element(doc, 'div', 'history-detail');

    const head = element(doc, 'div', 'history-detail-head');
    head.appendChild(element(doc, 'h3', 'history-detail-goal', summary.goal));
    const meta = element(doc, 'span', 'history-meta', formatDateTime(summary.startedAt));
    if (summary.scheduled) meta.prepend(element(doc, 'span', 'history-tag', '예약'));
    head.appendChild(meta);

    const actions = element(doc, 'div', 'history-detail-actions');
    const reuse = element(doc, 'button', 'btn btn-secondary btn-sm', '입력창에 불러오기');
    reuse.type = 'button';
    reuse.onclick = () => {
      close();
      onReuseGoal?.(summary.goal);
    };
    const remove = element(doc, 'button', 'btn btn-secondary btn-sm', '삭제');
    remove.type = 'button';
    remove.onclick = async () => {
      await store.remove(summary.id);
      await showList();
    };
    actions.append(reuse, remove);
    head.appendChild(actions);
    head.appendChild(exportActions(async () => {
      const current = await store.get(thread.id);
      return current ? [current] : [];
    }));
    wrapper.appendChild(head);

    for (const turn of thread.turns || []) wrapper.appendChild(buildTurn(turn));
    if (summary.scheduled && summary.outcome === 'done') wrapper.appendChild(buildComparison(thread.comparison));
    return wrapper;
  }

  async function showList() {
    detailSeq += 1;
    openThreadId = null;
    title.textContent = '기록';
    detailView.classList.add('hidden');
    detailView.replaceChildren();
    listView.classList.remove('hidden');
    btnClear.classList.remove('hidden');
    await renderList();
  }

  async function showDetail(id) {
    const seq = ++detailSeq;
    const thread = await store.get(id);
    if (seq !== detailSeq || !isOpen()) return;
    if (!thread) {
      await showList();
      return;
    }
    openThreadId = id;
    title.textContent = '상세';
    listView.classList.add('hidden');
    btnClear.classList.add('hidden');
    detailView.replaceChildren(buildDetail(thread));
    detailView.classList.remove('hidden');
    detailScroll.scrollTop = 0;
  }

  async function open({ threadId = null } = {}) {
    drawer.classList.remove('hidden');
    syncBackgroundInert(drawer);
    if (threadId) {
      await showDetail(threadId);
      return;
    }
    await showList();
    search.focus();
  }

  function close() {
    drawer.classList.add('hidden');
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
    if (!confirmClear(CLEAR_CONFIRM)) return false;
    await store.clear();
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

  globalThis.chrome?.storage?.onChanged?.addListener((changes, area) => {
    if (area !== 'local' || !changes[HISTORY_INDEX_KEY] || !isOpen()) return;
    if (!openThreadId) {
      renderList();
      return;
    }
    const id = openThreadId;
    const seq = ++detailSeq;
    store.get(id).then((thread) => {
      if (seq !== detailSeq || !isOpen() || openThreadId !== id) return;
      if (!thread) {
        showList();
        return;
      }
      const scrollTop = detailScroll.scrollTop;
      detailView.replaceChildren(buildDetail(thread));
      detailScroll.scrollTop = scrollTop;
    });
  });

  return { open, close, back, clearAll, isOpen };
}
