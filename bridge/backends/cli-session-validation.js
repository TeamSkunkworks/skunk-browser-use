const CLI_AUTH_FAILURE = /\b(?:not logged in|authentication (?:failed|required)|unauthorized|invalid api key)\b/i;
const CLI_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isCliAuthFailure(message, additionalPattern) {
  return CLI_AUTH_FAILURE.test(message) || additionalPattern.test(message);
}

export function isCliSessionId(id) {
  return typeof id === 'string' && CLI_SESSION_ID.test(id);
}
