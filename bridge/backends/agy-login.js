const LOGIN_HINT_PATTERN = /please sign in|not signed in|not logged in|agy login|로그인/i;

export function isAgyLoginFailure(text) {
  return LOGIN_HINT_PATTERN.test(String(text || ''));
}
