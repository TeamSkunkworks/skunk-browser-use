import { BridgeClient } from './bridge-client.js';
import { DomainManager } from './agent/domain-manager.js';
import { BoundaryGuard } from './agent/boundary-guard.js';
import { CdpController } from './agent/cdp-controller.js';
import { SchedulerManager } from './agent/scheduler.js';
import { AgentLoop, describeRunResult } from './agent/agent-loop.js';
import { encodeGif } from './agent/gif-encoder.js';
import { assignGifObjectUrl, revokeGifUrlsUnder } from './gif-object-url.js';
import { createSubmitGate } from './submit-gate.js';
import { slashQuery } from './slash-query.js';
import { headerTabId } from './header-tab.js';
import { createScheduledRunner } from './scheduled-runner.js';

// Top Nav
const globalStatusDot = document.getElementById('globalStatusDot');
const contextIcon = document.getElementById('contextIcon');
const contextHost = document.getElementById('contextHost');
const contextBadge = document.getElementById('contextBadge');
const btnOpenSettings = document.getElementById('btnOpenSettings');

// Chat Viewport
const chatViewport = document.getElementById('chatViewport');
const welcomeHero = document.getElementById('welcomeHero');
const messageStream = document.getElementById('messageStream');
if (messageStream && typeof MutationObserver === 'function') {
  new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.removedNodes) revokeGifUrlsUnder(node);
    }
  }).observe(messageStream, { childList: true, subtree: true });
}

// Bottom Dock
const promptInput = document.getElementById('promptInput');
const btnSend = document.getElementById('btnSend');
const btnStop = document.getElementById('btnStop');
const slashPopup = document.getElementById('slashPopup');
const slashPopupList = document.getElementById('slashPopupList');
const agyMetaText = document.getElementById('agyMetaText');
const stepMetaText = document.getElementById('stepMetaText');

// Settings Drawer
const settingsDrawer = document.getElementById('settingsDrawer');
const btnCloseSettings = document.getElementById('btnCloseSettings');
const bridgeAddrText = document.getElementById('bridgeAddrText');
const agyDrawerBadge = document.getElementById('agyDrawerBadge');
const drawerTokenInput = document.getElementById('drawerTokenInput');
const btnSaveDrawerToken = document.getElementById('btnSaveDrawerToken');
const drawerModelSelect = document.getElementById('drawerModelSelect');
const drawerEffortSelect = document.getElementById('drawerEffortSelect');
const drawerVisionToggle = document.getElementById('drawerVisionToggle');

function modelOptionLabel(id) {
  if (id === 'gemini-3.8-flash-low') return `⚡ ${id} (Fastest)`;
  if (id === 'gemini-3.7-flash-low') return `⚖️ ${id} (Balanced)`;
  if (id === 'claude-sonnet-5-5-medium') return `${id} (Slow)`;
  if (id === 'gemini-3.1-pro-high') return `${id} (Slow)`;
  return id;
}

function preferredModelId(models) {
  const order = ['gemini-3.8-flash-low', 'gemini-3.7-flash-low', 'gemini-3.6-flash-low'];
  return order.find((id) => models.includes(id)) || 'default';
}

const savedShortcutsList = document.getElementById('savedShortcutsList');
const schedCmd = document.getElementById('schedCmd');
const schedTitle = document.getElementById('schedTitle');
const schedPrompt = document.getElementById('schedPrompt');
const schedType = document.getElementById('schedType');
const schedTimeField = document.getElementById('schedTimeField');
const schedTime = document.getElementById('schedTime');
const schedDayOfWeekField = document.getElementById('schedDayOfWeekField');
const schedDayOfWeek = document.getElementById('schedDayOfWeek');
const schedDayOfMonthField = document.getElementById('schedDayOfMonthField');
const schedDayOfMonth = document.getElementById('schedDayOfMonth');
const btnCreateShortcut = document.getElementById('btnCreateShortcut');

// Instances
const domainManager = new DomainManager();
const boundaryGuard = new BoundaryGuard();
const cdpController = new CdpController();
const scheduler = new SchedulerManager();
const bridgeClient = new BridgeClient();

let currentTab = null;
let currentAgentLoop = null;
const submitGate = createSubmitGate();
const scheduledRunner = createScheduledRunner({
  submit: (prompt, opts) => handleUserSubmit(prompt, opts),
});
let runActive = false;
let agyState = { installed: false, loggedIn: false };
let currentTurnElements = null;
let threadTurns = [];

// ==========================================
// Initialization
// ==========================================
async function init() {
  // Load stored settings
  const stored = await chrome.storage.local.get(['bridgeToken', 'preferredModel', 'preferredEffort', 'visionEnabled']);
  let token = stored.bridgeToken;

  if (stored.preferredModel && drawerModelSelect) {
    drawerModelSelect.value = stored.preferredModel;
  }
  if (drawerEffortSelect) {
    drawerEffortSelect.value = stored.preferredEffort || 'low';
  }
  if (drawerVisionToggle) {
    drawerVisionToggle.checked = stored.visionEnabled !== false;
  }

  if (!token) {
    try {
      const resp = await fetch('http://127.0.0.1:8765/token');
      if (resp.ok) {
        const data = await resp.json();
        token = data.token;
        await chrome.storage.local.set({ bridgeToken: token });
      }
    } catch (_) {}
  }

  if (token) {
    drawerTokenInput.value = token;
    bridgeClient.setToken(token);
  }

  await refreshActiveTab();
  await connectBridge();
  setupEventListeners();
}

