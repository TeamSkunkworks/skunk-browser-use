const UNSAFE_CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

export function isDevMode(env = process.env) {
  return /^(1|true)$/i.test(String(env.AGY_BRIDGE_DEV || '').trim());
}

export function printableText(text) {
  return String(text)
    .split(/\r?\n/)
    .map((line) => line.replace(UNSAFE_CONTROL_CHARS, (ch) => `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`))
    .join('\n');
}

export function devLog(title, body = '') {
  if (!isDevMode()) return;
  const text = String(body);
  console.log(text ? `[Bridge][dev] ${title}\n${printableText(text)}` : `[Bridge][dev] ${title}`);
}
