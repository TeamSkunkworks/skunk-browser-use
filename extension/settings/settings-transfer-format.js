import { AGENT_BACKENDS, agentCliName, agentSettingKey } from '../shared/agent-backend.js';
import { normalizeReplayPath } from '../agent/replay.js';
import { numberLocale, t } from '../shared/i18n.js';

export function importedSettingLabel(key) {
  const labels = {
    agentBackend: 'settings.backend',
    execScope: 'composer.scope',
    uiLocale: 'settings.language',
    sendKey: 'settings.sendKey',
    historyEnabled: 'settings.historyEnabled',
    historyMaskInputs: 'settings.historyMask',
    historyMaxEntries: 'settings.historyMaxEntries',
    historyMaxDays: 'settings.historyMaxDays',
  };
  if (labels[key]) return t(labels[key]);
  for (const backend of AGENT_BACKENDS) {
    if (key === agentSettingKey(backend, 'preferredModel')) {
      return t('backup.settingModel', { backend: agentCliName(backend) });
    }
    if (key === agentSettingKey(backend, 'preferredEffort')) {
      return t('backup.settingEffort', { backend: agentCliName(backend) });
    }
  }
  return key;
}

export function importedSettingValue(key, value) {
  if (key === 'agentBackend') return value ? agentCliName(value) : t('settings.backendAuto');
  if (key === 'execScope') {
    const scopeKey = value === 'read-only' ? 'readOnly' : value === 'local-read' ? 'localRead' : value;
    return t(`scope.${scopeKey}`);
  }
  if (key === 'uiLocale') return t(`settings.language.${value}`);
  if (key === 'sendKey') return t(value === 'mod-enter' ? 'backup.valueModEnter' : 'backup.valueEnter');
  if (key === 'historyEnabled' || key === 'historyMaskInputs') {
    return t(value ? 'backup.valueOn' : 'backup.valueOff');
  }
  if (key.startsWith('preferredEffort')) {
    const localized = t(`effort.${value}`);
    return localized === `effort.${value}` ? String(value) : localized;
  }
  if (typeof value === 'number') return value.toLocaleString(numberLocale());
  return String(value);
}

export function describeImportedReplayPath(path) {
  const replayPath = normalizeReplayPath(path);
  if (!replayPath) return '';
  return replayPath.steps.map((step, index) => {
    const action = step.action.action === 'navigate'
      ? `${t('backup.replayNavigate')}: ${step.action.url}`
      : `${step.action.action} · ${step.target.role} · ${step.target.name}${step.target.href ? ` · ${step.target.href}` : ''}`;
    return `${index + 1}. ${step.before.url} → ${action} → ${step.after.url}`;
  }).join('\n');
}
