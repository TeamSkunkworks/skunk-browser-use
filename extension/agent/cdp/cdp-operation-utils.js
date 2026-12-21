export function isContextLostError(error) {
  return /Cannot find context with specified id|Execution context was destroyed|Cannot find default execution context/i.test(String(error?.message || ''));
}
