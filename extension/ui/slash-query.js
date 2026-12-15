const SLASH_TOKEN = /(?:^|\s)\/([a-zA-Z0-9_\u1100-\u11ff\u3131-\u318e\uac00-\ud7a3-]*)$/;

export function slashQuery(text, cursorPos) {
  const value = String(text || '');
  const before = value.slice(0, cursorPos ?? value.length);
  const match = before.match(SLASH_TOKEN);
  if (!match) return null;
  return '/' + match[1];
}