let reconnectTimer = null;
let reconnectDelayMs = 5000;

function scheduleAutoReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    if (!bridgeClient.isConnected) {
      try {
        if (!bridgeClient.token) {
          const resp = await fetch('http://127.0.0.1:8765/token');
          if (resp.ok) {
            const data = await resp.json();
            if (data.token) {
              bridgeClient.setToken(data.token);
              drawerTokenInput.value = data.token;
              await chrome.storage.local.set({ bridgeToken: data.token });
            }
          }
        }
        await connectBridge(true);
      } catch (_) {}

      if (!bridgeClient.isConnected) {
        // Exponential backoff: 5s -> 10s -> 20s -> max 30s
        reconnectDelayMs = Math.min(reconnectDelayMs * 2, 30000);
        scheduleAutoReconnect();
      } else {
        reconnectDelayMs = 5000;
      }
    }
  }, reconnectDelayMs);
}

async function connectBridge(silent = false) {
  if (!silent) {
    globalStatusDot.className = 'status-indicator-dot warning';
    agyMetaText.textContent = 'Connecting to bridge...';
  }

  try {
    await bridgeClient.connect();
    reconnectDelayMs = 5000;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    globalStatusDot.className = 'status-indicator-dot online';
    bridgeAddrText.textContent = `ws://${bridgeClient.host}:${bridgeClient.port} (연결됨)`;

    await verifyAgyStatus();
  } catch (err) {
    if (!silent) {
      globalStatusDot.className = 'status-indicator-dot offline';
      agyMetaText.textContent = '⚠️ Bridge offline (127.0.0.1:8765)';
      agyDrawerBadge.className = 'setting-value badge';
      agyDrawerBadge.textContent = '브리지 미연결';
      btnSend.disabled = true;
      scheduleAutoReconnect();
    }
  }
}

async function verifyAgyStatus() {
  try {
    const status = await bridgeClient.checkAgyStatus();
    agyState = status;

    if (!status.installed) {
      globalStatusDot.className = 'status-indicator-dot offline';
      agyMetaText.textContent = '❌ agy CLI not installed';
      agyDrawerBadge.className = 'setting-value badge';
      agyDrawerBadge.style.color = '#f87171';
      agyDrawerBadge.textContent = '미설치';
      btnSend.disabled = true;
    } else if (!status.loggedIn) {
      globalStatusDot.className = 'status-indicator-dot warning';
      agyMetaText.textContent = '⚠️ agy CLI not logged in';
      agyDrawerBadge.className = 'setting-value badge';
      agyDrawerBadge.style.color = '#fbbf24';
      agyDrawerBadge.textContent = '미로그인';
      btnSend.disabled = true;
    } else {
      globalStatusDot.className = 'status-indicator-dot online';
      agyMetaText.textContent = '⚡ agy CLI ready';
      agyDrawerBadge.className = 'setting-value badge';
      agyDrawerBadge.style.color = '#34d399';
      agyDrawerBadge.textContent = '로그인 완료';
      btnSend.disabled = false;

      // Populate model dropdown dynamically from available models
      if (status.availableModels && status.availableModels.length > 0 && drawerModelSelect) {
        const savedVal = (await chrome.storage.local.get(['preferredModel'])).preferredModel;
        drawerModelSelect.innerHTML = '';
        for (const m of status.availableModels) {
          const opt = document.createElement('option');
          opt.value = m;
          opt.textContent = modelOptionLabel(m);
          drawerModelSelect.appendChild(opt);
        }
        const defaultOpt = document.createElement('option');
        defaultOpt.value = 'default';
        defaultOpt.textContent = '⚙️ Default Model';
        drawerModelSelect.appendChild(defaultOpt);

        const slowSaved = savedVal === 'claude-sonnet-5-5-medium' || savedVal === 'gemini-3.1-pro-high';
        if (savedVal && !slowSaved && (status.availableModels.includes(savedVal) || savedVal === 'default')) {
          drawerModelSelect.value = savedVal;
        } else {
          drawerModelSelect.value = preferredModelId(status.availableModels);
          if (slowSaved) chrome.storage.local.set({ preferredModel: drawerModelSelect.value });
        }
      }
    }
  } catch (err) {
    globalStatusDot.className = 'status-indicator-dot offline';
    agyMetaText.textContent = 'agy status error';
    btnSend.disabled = true;
  }
}

