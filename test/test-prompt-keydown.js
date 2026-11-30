import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { slashQuery } from '../extension/slash-query.js';

const source = readFileSync(new URL('../extension/sidepanel.js', import.meta.url), 'utf8');
const handler = source.match(/^function handlePromptKeydown\(e\) \{[\s\S]*?^\}/m)?.[0];

for (const isMac of [false, true]) {
  test(`${isMac ? 'Cmd' : 'Ctrl'}+Enter sends the typed goal with slash suggestions open; Enter selects the suggestion`, () => {
    const promptInput = { value: '/da', selectionStart: 3 };
    const submitted = [];
    const suggestion = { prompt: 'Daily report' };
    const handlePromptKeydown = runInNewContext(`(${handler})`, {
      sendKey: 'mod-enter',
      isMac,
      promptInput,
      slashPopup: { classList: { contains: () => false } },
      slashCurrentItems: [suggestion],
      slashSelectedIndex: 0,
      slashQuery,
      currentAgentLoop: null,
      selectSlashItem: (item) => { promptInput.value = item.prompt; },
      handleUserSubmit: () => submitted.push(promptInput.value),
    });

    handlePromptKeydown({ key: 'Enter', ctrlKey: !isMac, metaKey: isMac, preventDefault() {} });
    assert.deepEqual(submitted, ['/da']);
    assert.equal(promptInput.value, '/da');

    handlePromptKeydown({ key: 'Enter', preventDefault() {} });
    assert.equal(promptInput.value, suggestion.prompt);
    assert.deepEqual(submitted, ['/da']);
  });
}
