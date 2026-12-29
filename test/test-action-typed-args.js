import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { actionSchemaFor, buildRetryPrompt, buildSessionPreamble, extractAndValidateAction, extractAndValidatePlan, formatLastActionResult } from '../bridge/backends/agy-client.js';
import { CdpController } from '../extension/agent/cdp/cdp-controller.js';
import { AgentLoop } from '../extension/agent/loop/agent-loop.js';

test('press_key preserves literal and modified space through action parsing', () => {
  for (const key of [' ', 'Ctrl+ ']) {
    const action = { action: 'press_key', key };
    for (const input of [
      action,
      { action: 'press_key', args: { key } },
      { ...action, args: { key: 'Enter' } },
      JSON.stringify(action),
    ]) {
      assert.equal(extractAndValidateAction(input).key, key);
    }
  }
  for (const key of ['', '  ', '\t']) {
    assert.throws(() => extractAndValidateAction({ action: 'press_key', key }), /"key"/);
  }
});

test('browser actions reject non-string arguments before dispatch', () => {
  for (const [base, field, invalid] of [
    [{ action: 'navigate' }, 'url', ['https://example.com']],
    [{ action: 'new_tab' }, 'url', 1],
    [{ action: 'wait', timeoutMs: 500 }, 'url', { hostname: 'example.com' }],
    [{ action: 'press_key' }, 'key', 42],
    [{ action: 'find' }, 'query', ['search']],
    [{ action: 'javascript' }, 'code', { text: 'document.title' }],
    [{ action: 'call_tool' }, 'tool', true],
    [{ action: 'upload', ref: 3 }, 'files', ['valid.txt', 2]],
    [{ action: 'upload', ref: 3, path: 'valid.txt' }, 'files', 'invalid.txt'],
  ]) {
    const action = { ...base, [field]: invalid };
    assert.throws(() => extractAndValidateAction(action), new RegExp(`"${field}"`));
    if (base.action !== 'call_tool') {
      const { action: name, ...args } = action;
      assert.throws(() => extractAndValidateAction({ action: name, args }), new RegExp(`"${field}"`));
    }
  }
  assert.throws(() => extractAndValidateAction({ action: 'batch', actions: [
    { action: 'click', ref: 1 },
    { action: 'upload', ref: 2, files: [{}] },
  ] }), /"files"/);

  assert.equal(extractAndValidateAction({ action: 'find', text: 'search' }).text, 'search');
  assert.equal(extractAndValidateAction({ action: 'javascript', script: 'document.title' }).script, 'document.title');
  assert.equal(extractAndValidateAction({ action: 'call_tool', text: 'lookup' }).text, 'lookup');
  assert.deepEqual(extractAndValidateAction({ action: 'upload', ref: 3, files: ['one.txt', 'two.txt'] }).files, ['one.txt', 'two.txt']);
});

test('press_enter accepts only boolean values in every action input format', () => {
  for (const pressEnter of ['false', 'true', 0, 1, [], {}, '   ', '\t', '']) {
    const type = { action: 'type', ref: 1, text: 'hi', press_enter: pressEnter, reason: 'type' };
    for (const input of [
      type,
      { action: 'type', args: { ref: 1, text: 'hi', press_enter: pressEnter }, reason: 'type' },
      { action: 'batch', actions: [structuredClone(type), { action: 'click', ref: 2 }], reason: 'batch' },
      { structured_output: structuredClone(type) },
      JSON.stringify(type),
    ]) {
      assert.throws(() => extractAndValidateAction(input), /"press_enter" to be a boolean/, String(pressEnter));
    }
  }
});

test('boolean and omitted press_enter pass through unchanged', () => {
  assert.equal(extractAndValidateAction({ action: 'type', ref: 1, text: 'hi', press_enter: false }).press_enter, false);
  assert.equal(extractAndValidateAction({ action: 'type', ref: 1, text: 'hi', press_enter: true }).press_enter, true);
  assert.equal(extractAndValidateAction({ action: 'type', ref: 1, text: 'hi', press_enter: null }).press_enter, null);
  assert.equal(extractAndValidateAction({ action: 'scroll', direction: 'down', amount: null, reason: 'scroll' }).amount, null);
});

