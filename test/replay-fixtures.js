export function replayTarget(role, name, context) {
  return { role, name, label: '', region: JSON.stringify(['', context]), type: '', href: '' };
}

export function replayStep(action, target, url = 'https://example.com/orders') {
  const guard = { url, digest: 'a'.repeat(64) };
  return { before: guard, after: guard, action, target };
}
