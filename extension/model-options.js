const EFFORT_SUFFIX = /-(low|medium|high)$/;

export function baseModelId(id) {
  const text = String(id || '');
  return text === 'default' ? text : text.replace(EFFORT_SUFFIX, '');
}

export function baseModelIds(models) {
  const seen = new Set();
  for (const id of Array.isArray(models) ? models : []) {
    const base = baseModelId(id);
    if (base && base !== 'default') seen.add(base);
  }
  return [...seen];
}
