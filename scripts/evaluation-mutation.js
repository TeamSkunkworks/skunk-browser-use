const DEADLINE_MS = 5000;
const HOOK = '__localEvaluationMutation';

function installHook(key, url, port) {
  globalThis[key]?.release();
  const send = WebSocket.prototype.send;
  let started;
  let release;
  let restoreReceiver;
  const waiting = new Promise((resolve) => { started = resolve; });
  const changed = new Promise((resolve) => { release = resolve; });
  function intercept(data) {
    const parsed = new URL(this.url);
    const effectivePort = parsed.port || (parsed.protocol === 'wss:' ? '443' : parsed.protocol === 'ws:' ? '80' : '');
    if (effectivePort === String(port) && typeof data === 'string') {
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        return send.call(this, data);
      }
      if (message?.type === 'query_action' && message.url === url && !message.planOnly) {
        WebSocket.prototype.send = send;
        const receive = this.onmessage;
        const interceptReply = (event) => {
          let reply;
          try {
            reply = JSON.parse(event.data);
          } catch {
            return receive.call(this, event);
          }
          if (reply?.type === 'action_result' && reply.id === message.id) {
            restoreReceiver();
            changed.then(() => {
              if (this.onmessage === receive) receive.call(this, event);
            });
          } else {
            receive.call(this, event);
          }
        };
        restoreReceiver = () => {
          if (this.onmessage === interceptReply) this.onmessage = receive;
        };
        this.onmessage = interceptReply;
        try {
          const sent = send.call(this, data);
          started(true);
          return sent;
        } catch (error) {
          restoreReceiver();
          throw error;
        }
      }
    }
    return send.call(this, data);
  }
  WebSocket.prototype.send = intercept;
  globalThis[key] = { waiting, release: () => {
    if (WebSocket.prototype.send === intercept) WebSocket.prototype.send = send;
    restoreReceiver?.();
    started(false);
    release();
    delete globalThis[key];
  } };
}

export async function armMutation(chromeOrigin, bridgePort, page, url, mutate) {
  const response = await fetch(`${chromeOrigin}/json/version`, { signal: AbortSignal.timeout(DEADLINE_MS) });
  if (!response.ok) throw new Error(`Chrome 오류: HTTP ${response.status}`);
  const { webSocketDebuggerUrl } = await response.json();
  const socket = new WebSocket(webSocketDebuggerUrl);
  const pending = new Map();
  let nextId = 0;
  socket.addEventListener('message', (event) => {
    const { id, result, error } = JSON.parse(event.data);
    const resolve = pending.get(id);
    if (resolve) resolve(error ? new Error(error.message) : result);
  });
  const command = (method, params, sessionId, timeout = DEADLINE_MS) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const finish = (result) => {
      clearTimeout(timer);
      pending.delete(id);
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    const timer = setTimeout(() => finish(new Error(`Chrome 응답 시간 초과: ${method}`)), timeout);
    pending.set(id, finish);
    try {
      if (socket.readyState !== WebSocket.OPEN) throw new Error('Chrome 연결이 끊겼습니다.');
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    } catch (error) {
      finish(error);
    }
  });
  const disconnected = () => {
    for (const finish of pending.values()) finish(new Error('Chrome 연결이 끊겼습니다.'));
  };
  socket.addEventListener('close', disconnected);
  socket.addEventListener('error', disconnected);
  try {
    await new Promise((resolve, reject) => {
      const listeners = new AbortController();
      const finish = (error) => {
        clearTimeout(timer);
        listeners.abort();
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => finish(new Error('Chrome 연결 시간 초과')), DEADLINE_MS);
      const options = { signal: listeners.signal };
      socket.addEventListener('open', () => finish(), options);
      socket.addEventListener('error', () => finish(new Error('Chrome에 연결하지 못했습니다.')), options);
      socket.addEventListener('close', () => finish(new Error('Chrome 연결이 끊겼습니다.')), options);
    });
    const { targetInfos } = await command('Target.getTargets');
    const panels = targetInfos.filter((target) => /^chrome-extension:\/\/[^/]+\/sidepanel\.html(?:[?#]|$)/.test(target.url));
    if (panels.length !== 1) throw new Error('평가 전용 Chrome에서 사이드 패널을 하나만 열어 두세요.');
    const { sessionId } = await command('Target.attachToTarget', { targetId: panels[0].targetId, flatten: true });
    const evaluate = async (expression, awaitPromise = false, timeout) => {
      const result = await command('Runtime.evaluate', { expression, awaitPromise, returnByValue: true }, sessionId, timeout);
      if (result.exceptionDetails) throw new Error('사이드 패널에 목록 변경 시점을 설정하지 못했습니다.');
      return result.result.value;
    };
    const hook = `globalThis[${JSON.stringify(HOOK)}]`;
    let closed = false;
    await evaluate(`(${installHook})(${JSON.stringify(HOOK)}, ${JSON.stringify(url)}, ${bridgePort})`);
    return {
      async apply(timeout) {
        try {
          if (!await evaluate(`${hook}.waiting`, true, timeout) || closed) return;
          await mutate();
          if (closed) return;
          await page.locator('#orders[data-revision="1"]').waitFor({ timeout: DEADLINE_MS });
          if (!closed) await evaluate(`${hook}?.release()`);
        } catch (error) {
          if (!closed) throw error;
        }
      },
      async close() {
        closed = true;
        try {
          await evaluate(`${hook}?.release()`);
        } catch {
          return;
        } finally {
          socket.close();
        }
      },
    };
  } catch (error) {
    socket.close();
    throw error;
  }
}
