const CLI_NAMES = Object.freeze({
  agy: 'agy',
  codex: 'Codex',
  claude: 'Claude Code',
  grok: 'Grok',
  opencode: 'OpenCode',
  meta: 'Meta (Muse Code)',
  omp: 'OMP',
});
export const AGENT_BACKENDS = Object.freeze(Object.keys(CLI_NAMES));

export function normalizeAgentBackend(value) {
  return AGENT_BACKENDS.includes(value) ? value : '';
}

export function agentCliName(backend) {
  return CLI_NAMES[normalizeAgentBackend(backend) || 'agy'];
}

export function agentCliPathEnv(backend) {
  return `${(normalizeAgentBackend(backend) || 'agy').toUpperCase()}_PATH`;
}

export function agentSettingKey(backend, key) {
  const normalized = normalizeAgentBackend(backend);
  return !normalized || normalized === 'agy' ? key : `${key}${normalized[0].toUpperCase()}${normalized.slice(1)}`;
}

export const AGENT_MODEL_SETTING_KEYS = Object.freeze(AGENT_BACKENDS.flatMap((backend) => [
  agentSettingKey(backend, 'preferredModel'),
  agentSettingKey(backend, 'preferredEffort'),
]));
