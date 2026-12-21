export function decideResumeDraft(snapshot, current) {
  const saved = snapshot ?? '';
  const value = current ?? '';
  if (value.trim() === '' || value === saved) return { note: '', composer: saved };
  if (value.startsWith(saved)) {
    const suffix = value.slice(saved.length);
    if (suffix.trim() === '') return { note: '', composer: saved };
    return { note: suffix, composer: saved };
  }
  return { note: value, composer: saved };
}
