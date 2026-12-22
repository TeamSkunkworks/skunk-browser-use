import { messages as moduleMessages } from '../locales/modules.js';
import { messages as panelMessages } from '../locales/panel.js';

const CANONICAL_STATUS_KEYS = [
  'step.done',
  'action.user_note',
  'step.status.tokens',
  'step.status.steps',
  'step.status.time',
  'step.status.read',
  'step.status.stall',
  'step.status.failed',
  'step.status.aborted',
  'step.retry',
  'step.status.confirm',
  'step.status.stopped',
  'diag.state.skip',
  'history.markdown.stepBlocked',
  'history.markdown.stepBatchStopped',
  'history.markdown.stepAutoSucceeded',
  'step.status.downloadUnconfirmed',
  'history.markdown.stepDestinationUnverified',
  'risk.target.unverifiedDestination',
  'step.status.budgetUnavailable',
];

const statusEntries = {
  success: 'step.done',
  failed: 'step.status.failed',
  interrupted: 'step.status.stopped',
  skipped: 'diag.state.skip',
};

for (const key of CANONICAL_STATUS_KEYS) {
  for (const locale of ['ko', 'en']) {
    const label = panelMessages[locale][key] ?? moduleMessages[locale][key];
    if (label) statusEntries[label] = key;
  }
}

export const STEP_STATUS_KEYS = Object.freeze(statusEntries);
