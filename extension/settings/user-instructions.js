import { clipText } from '../agent/page-tools.js';

export const USER_INSTRUCTIONS_LIMIT = 800;
export const USER_NOTE_LIMIT = 500;

function normalizeBoundedText(value, limit) {
  const text = String(value ?? '').replace(/\r\n/g, '\n').trim();
  if (!text) return '';
  return clipText(text, limit);
}

export function normalizeUserInstructions(value) {
  return normalizeBoundedText(value, USER_INSTRUCTIONS_LIMIT);
}

export function normalizeUserNote(value) {
  return normalizeBoundedText(value, USER_NOTE_LIMIT);
}

export function instructionsForRun({ userInstructions, isScheduled = false, applyToScheduled = false } = {}) {
  if (isScheduled && applyToScheduled !== true) return '';
  return normalizeUserInstructions(userInstructions);
}