// ==========================================
// Tab Context
// ==========================================
async function refreshActiveTab() {
  try {
    const running = Boolean(currentAgentLoop?.isRunning && currentAgentLoop.targetTabId);
    const [active] = running ? [null] : await chrome.tabs.query({ active: true, currentWindow: true });
    const tabId = headerTabId({
      running,
      targetTabId: currentAgentLoop?.targetTabId,
      activeTabId: active?.id,
    });
    if (!tabId) {
      if (!running) {
        currentTab = null;
        contextHost.textContent = 'No tab';
      }
      return;
    }
    let tab = active;
    if (running) {
      try {
        tab = await chrome.tabs.get(tabId);
      } catch (_) {
        tab = currentTab?.id === tabId ? currentTab : null;
      }
    }
    if (!tab) {
      if (!running) contextHost.textContent = 'No tab';
      return;
    }
    if (!running) currentTab = tab;

    let hostname = 'local';
    try {
      hostname = new URL(tab.url).hostname;
    } catch (_) {
      hostname = tab.url || 'browser';
    }

    contextHost.textContent = hostname;
    if (tab.favIconUrl && tab.favIconUrl.startsWith('http')) {
      contextIcon.innerHTML = `<img src="${escapeHtml(tab.favIconUrl)}" width="14" height="14" style="border-radius:2px;vertical-align:middle;">`;
    } else {
      contextIcon.textContent = '🌐';
    }
    contextBadge.className = 'context-badge auto';
    contextBadge.textContent = '바로 실행';
  } catch (err) {
    contextHost.textContent = 'Tab error';
  }
}

// ==========================================
// Conversational Turns & Execution
// ==========================================
async function handleUserSubmit(promptText, options = {}) {
  const goal = (promptText || promptInput.value || '').trim();
  if (runActive || currentAgentLoop?.isRunning || !submitGate.tryEnter()) {
    if (goal) {
      showSubmitRefusal(goal, '이미 작업이 진행 중입니다. 끝난 뒤 다시 보내거나 중지를 누르세요.', {
        badge: '진행 중',
        title: '안내',
      });
    }
    options?.onRefused?.('busy');
    return false;
  }
  if (!goal) {
    submitGate.leave();
    options?.onRefused?.('empty_goal');
    return false;
  }
  if (!agyState.installed || !agyState.loggedIn) {
    submitGate.leave();
    showSubmitRefusal(goal, 'agy CLI가 없거나 로그인되어 있지 않아 작업을 시작할 수 없습니다.', {
      badge: '시작 안 됨',
      title: '시작할 수 없음',
    });
    options?.onRefused?.('agy_not_ready');
    return false;
  }
  runActive = true;

  await refreshActiveTab();
  if (!currentTab?.id) {
    runActive = false;
    submitGate.leave();
    showSubmitRefusal(goal, '대상 탭을 찾을 수 없습니다.', {
      badge: '시작 안 됨',
      title: '시작할 수 없음',
    });
    options?.onRefused?.('no_tab');
    return false;
  }

  // Clear input
  promptInput.value = '';
  promptInput.style.height = 'auto';
  hideSlashPopup();

  // Hide welcome hero
  if (welcomeHero) {
    welcomeHero.classList.add('hidden');
  }

  // 1. Append User Message
  appendUserMessage(goal);

  // 2. Create Assistant Turn
  const turn = createAssistantTurn();
  turn.goal = goal;
  currentTurnElements = turn;
  // Toggle button to Stop
  btnSend.classList.add('hidden');
  btnStop.classList.remove('hidden');
  options?.onStarted?.();

  const selectedModel = drawerModelSelect?.value || 'default';
  const selectedEffort = drawerEffortSelect?.value || 'low';
  const priorTurns = threadTurns.slice(-4);

  currentAgentLoop = new AgentLoop({
    domainManager,
    boundaryGuard,
    cdpController,
    onStepLog: (entry) => handleStepLog(entry, turn),
    onHostPrompt: (host) => renderInThreadHostPrompt(host, turn),
    onLoginWall: (info) => renderInThreadLoginWall(info, turn),
    onBoundaryHalt: (info) => renderInThreadBoundaryHalt(info, turn),
    onObservation: (view) => updateRunView(view, turn),
    onStatusChange: (statusInfo) => {
      if (turn?.statusBadge) {
        turn.statusBadge.textContent = statusInfo.text;
      }
    },
  });

  try {
    const result = await currentAgentLoop.start({
      goal,
      targetTabId: currentTab.id,
      bridgeClient,
      model: selectedModel,
      effort: selectedEffort,
      vision: drawerVisionToggle ? drawerVisionToggle.checked : true,
      threadContext: priorTurns,
    });
    const reply = describeRunResult(result);
    threadTurns.push({ goal, result: reply.text });
    if (threadTurns.length > 8) threadTurns.shift();
    if (reply.ok) {
      renderInThreadDone(reply.text, turn);
    } else {
      renderInThreadError(reply.text, turn);
    }
  } catch (err) {
    renderInThreadError(err.message, turn);
  } finally {
    runActive = false;
    submitGate.leave();
    btnSend.classList.remove('hidden');
    btnStop.classList.add('hidden');
    if (turn?.statusBadge) {
      turn.statusBadge.classList.remove('pulsing');
    }
    if (stepMetaText) stepMetaText.textContent = 'Step';
    await refreshActiveTab();
  }
  return true;
}

