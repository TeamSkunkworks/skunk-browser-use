import { clipText } from './agent/page-tools.js';

export const USER_INSTRUCTIONS_LIMIT = 800;

export function normalizeUserInstructions(value) {
  const text = String(value ?? '').replace(/\r\n/g, '\n').trim();
  if (!text) return '';
  return clipText(text, USER_INSTRUCTIONS_LIMIT);
}

export function instructionsForRun({ userInstructions, isScheduled = false, applyToScheduled = false } = {}) {
  if (isScheduled && applyToScheduled !== true) return '';
  return normalizeUserInstructions(userInstructions);
}
