const stageCodes = new Map([
  ['setup', 'unknown'],
  ['tab_lookup', 'tab_not_found'],
  ['debugger_attach', 'debugger_attach_failed'],
  ['initial_observation', 'observation_failed'],
]);

export function supportPreQueryFailure(value) {
  const stage = value?.stage;
  const knownCode = stageCodes.get(stage);
  if (!knownCode) return undefined;
  return { stage, code: value.code === knownCode ? knownCode : 'unknown' };
}