function stopCurrentExecution() {
  if (currentAgentLoop) {
    currentAgentLoop.stop();
  }
  bridgeClient.stop();
  if (currentTurnElements?.statusBadge) {
    currentTurnElements.statusBadge.classList.remove('pulsing');
    currentTurnElements.statusBadge.textContent = '⏹ 중지됨 (Stopped)';
  }
  if (currentTurnElements?.cardsContainer) {
    const activeActions = currentTurnElements.cardsContainer.querySelector('.inthread-actions');
    if (activeActions) {
      activeActions.parentElement.innerHTML = '<div class="inthread-card-title" style="color:#9ca3af;">⏹ 사용자에 의해 조작이 중지되었습니다.</div>';
    }
  }
  if (stepMetaText) stepMetaText.textContent = 'Step';
}

// ==========================================
// In-Thread UI Builders (Claude / Perplexity style)
// ==========================================
function appendUserMessage(text) {
  const div = document.createElement('div');
  div.className = 'user-turn';
  div.textContent = text;
  messageStream.appendChild(div);
  scrollChatToBottom();
}

function createAssistantTurn() {
  const turnCard = document.createElement('div');
  turnCard.className = 'assistant-turn';

  turnCard.innerHTML = `
    <div class="assistant-header">
      <div class="assistant-info">
        <span class="assistant-name">agy</span>
      </div>
      <span class="turn-status-badge pulsing">Thinking...</span>
    </div>

    <!-- Collapsible Reasoning / Thought disclosure -->
    <details class="thought-disclosure">
      <summary>🧠 Reasoning & Planning</summary>
      <div class="thought-body">Analyzing page structure and visible elements...</div>
    </details>

    <!-- Sleek vertical action timeline -->
    <div class="action-timeline"></div>

    <details class="run-logs">
      <summary>콘솔 · 네트워크</summary>
      <div class="log-label">Console</div>
      <pre class="console-log"></pre>
      <div class="log-label">Network</div>
      <pre class="network-log"></pre>
    </details>
    <img class="run-gif" alt="실행 녹화" hidden />

    <!-- In-thread interactive cards container -->
    <div class="inthread-cards-container"></div>
  `;

  messageStream.appendChild(turnCard);
  scrollChatToBottom();

  return {
    card: turnCard,
    statusBadge: turnCard.querySelector('.turn-status-badge'),
    thoughtDetails: turnCard.querySelector('.thought-disclosure'),
    thoughtBody: turnCard.querySelector('.thought-body'),
    actionTimeline: turnCard.querySelector('.action-timeline'),
    cardsContainer: turnCard.querySelector('.inthread-cards-container'),
    consolePre: turnCard.querySelector('.console-log'),
    networkPre: turnCard.querySelector('.network-log'),
    gifImg: turnCard.querySelector('.run-gif'),
    gifFrames: [],
    isComplete: false,
  };
}

function updateRunView(view, turn) {
  if (!turn || !view) return;
  if (view.consoleText && turn.consolePre) turn.consolePre.textContent = view.consoleText;
  if (view.networkText && turn.networkPre) turn.networkPre.textContent = view.networkText;
  if (view.screenshot && turn.gifFrames.length < 30) {
    const last = turn.gifFrames[turn.gifFrames.length - 1];
    if (last !== view.screenshot) turn.gifFrames.push(view.screenshot);
  }
}

function loadDataImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('frame'));
    img.src = src;
  });
}

