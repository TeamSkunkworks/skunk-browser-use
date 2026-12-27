import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const html = readFileSync(new URL('../extension/sidepanel.html', import.meta.url), 'utf8');
const tokensCss = readFileSync(new URL('../extension/styles/tokens.css', import.meta.url), 'utf8');
const chatCss = readFileSync(new URL('../extension/styles/chat.css', import.meta.url), 'utf8');
const composerCss = readFileSync(new URL('../extension/styles/composer.css', import.meta.url), 'utf8');
const settingsCss = readFileSync(new URL('../extension/styles/settings.css', import.meta.url), 'utf8');
const settingsController = readFileSync(new URL('../extension/settings/settings-controller.js', import.meta.url), 'utf8');
const connectionJs = readFileSync(new URL('../extension/connection/sidepanel-connection.js', import.meta.url), 'utf8');

function relativeLuminance(hex) {
  const [r, g, b] = [1, 3, 5]
    .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fg, bg) {
  const [lighter, darker] = [relativeLuminance(fg), relativeLuminance(bg)].sort((a, b) => b - a);
  return (lighter + 0.05) / (darker + 0.05);
}

function parseVars(block) {
  const vars = {};
  for (const match of block.matchAll(/(--[a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) {
    vars[match[1]] = match[2];
  }
  return vars;
}

test('hidden error and hint elements are not statically attached via aria-describedby', () => {
  for (const id of [
    'drawerBackendSelect',
    'drawerPortInput',
    'drawerMaxStepsInput',
    'drawerMaxMinutesInput',
    'drawerMaxTokensInput',
  ]) {
    const tag = html.match(new RegExp(`<[^>]+id="${id}"[^>]*>`));
    assert.ok(tag, `missing element #${id}`);
    assert.doesNotMatch(tag[0], /\baria-describedby=/);
  }
  assert.match(settingsController, /drawerBackendSelect\.setAttribute\('aria-describedby', 'grokBackendHint'\)/);
  assert.match(settingsController, /drawerBackendSelect\.removeAttribute\('aria-describedby'\)/);
  assert.match(settingsController, /drawerPortInput\.setAttribute\('aria-describedby', 'drawerPortError'\)/);
  assert.match(settingsController, /drawerPortInput\.removeAttribute\('aria-describedby'\)/);
  assert.match(settingsController, /input\.setAttribute\('aria-describedby', errorId\)/);
  assert.match(settingsController, /input\.removeAttribute\('aria-describedby'\)/);
});

test('schedWatchThreshold has a label, globalStatusDot exposes status, and promptInput uses ARIA 1.2 combobox', () => {
  assert.match(html, /<label\s+for="schedWatchThreshold"\s+data-i18n="sched\.watchThreshold">/);
  const dot = html.match(/<[^>]+id="globalStatusDot"[^>]*>/);
  assert.ok(dot);
  assert.match(dot[0], /\brole="status"/);
  assert.match(dot[0], /\baria-label=/);
  assert.match(dot[0], /\bdata-i18n-aria-label="topbar\.connecting"/);
  assert.match(connectionJs, /dom\.globalStatusDot\.setAttribute\('aria-label', config\.title\)/);

  const wrapper = html.match(/<div\s+id="promptCombobox"[^>]*>/);
  const textarea = html.match(/<textarea\s+id="promptInput"[^>]*>/);
  assert.ok(wrapper && textarea);
  assert.doesNotMatch(wrapper[0], /\brole="combobox"/);
  assert.match(textarea[0], /\brole="combobox"/);
  assert.match(textarea[0], /\baria-expanded="false"/);
  assert.match(textarea[0], /\baria-autocomplete="list"/);
});

test('focus-visible rings stay visible in forced-colors mode and narrow layouts avoid overflow', () => {
  assert.match(settingsCss, /\.field:focus-visible\s*\{[^}]*outline:\s*2px solid transparent;/);
  assert.match(composerCss, /\.composer-input:focus-visible\s*\{[^}]*outline:\s*2px solid transparent;/);
  assert.doesNotMatch(settingsCss, /\.segmented-fill\s*\{[^}]*repeat\(4,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(settingsCss, /\.segmented-fill\s*\{[^}]*flex-wrap:\s*wrap;/);
  assert.match(settingsCss, /\.shortcut-cmd\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;/);
  assert.match(html, /<div class="card">\s*<div class="row row-stack">\s*<button[^>]+id="btnExportSettings"/);
});

test('dark and light mode text tokens meet WCAG AA 4.5:1 contrast and confirm icon uses var(--warn-tint)', () => {
  const darkBlock = tokensCss.match(/:root\s*\{([^}]+)\}/)?.[1] || '';
  const lightBlock = tokensCss.match(/:root\[data-theme="light"\]\s*\{([^}]+)\}/)?.[1] || '';
  const dark = parseVars(darkBlock);
  const light = parseVars(lightBlock);

  for (const bg of ['--bg', '--surface', '--raised']) {
    for (const fg of ['--text-3', '--text-4']) {
      assert.ok(
        contrastRatio(dark[fg], dark[bg]) >= 4.5,
        `dark ${fg} (${dark[fg]}) on ${bg} (${dark[bg]}) below 4.5:1`,
      );
      assert.ok(
        contrastRatio(light[fg], light[bg]) >= 4.5,
        `light ${fg} (${light[fg]}) on ${bg} (${light[bg]}) below 4.5:1`,
      );
    }
  }
  assert.match(chatCss, /\.confirm-card-icon\s*\{[^}]*background-color:\s*var\(--warn-tint\);/);
});

test('composer dragover outline uses a defined theme token', () => {
  const darkBlock = tokensCss.match(/:root\s*\{([^}]+)\}/)?.[1] || '';
  const lightBlock = tokensCss.match(/:root\[data-theme="light"\]\s*\{([^}]+)\}/)?.[1] || '';
  const dark = parseVars(darkBlock);
  const light = parseVars(lightBlock);

  const match = composerCss.match(/\.composer\.is-dragover\s*\{[^}]*outline:\s*2px dashed var\((--[a-z0-9-]+)\);/);
  assert.ok(match, 'missing .composer.is-dragover dashed outline rule');
  const token = match[1];
  assert.ok(dark[token], `undefined dark theme token ${token} in .composer.is-dragover`);
  assert.ok(light[token], `undefined light theme token ${token} in .composer.is-dragover`);
});
