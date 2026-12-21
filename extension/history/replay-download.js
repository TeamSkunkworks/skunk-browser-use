import { buildReplayScript, replayScriptStoppedStep } from '../agent/replay.js';
import { t } from '../shared/i18n.js';

const confirmDownload = (message) => globalThis.confirm(message);

export function replayDownloadAction(path, { downloadBlob, stoppedMessageKey, confirm = confirmDownload }) {
  const script = buildReplayScript(path);
  if (!script) return null;
  return () => {
    const stoppedStep = replayScriptStoppedStep(path);
    if (stoppedStep && !confirm(t(stoppedMessageKey, stoppedStep))) return;
    downloadBlob(new Blob([script], { type: 'text/javascript;charset=utf-8' }), `agy-replay-scaffold-${Date.now()}.js`);
  };
}