test('scroll amount accepts only non-negative integers or integer strings', () => {
  for (const amount of ['500px', 'abc', '', ' ', '\t', '1.5', '1e3', '-100', '99999999999999999999999', -100, 1.5, true, [], {}]) {
    const scroll = { action: 'scroll', direction: 'down', amount, reason: 'scroll' };
    for (const input of [
      scroll,
      { action: 'scroll', args: { direction: 'down', amount }, reason: 'scroll' },
      { action: 'batch', actions: [structuredClone(scroll), { action: 'click', ref: 2 }], reason: 'batch' },
      { structured_output: structuredClone(scroll) },
      JSON.stringify(scroll),
    ]) {
      assert.throws(() => extractAndValidateAction(input), /"amount" to be a non-negative integer/, String(amount));
    }
  }
  for (const amount of [0, '0', 1, 500, '500']) {
    assert.equal(extractAndValidateAction({ action: 'scroll', direction: 'down', amount, reason: 'scroll' }).amount, amount);
  }
});

test('typed args are checked only for the actions that read them', () => {
  const click = extractAndValidateAction({ action: 'click', ref: 1, press_enter: 'false', amount: '500px', reason: 'click' });
  assert.equal(click.action, 'click');
  assert.equal(click.ref, 1);
  const type = extractAndValidateAction({ action: 'type', ref: 1, text: 'hi', amount: '500px', press_enter: false, reason: 'type' });
  assert.equal(type.press_enter, false);
  const scroll = extractAndValidateAction({ action: 'scroll', direction: 'down', press_enter: 'false', reason: 'scroll' });
  assert.equal(scroll.direction, 'down');
});

test('args values are checked against their enums and integer types, not only top-level fields', () => {
  for (const input of [
    { action: 'scroll', direction: 'sideways', reason: 'scroll' },
    { action: 'scroll', args: { direction: 'sideways' }, reason: 'scroll' },
    { action: 'wait', state: 'gone', timeoutMs: 100, reason: 'wait' },
    { action: 'wait', args: { state: 'gone' }, reason: 'wait' },
    { action: 'click', args: { ref: 'abc' }, reason: 'click' },
    { action: 'switch_tab', args: { tabId: 'tab-2' }, reason: 'switch' },
  ]) {
    assert.throws(() => extractAndValidateAction(JSON.stringify(input)), undefined, JSON.stringify(input));
  }
  assert.equal(extractAndValidateAction(JSON.stringify({ action: 'scroll', direction: 'Up', reason: 'scroll' })).direction, 'up');
  assert.equal(extractAndValidateAction(JSON.stringify({ action: 'scroll', args: { direction: ' up ' }, reason: 'scroll' })).direction, 'up');
  assert.equal(extractAndValidateAction(JSON.stringify({ action: 'wait', args: { state: 'Hidden', timeoutMs: 100 }, reason: 'wait' })).state, 'hidden');
  assert.equal(extractAndValidateAction(JSON.stringify({ action: 'extract_table', format: 'JSON', reason: 'read table' })).format, 'json');
});

test('save_download all flag is an explicit boolean available in the browser schema', () => {
  assert.equal(actionSchemaFor('browser').properties.all.type, 'boolean');
  assert.equal(extractAndValidateAction({
    action: 'save_download',
    source: 'extract_table',
    format: 'csv',
    all: true,
  }).all, true);
  assert.equal(extractAndValidateAction({
    action: 'save_download',
    source: 'read',
    format: 'md',
    all: false,
  }).all, false);
  for (const all of ['true', 'false', 0, 1, [], {}]) {
    assert.throws(() => extractAndValidateAction({
      action: 'save_download',
      source: 'read',
      format: 'md',
      all,
    }));
  }
});

test('empty optional integers and enums stay absent, and spaced integers are trimmed', () => {
  assert.equal(extractAndValidateAction({ action: 'close_tab', tabId: '' }).action, 'close_tab');
  assert.equal(extractAndValidateAction({ action: 'click', ref: 3, toRef: '' }).toRef, '');
  assert.equal(extractAndValidateAction({ action: 'wait', text: 'hello', timeoutMs: '' }).timeoutMs, '');
  assert.equal(extractAndValidateAction({ action: 'scroll', direction: '' }).direction, undefined);
  assert.equal(extractAndValidateAction({ action: 'scroll', direction: '   ' }).direction, undefined);
  assert.equal(extractAndValidateAction({ action: 'click', ref: ' 3 ' }).ref, '3');
  assert.equal(extractAndValidateAction({ action: 'scroll', direction: 'down', amount: ' 12 ' }).amount, '12');
  assert.throws(() => extractAndValidateAction({ action: 'click', ref: ' 3px ' }), /"ref" to be a non-negative integer/);
});