async function finishRunGif(turn) {
  const frames = turn?.gifFrames || [];
  if (!frames.length || !turn.gifImg) return;
  try {
    const maxW = 320;
    let width = 0;
    let height = 0;
    const images = [];
    for (const b64 of frames) {
      const img = await loadDataImage(`data:image/jpeg;base64,${b64}`);
      if (!width) {
        const scale = Math.min(1, maxW / Math.max(1, img.width));
        width = Math.max(1, Math.round(img.width * scale));
        height = Math.max(1, Math.round(img.height * scale));
      }
      images.push(img);
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const encoded = [];
    for (const img of images) {
      ctx.drawImage(img, 0, 0, width, height);
      encoded.push({ width, height, rgba: ctx.getImageData(0, 0, width, height).data, delayCs: 40 });
    }
    const bytes = encodeGif(encoded, { delayCs: 40 });
    const blob = new Blob([bytes], { type: 'image/gif' });
    assignGifObjectUrl(turn.gifImg, blob);
  } catch (_) {}
}

function attachStepShot(turn, entry) {
  if (!turn || !entry?.screenshot) return;
  let img = turn.card.querySelector('.step-shot');
  if (!img) {
    img = document.createElement('img');
    img.className = 'step-shot';
    img.alt = '에이전트가 본 현재 화면';
    turn.thoughtDetails.appendChild(img);
  }
  img.src = `data:image/jpeg;base64,${entry.screenshot}`;
}

function handleStepLog(entry, turn) {
  if (!turn) return;
  attachStepShot(turn, entry);

  const thoughtText = entry.thought || (entry.badge !== 'done' ? entry.reason : '');
  if (thoughtText) {
    const line = `[Step ${entry.step}] ${thoughtText}`;
    if (turn.thoughtBody.dataset.filled === '1') {
      turn.thoughtBody.textContent += `\n${line}`;
    } else {
      turn.thoughtBody.textContent = line;
      turn.thoughtBody.dataset.filled = '1';
    }
  }

  if (entry.badge === 'done') {
    turn.statusBadge.classList.remove('pulsing');
    turn.statusBadge.textContent = 'Completed';
    renderInThreadDone(entry.message || entry.reason || '작업 완료', turn);
    return;
  }

  turn.statusBadge.textContent = `Step ${entry.step}: ${entry.status}`;
  if (stepMetaText) {
    stepMetaText.textContent = `Step ${entry.step}`;
  }

  // Add action item to timeline
  const item = document.createElement('div');
  item.className = 'action-item';

  let icon = '⚡';
  const act = (entry.action || '').toLowerCase();
  if (act.includes('click')) icon = '👆';
  else if (act.includes('type')) icon = '⌨️';
  else if (act.includes('scroll')) icon = '📜';
  else if (act.includes('press_key')) icon = '⌨️';
  else if (act.includes('hover')) icon = '🎯';
  else if (act.includes('snapshot')) icon = '🔍';
  else if (act.includes('javascript')) icon = '🧩';
  else if (act.includes('console')) icon = '📋';
  else if (act.includes('network')) icon = '🌐';
  else if (act.includes('read')) icon = '📄';
  else if (act.includes('wait')) icon = '⏳';
  else if (act.includes('history')) icon = '↩️';
  else if (act.includes('find')) icon = '🔎';
  else if (act.includes('tool')) icon = '🧰';
  else if (act.includes('host')) icon = '🛡️';
  else if (act.includes('login')) icon = '🔐';
  else if (act.includes('blocked')) icon = '🛑';

  const badgeType = entry.badge === 'boundary' ? 'boundary' : entry.badge === 'blocked' ? 'blocked' : 'auto';
  const badgeLabel = entry.badge === 'boundary' ? 'Handoff' : entry.badge === 'blocked' ? 'Blocked' : 'Auto';

  item.innerHTML = `
    <div class="action-title-row">
      <span class="action-title">${icon} ${escapeHtml(entry.action)}</span>
      <span class="action-pill-tag ${badgeType}">${badgeLabel}</span>
    </div>
    <div class="action-reason">${escapeHtml(entry.reason)}</div>
  `;

  turn.actionTimeline.appendChild(item);
  scrollChatToBottom();
}

function renderInThreadHostPrompt(host, turn) {
  return new Promise((resolve) => {
    const card = document.createElement('div');
    card.className = 'inthread-card host-prompt';
    card.innerHTML = `
      <div class="inthread-card-title">🛡️ 새 호스트 접근 승인 필요</div>
      <p>에이전트가 <strong>${escapeHtml(host)}</strong>에 접근하려고 합니다.<br>접근을 허용하시겠습니까?</p>
      <div class="inthread-actions">
        <button class="btn btn-sm btn-primary btn-allow-once">1회 허용 (Allow once)</button>
        <button class="btn btn-sm btn-success btn-always-allow">항상 허용 (Always allow)</button>
        <button class="btn btn-sm btn-danger btn-deny">거절 (Deny)</button>
      </div>
    `;

    card.querySelector('.btn-allow-once').onclick = () => {
      card.innerHTML = `<div class="inthread-card-title">✓ 1회 허용됨 (${escapeHtml(host)})</div>`;
      resolve('once');
    };
    card.querySelector('.btn-always-allow').onclick = () => {
      card.innerHTML = `<div class="inthread-card-title">✓ 항상 허용 등록됨 (${escapeHtml(host)})</div>`;
      resolve('always');
    };
    card.querySelector('.btn-deny').onclick = () => {
      card.innerHTML = `<div class="inthread-card-title">✗ 거절됨 (${escapeHtml(host)})</div>`;
      resolve('deny');
    };

    turn.cardsContainer.appendChild(card);
    scrollChatToBottom();
  });
}

function renderInThreadLoginWall(info, turn) {
  const card = document.createElement('div');
  card.className = 'inthread-card login-wall';
  card.innerHTML = `
    <div class="inthread-card-title">🔐 로그인 벽 감지 (로그인 필요)</div>
    <p>로그인 페이지가 감지되었습니다. 브라우저 탭에서 직접 로그인하신 후 아래 버튼을 눌러주세요.</p>
    <div class="inthread-actions">
      <button class="btn btn-sm btn-primary btn-resume-login">✓ 로그인 완료 — 계속 진행</button>
      <button class="btn btn-sm btn-secondary btn-stop-login">작업 종료</button>
    </div>
  `;

  card.querySelector('.btn-resume-login').onclick = () => {
    card.innerHTML = `<div class="inthread-card-title">✓ 사용자 로그인 완료 — 작업 재개</div>`;
    if (currentAgentLoop) {
      currentAgentLoop.resume({ note: '사용자가 로그인을 마치고 계속을 눌렀습니다.' });
    }
  };

  card.querySelector('.btn-stop-login').onclick = () => {
    stopCurrentExecution();
  };

  turn.cardsContainer.appendChild(card);
  scrollChatToBottom();
}

function renderInThreadBoundaryHalt(info, turn) {
  const isQuestion = info.type === 'ASK_USER';
  const cardTitle = isQuestion ? '❓ 에이전트 질문 (User Question)' : '🛑 경계 행동 감지 (사용자 위임)';
  const resumeBtnText = isQuestion ? '확인 및 계속 진행' : '수동 조작 후 계속 진행';
  const subtext = isQuestion
    ? '작업을 계속 진행하기 위해 사용자의 확인이나 추가 입력이 필요합니다.'
    : '안전을 위해 폼 제출, 결제, 파일 업로드, 삭제 등은 자동 실행되지 않고 사용자에게 제어를 넘깁니다.';

  const card = document.createElement('div');
  card.className = 'inthread-card boundary-halt';
  card.innerHTML = `
    <div class="inthread-card-title">${cardTitle}</div>
    <p><strong>${escapeHtml(info.reason)}</strong></p>
    <p style="font-size:11px;color:#9ca3af;">${subtext}</p>
    <textarea class="handoff-note" rows="2" placeholder="${isQuestion ? '답변을 입력하세요' : '직접 한 일을 적어두면 이어서 판단합니다 (선택)'}"></textarea>
    <div class="inthread-actions">
      <button class="btn btn-sm btn-primary btn-resume-boundary">${resumeBtnText}</button>
      <button class="btn btn-sm btn-secondary btn-stop-boundary">작업 종료</button>
    </div>
  `;

  card.querySelector('.btn-resume-boundary').onclick = () => {
    const note = card.querySelector('.handoff-note')?.value?.trim() || '';
    card.innerHTML = `<div class="inthread-card-title">✓ ${isQuestion ? '사용자 확인 완료 — 작업 재개' : '수동 조작 완료 — 작업 재개'}</div>`;
    if (currentAgentLoop) currentAgentLoop.resume({ note });
  };
  card.querySelector('.btn-stop-boundary').onclick = () => {
    stopCurrentExecution();
  };

  turn.cardsContainer.appendChild(card);
  scrollChatToBottom();
}

function showSubmitRefusal(goal, message, options) {
  if (welcomeHero) welcomeHero.classList.add('hidden');
  hideSlashPopup();
  if (goal) appendUserMessage(goal);
  const turn = createAssistantTurn();
  renderInThreadError(message, turn, options);
}

function renderInThreadDone(message, turn) {
  if (turn.doneCard) {
    const textEl = turn.doneCard.querySelector('.task-done-message') || turn.doneCard.querySelector('p');
    if (textEl && message && message !== '작업 완료') {
      textEl.textContent = message;
    }
    return;
  }
  if (turn.isComplete) return;
  turn.isComplete = true;

  const card = document.createElement('div');
  card.className = 'inthread-card task-done';
  card.innerHTML = `
    <div class="inthread-card-title">🎉 작업 완료 (Task Completed)</div>
    <div class="task-done-message">${escapeHtml(message)}</div>
    <div class="inthread-actions" style="margin-top: 6px;">
      <button class="btn btn-sm btn-secondary btn-save-prompt-shortcut">⭐ 이 프롬프트 단축키로 저장</button>
    </div>
  `;

  const btnSaveThis = card.querySelector('.btn-save-prompt-shortcut');
  if (btnSaveThis) {
    btnSaveThis.onclick = () => {
      openSettingsDrawer();
      if (schedPrompt) schedPrompt.value = turn.goal || currentAgentLoop?.goal || '';
      if (schedTitle) schedTitle.value = '완료된 작업: ' + (turn.goal || '').slice(0, 20);
      if (schedCmd) {
        schedCmd.value = '/task-' + Math.floor(Math.random() * 100);
        schedCmd.focus();
      }
    };
  }
  turn.doneCard = card;
  turn.cardsContainer.appendChild(card);
  scrollChatToBottom();
}

function renderInThreadError(errorMessage, turn, options = {}) {
  if (!turn || turn.isComplete) return;
  turn.isComplete = true;
  const badge = options.badge || '중단됨';
  const title = options.title || (/중지/.test(String(errorMessage || '')) ? '작업 중지' : '실행 중단');
  if (turn.statusBadge) {
    turn.statusBadge.classList.remove('pulsing');
    if (!String(turn.statusBadge.textContent).includes('중지')) {
      turn.statusBadge.textContent = badge;
    }
  }
  const card = document.createElement('div');
  card.className = 'inthread-card boundary-halt';
  card.style.borderColor = '#ef4444';
  card.innerHTML = `
    <div class="inthread-card-title" style="color:#f87171;">⚠️ ${escapeHtml(title)}</div>
    <p>${escapeHtml(errorMessage)}</p>
  `;

  turn.cardsContainer.appendChild(card);
  scrollChatToBottom();
}

function scrollChatToBottom() {
  requestAnimationFrame(() => {
    chatViewport.scrollTop = chatViewport.scrollHeight;
  });
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ==========================================
// Slash Shortcuts & Autocomplete
// ==========================================
let slashSelectedIndex = -1;
let slashCurrentItems = [];

async function handlePromptInput() {
  // Auto-resize
  promptInput.style.height = 'auto';
  promptInput.style.height = Math.min(promptInput.scrollHeight, 120) + 'px';

  const text = promptInput.value;
  const cursorPos = promptInput.selectionStart;
  const query = slashQuery(text, cursorPos);

  if (query) {
    const matches = await scheduler.searchShortcuts(query);
    renderSlashPopup(matches);
  } else {
    hideSlashPopup();
  }
}

function renderSlashPopup(items) {
  if (!items || items.length === 0) {
    hideSlashPopup();
    return;
  }

  slashCurrentItems = items;
  slashSelectedIndex = 0;
  slashPopupList.innerHTML = '';

  items.forEach((item, idx) => {
    const div = document.createElement('div');
    div.className = idx === 0 ? 'slash-popup-item selected' : 'slash-popup-item';
    div.innerHTML = `
      <span class="slash-cmd">${escapeHtml(item.command)}</span>
      <span class="slash-title">${escapeHtml(item.title)}</span>
    `;
    div.onclick = () => selectSlashItem(item);
    slashPopupList.appendChild(div);
  });

  slashPopup.classList.remove('hidden');
}

function selectSlashItem(item) {
  promptInput.value = item.prompt;
  promptInput.style.height = 'auto';
  promptInput.style.height = Math.min(promptInput.scrollHeight, 120) + 'px';
  hideSlashPopup();
  promptInput.focus();
}

function updateSlashSelection() {
  const children = slashPopupList.querySelectorAll('.slash-popup-item');
  children.forEach((child, idx) => {
    if (idx === slashSelectedIndex) {
      child.classList.add('selected');
      child.scrollIntoView({ block: 'nearest' });
    } else {
      child.classList.remove('selected');
    }
  });
}

function hideSlashPopup() {
  slashSelectedIndex = -1;
  slashCurrentItems = [];
  slashPopup.classList.add('hidden');
}

// ==========================================
// Settings Drawer & Shortcuts Manager
// ==========================================
function openSettingsDrawer() {
  settingsDrawer.classList.remove('hidden');
  renderShortcutsList();
}

function closeSettingsDrawer() {
  settingsDrawer.classList.add('hidden');
}

async function renderShortcutsList() {
  const list = await scheduler.getShortcuts();
  savedShortcutsList.innerHTML = '';

  if (list.length === 0) {
    savedShortcutsList.innerHTML = '<div style="color:var(--text-dim);font-size:11px;text-align:center;padding:10px;">저장된 단축키가 없습니다.</div>';
    return;
  }

  for (const item of list) {
    const card = document.createElement('div');
    card.className = 'action-item';

    let schedDesc = '반복 없음';
    if (item.schedule?.enabled) {
      if (item.schedule.type === 'daily') schedDesc = `매일 ${item.schedule.time}`;
      else if (item.schedule.type === 'weekly') {
        const days = ['일', '월', '화', '수', '목', '금', '토'];
        schedDesc = `매주 ${days[item.schedule.dayOfWeek || 1]}요일 ${item.schedule.time}`;
      } else if (item.schedule.type === 'monthly') {
        schedDesc = `매월 ${item.schedule.dayOfMonth || 1}일 ${item.schedule.time}`;
      }
    }

    card.innerHTML = `
      <div class="action-title-row">
        <span class="action-title" style="color:#a5b4fc;">${escapeHtml(item.command)} (${escapeHtml(item.title)})</span>
        <button class="btn btn-sm btn-danger btn-del" data-id="${item.id}" style="padding:2px 6px;">삭제</button>
      </div>
      <div class="action-reason" style="margin-top:2px;">📅 ${schedDesc}</div>
      <div class="action-reason" style="font-size:10px;color:#6b7280;">${escapeHtml(item.prompt.slice(0, 50))}...</div>
    `;

    card.querySelector('.btn-del').onclick = async () => {
      await scheduler.deleteShortcut(item.id);
      renderShortcutsList();
    };

    savedShortcutsList.appendChild(card);
  }
}

async function handleCreateShortcut() {
  const cmd = schedCmd.value.trim();
  const title = schedTitle.value.trim();
  const prompt = schedPrompt.value.trim();
  const sType = schedType.value;
  const time = schedTime.value;

  if (!cmd || !prompt) {
    alert('단축어와 프롬프트를 입력해주세요.');
    return;
  }

  await scheduler.saveShortcut({
    command: cmd.startsWith('/') ? cmd : '/' + cmd,
    title: title || cmd,
    prompt,
    schedule: {
      enabled: sType !== 'none',
      type: sType !== 'none' ? sType : 'daily',
      time: time || '09:00',
      dayOfWeek: parseInt(schedDayOfWeek.value, 10),
      dayOfMonth: parseInt(schedDayOfMonth.value, 10),
    },
  });

  schedCmd.value = '';
  schedTitle.value = '';
  schedPrompt.value = '';
  schedType.value = 'none';
  toggleSchedFields();
  renderShortcutsList();
}

function toggleSchedFields() {
  const type = schedType.value;
  if (type === 'none') {
    schedTimeField.classList.add('hidden');
    schedDayOfWeekField.classList.add('hidden');
    schedDayOfMonthField.classList.add('hidden');
  } else if (type === 'daily') {
    schedTimeField.classList.remove('hidden');
    schedDayOfWeekField.classList.add('hidden');
    schedDayOfMonthField.classList.add('hidden');
  } else if (type === 'weekly') {
    schedTimeField.classList.remove('hidden');
    schedDayOfWeekField.classList.remove('hidden');
    schedDayOfMonthField.classList.add('hidden');
  } else if (type === 'monthly') {
    schedTimeField.classList.remove('hidden');
    schedDayOfWeekField.classList.add('hidden');
    schedDayOfMonthField.classList.remove('hidden');
  }
}

// ==========================================
// Event Listeners
// ==========================================
function setupEventListeners() {
  // Input & Submit
  promptInput.addEventListener('input', handlePromptInput);
  promptInput.addEventListener('keydown', (e) => {
    // Keyboard navigation for slash popup
    if (!slashPopup.classList.contains('hidden') && slashCurrentItems.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        slashSelectedIndex = (slashSelectedIndex + 1) % slashCurrentItems.length;
        updateSlashSelection();
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        slashSelectedIndex = (slashSelectedIndex - 1 + slashCurrentItems.length) % slashCurrentItems.length;
        updateSlashSelection();
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        if (slashSelectedIndex >= 0 && slashSelectedIndex < slashCurrentItems.length) {
          e.preventDefault();
          selectSlashItem(slashCurrentItems[slashSelectedIndex]);
          return;
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        hideSlashPopup();
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      handleUserSubmit();
    }
  });

  btnSend.onclick = () => handleUserSubmit();
  btnStop.onclick = stopCurrentExecution;

  // Quick Chips
  document.querySelectorAll('.quick-chip').forEach((chip) => {
    chip.onclick = () => {
      const p = chip.getAttribute('data-prompt');
      handleUserSubmit(p);
    };
  });

  // Settings Drawer
  btnOpenSettings.onclick = openSettingsDrawer;
  btnCloseSettings.onclick = closeSettingsDrawer;
  settingsDrawer.onclick = (e) => {
    if (e.target === settingsDrawer) closeSettingsDrawer();
  };

  btnSaveDrawerToken.onclick = async () => {
    const token = drawerTokenInput.value.trim();
    if (token) {
      await chrome.storage.local.set({ bridgeToken: token });
      bridgeClient.setToken(token);
      connectBridge();
    }
  };

  if (drawerModelSelect) {
    drawerModelSelect.onchange = async () => {
      await chrome.storage.local.set({ preferredModel: drawerModelSelect.value });
    };
  }
  if (drawerEffortSelect) {
    drawerEffortSelect.onchange = async () => {
      await chrome.storage.local.set({ preferredEffort: drawerEffortSelect.value });
    };
  }
  if (drawerVisionToggle) {
    drawerVisionToggle.onchange = async () => {
      await chrome.storage.local.set({ visionEnabled: drawerVisionToggle.checked });
    };
  }

  schedType.onchange = toggleSchedFields;
  btnCreateShortcut.onclick = handleCreateShortcut;

  // Click outside slash popup
  document.addEventListener('click', (e) => {
    if (!slashPopup.contains(e.target) && e.target !== promptInput) {
      hideSlashPopup();
    }
  });

  let bgPort = null;
  function connectBackgroundPort() {
    if (!chrome.runtime?.connect) return;
    try {
      bgPort = chrome.runtime.connect({ name: 'agy-sidepanel' });
      bgPort.onMessage.addListener((message) => {
        if (message?.type === 'TRIGGER_SCHEDULED_RUN' && message.shortcut) {
          scheduledRunner.run(message.shortcut, (resp) => {
            try {
              bgPort?.postMessage({
                type: 'SCHEDULED_RUN_RESPONSE',
                shortcutId: message.shortcut.id,
                ...resp,
              });
            } catch (_) {}
          });
        }
      });
      bgPort.onDisconnect.addListener(() => {
        bgPort = null;
        setTimeout(connectBackgroundPort, 1000);
      });
    } catch (_) {
      bgPort = null;
    }
  }
  connectBackgroundPort();

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === 'TRIGGER_SCHEDULED_RUN' && message.shortcut) {
      scheduledRunner.run(message.shortcut, sendResponse);
      return true;
    }
  });

  // Tab updates
  chrome.tabs.onActivated.addListener(refreshActiveTab);
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    const watched = headerTabId({
      running: Boolean(currentAgentLoop?.isRunning && currentAgentLoop.targetTabId),
      targetTabId: currentAgentLoop?.targetTabId,
      activeTabId: currentTab?.id,
    });
    if (changeInfo.status === 'complete' && watched && tabId === watched) {
      refreshActiveTab();
    }
  });

  // Proactively request background service worker to check schedules
  chrome.runtime.sendMessage({ type: 'CHECK_SCHEDULES_NOW' }).catch(() => {});
  setInterval(() => {
    chrome.runtime.sendMessage({ type: 'CHECK_SCHEDULES_NOW' }).catch(() => {});
  }, 30000);
}

// Start
init();
