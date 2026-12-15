export function clockToMinutes(value) {
  const [hours, minutes] = value.split(':').map(Number);
  return hours * 60 + minutes;
}

export function schedRunsGoal(type, watchMode) {
  return type !== 'none' && !(type === 'watch' && watchMode !== 'run');
}

export function withSlash(command) {
  return command.startsWith('/') ? command : '/' + command;
}

export function isValidBridgePort(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}
