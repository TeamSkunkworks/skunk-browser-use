import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { CHAT_BOTTOM_THRESHOLD_PX, isNearChatBottom, shouldAutoScrollChat, shouldReleaseChatFocusHold, shouldShowChatJumpButton } from '../extension/ui/chat-scroll.js';
import { messages } from '../extension/locales/panel.js';

const entrySource = readFileSync(new URL('../extension/sidepanel.js', import.meta.url), 'utf8');
const turnSource = readFileSync(new URL('../extension/ui/turn-renderer.js', import.meta.url), 'utf8');
const runSource = readFileSync(new URL('../extension/ui/run-controller.js', import.meta.url), 'utf8');
const mcpSource = readFileSync(new URL('../extension/mcp/sidepanel-mcp.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../extension/sidepanel.html', import.meta.url), 'utf8');
const css = ['tokens.css', 'chat.css', 'composer.css', 'settings.css', 'history.css']
  .map((name) => readFileSync(new URL(`../extension/styles/${name}`, import.meta.url), 'utf8'))
  .join('\n');

function functionBody(name, fileSource = turnSource, indent = '  ') {
  const match = fileSource.match(new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n${indent}\\}`));
  assert.ok(match, `${name} missing`);
  return match[0];
}

test('맨 아래에서 임계값 안에 있으면 하단을 보고 있는 것으로 판정한다', () => {
  assert.equal(isNearChatBottom({ scrollTop: 900, scrollHeight: 1000, clientHeight: 100 }), true);
  assert.equal(isNearChatBottom({ scrollTop: 1000 - 100 - CHAT_BOTTOM_THRESHOLD_PX, scrollHeight: 1000, clientHeight: 100 }), true);
  assert.equal(isNearChatBottom({ scrollTop: 1000 - 100 - CHAT_BOTTOM_THRESHOLD_PX - 1, scrollHeight: 1000, clientHeight: 100 }), false);
  assert.equal(isNearChatBottom({ scrollTop: 0, scrollHeight: 80, clientHeight: 100 }), true);
  assert.equal(isNearChatBottom({ scrollTop: 0, scrollHeight: 1000, clientHeight: 100 }, 0), false);
  assert.equal(isNearChatBottom({}), true);
  assert.equal(isNearChatBottom({ scrollTop: Number.NaN, scrollHeight: 1000, clientHeight: 100 }), true);
});

test('맨 아래를 보고 포커스가 메시지 밖에 있을 때만 새 항목을 따라간다', () => {
  assert.equal(shouldAutoScrollChat({ following: true, focusInMessages: false }), true);
  assert.equal(shouldAutoScrollChat({ following: true, focusInMessages: true }), false);
  assert.equal(shouldAutoScrollChat({ following: false, focusInMessages: false }), false);
  assert.equal(shouldAutoScrollChat({ following: false, focusInMessages: true }), false);
  assert.equal(shouldAutoScrollChat({}), false);
});

test('직접 이동이나 확인 카드는 읽는 위치와 포커스를 덮어쓴다', () => {
  assert.equal(shouldAutoScrollChat({ following: false, focusInMessages: true, force: true }), true);
  assert.equal(shouldAutoScrollChat({ force: true }), true);
});

test('포커스 보류 중에는 맨 아래로 버튼을 보이고 보류가 풀리면 숨긴다', () => {
  assert.equal(shouldShowChatJumpButton({ following: true, focusHeld: false }), false);
  assert.equal(shouldShowChatJumpButton({ following: true, focusHeld: true }), true);
  assert.equal(shouldShowChatJumpButton({ following: false, focusHeld: false }), true);
  assert.equal(shouldShowChatJumpButton({ following: false, focusHeld: true }), true);
  assert.equal(shouldShowChatJumpButton({}), true);
});

test('포커스 때문에 보류된 뒤 밖으로 나가면 근접 상태를 유지한 채 다음 항목을 따라간다', () => {
  assert.equal(shouldAutoScrollChat({ following: true, focusInMessages: true }), false);
  assert.equal(shouldShowChatJumpButton({ following: true, focusHeld: true }), true);
  assert.equal(shouldAutoScrollChat({ following: true, focusInMessages: false }), true);
  assert.equal(shouldShowChatJumpButton({ following: true, focusHeld: false }), false);
});

test('맨 아래로 버튼으로 포커스가 옮겨가면 보류를 풀지 않고 버튼 밖으로 나갈 때만 푼다', () => {
  assert.equal(shouldReleaseChatFocusHold({ focusHeld: true, focusTargetIsJumpButton: true }), false);
  assert.equal(shouldReleaseChatFocusHold({ focusHeld: true, focusTargetInMessages: true }), false);
  assert.equal(shouldReleaseChatFocusHold({ focusHeld: true }), true);
  assert.equal(shouldReleaseChatFocusHold({ focusHeld: false }), false);
  assert.equal(shouldReleaseChatFocusHold({}), false);
});

test('스텝과 완료 결과는 조건부로 이동하고 직접 보낸 새 턴은 맨 아래로 이동한다', () => {
  assert.match(functionBody('handleStepLog'), /scrollChatToBottom\(\);/);
  assert.match(functionBody('renderInThreadDone'), /scrollChatToBottom\(\);/);
  assert.match(functionBody('renderInThreadError'), /scrollChatToBottom\(\);/);
  assert.match(functionBody('appendMcpNotice', mcpSource, '  '), /scrollChatToBottom\(\);/);
  assert.match(functionBody('appendUserMessage'), /scrollChatToBottom\(forceScroll\);/);
  assert.match(functionBody('createAssistantTurn'), /scrollChatToBottom\(forceScroll\);/);
  assert.match(turnSource, /function appendUserMessage\(text, imageCount = 0, note = '', forceScroll = true\)/);
  assert.match(turnSource, /function createAssistantTurn\(forceScroll = true\)/);
  const prepareBody = functionBody('prepareSubmitUI', runSource);
  assert.match(prepareBody, /const forceScroll = !options\?\.isScheduled && !options\?\.mcp;/);
  assert.match(prepareBody, /appendUserMessage\(goal, .*forceScroll\);/);
  assert.match(prepareBody, /createAssistantTurn\(forceScroll\);/);
  assert.match(functionBody('showSubmitRefusal'), /options\?\.forceScroll !== false/);
  assert.match(runSource, /forceScroll: !options\?\.isScheduled && !options\?\.mcp/);
});

test('스크롤 위치와 메시지 포커스를 함께 보고 맨 아래로 버튼을 표시한다', () => {
  assert.match(entrySource, /import \{ isNearChatBottom \} from '\.\/ui\/chat-scroll\.js'/);
  assert.match(turnSource, /import \{ shouldAutoScrollChat, shouldReleaseChatFocusHold, shouldShowChatJumpButton \} from '\.\.\/ui\/chat-scroll\.js'/);
  assert.match(entrySource, /chatViewport\.addEventListener\('scroll',/);
  assert.match(entrySource, /state\.chatFollowingBottom = isNearChatBottom\(dom\.chatViewport\)/);
  assert.match(turnSource, /dom\.messageStream\.contains\(active\)/);
  assert.match(functionBody('scrollChatToBottom'), /shouldAutoScrollChat\(\{/);
  assert.doesNotMatch(functionBody('scrollChatToBottom'), /state\.chatFollowingBottom = false/);
  assert.match(functionBody('scrollChatToBottom'), /if \(focusInMessages\) state\.chatFocusScrollHeld = true;/);
  assert.match(functionBody('scrollChatToBottom'), /if \(!force && !state\.chatFollowingBottom\) return;/);
  assert.match(functionBody('scrollChatToBottom'), /if \(!force && focusInMessageStream\(\)\)/);
  assert.match(functionBody('syncChatJumpButton'), /shouldShowChatJumpButton\(\{/);
  assert.match(functionBody('syncChatJumpButton'), /focusHeld: state\.chatFocusScrollHeld/);
  const releaseBody = functionBody('releaseChatFocusHold');
  assert.match(releaseBody, /shouldReleaseChatFocusHold\(\{/);
  assert.match(releaseBody, /focusTargetIsJumpButton: event\.relatedTarget === dom\.btnJumpToBottom/);
  assert.match(releaseBody, /state\.chatFocusScrollHeld = false;/);
  assert.doesNotMatch(releaseBody, /chatFollowingBottom/);
  assert.match(entrySource, /dom\.messageStream\.addEventListener\('focusout', api\.releaseChatFocusHold\)/);
  assert.match(entrySource, /dom\.btnJumpToBottom\?\.addEventListener\('focusout', api\.releaseChatFocusHold\)/);
  assert.match(functionBody('jumpChatToLatest'), /scrollChatToBottom\(true\)/);
  assert.match(functionBody('jumpChatToLatest'), /dom\.promptInput\.focus\(\)/);
  assert.match(entrySource, /dom\.btnJumpToBottom\?\.addEventListener\('click', api\.jumpChatToLatest\)/);
  assert.match(entrySource, /event\.key !== 'End' \|\| !api\.focusInMessageStream\(\)/);
  assert.match(html, /<button type="button" class="chat-jump-bottom hidden" id="btnJumpToBottom"/);
  assert.match(html, /data-i18n="chat\.jumpToBottom">맨 아래로<\/span>/);
  assert.match(css, /\.chat-jump-bottom \{[\s\S]*?bottom: calc\(100% \+ 8px\)/);
  assert.equal(messages.ko['chat.jumpToBottom'], '맨 아래로');
  assert.equal(messages.en['chat.jumpToBottom'], 'Go to bottom');
});

test('화면을 비우면 맨 아래로 버튼을 감추고 처음 위치로 되돌린다', () => {
  const body = functionBody('clearMessageArea', runSource);
  assert.match(body, /state\.chatFollowingBottom = true/);
  assert.match(body, /state\.chatFocusScrollHeld = false/);
  assert.match(body, /syncChatJumpButton\(\)/);
  assert.match(body, /dom\.chatViewport\.scrollTop = 0/);
});
