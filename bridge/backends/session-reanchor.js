export const REANCHOR_TURN_LIMIT = 10;
export const PAGE_REUSE_LIMIT = 2;
const TAB_CHANGE_ACTIONS = new Set(['new_tab', 'switch_tab', 'close_tab']);

export function stripHash(url) {
  if (!url || typeof url !== 'string') return '';
  const hashIdx = url.indexOf('#');
  return hashIdx === -1 ? url : url.slice(0, hashIdx);
}

function urlOrigin(url) {
  if (!url || typeof url !== 'string') return '';
  try {
    const parsed = new URL(url);
    return parsed.origin && parsed.origin !== 'null' ? parsed.origin : '';
  } catch {
    return '';
  }
}

function lastHistoryAction(history) {
  if (!Array.isArray(history) || history.length === 0) return '';
  const last = history[history.length - 1];
  return typeof last?.action === 'string' ? last.action.toLowerCase() : '';
}

export function modelTurnCount(session) {
  if (Number.isFinite(session?.modelTurns)) return session.modelTurns;
  return Number.isFinite(session?.turns) ? session.turns : 0;
}

export function shouldReanchor(session, msg) {
  if (session?.turns >= REANCHOR_TURN_LIMIT) return true;
  if (modelTurnCount(session) < 1) return false;
  const msgUrl = stripHash(msg?.url);
  const sessionUrl = stripHash(session?.lastUrl);
  if (!msgUrl || !sessionUrl || msgUrl === sessionUrl) return false;
  const msgOrigin = urlOrigin(msgUrl);
  const sessionOrigin = urlOrigin(sessionUrl);
  if (!msgOrigin || !sessionOrigin || msgOrigin !== sessionOrigin) {
    return true;
  }
  const action = lastHistoryAction(msg?.history);
  return TAB_CHANGE_ACTIONS.has(action);
}