test('a parsed non-action does not hide a later action', () => {
  const done = JSON.stringify({ action: 'done', message: 'hi', reason: 'finish' });
  assert.equal(extractAndValidateAction(`Plan [1, 2] then: ${done}`).message, 'hi');
  assert.equal(extractAndValidateAction(`Use {} for defaults. ${done}`).message, 'hi');
  assert.equal(extractAndValidateAction(`I will pass ["ref"] and then: ${done}`).message, 'hi');
  assert.equal(extractAndValidateAction(`{"note":1} ${done}`).message, 'hi');
  assert.throws(() => extractAndValidateAction('{"note":1}'), /Missing "action" string field/);
  assert.throws(() => extractAndValidateAction('Plan [1, 2] then: {"note":1}'), /Missing "action" string field/);
});

test('a parsed batch that fails validation is not replaced by an inner action', () => {
  const items = [
    { action: 'click', ref: 3, reason: 'a' },
    { action: 'type', ref: 4, reason: 'b' },
  ];
  const array = JSON.stringify(items);
  const wrapped = JSON.stringify({ action: 'batch', actions: items });
  const fence = `\`\`\`json\n${array}\n\`\`\``;
  for (const input of [array, wrapped, fence]) {
    assert.throws(() => extractAndValidateAction(input), /Action "type" needs a "ref" and a "text" string/);
  }
  const done = JSON.stringify({ action: 'done', message: 'hi', reason: 'finish' });
  assert.equal(extractAndValidateAction(`${array} ${done}`).message, 'hi');
});

test('an unmatched quote in prose does not hide a later action', () => {
  const done = JSON.stringify({ action: 'done', message: 'hi', reason: 'finish' });
  assert.equal(extractAndValidateAction(`Button is 5" wide. ${done}`).message, 'hi');
  assert.equal(extractAndValidateAction(`Button is 5" wide. ${done} trailing {invalid}`).message, 'hi');
});


test('unclosed brackets before a valid action do not exhaust the scan', () => {
  const noise = '{'.repeat(5) + 'x'.repeat(2000);
  const action = JSON.stringify({ action: 'done', message: 'hi', reason: 'finish' });
  assert.equal(extractAndValidateAction(`${noise} ${action}`).message, 'hi');
});

test('the first complete action is found in prose, fences, nested brackets and strings containing fences', () => {
  const done = (message) => JSON.stringify({ action: 'done', message, reason: 'finish' });
  const cases = [
    `Plan [step 1] then:\n${done('hi')}`,
    `${done('hi')}\nTrailing note with a closing brace }`,
    `${done('hi')}\n${done('bye')}`,
    `Example:\n\`\`\`js\nconsole.log(1)\n\`\`\`\nAnswer:\n\`\`\`json\n${done('hi')}\n\`\`\``,
    JSON.stringify({ action: 'done', message: '```hi```', reason: 'finish' }),
  ];
  const messages = cases.map((text) => extractAndValidateAction(text).message);
  assert.deepEqual(messages, ['hi', 'hi', 'hi', 'hi', '```hi```']);
});

test('done with an object message and no reason does not copy the object into reason', () => {
  const action = extractAndValidateAction(JSON.stringify({ action: 'done', message: { title: '뉴스' } }));
  assert.deepEqual(action.message, { title: '뉴스' });
  assert.equal(typeof action.reason, 'string');
  assert.equal(action.reason, 'Perform done');
});


test('unclosed JSON candidates are bounded', () => {
  assert.throws(() => extractAndValidateAction('['.repeat(100000)));
});

