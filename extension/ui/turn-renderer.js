import { STEP_STATUS_KEYS } from '../history/step-presentation.js';
import { replayDownloadAction } from '../history/replay-download.js';
import { bindCodeCopyButtons, copyWithFeedback } from '../ui/copy-feedback.js';
import { serializeAnswerTables } from '../shared/answer-tables.js';
import { isLimitOutcome } from '../shared/limit-outcomes.js';
import { describeTokenSuffix, formatDuration } from '../agent/run-metrics.js';
import { buildMetricsHeader, fillMetricsRows } from '../history/metrics-table.js';
import { findOpenDrawer, focusFirstAvailable, syncConfirmationPendingBanner } from '../ui/drawer-focus.js';
import { shouldAutoScrollChat, shouldReleaseChatFocusHold, shouldShowChatJumpButton } from '../ui/chat-scroll.js';
import { encodeGifInWorker } from '../agent/media/gif-worker-client.js';
import { GIF_FRAME_DELAY_CS, GIF_MAX_FRAMES, rasterizeGifFrames } from '../agent/media/gif-frames.js';
import { assignGifObjectUrl, revokeGifObjectUrl } from '../ui/gif-object-url.js';
import { icon } from '../ui/ui-icons.js';
import { renderMarkdown } from '../ui/markdown.js';
import { tabDomain } from '../ui/tab-picker.js';
import { applyTranslations, numberLocale, t } from '../shared/i18n.js';

const ACTION_ICONS = {
  click: 'pointer',
  double_click: 'pointer',
  right_click: 'pointer',
  click_at: 'pointer',
  drag: 'move',
  hover: 'target',
  type: 'type',
  form_input: 'type',
  press_key: 'keyboard',
  scroll: 'scroll',
  navigate: 'navigate',
  history: 'undo',
  snapshot: 'eye',
  read: 'file',
  extract_table: 'file',
  find: 'search',
  find_search: 'search',
  wait: 'clock',
  javascript: 'code',
  read_console: 'terminal',
  read_network: 'activity',
  list_tools: 'wrench',
  call_tool: 'wrench',
  upload: 'upload',
  dialog: 'message',
  list_tabs: 'list',
  switch_tab: 'swap',
  new_tab: 'tabPlus',
  close_tab: 'x',
  save_pdf: 'download',
  save_download: 'download',
  user_note: 'message',
  timeout: 'clock',
};

const DONE_FALLBACK_MESSAGE = '작업 완료';
const TERMINAL_STEP_ACTIONS = new Set(['done', 'error', 'timeout', 'stall', 'read_limit', 'budget']);

