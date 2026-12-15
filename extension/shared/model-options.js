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

const FLASH_MODEL = /^([a-z]+-(\d+(?:\.\d+)*)-flash)(?:-(low|medium|high))?$/;

function compareVersions(left, right) {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (a[i] || 0) - (b[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function pickDefaultModel(models) {
  const flash = [];
  for (const id of Array.isArray(models) ? models : []) {
    const match = FLASH_MODEL.exec(String(id || ''));
    if (!match) continue;
    flash.push({
      id,
      base: match[1],
      version: match[2],
      effortRank: match[3] ? EFFORT_LEVELS.indexOf(match[3]) : EFFORT_LEVELS.length,
    });
  }
  if (flash.length === 0) return '';
  const newest = flash.reduce((top, item) => (compareVersions(item.version, top.version) > 0 ? item : top));
  return flash
    .filter((item) => item.base === newest.base)
    .reduce((low, item) => (item.effortRank < low.effortRank ? item : low)).id;
}

export function resolveSelectedModel(baseModels, saved, defaultModel) {
  const list = Array.isArray(baseModels) ? baseModels : [];
  const savedBase = baseModelId(saved);
  if (savedBase && (savedBase === 'default' || list.includes(savedBase))) return savedBase;
  const defaultBase = baseModelId(defaultModel);
  return list.includes(defaultBase) ? defaultBase : 'default';
}
