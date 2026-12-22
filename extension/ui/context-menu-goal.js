import { GOAL_CHAR_LIMIT } from '../history/run-history.js';
import { t } from '../shared/i18n.js';

export const SELECTION_MENU_ID = 'agy-ask-selection';
export const SUMMARY_MENU_ID = 'agy-summarize-page';

export function buildContextMenuGoal(info) {
  if (info?.menuItemId === SUMMARY_MENU_ID) return t('contextMenu.goal.summarize');
  if (info?.menuItemId !== SELECTION_MENU_ID || typeof info.selectionText !== 'string' || !info.selectionText.trim()) return null;

  const prefix = t('contextMenu.goal.selectionPrefix');
  const suffix = t('contextMenu.goal.selectionSuffix');
  const quoted = info.selectionText.slice(0, GOAL_CHAR_LIMIT)
    .replace(/\r\n?|\u2028|\u2029/g, '\n')
    .split('\n').map((line) => `> ${line}`).join('\n');
  const budget = GOAL_CHAR_LIMIT - prefix.length - suffix.length;
  let text = quoted;
  if (quoted.length > budget || info.selectionText.length > GOAL_CHAR_LIMIT) {
    let end = budget - 1;
    if (/[\uD800-\uDBFF]/.test(quoted[end - 1])) end -= 1;
    text = `${quoted.slice(0, end).replace(/\n(?:> ?)?$/, '')}…`;
  }
  return `${prefix}${text}${suffix}`;
}
