export function ignoreError(fn, fallback) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

export async function ignoreErrorAsync(work, fallback) {
  try {
    return await (typeof work === 'function' ? work() : work);
  } catch {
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
