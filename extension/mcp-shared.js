export const HISTORY_LIMIT_DEFAULT = 10;
export const HISTORY_LIMIT_MAX = 20;

export function historyLimit(value) {
  return Number.isInteger(value) && value >= 1 && value <= HISTORY_LIMIT_MAX ? value : HISTORY_LIMIT_DEFAULT;
}

export function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}
