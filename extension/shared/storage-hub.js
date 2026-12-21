const subscribers = new Set();
let attachedOnChanged = null;

function dispatch(changes, area) {
  for (const listener of [...subscribers]) {
    listener(changes, area);
  }
}

function ensureAttached() {
  const onChanged = globalThis.chrome?.storage?.onChanged;
  if (!onChanged?.addListener) return;
  if (attachedOnChanged === onChanged) return;
  attachedOnChanged?.removeListener?.(dispatch);
  onChanged.addListener(dispatch);
  attachedOnChanged = onChanged;
}

export function subscribeStorageChanges(listener) {
  if (typeof listener !== 'function') return () => {};
  ensureAttached();
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}

export function resetStorageChangeSubscribers() {
  subscribers.clear();
  if (attachedOnChanged) {
    attachedOnChanged.removeListener?.(dispatch);
    attachedOnChanged = null;
  }
}
