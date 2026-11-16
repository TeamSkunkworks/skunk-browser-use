export const UI_THEME_PREFERENCES = Object.freeze(['system', 'dark', 'light']);

export function normalizeThemePreference(value) {
  return UI_THEME_PREFERENCES.includes(value) ? value : 'dark';
}

export function effectiveTheme(preference, prefersLight) {
  const normalized = normalizeThemePreference(preference);
  if (normalized === 'system') return prefersLight ? 'light' : 'dark';
  return normalized;
}