export function createTurnRenderer({ state, dom, services, api }) {
  function describeAction(actionText) {
    const raw = String(actionText || '').trim();
    const [type = '', ...rest] = raw.split(/\s+/);
    const ref = raw.match(/\[Ref ([^\]]+)\]/);
    let detail = rest.join(' ').replace(/\[Ref [^\]]+\]/g, '').replace(/https?:\/\//g, '').trim();
    if (!detail && ref) detail = `ref ${ref[1]}`;
    const actionKey = type.toLowerCase();
    const iconName = ACTION_ICONS[actionKey] || 'zap';
    const verb = ACTION_ICONS[actionKey] ? t(`action.${actionKey}`) : (type || t('action.fallback'));
    return { verb, iconName, detail };
  }

  function formatClock(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  }

  function appendUserMessage(text, imageCount = 0, note = '', forceScroll = true) {
    const div = document.createElement('div');
    div.className = 'user-msg';
    div.textContent = text;
    if (note) {
      const label = document.createElement('div');
      label.className = 'user-msg-note';
      label.textContent = note;
      div.appendChild(label);
    }
    if (imageCount > 0) {
      const imageNote = document.createElement('div');
      imageNote.className = 'user-msg-note';
      imageNote.textContent = t('turn.imageCount', { count: imageCount });
      div.appendChild(imageNote);
    }
    dom.messageStream.appendChild(div);
    scrollChatToBottom(forceScroll);
  }

  function createAssistantTurn(forceScroll = true) {
    const turnCard = document.createElement('section');
    turnCard.className = 'agent-turn is-running';
    turnCard.setAttribute('aria-label', t('turn.aria'));

    turnCard.innerHTML = `
      <div class="sr-only turn-live-status" role="status" aria-live="polite"></div>
      <div class="sr-only turn-live-result" role="status" aria-live="polite"></div>
      <div class="sr-only turn-live-recording" role="status" aria-live="polite"></div>
      <button type="button" class="turn-summary" aria-expanded="true" disabled>
        <span class="turn-summary-icon"><span class="spinner"></span></span>
        <span class="turn-status-text">${t('turn.thinking')}</span>
        <span class="turn-meta">STEP 00 · 0:00</span>
        ${icon('chevronDown', 14, 'turn-chevron')}
      </button>
      <div class="turn-trace">
        <details class="turn-thought hidden">
          <summary><span data-i18n="turn.thoughtSummary"></span> ${icon('chevronRight', 14)}</summary>
          <div class="thought-body"></div>
        </details>
        <ol class="step-list"></ol>
      </div>
      <div class="turn-result"></div>
      <div class="turn-tools hidden">
        <button type="button" class="tool-btn tool-copy" data-i18n-aria-label="turn.copyAnswer" data-i18n-title="turn.copyAnswer">${icon('copy', 16)}</button>
        <button type="button" class="tool-btn tool-copy-table hidden" data-i18n-aria-label="turn.copyTableAria" data-i18n-title="turn.copyTableTitle">${icon('copy', 16)}<span data-i18n="turn.copyTableAria"></span></button>
        <button type="button" class="tool-btn tool-save-csv hidden" data-i18n-aria-label="turn.saveCsvAria" data-i18n-title="turn.saveCsvTitle">${icon('download', 16)}<span data-i18n="turn.saveCsvAria"></span></button>
        <button type="button" class="tool-btn tool-save-extract hidden" data-i18n-aria-label="turn.saveExtractAria" data-i18n-title="turn.saveExtractTitle">${icon('download', 16)}<span data-i18n="turn.saveExtractAria"></span></button>
        <button type="button" class="tool-btn tool-save">${icon('bookmark', 16)}<span data-i18n="turn.saveShortcut"></span></button>
        <button type="button" class="tool-btn tool-recording hidden" data-i18n-aria-label="turn.recording" data-i18n-title="turn.recording" aria-pressed="true">${icon('film', 16)}</button>
        <button type="button" class="tool-btn tool-logs" data-i18n-aria-label="turn.logsAria" data-i18n-title="turn.logsTitle" aria-pressed="false">${icon('terminal', 16)}</button>
      </div>
      <div class="turn-save-notice hidden" role="status"></div>
      <div class="turn-recording hidden">
        <button type="button" class="recording-thumb" data-i18n-aria-label="turn.recordingEnlarge" data-i18n-title="turn.enlarge"><img class="run-gif" data-i18n-alt="turn.recording" hidden /></button>
        <div class="recording-info">
          <span class="recording-title" data-i18n="turn.recording"></span>
          <span class="recording-meta"></span>
          <span class="recording-omission hidden" data-i18n="turn.recordingFramesOmitted"></span>
        </div>
        <button type="button" class="tool-btn recording-play hidden"><span data-i18n="turn.recordingPlay"></span></button>
        <button type="button" class="icon-btn recording-download" data-i18n-aria-label="turn.recordingSave" data-i18n-title="turn.recordingSave">${icon('download', 16)}</button>
      </div>
      <div class="turn-logs hidden">
        <div class="log-label">Steps</div>
        <div class="metrics-scroll">
          <table class="step-metrics">
            <tbody></tbody>
            <tfoot></tfoot>
          </table>
        </div>
        <div class="log-label">Console</div>
        <pre class="console-log">${t('turn.noLog')}</pre>
        <div class="log-label">Network</div>
        <pre class="network-log">${t('turn.noLog')}</pre>
      </div>
    `;

    applyTranslations(turnCard);
    turnCard.querySelector('.step-metrics').prepend(buildMetricsHeader());
    dom.messageStream.appendChild(turnCard);
    scrollChatToBottom(forceScroll);

    const turn = {
      card: turnCard,
      summary: turnCard.querySelector('.turn-summary'),
      summaryIcon: turnCard.querySelector('.turn-summary-icon'),
      statusBadge: turnCard.querySelector('.turn-status-text'),
      statusLive: turnCard.querySelector('.turn-live-status'),
      resultLive: turnCard.querySelector('.turn-live-result'),
      metaText: turnCard.querySelector('.turn-meta'),
      trace: turnCard.querySelector('.turn-trace'),
      thoughtDetails: turnCard.querySelector('.turn-thought'),
      thoughtBody: turnCard.querySelector('.thought-body'),
      actionTimeline: turnCard.querySelector('.step-list'),
      cardsContainer: turnCard.querySelector('.turn-result'),
      tools: turnCard.querySelector('.turn-tools'),
      saveNotice: turnCard.querySelector('.turn-save-notice'),
      recording: turnCard.querySelector('.turn-recording'),
      recordingMeta: turnCard.querySelector('.recording-meta'),
      logs: turnCard.querySelector('.turn-logs'),
      consolePre: turnCard.querySelector('.console-log'),
      metricsBody: turnCard.querySelector('.step-metrics tbody'),
      metricsFoot: turnCard.querySelector('.step-metrics tfoot'),
      metrics: null,
      runMetrics: null,
      historySteps: [],
      errorText: '',
      networkPre: turnCard.querySelector('.network-log'),
      gifImg: turnCard.querySelector('.run-gif'),
      gifFrames: [],
      gifFramesOmitted: false,
      gifBlob: null,
      gifPreview: '',
      answerText: '',
      structured: null,
      extractDownload: null,
      replayPath: null,
      startedAt: Date.now(),
      step: 0,
      stepCount: 0,
      outcome: null,
      isComplete: false,
      finished: false,
      timer: null,
    };
    services.turnsByLogs.set(turn.logs, turn);
    turn.timer = setInterval(() => updateTurnMeta(turn), 1000);
    wireTurnControls(turn);
    return turn;
  }

  function wireTurnControls(turn) {
    const copyBtn = turn.tools.querySelector('.tool-copy');
    copyBtn.onclick = () => copyWithFeedback(copyBtn, turn.answerText || turn.errorText || '', 16);
    const copyTableBtn = turn.tools.querySelector('.tool-copy-table');
    copyTableBtn.onclick = () => {
      if (turn.doneCard?.querySelector('table')) {
        return copyWithFeedback(copyTableBtn, serializeAnswerTables(turn.doneCard, '\t'), 16);
      }
    };
    turn.tools.querySelector('.tool-save-csv').onclick = () => {
      if (!turn.doneCard?.querySelector('table')) return;
      const csv = serializeAnswerTables(turn.doneCard, ',');
      downloadBlob(new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' }), `agy-tables-${Date.now()}.csv`);
    };
    const saveExtractBtn = turn.tools.querySelector('.tool-save-extract');
    saveExtractBtn.onclick = () => saveExtractedResult(turn, saveExtractBtn);

    turn.tools.querySelector('.tool-save').onclick = (event) => api.openShortcutForm({
      prompt: turn.goal || state.currentAgentLoop?.goal || '',
      replayPath: turn.replayPath,
      resultSchema: turn.resumeFrom?.resultSchema || null,
      trigger: event.currentTarget,
    });

    const recordingBtn = turn.tools.querySelector('.tool-recording');
    recordingBtn.onclick = () => togglePanel(recordingBtn, turn.recording);
    const logsBtn = turn.tools.querySelector('.tool-logs');
    logsBtn.onclick = () => {
      if (turn.logs.classList.contains('hidden') && turn.runMetrics) {
        fillMetricsRows(turn.metricsBody, turn.metricsFoot, turn.runMetrics);
      }
      togglePanel(logsBtn, turn.logs);
    };

    turn.card.querySelector('.recording-thumb').onclick = () => {
      turn.recording.classList.toggle('is-expanded');
    };
    const playBtn = turn.recording.querySelector('.recording-play');
    const playLabel = playBtn.firstElementChild;
    playBtn.onclick = () => {
      if (!turn.gifBlob || !turn.gifPreview) return;
      const playing = turn.gifImg.src !== turn.gifPreview;
      if (playing) {
        revokeGifObjectUrl(turn.gifImg);
        turn.gifImg.src = turn.gifPreview;
      } else {
        assignGifObjectUrl(turn.gifImg, turn.gifBlob);
      }
      playLabel.dataset.i18n = playing ? 'turn.recordingPlay' : 'turn.recordingStop';
      applyTranslations(playBtn);
    };
    turn.card.querySelector('.recording-download').onclick = () => {
      if (turn.gifBlob) downloadBlob(turn.gifBlob, `agy-run-${Date.now()}.gif`);
    };

    turn.summary.onclick = () => {
      if (turn.summary.disabled) return;
      setTraceOpen(turn, turn.summary.getAttribute('aria-expanded') !== 'true');
    };
  }

  function syncTableTools(turn) {
    const hasTable = Boolean(turn.doneCard?.querySelector('table'));
    for (const button of turn.tools.querySelectorAll('.tool-copy-table, .tool-save-csv')) {
      button.classList.toggle('hidden', !hasTable);
    }
  }

  function showExtractSaveTool(turn, loop) {
    turn.extractDownload = turn.outcome === 'done' ? loop?.downloads?.completedDownload(api.refreshSecretVault) : null;
    if (!turn.extractDownload) return;
    turn.tools.querySelector('.tool-save-extract').classList.remove('hidden');
    state.visibleExtractSaveTurn = turn;
  }

  function hideExtractSaveTools() {
    const turn = state.visibleExtractSaveTurn;
    if (!turn) return;
    turn.extractDownload = null;
    turn.tools.querySelector('.tool-save-extract').classList.add('hidden');
    state.visibleExtractSaveTurn = null;
  }

  function formatExtractTime(ms) {
    return new Date(ms).toLocaleTimeString(numberLocale(), { hour: '2-digit', minute: '2-digit' });
  }

  function saveExtractMessage(result, storedAt) {
    if (result?.ok) return t('turn.saveExtractDone', { time: formatExtractTime(storedAt) });
    if (result?.reason === 'no_source_result') return t(result.detail ? 'turn.saveExtractPageChanged' : 'turn.saveExtractNoSource');
    if (result?.reason === 'tab_closed') return t('turn.saveExtractTabClosed');
    if (result?.reason === 'incomplete_source') return t('turn.saveExtractIncomplete');
    if (result?.reason === 'secret_values_registered') return t('turn.saveExtractSecret');
    if (result?.reason === 'size_limit_exceeded') return t('turn.saveExtractTooLarge');
    return t('turn.saveExtractFailed');
  }

  async function saveExtractedResult(turn, button) {
    const download = turn.extractDownload;
    if (!download || state.runActive || state.currentAgentLoop?.isRunning) return;
    button.disabled = true;
    try {
      const result = await download.save();
      if (state.visibleExtractSaveTurn === turn && ['no_source_result', 'tab_closed', 'secret_values_registered'].includes(result.reason)) {
        hideExtractSaveTools();
      }
      turn.saveNotice.textContent = saveExtractMessage(result, download.storedAt);
    } catch {
      turn.saveNotice.textContent = saveExtractMessage();
    } finally {
      turn.saveNotice.classList.remove('hidden');
      button.disabled = false;
    }
  }

  function renderAnswer(container, message) {
    container.replaceChildren(renderMarkdown(message, document));
    bindCodeCopyButtons(container);
  }

  function togglePanel(button, panel) {
    const open = panel.classList.toggle('hidden') === false;
    button.setAttribute('aria-pressed', String(open));
    if (open) panel.scrollIntoView({ block: 'nearest', behavior: services.reducedMotion.matches ? 'instant' : 'smooth' });
  }

  function setTraceOpen(turn, open) {
    turn.summary.setAttribute('aria-expanded', String(open));
    turn.trace.classList.toggle('hidden', !open);
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function writeTurnStatus(turn, text) {
    turn.statusBadge.textContent = text;
    turn.statusLive.textContent = text;
  }

  function setTurnStatus(turn, text) {
    if (!turn?.statusBadge || turn.finished || !text) return;
    writeTurnStatus(turn, text);
  }

  function updateTurnMeta(turn) {
    if (!turn?.metaText || turn.finished) return;
    const tokens = describeTokenSuffix(turn.metrics);
    turn.metaText.textContent = `STEP ${String(turn.step).padStart(2, '0')} · ${formatClock(Date.now() - turn.startedAt)}${tokens ? ` · ${tokens}` : ''}`;
  }

  function createTurnMetricsRenderer(turn) {
    return (metrics) => renderRunMetrics(turn, metrics);
  }

  function renderRunMetrics(turn, metrics) {
    if (!turn?.metricsBody || !metrics) return;
    turn.metrics = metrics.totals;
    turn.runMetrics = {
      ...metrics,
      steps: metrics.steps.map((step) => ({ ...step, usage: step.usage ? { ...step.usage } : null })),
    };
    if (!turn.logs.classList.contains('hidden')) fillMetricsRows(turn.metricsBody, turn.metricsFoot, metrics);
    if (turn.finished) renderFinishedTurnStatus(turn);
    else updateTurnMeta(turn);
    if (turn.historyRecord) {
      services.runHistoryStore.updateTurnMetrics(turn.historyRecord.threadId, turn.historyRecord.startedAt, turn.runMetrics).catch(() => {});
    }
  }

  function renderFinishedTurnStatus(turn) {
    const steps = turn.stepCount;
    const outcome = turn.outcome || 'error';
    const elapsed = turn.finishedElapsed;
    const tokenNote = describeTokenSuffix(turn.metrics);
    const suffix = tokenNote ? ` · ${tokenNote}` : '';
    const stepsLabel = t(steps === 1 ? 'turn.steps.one' : 'turn.steps.other', { steps });
    let summaryText;
    if (outcome === 'done') {
      summaryText = steps ? t('turn.summaryDone', { steps: stepsLabel, elapsed, suffix }) : t('turn.summaryDoneNoSteps', { elapsed });
    } else {
      let label;
      if (outcome === 'stopped') label = t('turn.stoppedLabel');
      else if (outcome === 'paused' || outcome === 'needs_confirm') label = turn.failureLabel || t(`outcome.${outcome}`);
      else label = turn.failureLabel || t('turn.abortedLabel');
      summaryText = steps ? t('turn.summaryLabeled', { steps: stepsLabel, label, suffix }) : label;
    }
    if (turn.statusBadge.textContent !== summaryText) writeTurnStatus(turn, summaryText);
  }

  function finishTurn(turn) {
    if (!turn || turn.finished) return;
    turn.finished = true;
    turn.finishedElapsed = formatDuration(Date.now() - turn.startedAt);
    clearInterval(turn.timer);
    turn.card.classList.remove('is-running');

    const steps = turn.stepCount;
    const outcome = turn.outcome || 'error';
    let summaryIcon = 'alert';
    if (outcome === 'done') summaryIcon = 'check';
    else if (outcome === 'stopped') summaryIcon = 'stop';
    else if (outcome === 'paused' || outcome === 'needs_confirm') summaryIcon = 'info';
    turn.summaryIcon.innerHTML = icon(summaryIcon, 14);
    turn.summaryIcon.dataset.tone = outcome;
    renderFinishedTurnStatus(turn);

    const hasTrace = steps > 0 || !turn.thoughtDetails.classList.contains('hidden');
    if (hasTrace) {
      turn.card.classList.add('is-collapsible');
      turn.summary.disabled = false;
      setTraceOpen(turn, outcome !== 'done');
    } else {
      turn.summary.classList.add('hidden');
      turn.trace.classList.add('hidden');
    }

    const done = outcome === 'done';
    const canCopy = done || (outcome === 'incomplete' && Boolean(turn.errorText));
    turn.tools.querySelector('.tool-copy').classList.toggle('hidden', !canCopy);
    turn.tools.querySelector('.tool-save').classList.toggle('hidden', !done);
    const downloadScript = done && turn.replayPath && !turn.tools.querySelector('.tool-save-script')
      ? replayDownloadAction(turn.replayPath, { downloadBlob, stoppedMessageKey: 'turn.saveScriptStopped' })
      : null;
    if (downloadScript) {
      const scriptBtn = document.createElement('button');
      scriptBtn.type = 'button';
      scriptBtn.className = 'tool-btn tool-save-script';
      scriptBtn.innerHTML = `${icon('code', 16)}<span data-i18n="turn.saveScript"></span>`;
      applyTranslations(scriptBtn);
      scriptBtn.onclick = downloadScript;
      turn.tools.querySelector('.tool-save').after(scriptBtn);
    }
    if (canCopy || steps > 0) turn.tools.classList.remove('hidden');
  }

  function updateRunView(view, turn) {
    if (!turn || !view) return;
    if (view.consoleText && turn.consolePre) turn.consolePre.textContent = state.secretVault.redact(view.consoleText);
    if (view.networkText && turn.networkPre) turn.networkPre.textContent = state.secretVault.redact(view.networkText);
    if (!view.screenshot || turn.gifFrames.at(-1) === view.screenshot) return;
    if (turn.gifFrames.length < GIF_MAX_FRAMES) {
      turn.gifFrames.push(view.screenshot);
    } else {
      turn.gifFrames[GIF_MAX_FRAMES - 1] = view.screenshot;
      turn.gifFramesOmitted = true;
    }
  }

  async function finishRunGif(turn) {
    const frames = turn?.gifFrames || [];
    if (!frames.length || !turn.gifImg || !turn.card.isConnected) {
      if (turn?.gifFrames) turn.gifFrames = [];
      return;
    }
    turn.gifFrames = [];
    try {
      let firstFrame;
      const encoded = await rasterizeGifFrames(frames, { onFrame: (frame) => { firstFrame ??= frame; } });
      if (!encoded.length) return;
      const bytes = await encodeGifInWorker(encoded, { delayCs: GIF_FRAME_DELAY_CS });
      if (!turn.card.isConnected) return;
      const blob = new Blob([bytes], { type: 'image/gif' });
      if (services.reducedMotion.matches) {
        turn.gifPreview = `data:image/jpeg;base64,${firstFrame}`;
        turn.gifImg.src = turn.gifPreview;
        turn.gifImg.hidden = false;
        turn.recording.querySelector('.recording-play').classList.remove('hidden');
      } else {
        assignGifObjectUrl(turn.gifImg, blob);
      }
      turn.gifBlob = blob;
      turn.recordingMeta.textContent = `GIF · ${encoded.length} FRAMES`;
      if (turn.gifFramesOmitted) {
        turn.recording.querySelector('.recording-omission').classList.remove('hidden');
        turn.card.querySelector('.turn-live-recording').textContent = t('turn.recordingFramesOmitted');
      }
      turn.recording.classList.remove('hidden');
      turn.tools.classList.remove('hidden');
      turn.tools.querySelector('.tool-recording').classList.remove('hidden');
    } catch {}
  }

  function attachStepShot(turn, entry) {
    if (!entry?.screenshot) return;
    const details = turn.thoughtDetails;
    let img = services.stepShots.get(details);
    if (!img) {
      if (services.stepShots.size === services.STEP_SHOT_LIMIT) {
        const [oldDetails, oldImage] = services.stepShots.entries().next().value;
        services.stepShots.delete(oldDetails);
        oldImage.removeAttribute('src');
        oldImage.remove();
        if (!oldDetails.querySelector('.thought-body').firstChild) oldDetails.classList.add('hidden');
      }
      img = document.createElement('img');
      img.className = 'step-shot';
      img.alt = t('step.alt');
      details.appendChild(img);
      services.stepShots.set(details, img);
    }
    details.classList.remove('hidden');
    img.src = `data:image/jpeg;base64,${entry.screenshot}`;
  }

  function appendThought(turn, line) {
    const body = turn.thoughtBody;
    body.append(body.firstChild ? `\n${line}` : line);
    turn.thoughtDetails.classList.remove('hidden');
  }

  function buildStepItem(entry) {
    const { verb, iconName, detail } = describeAction(entry.action);
    const failed = entry.badge === 'blocked';
    const status = entry.status;
    const statusKey = !status ? 'step.retry' : Object.hasOwn(STEP_STATUS_KEYS, status) ? STEP_STATUS_KEYS[status] : '';
    const retrying = failed && statusKey === 'step.retry';
    const item = document.createElement('li');
    item.className = failed ? `step is-failed${retrying ? '' : ' is-fatal'}` : 'step';
    item.innerHTML = `
      <span class="step-icon">${icon(failed ? 'alert' : iconName, 15)}</span>
      <div class="step-body">
        <div class="step-head">
          <span class="step-verb">${escapeHtml(verb)}</span>
          ${detail ? `<span class="step-target" title="${escapeHtml(detail)}">${escapeHtml(detail)}</span>` : ''}
        </div>
        ${entry.reason ? `<div class="step-reason">${escapeHtml(entry.reason)}</div>` : ''}
      </div>
      ${failed || statusKey === 'step.status.downloadUnconfirmed'
        ? `<span class="step-tag">${escapeHtml(statusKey ? t(statusKey) : status)}</span>`
        : `<span class="step-state" title="${t('step.done')}">${icon('check', 14)}</span>`}
    `;
    return item;
  }

  function redactStepEntry(entry) {
    return {
      ...entry,
      action: state.secretVault.redact(entry.action),
      reason: state.secretVault.redact(entry.reason),
      thought: state.secretVault.redact(entry.thought),
      message: state.secretVault.redact(entry.message),
      ...(entry.notice ? { notice: state.secretVault.redact(entry.notice) } : {}),
    };
  }

  function handleStepLog(rawEntry, turn) {
    if (!turn) return;
    const entry = redactStepEntry(rawEntry);
    attachStepShot(turn, entry);

    const thoughtText = entry.thought || (entry.badge !== 'done' && entry.action !== 'done' ? entry.reason : '');
    if (thoughtText && entry.action !== 'user_note') {
      appendThought(turn, `Step ${entry.step} · ${thoughtText}`);
    }

    if (entry.badge === 'done') {
      renderInThreadDone(entry.message || entry.reason || t('turn.doneFallback'), turn, entry.followups, entry.structured, entry.notice);
      return;
    }
    if (entry.action === 'done') return;

    if (!entry.observationOnly && !TERMINAL_STEP_ACTIONS.has(entry.action) && entry.action !== 'user_note') {
      turn.historySteps.push({
        step: entry.step,
        action: entry.action,
        reason: entry.reason,
        ...(entry.inputValue ? { inputValue: state.secretVault.redact(entry.inputValue) } : {}),
        badge: entry.badge,
        status: entry.status,
      });
      turn.step = entry.step || turn.step;
      turn.stepCount += 1;
      updateTurnMeta(turn);
    }
    turn.actionTimeline.appendChild(buildStepItem(entry));
    scrollChatToBottom();
  }

  function showBusySubmitRefusal(goal, note = '', forceScroll = true) {
    showSubmitRefusal(goal, t('refuse.busy'), {
      badge: t('refuse.busyBadge'),
      title: t('refuse.busyTitle'),
      tone: 'neutral',
      note,
      forceScroll,
    });
  }


  function showSubmitRefusal(goal, message, options) {
    if (dom.welcomeHero) dom.welcomeHero.classList.add('hidden');
    api.hideSlashPopup();
    const forceScroll = options?.forceScroll !== false;
    if (goal) appendUserMessage(goal, 0, options?.note || '', forceScroll);
    const turn = createAssistantTurn(forceScroll);
    renderInThreadError(message, turn, options);
    finishTurn(turn);
  }

  function renderFollowups(turn, followups) {
    if (turn.followupsEl || !Array.isArray(followups)) return;
    const items = followups
      .filter((item) => typeof item === 'string' && item.trim())
      .slice(0, 3)
      .map((item) => state.secretVault.redact(item.trim()));
    if (!items.length) return;
    const list = document.createElement('div');
    list.className = 'suggestions followups';
    for (const text of items) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'suggestion';
      chip.textContent = text;
      chip.onclick = () => {
        api.clearComposerRetry();
        dom.promptInput.value = text;
        dom.promptInput.dispatchEvent(new Event('input', { bubbles: true }));
        dom.promptInput.focus();
      };
      list.appendChild(chip);
    }
    turn.followupsEl = list;
    turn.cardsContainer.appendChild(list);
  }

  function renderSchemaFailureBadge(turn, structured) {
    if (!structured || structured.ok !== false) return;
    if (turn.cardsContainer.querySelector('.turn-schema-error')) return;
    const badge = document.createElement('div');
    badge.className = 'turn-schema-error';
    badge.setAttribute('role', 'status');
    badge.textContent = structured.reason
      ? `${t('turn.schemaValidationFailed')}: ${state.secretVault.redact(structured.reason)}`
      : t('turn.schemaValidationFailed');
    turn.cardsContainer.insertBefore(badge, turn.doneCard || null);
  }

  function renderDoneNotice(turn, notice, message) {
    const text = typeof notice === 'string' ? state.secretVault.redact(notice.trim()) : '';
    if (!text || (typeof message === 'string' && message.includes(text))) return;
    if (turn.cardsContainer.querySelector('.turn-done-notice')) return;
    const el = document.createElement('div');
    el.className = 'turn-done-notice';
    el.setAttribute('role', 'status');
    el.textContent = text;
    turn.cardsContainer.insertBefore(el, turn.doneCard?.nextSibling || null);
  }

  function renderInThreadDone(message, turn, followups, structured, notice) {
    message = state.secretVault.redact(message);
    if (structured !== undefined) turn.structured = structured;
    if (turn.doneCard) {
      if (message && message !== DONE_FALLBACK_MESSAGE && message !== t('turn.doneFallback')) {
        renderAnswer(turn.doneCard, message);
        syncTableTools(turn);
        turn.answerText = message;
        turn.resultLive.textContent = turn.doneCard.textContent;
      }
      renderSchemaFailureBadge(turn, structured);
      renderDoneNotice(turn, notice, message);
      renderFollowups(turn, followups);
      return;
    }
    if (turn.isComplete) return;
    turn.isComplete = true;
    turn.outcome = 'done';

    const answer = document.createElement('div');
    answer.className = 'turn-answer';
    renderAnswer(answer, message);
    turn.answerText = message;
    turn.doneCard = answer;
    turn.cardsContainer.appendChild(answer);
    renderSchemaFailureBadge(turn, structured);
    renderDoneNotice(turn, notice, message);
    syncTableTools(turn);
    renderFollowups(turn, followups);
    turn.resultLive.textContent = answer.textContent;
    scrollChatToBottom();
  }


  function linkConfirmationCardDescription(card) {
    const id = `confirm-card-${++state.confirmationCardSequence}`;
    const title = card.querySelector('.confirm-card-title');
    const description = card.querySelector('.confirm-card-meta');
    title.id = `${id}-title`;
    description.id = `${id}-description`;
    card.setAttribute('aria-labelledby', title.id);
    card.setAttribute('aria-describedby', description.id);
  }

  function restoreConfirmationFocus(target) {
    if (target && target !== document.body && target.isConnected && !target.matches(':disabled') && !target.closest('.hidden,[hidden]')) {
      target.focus();
      if (document.activeElement === target) return;
    }
    dom.promptInput.focus();
  }

  function renderConfirmationPendingBanner() {
    syncConfirmationPendingBanner(
      [...document.querySelectorAll('[data-confirmation-pending-banner]')].map((root) => ({
        root,
        text: root.querySelector('[data-confirmation-pending-text]'),
        button: root.querySelector('[data-confirmation-pending-jump]'),
      })),
      state.pendingConfirmation
        ? { text: t(state.pendingConfirmation.textKey), onJump: jumpToPendingConfirmation }
        : null,
    );
  }

  function jumpToPendingConfirmation() {
    const pending = state.pendingConfirmation;
    if (!pending) return;
    if (!dom.settingsDrawer.classList.contains('hidden')) api.closeSettingsDrawer();
    if (services.historyView.isOpen()) services.historyView.close();
    pending.card.scrollIntoView({ block: 'nearest' });
    pending.safeButton.scrollIntoView({ block: 'nearest' });
    focusFirstAvailable(pending.safeButton);
  }

  function requestConfirmationDecision(turn, card, { textKey, safeDecision, signal, decisionLabels, onDecision }) {
    const returnFocus = document.activeElement;
    setTurnStatus(turn, t(textKey));
    linkConfirmationCardDescription(card);
    turn.cardsContainer.appendChild(card);
    scrollChatToBottom(true);
    const safeButton = card.querySelector(`[data-decision="${safeDecision}"]`);
    const pending = { textKey, card, safeButton };
    state.pendingConfirmation = pending;
    renderConfirmationPendingBanner();
    if (!findOpenDrawer(dom.settingsDrawer.parentElement)) safeButton.focus();
    const buttons = card.querySelectorAll('button[data-decision]');
    const statusEl = card.querySelector('.confirm-card-status');
    return new Promise((resolve) => {
      const stopNotice = api.armInteractiveConfirmNotice(pending, signal);
      let settled = false;
      const settle = (decision) => {
        if (settled) return;
        settled = true;
        stopNotice();
        if (state.pendingConfirmation === pending) state.pendingConfirmation = null;
        renderConfirmationPendingBanner();
        signal?.removeEventListener('abort', onAbort);
        if (decision === 'paused') {
          card.remove();
          dom.promptInput.focus();
          resolve(decision);
          return;
        }
        card.classList.add('is-resolved');
        for (const button of buttons) button.disabled = true;
        statusEl.textContent = decisionLabels[decision];
        statusEl.classList.remove('hidden');
        onDecision?.(decision);
        card.removeAttribute('role');
        card.removeAttribute('aria-labelledby');
        card.removeAttribute('aria-describedby');
        restoreConfirmationFocus(returnFocus);
        resolve(decision);
      };
      const onAbort = () => settle(signal.reason === 'paused' ? 'paused' : 'stop');
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      for (const button of buttons) {
        button.addEventListener('click', () => settle(button.dataset.decision));
      }
    });
  }

  function confirmationButton(decision, label, variant = 'secondary') {
    return `<button type="button" class="btn btn-${variant} btn-sm" data-decision="${decision}">${escapeHtml(label)}</button>`;
  }

  function createConfirmationCard({ title, meta, actions, review = '' }) {
    const card = document.createElement('div');
    card.className = 'confirm-card';
    card.setAttribute('role', 'alertdialog');
    card.innerHTML = `
      <div class="confirm-card-head">
        <span class="confirm-card-icon">${icon('alert', 14)}</span>
        <div class="confirm-card-body">
          <div class="confirm-card-title">${escapeHtml(title)}</div>
          <div class="confirm-card-meta">${meta}</div>
        </div>
      </div>
      ${review}
      <div class="confirm-card-actions">${actions}</div>
      <div class="confirm-card-status hidden" role="status" aria-live="polite" aria-atomic="true"></div>
    `;
    return card;
  }

  function promptUserPlanConfirmation(turn, plan) {
    const goalText = state.secretVault.redact(plan.goalSummary || t('plan.unknown'));
    const hostsText = state.secretVault.redact(
      Array.isArray(plan.expectedHosts) && plan.expectedHosts.length
        ? plan.expectedHosts.join(', ')
        : t('plan.unknown'),
    );
    const stepsText = plan.estimatedSteps != null ? String(plan.estimatedSteps) : t('plan.unknown');
    const card = createConfirmationCard({
      title: t('plan.title'),
      meta: `
        <span>${escapeHtml(t('plan.goal'))} ${escapeHtml(goalText)}</span>
        <span>${escapeHtml(t('plan.hosts'))} <span class="confirm-card-host">${escapeHtml(hostsText)}</span></span>
        <span>${escapeHtml(t('plan.steps'))} ${escapeHtml(stepsText)}</span>
        <span class="row-hint">${escapeHtml(t('plan.disclaimer'))}</span>
      `,
      actions: `${confirmationButton('approve', t('plan.approve'), 'primary')}${confirmationButton('stop', t('plan.stop'))}`,
    });

    return requestConfirmationDecision(turn, card, {
      textKey: 'plan.waiting', safeDecision: 'stop', signal: plan.signal,
      decisionLabels: { approve: t('plan.approved'), stop: t('plan.stopped') },
      onDecision: (decision) => { if (decision === 'approve') setTurnStatus(turn, t('plan.running')); },
    });
  }

  function riskyActionReview(info) {
    const review = info?.reviewDetails;
    if (!review) return null;
    const targetSource = String(review.targetSource || t('risk.unknown'));
    let payload;
    if (info.action === 'javascript') {
      payload = `${t('risk.script')}\n${String(review.script ?? '')}`;
    } else if (info.action === 'call_tool') {
      const args = review.hasArgs ? JSON.stringify(review.args, null, 2) : t('risk.noArguments');
      payload = `${t('risk.tool')}: ${String(review.tool || '')}\n\n${t('risk.arguments')}\n${args}`;
    } else {
      return null;
    }
    return {
      targetSource,
      payload,
      copyText: `${t('risk.targetSource')}: ${targetSource}\n\n${payload}`,
    };
  }

  function promptUserRiskyConfirmation(turn, info) {
    const actionText = state.secretVault.redact(info.detail ? `${info.actionLabel} — ${info.detail}` : info.actionLabel);
    const hostText = state.secretVault.redact(info.targetHost || t('risk.unknown'));
    const review = riskyActionReview(info);
    const isUnverified = info.kind === 'unverified_destination';
    const canAllow = !isUnverified;
    const canSkip = info.action !== 'observe_origin';
    const actions = [
      canAllow ? confirmationButton('allow', t('risk.allow'), 'primary') : '',
      canSkip ? confirmationButton('skip', t('risk.skip'), canAllow ? 'secondary' : 'primary') : '',
      confirmationButton('stop', t('risk.stop')),
    ].join('');
    const card = createConfirmationCard({
      title: isUnverified ? t('risk.unverifiedTitle') : t('risk.title'),
      meta: `
        <span class="confirm-card-action">${escapeHtml(t('risk.action'))} ${escapeHtml(actionText)}</span>
        <span>${escapeHtml(t('risk.host'))} <span class="confirm-card-host">${escapeHtml(hostText)}</span></span>
        ${isUnverified ? `<span class="confirm-card-hint">${escapeHtml(t('risk.unverifiedHint'))}</span>` : ''}
      `,
      review: review ? `<details class="confirm-card-review">
        <summary>${escapeHtml(t('risk.details'))}</summary>
        <div class="confirm-card-review-body">
          <div class="confirm-card-review-source">
            <span>${escapeHtml(t('risk.targetSource'))}</span>
            <code class="confirm-card-review-target"></code>
          </div>
          <pre class="confirm-card-review-data"></pre>
          <button type="button" class="btn btn-secondary btn-sm confirm-card-review-copy" data-copy-risk-review>${escapeHtml(t('risk.copyDetails'))}</button>
          <div class="confirm-card-review-status hidden" role="status" aria-live="polite" aria-atomic="true"></div>
        </div>
      </details>` : '',
      actions,
    });

    if (review) {
      card.querySelector('.confirm-card-review-target').textContent = review.targetSource;
      card.querySelector('.confirm-card-review-data').textContent = review.payload;
    }

    const copyStatusEl = card.querySelector('.confirm-card-review-status');
    const copyButton = card.querySelector('[data-copy-risk-review]');
    if (copyButton) {
      copyButton.onclick = async () => {
        copyStatusEl.replaceChildren();
        try {
          if (!navigator.clipboard?.writeText) throw new Error('clipboard_unavailable');
          await navigator.clipboard.writeText(review.copyText);
          copyStatusEl.replaceChildren(t('risk.copied'));
        } catch {
          copyStatusEl.replaceChildren(t('risk.copyFailed'));
        }
        copyStatusEl.classList.remove('hidden');
      };
    }

    const decisionLabels = {
      allow: t('risk.allowed'),
      skip: t('risk.skipped'),
      stop: t('risk.stopped'),
    };
    return requestConfirmationDecision(turn, card, {
      textKey: 'risk.waiting', safeDecision: canSkip ? 'skip' : 'stop', signal: info.signal, decisionLabels,
    });
  }

  function renderInThreadError(errorMessage, turn, options = {}) {
    errorMessage = state.secretVault.redact(errorMessage);
    if (!turn || turn.isComplete) return;
    turn.isComplete = true;
    turn.errorText = String(errorMessage || '');
    const outcome = options.outcome || 'error';
    const limitReached = isLimitOutcome(outcome);
    const promptContinue = limitReached && options.canContinue;
    turn.outcome = limitReached ? (promptContinue ? 'paused' : 'error') : outcome;
    const title = options.title || t(`outcome.${limitReached && !promptContinue ? 'error' : outcome}`);
    turn.failureLabel = options.badge || t(`outcome.${turn.outcome}`);
    const neutral = turn.outcome === 'stopped' || turn.outcome === 'paused' || turn.outcome === 'needs_confirm' || options.tone === 'neutral';
    const markdown = turn.outcome === 'incomplete';

    const row = document.createElement('div');
    row.className = neutral ? 'turn-error is-neutral' : 'turn-error';
    row.setAttribute('role', neutral ? 'status' : 'alert');
    row.innerHTML = `
      <span class="turn-error-icon">${icon(turn.outcome === 'stopped' ? 'stop' : neutral ? 'info' : 'alert', 15)}</span>
      <div class="turn-error-body">
        <span class="turn-error-title">${escapeHtml(title)}</span>
        <div class="turn-error-text${markdown ? ' is-markdown' : ''}">${markdown ? '' : escapeHtml(errorMessage)}</div>
        ${promptContinue ? `<span class="continue-target" aria-live="polite"></span>
          <div class="turn-error-actions" style="margin-top: 8px;">
            <button type="button" class="btn btn-secondary btn-continue-turn" style="padding: 4px 10px; font-size: 12px;">${t('turn.continue')}</button>
            <button type="button" class="btn btn-secondary btn-reselect-continue-tab hidden" style="padding: 4px 10px; font-size: 12px;">${t('turn.reselectTab')}</button>
          </div>` : ''}
      </div>
    `;
    if (markdown) {
      const textEl = row.querySelector('.turn-error-text');
      if (textEl) renderAnswer(textEl, errorMessage);
    }

    turn.cardsContainer.appendChild(row);
    scrollChatToBottom();

    if (promptContinue) {
      const continueBtn = row.querySelector('.btn-continue-turn');
      const reselectBtn = row.querySelector('.btn-reselect-continue-tab');
      const targetLabel = row.querySelector('.continue-target');
      const showTarget = (tab) => {
        const domain = tab ? tabDomain(tab) : '';
        const label = tab?.title ? `${tab.title} · ${domain}` : domain;
        targetLabel.textContent = tab
          ? t('turn.continueTarget', { tab: state.secretVault.redact(label) })
          : t('turn.continueTabUnavailable');
        continueBtn.classList.toggle('hidden', !tab);
        reselectBtn.classList.toggle('hidden', Boolean(tab));
      };
      showTarget(options.resumeTab);
      reselectBtn.onclick = (event) => {
        event.stopPropagation();
        api.closeTabPicker();
        api.openTabPicker({
          targetTabId: turn.resumeFrom.targetTabId,
          returnFocus: continueBtn,
          onSelect: (tab) => {
            if (tab.id !== turn.resumeFrom.targetTabId) {
              turn.resumeFrom.confirmedOrigins = [];
              services.readContinuations.delete(turn.resumeFrom);
            }
            turn.resumeFrom.targetTabId = tab.id;
            showTarget(tab);
          },
        });
      };
      continueBtn.onclick = async () => {
        if (continueBtn.disabled) return;
        continueBtn.disabled = true;
        try {
          const started = await api.handleUserSubmit(t('turn.continuePrompt'), {
            resumeFrom: turn.resumeFrom,
            mcp: options.mcp,
            mcpGoal: options.mcpGoal,
            allowedHosts: turn.resumeFrom.allowedHosts,
            confirmedOrigins: turn.resumeFrom.permissionGeneration === state.readContinuationGeneration
              ? turn.resumeFrom.confirmedOrigins : [],
            resultSchema: turn.resumeFrom.resultSchema,
            onResumeTabUnavailable: () => {
              continueBtn.disabled = false;
              showTarget(null);
              reselectBtn.focus();
            },
          });
          if (!started) continueBtn.disabled = false;
        } catch {
          continueBtn.disabled = false;
        }
      };
    }
  }

  function syncChatJumpButton() {
    if (!dom.btnJumpToBottom) return;
    dom.btnJumpToBottom.classList.toggle('hidden', !shouldShowChatJumpButton({
      following: state.chatFollowingBottom,
      focusHeld: state.chatFocusScrollHeld,
    }));
  }

  function focusInMessageStream() {
    const active = document.activeElement;
    return Boolean(dom.messageStream && active && dom.messageStream.contains(active));
  }

  function releaseChatFocusHold(event) {
    if (!shouldReleaseChatFocusHold({
      focusHeld: state.chatFocusScrollHeld,
      focusTargetInMessages: dom.messageStream.contains(event.relatedTarget),
      focusTargetIsJumpButton: event.relatedTarget === dom.btnJumpToBottom,
    })) return;
    state.chatFocusScrollHeld = false;
    syncChatJumpButton();
  }

  function scrollChatToBottom(force = false) {
    const focusInMessages = focusInMessageStream();
    const follow = shouldAutoScrollChat({
      following: state.chatFollowingBottom,
      focusInMessages,
      force,
    });
    if (!follow) {
      if (focusInMessages) state.chatFocusScrollHeld = true;
      syncChatJumpButton();
      return;
    }
    state.chatFollowingBottom = true;
    state.chatFocusScrollHeld = false;
    syncChatJumpButton();
    state.forceChatScroll ||= force;
    if (state.pendingChatScrollFrame !== null) return;
    state.pendingChatScrollFrame = requestAnimationFrame(() => {
      const force = state.forceChatScroll;
      state.pendingChatScrollFrame = null;
      state.forceChatScroll = false;
      if (!force && !state.chatFollowingBottom) return;
      if (!force && focusInMessageStream()) {
        state.chatFocusScrollHeld = true;
        syncChatJumpButton();
        return;
      }
      dom.chatViewport.scrollTop = dom.chatViewport.scrollHeight;
      state.chatFollowingBottom = true;
      state.chatFocusScrollHeld = false;
      syncChatJumpButton();
    });
  }

  function jumpChatToLatest() {
    const hadFocus = document.activeElement === dom.btnJumpToBottom;
    scrollChatToBottom(true);
    if (hadFocus) dom.promptInput.focus();
  }

  function escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  return {
    appendUserMessage,
    buildStepItem,
    createAssistantTurn,
    createTurnMetricsRenderer,
    downloadBlob,
    escapeHtml,
    finishRunGif,
    finishTurn,
    focusInMessageStream,
    handleStepLog,
    hideExtractSaveTools,
    jumpChatToLatest,
    jumpToPendingConfirmation,
    promptUserPlanConfirmation,
    promptUserRiskyConfirmation,
    releaseChatFocusHold,
    renderConfirmationPendingBanner,
    renderInThreadDone,
    renderInThreadError,
    scrollChatToBottom,
    setTurnStatus,
    showBusySubmitRefusal,
    showExtractSaveTool,
    showSubmitRefusal,
    syncChatJumpButton,
    updateRunView,
  };
}
