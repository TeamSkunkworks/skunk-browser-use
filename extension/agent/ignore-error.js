export function ignoreError(fn, fallback) {
  try {
    return fn();
  } catch (_) {
    return fallback;
  }
}

export async function ignoreErrorAsync(work, fallback) {
  try {
    return await (typeof work === 'function' ? work() : work);
  } catch (_) {
    return fallback;
  }
}

export function ignoreErrorSource() {
  return `
    function ignoreError(fn, fallback) {
      try { return fn(); } catch (e) { return fallback; }
    }
  `;
}
