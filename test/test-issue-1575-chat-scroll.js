import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { CHAT_BOTTOM_THRESHOLD_PX, isNearChatBottom, shouldAutoScrollChat, shouldShowChatJumpButton } from '../extension/chat-scroll.js';
import { messages } from '../extension/locales/panel.js';

const source = readFileSync(new URL('../extension/sidepanel.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../extension/sidepanel.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../extension/sidepanel.css', import.meta.url), 'utf8');

function functionBody(name) {
  const match = source.match(new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`));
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

test('스텝과 완료 결과는 조건부로 이동하고 새 턴과 확인 카드는 맨 아래로 이동한다', () => {
  assert.match(functionBody('handleStepLog'), /scrollChatToBottom\(\);/);
  assert.match(functionBody('renderInThreadDone'), /scrollChatToBottom\(\);/);
  assert.match(functionBody('renderInThreadError'), /scrollChatToBottom\(\);/);
  assert.match(functionBody('appendMcpNotice'), /scrollChatToBottom\(\);/);
  assert.match(functionBody('appendUserMessage'), /scrollChatToBottom\(true\);/);
  assert.match(functionBody('createAssistantTurn'), /scrollChatToBottom\(true\);/);
  assert.match(functionBody('promptUserPlanConfirmation'), /scrollChatToBottom\(true\);/);
  assert.match(functionBody('promptUserRiskyConfirmation'), /scrollChatToBottom\(true\);/);
});

test('스크롤 위치와 메시지 포커스를 함께 보고 맨 아래로 버튼을 표시한다', () => {
  assert.match(source, /import \{ isNearChatBottom, shouldAutoScrollChat, shouldShowChatJumpButton \} from '\.\/chat-scroll\.js'/);
  assert.match(source, /chatViewport\.addEventListener\('scroll',/);
  assert.match(source, /chatFollowingBottom = isNearChatBottom\(chatViewport\)/);
  assert.match(source, /messageStream\.contains\(active\)/);
  assert.match(functionBody('scrollChatToBottom'), /shouldAutoScrollChat\(\{/);
  assert.doesNotMatch(functionBody('scrollChatToBottom'), /chatFollowingBottom = false/);
  assert.match(functionBody('scrollChatToBottom'), /if \(focusInMessages\) chatFocusScrollHeld = true;/);
  assert.match(functionBody('scrollChatToBottom'), /if \(!force && !chatFollowingBottom\) return;/);
  assert.match(functionBody('scrollChatToBottom'), /if \(!force && focusInMessageStream\(\)\)/);
  assert.match(functionBody('syncChatJumpButton'), /shouldShowChatJumpButton\(\{/);
  assert.match(functionBody('syncChatJumpButton'), /focusHeld: chatFocusScrollHeld/);
  const focusOut = source.match(/messageStream\.addEventListener\('focusout',[\s\S]*?\n  \}\);/);
  assert.ok(focusOut, 'messageStream focusout missing');
  assert.match(focusOut[0], /chatFocusScrollHeld = false;/);
  assert.doesNotMatch(focusOut[0], /chatFollowingBottom/);
  assert.match(functionBody('jumpChatToLatest'), /scrollChatToBottom\(true\)/);
  assert.match(functionBody('jumpChatToLatest'), /promptInput\.focus\(\)/);
  assert.match(source, /btnJumpToBottom\?\.addEventListener\('click', jumpChatToLatest\)/);
  assert.match(source, /event\.key !== 'End' || !focusInMessageStream\(\)/);
  assert.match(html, /<button type="button" class="chat-jump-bottom hidden" id="btnJumpToBottom"/);
  assert.match(html, /data-i18n="chat\.jumpToBottom">맨 아래로<\/span>/);
  assert.match(css, /\.chat-jump-bottom \{[\s\S]*?bottom: calc\(100% \+ 8px\)/);
  assert.equal(messages.ko['chat.jumpToBottom'], '맨 아래로');
  assert.equal(messages.en['chat.jumpToBottom'], 'Go to bottom');
});

test('화면을 비우면 맨 아래로 버튼을 감추고 처음 위치로 되돌린다', () => {
  const body = functionBody('clearMessageArea');
  assert.match(body, /chatFollowingBottom = true/);
  assert.match(body, /chatFocusScrollHeld = false/);
  assert.match(body, /syncChatJumpButton\(\)/);
  assert.match(body, /chatViewport\.scrollTop = 0/);
});
