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

export const EFFORT_LEVELS = ['low', 'medium', 'high'];

export function supportedEfforts(models, base) {
  if (!base || base === 'default') return [...EFFORT_LEVELS];
  const found = new Set();
  for (const id of Array.isArray(models) ? models : []) {
    const text = String(id || '');
    const match = EFFORT_SUFFIX.exec(text);
    if (match && text.slice(0, match.index) === base) found.add(match[1]);
  }
  return found.size ? EFFORT_LEVELS.filter((effort) => found.has(effort)) : [...EFFORT_LEVELS];
}

export function nearestEffort(efforts, wanted) {
  const list = efforts.length ? efforts : EFFORT_LEVELS;
  const target = EFFORT_LEVELS.includes(wanted) ? wanted : 'low';
  if (list.includes(target)) return target;
  const wantedIndex = EFFORT_LEVELS.indexOf(target);
  let best = list[0];
  for (const effort of list) {
    const distance = Math.abs(EFFORT_LEVELS.indexOf(effort) - wantedIndex);
    if (distance < Math.abs(EFFORT_LEVELS.indexOf(best) - wantedIndex)) best = effort;
  }
  return best;
}