test('single-key action wrappers use the same scope and argument validation as flat actions', () => {
  assert.deepEqual(extractAndValidateAction('{"click":{"ref":"48"}}'), {
    action: 'click', ref: '48', reason: 'Perform click',
  });
  assert.equal(extractAndValidateAction('{"done":{"message":"안녕"}}', 'read-only').message, '안녕');
  assert.equal(extractAndValidateAction('{"navigate":{"url":"https://example.com"}}').url, 'https://example.com');
  assert.throws(() => extractAndValidateAction('{"click":{}}'), /needs/);
  for (const raw of [
    '{"click":{"ref":48},"done":{"message":"hi"}}',
    '{"click":{"ref":48,"action":"done"}}',
    '{"click":[{"ref":48}]}',
  ]) {
    assert.throws(() => extractAndValidateAction(raw), /Missing "action"/);
  }
  assert.throws(() => extractAndValidateAction('{"click":{"ref":48}}', 'read-only'), /Missing "action"/);
});

test('batch type aliases and wrappers preserve order and cannot bypass batch validation', () => {
  const batch = extractAndValidateAction('{"action":"batch","actions":[{"type":"form_input","ref":"169","text":"DevOps"},{"click":{"ref":"170"}}]}');
  assert.deepEqual(batch.actions, [
    { action: 'form_input', ref: '169', text: 'DevOps', reason: 'Perform form_input' },
    { action: 'click', ref: '170', reason: 'Perform click' },
  ]);
  assert.equal(extractAndValidateAction('{"action":"batch","actions":[{"type":"click","ref":170}]}').action, 'click');
  for (const item of [{ type: 'done', message: 'hi' }, { shell: { command: 'dir' } }, { action: null, type: 'click', ref: 1 }]) {
    assert.throws(() => extractAndValidateAction({ action: 'batch', actions: [item] }), /Batch action 1/);
  }
  assert.throws(() => extractAndValidateAction('{"action":"batch","actions":[{"type":"click"}]}'), /needs/);
});

test('tab actions accept the displayed # prefix without relaxing integer validation', () => {
  for (const action of ['switch_tab', 'close_tab']) {
    assert.equal(extractAndValidateAction({ action, tabId: '#525323010' }).tabId, '525323010');
    for (const tabId of ['##12', '#-1', '#12x', '#9007199254740992']) {
      assert.throws(() => extractAndValidateAction({ action, tabId }), /non-negative integer/);
    }
  }
  assert.throws(() => extractAndValidateAction('{"action":"click","ref":"#48"}'), /non-negative integer/);
});

test('browser preamble explains javascript result limits and when to use other actions', () => {
  const prompt = buildSessionPreamble({ goal: 'Inspect the page', scope: 'browser' });
  assert.match(prompt, /javascript \{ code, maxLength\? \}.*4,000 characters by default.*200–20,000 characters.*prefer read for long text or extract_table for tables/);
});

for (const { name, maxLength, expectedLength, truncated } of [
  { name: 'default', expectedLength: 4000, truncated: true },
  { name: 'default for an empty string', maxLength: '', expectedLength: 4000, truncated: true },
  { name: 'default for a whitespace-only string', maxLength: '   ', expectedLength: 4000, truncated: true },
  { name: 'above maximum', maxLength: 30000, expectedLength: 20000, truncated: true },
  { name: 'below minimum', maxLength: 0, expectedLength: 200, truncated: true },
  { name: 'explicit larger budget', maxLength: 18000, expectedLength: 16011, truncated: false },
]) {
  test(`javascript result respects its ${name} length through the bridge`, async () => {
    const cdpController = new CdpController();
    cdpController.withSession = (tabId, work) => work({ tabId });
    let pageValue;
    cdpController.evaluate = async (_target, expression) => {
      const result = await runInNewContext(expression);
      pageValue = result.value;
      return result;
    };
    const loop = new AgentLoop({ cdpController, onStepLog() {}, onStatusChange() {} });
    loop.targetTabId = 1;
    const code = `return { text: 'x'.repeat(${truncated ? 24000 : 16000}) }`;
    const action = extractAndValidateAction({ action: 'javascript', code, maxLength });
    const outcome = await loop.executeAction(action, null);
    assert.equal(outcome.ok, true);
    loop.recordSuccess({ url: 'https://example.com/' }, action, '', outcome);
    const formatted = formatLastActionResult(JSON.parse(JSON.stringify(loop.lastResults)));
    const expected = truncated
      ? `{"text":"${'x'.repeat(expectedLength - 9)}\n[truncated: showing ${expectedLength} of 24011 chars]`
      : JSON.stringify({ text: 'x'.repeat(expectedLength - 11) });
    assert.equal(pageValue, expected);
    assert.equal(outcome.detail, expected);
    assert.equal(formatted, expected);
  });
}

test('preambles show parseable JSON examples permitted by their scopes', () => {
  for (const [scope, expected] of [['browser', ['click', 'batch']], ['read-only', ['snapshot']]]) {
    const prompt = buildSessionPreamble({ goal: 'Inspect the page', scope });
    const examples = Array.from(prompt.matchAll(/^.* Example: (\{.*\})$/gm), ([, json]) => {
      const example = JSON.parse(json);
      if (example.action === 'batch') assert.ok(example.actions.every((item) => typeof item.action === 'string'));
      return extractAndValidateAction(example, scope).action;
    });
    assert.deepEqual(examples, expected);
  }
});

test('retry prompts explain the specific format rejected by the parser', () => {
  for (const [input, guidance, exampleAction] of [
    ['Plain text', /without Markdown or surrounding text/, 'snapshot'],
    ['{"note":"Plain text"}', /not use the action name as a wrapper key/, 'snapshot'],
    ['{"action":"batch","actions":[{}]}', /"action" string in each batch item, not "type"/, 'batch'],
  ]) {
    assert.throws(() => extractAndValidateAction(input), (error) => {
      const retry = buildRetryPrompt(error.message);
      assert.match(retry, guidance);
      const example = JSON.parse(retry.match(/ Example(?: of valid JSON)?: (\{.*\})/)[1]);
      assert.equal(example.action, exampleAction);
      assert.equal(extractAndValidateAction(example).action, exampleAction);
      return true;
    });
  }
});


test('desktop input rejects whitespace keys and drops empty optional fields', () => {
  assert.throws(() => extractAndValidateAction({ action: 'desktop_key', key: ' ' }, 'computer'), /needs a "key"/);
  assert.equal(extractAndValidateAction({ action: 'desktop_key', key: ' ', args: { key: 'Enter' } }, 'computer').key, 'Enter');
  assert.equal(extractAndValidateAction({ action: 'desktop_key', key: 'A', modifiers: ' ' }, 'computer').modifiers, undefined);
  const click = extractAndValidateAction({ action: 'desktop_click', x: 1, y: 2, button: '', count: ' ' }, 'computer');
  assert.equal(click.button, undefined);
  assert.equal(click.count, undefined);
});

test('call_tool rejects invalid argument objects and done requires readable text', () => {
  for (const args of ['{bad', [], 123]) {
    assert.throws(() => extractAndValidateAction({ action: 'call_tool', tool: 'lookup', args }), /"args" to be an object/);
  }
  for (const message of [123, {}, []]) {
    assert.throws(() => extractAndValidateAction({ action: 'done', message }), /non-empty "message"/);
  }
  assert.equal(extractAndValidateAction({ action: 'done', message: ' ', answer: 'answer' }).message, 'answer');
  assert.equal(extractAndValidateAction({ action: 'done', message: {}, answer: 'answer' }).message, 'answer');
  assert.equal(extractAndValidateAction({ action: 'done', message: [], answer: 'answer' }).message, 'answer');
  assert.deepEqual(extractAndValidateAction({ action: 'done', message: ['answer'] }).message, ['answer']);
  assert.deepEqual(extractAndValidateAction({ action: 'done', message: { summary: '완료' } }).message, { summary: '완료' });
});


test('action parsing preserves explicit empty text and rejects invalid refs and wait or upload values', () => {
  assert.equal(extractAndValidateAction({ action: 'type', ref: 1, text: '', args: { text: 'overwrite' } }).text, '');
  assert.throws(() => extractAndValidateAction({ action: 'click', ref: 0 }), /positive integer/);
  assert.throws(() => extractAndValidateAction({ action: 'upload', ref: 1, files: [''] }), /filename string array/);
  assert.throws(() => extractAndValidateAction({ action: 'wait', text: {} }), /"text" to be a string/);
  assert.throws(() => extractAndValidatePlan({ action: 'plan', goalSummary: {} }), /non-empty "goalSummary"/);
});
