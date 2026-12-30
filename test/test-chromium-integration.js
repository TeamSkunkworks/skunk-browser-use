import { AsyncLocalStorage } from 'node:async_hooks';
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import timersPromises from 'node:timers/promises';
import { chromium } from 'playwright';
import { CdpController, FRAME_READ_TIMEOUT_MS, MAX_CHILD_FRAMES, scrubSnapshotOutput } from '../extension/agent/cdp/cdp-controller.js';
import { pageIdentities } from '../bridge/backends/agy-client.js';
import { createSecretVault } from '../extension/settings/secret-values.js';
import { CONTEXT_ROW_TEXT_LIMIT, formatObservationLine, formatObservationLines, getSnapshotScript, MAX_FRAME_PROBES, MAX_FRAME_TEXTS, pageModalHelpersSource } from '../extension/agent/snapshot/dom-snapshot.js';
import { AgentLoop, pageControlFailureReason, PAGE_UNCONTROLLABLE } from '../extension/agent/loop/agent-loop.js';
import { bytesFromBase64, jpegPixelSize } from '../extension/agent/media/gif-frames.js';
import { PAGE_FINGERPRINT_SCRIPT, pageSignature, stallSignature } from '../extension/agent/snapshot/page-fingerprint.js';
import { buildExtractTableScript } from '../extension/agent/page-scripts/read.js';
import { classifyRiskyAction, createRiskyState, isSamePointTarget } from '../extension/agent/risky-actions.js';
import { MODEL_SCREEN_MAX_SIDE } from '../extension/agent/media/screen-capture.js';
import { assertChromiumVersion, isChromium125Required, minimumChromiumMajor, resolveChromium125Executable } from '../scripts/check-chromium-125.js';

const TAB_ID = 1;
const chromium125Required = isChromium125Required();

function dragScrollPage(sourceTop, targetTop, height) {
  return `<html><body style="margin:0;height:${height}px;position:relative">
<div id="source" data-agy-ref="1" style="position:absolute;left:20px;top:${sourceTop}px;width:120px;height:60px;background:#eee">source</div>
<div id="target" data-agy-ref="2" style="position:absolute;left:20px;top:${targetTop}px;width:240px;height:200px;background:#cfc">target</div>
<script>
window.__events = [];
for (const type of ['mousedown', 'mouseup']) document.addEventListener(type, (e) => window.__events.push(type + ':' + (e.target.id || e.target.tagName)));
</script></body></html>`;
}

const COMMAND_TIMEOUT_MS = 3000;
const SETTLE_BUDGET_MS = 1000;
const SETTLE_RUNS = 3;
const SLOW_RESPONSE_MS = 400;
const SECRET_PASSWORD = 'Hunter2-Secret!';
const CARD_NUMBER = '4111111111111111';

const PAGES = {
  '/label-links': `<html><body>
<label><input id="agree" type="checkbox">서비스 <a id="terms" href="/terms">이용약관</a> 및 <a id="privacy" href="/privacy">개인정보 처리방침</a>에 동의합니다.</label>
<label>검색어: <input id="query"><span><button id="clear" type="button">지우기</button></span></label>
<label><button id="only-button" type="button">단독 버튼</button></label>
<label for="other">외부 대상 <input id="unrelated" placeholder="별도 입력"><a id="help" href="/help">도움말</a></label><input id="other">
</body></html>`,
  '/search-label-for': `<html><body><label for="sq">Search products</label><input id="sq" type="text"></body></html>`,
  '/search-label-wrap': `<html><body><label>Search <input id="sw" type="text"></label></body></html>`,
  '/search-labelledby': `<html><body><span id="sl">Search the store</span><input id="sb" type="text" aria-labelledby="sl"></body></html>`,
  '/search-shadow': `<html><body><div id="host"></div><script>
const root = document.getElementById('host').attachShadow({ mode: 'open' });
root.innerHTML = '<input id="ss" type="search" aria-label="Site search">';
</script></body></html>`,
  '/search-frame-host': `<html><body><main><p>상품 목록</p></main><iframe id="sf" src="/search-frame" style="width:420px;height:120px"></iframe></body></html>`,
  '/search-frame': `<html><body><form action="/results"><label for="fq">Search</label><input id="fq" name="q" type="text"></form></body></html>`,
  '/roving-aria': `<html><body>
<div role="tree"><div id="src" role="treeitem" tabindex="0">src</div><div id="docs" role="treeitem" tabindex="-1"><span>docs</span></div></div>
<div role="menu"><div id="check" role="menuitemcheckbox" tabindex="-1" aria-checked="false">Show grid</div><div id="radio" role="menuitemradio" tabindex="-1" aria-checked="true">Compact view</div></div>
${['gridcell', 'row', 'columnheader'].map((role) => `
<div id="${role}-plain" role="${role}" tabindex="-1">Static ${role}</div>
${['aria-selected', 'aria-expanded', 'aria-sort'].map((attribute) => `<div id="${role}-${attribute}" role="${role}" tabindex="-1" ${attribute}="${attribute === 'aria-sort' ? 'none' : 'false'}">${role} ${attribute}</div>`).join('')}`).join('')}
<script>
document.querySelectorAll('[role][tabindex]').forEach((el) => el.addEventListener('click', () => { document.body.dataset.picked = el.id; }));
</script></body></html>`,
  '/large-select': `<html><body><main><form>
<label>Country <select id="country">${Array.from({ length: 249 }, (_, i) => `<option value="c${i}" ${i === 240 ? 'selected' : ''}>Country name ${i}</option>`).join('')}<option value="kr">Korea, Republic of</option></select></label>
<label>Year <select>${Array.from({ length: 100 }, (_, i) => `<option>${1920 + i}</option>`).join('')}</select></label>
<label>Day <select>${Array.from({ length: 31 }, (_, i) => `<option>${i + 1}</option>`).join('')}</select></label>
<label>State <select><option>Choose</option><option selected>Seoul</option></select><textarea>Private editor text</textarea><input value="Private input"></label>
<select id="unlabelled"><option>One</option><option>Two</option></select>
<datalist><option>Hidden suggestion</option></datalist>
<p>By continuing you accept the Terms of Service.</p><button>Create account</button>
</form></main></body></html>`,
  '/disabled-select-options': `<html><body>
<select id="booking">
<option value="open" selected>Available morning</option>
<option value="sold-out" label="Unavailable afternoon" disabled>Sold out afternoon</option>
<optgroup label="Closed slots" disabled><option value="closed">Unavailable evening</option></optgroup>
<optgroup label="Open slots"><option value="late">Available night</option></optgroup>
</select>
<select id="duplicate-options">
<option value="only-disabled" disabled>Only disabled text</option>
<option value="dup-value" disabled>Disabled duplicate value</option>
<option value="dup-label-disabled" label="Shared label" disabled>Disabled duplicate label</option>
<optgroup label="Closed group" disabled>
<option value="group-dup-value">Closed group duplicate value</option>
<option value="group-dup-label-disabled" label="Shared group label">Closed group duplicate label</option>
</optgroup>
<optgroup label="Open group">
<option value="group-dup-value">Open group duplicate value</option>
<option value="group-dup-label-active" label="Shared group label">Open group duplicate label</option>
<option value="dup-value">Active duplicate value</option>
<option value="dup-label-active" label="Shared label">Active duplicate label</option>
</optgroup>
</select>
<script>
window.__events = [];
window.__dupEvents = [];
for (const type of ['input', 'change']) {
  document.querySelector('#booking').addEventListener(type, () => window.__events.push(type));
  document.querySelector('#duplicate-options').addEventListener(type, () => window.__dupEvents.push(type));
}
</script></body></html>`,
  '/content-names': `<html><body>
<a id="logo" href="/home"><img alt="Acme home"></a>
<button id="search"><img alt="Search"></button>
<button id="close"><svg><title>Close dialog</title></svg></button>
<button id="settings"><svg role="img" aria-label="Settings gear"></svg></button>
<a id="vote" href="#"><div title="upvote" style="width:20px;height:20px"></div></a>
<a id="image" href="/in"><input type="image" alt="Go"></a>
<button id="explicit" aria-label="Explicit"><img alt="Ignored"></button>
<button id="text">Visible text<img alt="Ignored"></button>
<button id="multiple"><span aria-label=" First  icon "><img alt="Duplicate"></span><img alt="Second icon"></button>
<button id="long"><img alt="${'x'.repeat(100)}"></button>
<button id="astral"><img alt="${'y'.repeat(79)}😀${'z'.repeat(20)}"></button>
<button id="empty"><span></span></button>
<p><a id="commit-open" href="#c1" title="fix: bug (#1)">fix: bug (</a> <a id="commit-close" href="#c1" title="fix: bug (#1)">)</a></p>
<input id="sensitive">
<button id="hidden-descendants"><span style="display:none">HIDDEN-ONE</span><span style="visibility:hidden">HIDDEN-TWO</span>Save</button>
<a id="hidden-link" href="#y"><span hidden>HIDDEN-THREE</span>Open</a>
<button id="child-aria"><span aria-label="Delete project">🗑</span></button>
<button id="aria-hidden-descendant"><span aria-hidden="true">Cancel</span> Save</button>
<button id="aria-hidden-only"><span aria-hidden="true">ICON</span></button>
<a id="aria-hidden-link" href="/z"><span aria-hidden="true">HIDDENLABEL</span></a>
<button id="hidden-only"><span hidden>HIDDEN</span></button>
<button id="text-with-title">Save<i title="Save"></i></button>
<label for="hidden-labeled-card"><span aria-hidden="true">Card number</span></label>
<input id="hidden-labeled-card" type="text" value="4111111111111111">
</body></html>`,
  '/click': `<html><body><button id="b" onclick="document.body.dataset.clicked='1'">확인</button></body></html>`,
  '/hover-menu': `<html><body style="margin:0">
<style>
  #menu { position: absolute; left: 40px; top: 40px; width: 180px; }
  #panel { visibility: hidden; }
  #menu:hover #panel { visibility: visible; }
</style>
<div id="menu">
  <button id="trigger" type="button">더보기</button>
  <div id="panel"><button id="item" type="button">설정</button></div>
</div>
<script>
  const log = [];
  const menu = document.getElementById('menu');
  menu.addEventListener('mouseenter', () => log.push('enter'));
  document.getElementById('item').addEventListener('click', () => {
    log.push('item');
    document.body.dataset.picked = 'item';
  });
  document.addEventListener('mousemove', (event) => log.push('move:' + (event.target.id || event.target.tagName)), true);
  document.addEventListener('mousedown', (event) => log.push('down:' + (event.target.id || event.target.tagName)), true);
  window.__log = log;
</script>
</body></html>`,
  '/html5-drag': `<html><body style="margin:0">
<div id="card" draggable="true" style="position:absolute;left:20px;top:20px;width:120px;height:60px;background:#eee">카드</div>
<div id="zone" style="position:absolute;left:260px;top:20px;width:240px;height:200px;background:#cfc">완료</div>
<script>
document.getElementById('card').addEventListener('dragstart', (e) => e.dataTransfer.setData('text/plain', 'card'));
const zone = document.getElementById('zone');
zone.addEventListener('dragover', (e) => e.preventDefault());
zone.addEventListener('drop', (e) => { e.preventDefault(); document.body.dataset.dropped = e.dataTransfer.getData('text/plain'); });
</script></body></html>`,
  '/mouse-drag': `<html><body style="margin:0">
<div id="knob" style="position:absolute;left:20px;top:20px;width:40px;height:40px;background:#ccf"></div>
<script>
window.__events = [];
for (const type of ['mousedown', 'mouseup']) document.addEventListener(type, () => window.__events.push(type));
document.addEventListener('mousemove', (e) => { if (e.buttons) window.__events.push('move'); });
</script></body></html>`,
  '/drag-scroll-near': dragScrollPage(900, 1050, 2000),
  '/drag-scroll-far': dragScrollPage(50, 2400, 3000),
  '/drag-label-scroll-far': `<html><body style="margin:0;height:3000px;position:relative">
<input id="source" data-agy-ref="1" type="checkbox" style="position:absolute;left:20px;top:50px;width:0;height:0;padding:0;border:0;margin:0">
<label for="source" style="position:absolute;left:20px;top:50px;width:120px;height:40px;background:#eee">source</label>
<div id="target" data-agy-ref="2" style="position:absolute;left:20px;top:2400px;width:240px;height:200px;background:#cfc">target</div>
<script>
window.__events = [];
for (const type of ['mousedown', 'mouseup']) document.addEventListener(type, (e) => window.__events.push(type + ':' + (e.target.id || e.target.tagName)));
</script></body></html>`,
  '/quiet': `<html><body><h1>quiet</h1></body></html>`,
  '/log-document-a': `<html><body><script>console.error('PAGE_A_ERROR');</script></body></html>`,
  '/log-document-a-no-store': `<html><body><script>console.error('PAGE_A_ERROR');</script></body></html>`,
  '/log-document-b': `<html><body><script>console.error('PAGE_B_ERROR');</script></body></html>`,
  '/duplicate-controls': `<html><body><main>
<input aria-label="Search" value="a"><input aria-label="Page" value="1"><select><option value="0">Zero</option></select><input type="checkbox">
<table>${[1000, 1001].map((id) => `<tr><td>Order #${id} Item</td><td><button>Edit</button><button>Delete</button></td></tr>`).join('')}</table>
<form>${['Do you smoke?', 'Do you drink?'].map((question, i) => `<fieldset><legend>${question}</legend><label><input type="radio" name="q${i}">Yes</label><label><input type="radio" name="q${i}">No</label></fieldset>`).join('')}</form>
<ul><li>Card purchase <input aria-label="Quantity" value="2"><button>Buy</button></li><li>Other purchase <input aria-label="Quantity" value="3"><button>Buy</button></li></ul>
<article><textarea aria-label="Password">secret-context-value</textarea><span>secret-context-value</span><button>Edit</button></article>
<div role="group" aria-labelledby="question"><span id="question">Delivery method?</span><button>Yes</button></div>
<div role="radiogroup" aria-label="Payment method?"><button>Yes</button></div>
<button>Unique action</button>
<ul><li>Action Confirmation #1001 <button>Confirm</button></li><li>Action Confirmation #1002 <button>Confirm</button></li></ul>
<ul>${['Notice #101', 'Notice #102'].map((name) => `<li>${name} <button>No</button><button>x</button><button>1</button></li>`).join('')}</ul>
<ul><li>Location #1001 <input value="1"><button>Open</button></li><li>Location #1002 <input value="2"><button>Open</button></li></ul>
</main></body></html>`,
  '/sse': `<html><body><script>new EventSource('/events');</script><p>sse</p></body></html>`,
  '/longpoll': `<html><body><script>(function poll(){fetch('/poll').finally(()=>setTimeout(poll,50));})();</script><p>longpoll</p></body></html>`,
  '/ticker': `<html><body><div id="t" data-n="0">0</div><script>let n=0;setInterval(()=>{document.getElementById('t').setAttribute('data-n',String(++n));},100);</script></body></html>`,
  '/busy': `<html><body><div id="t" data-n="0">0</div><button id="b">불러오기</button><script>
new EventSource('/events');
(function poll(){fetch('/poll').finally(()=>setTimeout(poll,50));})();
let n=0;setInterval(()=>{document.getElementById('t').setAttribute('data-n',String(++n));},100);
document.getElementById('b').onclick=()=>fetch('/slow').then((r)=>r.text()).then(()=>{document.body.dataset.loaded='1';});
</script></body></html>`,
  '/delayed': `<html><body><div id="t" data-n="0">0</div><button id="b">펼치기</button><script>
let n=0;setInterval(()=>{document.getElementById('t').setAttribute('data-n',String(++n));},100);
document.getElementById('b').onclick=()=>setTimeout(()=>{const p=document.createElement('p');p.id='result';p.textContent='done';document.body.appendChild(p);},100);
</script></body></html>`,
  '/dialog': `<html><body>
<button id="b" onclick="confirm('정말 삭제할까요?')">삭제</button>
<button id="btn-alert" onclick="alert('경고 안내')">경고</button>
<button id="btn-prompt" onclick="prompt('이름을 입력해 주세요', '기본값')">입력</button>
</body></html>`,
  '/dialog-blur': `<html><body>
<input id="a" aria-label="first" onblur="alert('blur 경고')"><input id="b" aria-label="second">
</body></html>`,
  '/popup-dialog-opener': `<html><body>
<button id="open" onclick="window.open('/popup','pay','width=420,height=320')">Open</button>
</body></html>`,
  '/popup': `<html><body><script>
setTimeout(() => alert('POPUP_DIALOG'), 300);
</script></body></html>`,
  '/form': `<html><body>
<label for="user">Email</label><input id="user" type="email">
<label for="pw">Password</label><input id="pw" type="password">
<input id="pw2" type="password" placeholder="Confirm password">
<label for="cc">Card number</label><input id="cc" autocomplete="cc-number">
<input id="c3" aria-label="CVC" name="f2">
<input id="rrn" aria-label="주민등록번호">
<input id="otp" aria-label="OTP 인증번호" inputmode="numeric">
<label for="acct">계좌번호</label><input id="acct">
<input id="secode" aria-label="Security code">
<input id="pwd" name="pwd" type="text">
<input id="passwd" name="passwd" type="text">
<span id="pin-caption">Card PIN</span><input id="pin" aria-labelledby="pin-caption">
<input id="nick" aria-label="닉네임">
<button type="submit">Sign in</button>
</body></html>`,
  '/large-article': `<html><body><article>${Array.from({ length: 63 }, (_, i) => `<a href="#${i}">${i % 2 ? 'Read more' : `Link ${i}`}</a>`).join('')}${Array.from({ length: 3000 }, (_, i) => `<p>Paragraph ${i} <span>of</span> a <b>long</b> post</p>`).join('')}</article></body></html>`,
  '/maxlength': `<html><body><input id="limited" maxlength="5"><textarea id="area" maxlength="8"></textarea><input id="zero" maxlength="0"><input id="free"><input id="invalid" maxlength="-1"><input id="tiny" maxlength="3"></body></html>`,
  '/rich-editor': `<html><body><div id="ce" contenteditable="true" aria-label="댓글 작성"></div></body></html>`,
  '/plain-editor': `<html><body><div id="plain" contenteditable="plaintext-only" aria-label="댓글 작성" style="min-height:30px"></div><div id="card" contenteditable="plaintext-only" aria-label="Card number" style="min-height:30px"></div></body></html>`,
  '/design-editor': `<html><body aria-label="본문 편집기">start</body><script>document.designMode = 'on';</script></html>`,
  '/design-host': `<html><body><iframe src="/design-editor" style="width:420px;height:220px"></iframe></body></html>`,
  '/locked-editor': `<html><body><div id="ce" contenteditable="true" aria-label="게시글 작성"><b>원본</b> 문장</div><script>document.getElementById('ce').addEventListener('beforeinput', (e) => e.preventDefault());</script></body></html>`,
  '/model-editor': `<html><body><div id="ce" contenteditable="true" aria-label="댓글 작성">원본 글</div><script>
const el = document.getElementById('ce');
let model = '원본 글';
const render = () => { el.textContent = model; };
el.addEventListener('beforeinput', (e) => {
  e.preventDefault();
  if (e.inputType === 'insertText') { model = e.data ?? ''; render(); }
});
new MutationObserver(() => { if (el.textContent !== model) render(); }).observe(el, { childList: true, characterData: true, subtree: true });
</script></body></html>`,
  '/shadow': `<html><body><div id="host"></div><script>
    document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<button id="sb">Shadow Action</button>';
  </script></body></html>`,
  '/shadow-text': `<html><body>
<p>호스트 제목</p><product-card><span slot="name">섀도 상품명 갤럭시</span><span>할당되지 않은 글</span></product-card>
<script>
const root = document.querySelector('product-card').attachShadow({ mode: 'open' });
root.innerHTML = '<main><h2><slot name="name">대체 상품명</slot></h2><p>가격 1,290,000원 배송 무료</p><button>장바구니 담기</button><div id="nested"></div><slot name="empty">기본 배송 안내</slot><p hidden>숨겨진 가격</p></main><div role="status">재고 3개 남음</div>';
root.querySelector('#nested').attachShadow({ mode: 'open' }).innerHTML = '<p>중첩 상품 설명</p>';
</script></body></html>`,
  '/find': `<html><body><a href="#">Contact us for pricing</a><main>
<div class="row"><a href="/item/0">상품 0</a> <span>가격 0원</span></div>
<table><tr><td>배송 상태</td></tr></table>
<h5>공지 제목</h5>
<button id="close-btn" type="button" title="닫기"><svg width="12" height="12"></svg></button>
<input id="search-input" placeholder="검색어 입력">
<a id="cart-link" href="/cart"><img alt="장바구니 열기" src="data:,"></a>
<label id="pickup-label">수령 시간</label>
<select id="pickup-select" aria-labelledby="pickup-label"><option>오전 10시</option></select>
<input id="password-input" type="password" value="hunter2">
<button id="contact-btn" type="button">Contact</button>
</main></body></html>`,
  '/cart-total': `<html><body>
<p id="preamble">${'상품 안내 문구입니다. '.repeat(40)}</p>
<main><p id="total">Total: $12.00</p></main>
<button id="pay" type="button" style="position:fixed;top:8px;left:8px">결제</button>
</body></html>`,
  '/many-rows': `<html><body style="margin:0"><ul>${Array.from({ length: 160 }, (_, i) => `<li style="height:11px;font-size:9px;line-height:11px"><a href="#r${i}">상품 ${i}</a> <button type="button" style="margin:0;padding:0;border:0;height:11px;line-height:11px;font-size:9px" onclick="document.body.dataset.picked='${i}'">담기 ${i}번</button></li>`).join('')}</ul></body></html>`,
  '/download': `<html><body><a id="dl" href="/report.csv" download>보고서 받기</a></body></html>`,
  '/smooth-scroll': `<html><head><style>html { scroll-behavior: smooth; }</style></head><body style="margin:0"><a id="jump" href="#r150" style="position:fixed;top:0;left:0;z-index:1;background:#fff;font-size:16px">150번으로</a>${Array.from({ length: 200 }, (_, i) => `<div id="r${i}" style="height:60px">항목 ${i}</div>`).join('')}</body></html>`,
  '/outside-main': `<html><body>
<main><h1>로그인</h1><form><label>이메일 <input type="email"></label><label>비밀번호 <input type="password"></label><button type="submit">로그인</button></form></main>
<div role="alert">로그인 실패: 비밀번호가 올바르지 않습니다 (남은 시도 2회)</div>
<div role="status" style="display:none">숨겨진 알림 문구</div>
<aside><h2>주문 요약</h2><p>상품 3개 · 합계 30,000원</p></aside>
<div role="dialog" aria-modal="true"><p>쿠키 정책에 동의하시겠습니까?</p><button>동의</button><button>거부</button></div>
<footer>고객센터 1588-0000</footer>
</body></html>`,
  '/long-main': `<html><body>
<main><p>${'본문 문장입니다. '.repeat(600)}</p></main>
<div role="alert">결제 실패: 카드 한도를 초과했습니다</div>
<div aria-live="polite">${'실시간 갱신 안내 문구입니다. '.repeat(200)}</div>
<footer>고객센터 1588-0000</footer>
</body></html>`,
  '/frame': `<html><body><p id="msg">카드 정보를 입력해 주세요</p>
<input id="card" aria-label="카드 번호"><button id="pay" type="button">결제</button>
</body></html>`,
  '/iframe-host': `<html><body><h1>주문 결제</h1>
<iframe id="f" src="/frame" style="width:420px;height:220px"></iframe>
</body></html>`,
  '/iframe-isolated-host': `<html><body><iframe sandbox="allow-scripts" src="/frame-internal-role"></iframe></body></html>`,
  '/frame-internal-role': `<html><body><frame-button id="frame-button">Frame publish</frame-button>
<script>
customElements.define('frame-button', class extends HTMLElement {
  constructor() {
    super();
    this.attachInternals().role = 'button';
  }
});
</script></body></html>`,
  '/srcdoc-host': `<html><body><button>Reply</button>
<iframe id="f" srcdoc="<p>Frame body text.</p><button id='subscribe' onclick='document.body.dataset.clicked=Number(document.body.dataset.clicked||0)+1'>Subscribe</button>" style="width:420px;height:220px"></iframe>
</body></html>`,
  '/srcdoc-same-origin-sandbox-host': `<html><body><button>Reply</button>
<iframe id="f" sandbox="allow-scripts allow-same-origin" srcdoc="<p>Frame body text.</p><button id='subscribe' onclick='document.body.dataset.clicked=Number(document.body.dataset.clicked||0)+1'>Subscribe</button>" style="width:420px;height:220px"></iframe>
</body></html>`,
  '/srcdoc-sandbox-host': `<html><body><button>Reply</button>
<iframe id="f" sandbox="allow-scripts" srcdoc="<p>Frame body text.</p><button id='subscribe' onclick='document.body.dataset.clicked=1'>Subscribe</button>" style="width:420px;height:220px"></iframe>
</body></html>`,
  '/frame-long': `<html><body><p>${'긴 프레임 본문입니다. '.repeat(300)}</p><p>끝 표지</p></body></html>`,
  '/iframe-long-host': `<html><body><h1>긴 글 보기</h1>
<iframe id="f" src="/frame-long" style="width:420px;height:220px"></iframe>
</body></html>`,
  '/web-components': `<html><body>
<script>
class SlottedButton extends HTMLElement {
  constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<button part="base" type="button"><slot></slot></button>'; }
}
class SlottedCheckbox extends HTMLElement {
  constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<label part="base"><input type="checkbox"><slot></slot></label>'; }
}
customElements.define('slot-button', SlottedButton);
customElements.define('slot-checkbox', SlottedCheckbox);
</script>
<slot-button variant="primary">Save changes</slot-button>
<slot-button id="delete">Delete account</slot-button>
<slot-checkbox>Remember me</slot-checkbox>
<slot-button aria-label="Close dialog"><svg width="12" height="12"></svg></slot-button>
<script>document.getElementById('delete').addEventListener('click', () => { document.body.dataset.deleted = '1'; });</script>
</body></html>`,
  '/done': `<html><body><p>Loading</p></body></html>`,
  '/wait-frame': `<html><body><p>Payment approved</p></body></html>`,
  '/wait-cross-frame': `<html><body><p>Bank confirmed</p></body></html>`,
  '/wait-late': `<html><body><div id="host"></div><script>
setTimeout(() => {
  document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<p>Late ' + 'shadow text</p>';
  const frame = document.createElement('iframe');
  frame.src = '/wait-frame';
  document.body.append(frame);
}, 300);
</script></body></html>`,
  '/nested-frames': `<html><body style="margin:0"><h1>중첩 프레임</h1>
<iframe src="/nested-middle" style="position:absolute;left:200px;top:100px;width:500px;height:400px;border:0"></iframe>
</body></html>`,
  '/nested-middle': `<html><body style="margin:0">
<iframe src="/nested-inner" style="position:absolute;left:150px;top:120px;width:300px;height:240px;border:0"></iframe>
</body></html>`,
  '/nested-inner': `<html><body style="margin:0">
<button id="deep" type="button" style="position:absolute;left:100px;top:90px" onclick="document.body.dataset.clicked='1'">안쪽 버튼</button>
<input aria-label="안쪽 입력" style="position:absolute;left:100px;top:150px">
</body></html>`,
  '/frameset-host': `<html><frameset cols="200,*"><frame id="menu" src="/frameset-menu"><frame id="content" src="/frameset-content"></frameset></html>`,
  '/frameset-menu': `<html><body><a id="nav" href="#">계좌 조회</a></body></html>`,
  '/frameset-content': `<html><body><p id="msg">계좌 잔액은 1,200,000원입니다</p><button id="pay" type="button" onclick="document.body.dataset.clicked='1'">이체</button></body></html>`,
  '/inline-style': `<html><body>
<input id="a" aria-label="검색어" style="box-shadow: 0 0 0 3px rgb(34, 197, 94); outline: 1px dotted blue">
<button id="b" style="box-shadow: 0 2px 8px rgba(0, 0, 0, 0.4)">구매</button>
</body></html>`,
  '/agent-refs': `<html><body><button id="top">위</button><div id="host"></div>
<iframe id="f" src="/frame" style="width:420px;height:220px"></iframe>
<script>
  document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<button id="sb">그림자</button>';
</script>
</body></html>`,
  '/aria-switch': `<html><body><button id="s" role="switch" aria-checked="false" onclick="this.setAttribute('aria-checked', String(this.getAttribute('aria-checked') !== 'true'))">알림 받기</button></body></html>`,
  '/aria-pressed': `<html><body><button id="p" aria-pressed="false" onclick="this.setAttribute('aria-pressed', String(this.getAttribute('aria-pressed') !== 'true'))">굵게</button></body></html>`,
  '/aria-checkbox': `<html><body><div id="c" role="checkbox" tabindex="0" aria-checked="false" onclick="this.setAttribute('aria-checked', String(this.getAttribute('aria-checked') !== 'true'))">약관 동의</div></body></html>`,
  '/aria-state-extra': `<html><body>
<div role="tree"><div role="treeitem" aria-expanded="false" tabindex="0">docs</div><div role="treeitem" aria-expanded="true" tabindex="0">src</div></div>
<details><summary>Advanced options</summary><p>hidden</p></details>
<details open><summary>Notes</summary><p>shown</p></details>
<div role="columnheader" aria-sort="ascending" tabindex="0">Name</div>
<div role="checkbox" aria-checked="mixed" tabindex="0">Select all</div>
<nav><a href="/h" aria-current="page">Home</a></nav>
<input aria-label="Email" aria-invalid="true">
</body></html>`,
  '/form-constraints': `<html><body>
<input id="ro" value="고정 값" readonly aria-label="주문 번호">
<input id="rq" aria-label="이메일" required>
<div id="ar" role="textbox" tabindex="0" aria-readonly="true" aria-label="요약">요약 내용</div>
<div id="ax" role="textbox" tabindex="0" aria-required="true" aria-label="메모">메모</div>
<button id="tg" type="button" onclick="document.getElementById('ro').toggleAttribute('readonly')">잠금 전환</button>
</body></html>`,
  '/disabled-click': `<html><body>
<fieldset id="pay-group" disabled>
  <legend><button id="legend" type="button" onclick="document.body.dataset.clicked='legend'">Edit label</button></legend>
  <button id="pay" type="button" onclick="document.body.dataset.clicked='pay'">Pay now</button>
  <button id="go" type="button" onclick="document.body.dataset.clicked='go'">Continue</button>
</fieldset>
<div id="aria-group" role="toolbar" aria-disabled="true">
  <button id="aria-group-pay" type="button" onclick="document.body.dataset.clicked='aria-group-pay'">Grouped blocked</button>
  <button id="aria-group-exempt" type="button" aria-disabled="false" onclick="document.body.dataset.clicked='aria-group-exempt'">Grouped exempt</button>
</div>
<button id="locked" type="button" disabled onclick="document.body.dataset.clicked='locked'">Locked</button>
<button id="aria" type="button" aria-disabled="true" onclick="document.body.dataset.clicked='aria'">Blocked</button>
<button id="ok" type="button" onclick="document.body.dataset.clicked='ok'">Enabled</button>
<button id="unlock" type="button" onclick="document.getElementById('pay-group').disabled=false">Unlock group</button>
<button id="aria-unlock" type="button" onclick="document.getElementById('aria-group').removeAttribute('aria-disabled')">Unlock aria group</button>
</body></html>`,
  '/controlled-choice': `<html><body>
<label><input id="agree" type="checkbox"> 약관 동의</label>
<label><input id="news" type="checkbox"> 뉴스레터</label>
<label><input id="free" name="plan" type="radio" value="free" checked> 무료</label>
<label><input id="pro" name="plan" type="radio" value="pro"> 프로</label>
<label>이름 <input id="name" type="text"></label>
<label><input id="locked" type="checkbox" disabled> 잠긴 항목</label>
<label><input id="blocked" type="checkbox" onclick="event.preventDefault()"> 막힌 항목</label>
<pre id="state"></pre>
<script>
  const state = { agree: false, news: false, plan: 'free', name: '' };
  const nodes = {
    agree: document.getElementById('agree'),
    news: document.getElementById('news'),
    free: document.getElementById('free'),
    pro: document.getElementById('pro'),
    name: document.getElementById('name'),
  };
  const checkedDescriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked');
  const trackChecked = (el, onUserChange) => {
    let known = el.checked;
    Object.defineProperty(el, 'checked', {
      configurable: true,
      get() { return checkedDescriptor.get.call(this); },
      set(value) { known = Boolean(value); checkedDescriptor.set.call(this, value); },
    });
    el.addEventListener('click', () => {
      if (el.checked === known) return;
      known = el.checked;
      onUserChange(el.checked);
    });
  };
  const render = () => {
    nodes.agree.checked = state.agree;
    nodes.news.checked = state.news;
    nodes.free.checked = state.plan === 'free';
    nodes.pro.checked = state.plan === 'pro';
    document.getElementById('state').textContent = JSON.stringify(state);
  };
  trackChecked(nodes.agree, (value) => { state.agree = value; render(); });
  trackChecked(nodes.news, (value) => { state.news = value; render(); });
  trackChecked(nodes.free, () => { state.plan = 'free'; render(); });
  trackChecked(nodes.pro, () => { state.plan = 'pro'; render(); });
  nodes.name.addEventListener('input', () => { state.name = nodes.name.value; render(); });
  render();
</script></body></html>`,
  '/visually-hidden-controls': `<html><head><style>
  .blind { position: absolute; left: 0; top: 0; width: 1px; height: 1px; margin: 0; padding: 0; border: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  .choice { position: relative; display: inline-flex; align-items: center; gap: 8px; margin: 8px; cursor: pointer; }
  .box { display: inline-block; width: 16px; height: 16px; border: 1px solid #333; }
  .switch { position: relative; display: inline-block; width: 44px; height: 24px; margin: 8px; }
  .switch span { position: absolute; inset: 0; border-radius: 12px; background: #ccc; }
  .switch input { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; cursor: pointer; }
</style></head><body><main>
<label class="choice"><input id="terms" class="blind" type="checkbox"><span class="box"></span><span>[필수] 이용약관에 동의합니다</span></label>
<label class="choice"><input id="free" class="blind" name="plan" type="radio" value="free" checked><span class="box"></span><span>무료 요금제</span></label>
<label class="choice"><input id="pro" class="blind" name="plan" type="radio" value="pro"><span class="box"></span><span>프로 요금제</span></label>
<div class="switch"><span></span><input id="news" type="checkbox" aria-label="뉴스레터 수신"></div>
<button>가입하기</button>
</main></body></html>`,
  '/blind-no-label': `<html><head><style>
  .blind { position: absolute; left: 0; top: 0; width: 1px; height: 1px; margin: 0; padding: 0; border: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style></head><body><main><input id="bare" class="blind" type="checkbox"><button>다음</button></main></body></html>`,
  '/not-visible-click': `<html><body>
<button style="position:absolute;inset:0 auto auto 0">원점</button>
<button data-agy-ref="3" style="display:none">숨김</button>
<button data-agy-ref="4" style="width:0;height:0;padding:0;border:0;display:block"></button>
<button data-agy-ref="5" style="visibility:hidden">투명하지 않은 숨김</button>
<script>document.addEventListener('click', () => { document.title = 'clicked'; });</script>
</body></html>`,
  '/zero-size-labelled-input': `<html><body>
<label style="display:inline-block;padding:8px 16px"><input id="wrapped" data-agy-ref="10" type="checkbox" style="width:0;height:0;padding:0;border:0;margin:0"><span>약관 동의</span></label>
<input id="linked" data-agy-ref="11" type="checkbox" style="width:0;height:0;padding:0;border:0;margin:0"><label for="linked" style="display:inline-block;padding:8px 16px">알림 동의</label>
<label style="display:none"><input id="hidden-label" data-agy-ref="12" type="checkbox" style="width:0;height:0;padding:0;border:0;margin:0"><span>숨긴 라벨</span></label>
</body></html>`,
  '/hidden-toggle-labels': `<html><body>
<label style="display:block;width:320px;padding:8px 16px"><input id="wrapped" type="checkbox" style="display:none"><span>약관 동의</span> <a id="terms-link" href="#terms" onclick="event.preventDefault();document.body.dataset.termsLink='1'">이용약관</a></label>
<input id="linked" type="radio" name="plan" value="free" style="width:0;height:0;margin:0">
<label for="linked" style="display:block;width:320px;padding:8px 16px">알림 동의</label>
<input id="locked" type="checkbox" checked disabled style="display:none">
<label for="locked" style="display:block;width:320px;padding:8px 16px">잠긴 항목</label>
<label style="display:none"><input id="hidden-label-toggle" type="checkbox" style="display:none"><span>숨긴 라벨</span></label>
<input id="bare" type="checkbox" style="display:none">
</body></html>`,
  '/painted-child-click': `<html><body style="margin:24px">
<a id="icon-link" data-agy-ref="20" href="#icon" style="position:relative;display:block;width:0;height:0" onclick="event.preventDefault();document.body.dataset.icon='1'"><span style="position:absolute;left:-10px;top:-10px;width:24px;height:24px"></span></a>
<button id="vis-btn" data-agy-ref="21" style="visibility:hidden;width:80px;height:32px;margin-top:32px" onclick="document.body.dataset.btn='1'"><span style="visibility:visible;display:inline-block;width:40px;height:20px">자식</span></button>
</body></html>`,
  '/fixed-header-partial-cover': `<html><body style="margin:0;height:400px">
<header id="hdr" style="position:fixed;top:0;left:0;right:0;height:220px;z-index:10;background:#eee">헤더</header>
<button id="pay-btn" data-agy-ref="30" style="position:absolute;top:150px;left:40px;width:160px;height:100px" onclick="document.body.dataset.pay='1'">결제</button>
<button id="full-covered-btn" data-agy-ref="31" style="position:absolute;top:40px;left:40px;width:160px;height:100px" onclick="document.body.dataset.blocked='1'">가려짐</button>
<button id="thin-edge-btn" data-agy-ref="32" style="position:absolute;top:122px;left:220px;width:160px;height:100px" onclick="document.body.dataset.thin='1'">얇은 가장자리</button>
</body></html>`,
  '/thin-strip-between-samples': `<html><body style="margin:0;height:400px">
<div style="position:fixed;top:0;left:0;right:0;height:145px;z-index:10;background:#eee"></div>
<div style="position:fixed;top:150px;left:0;right:0;height:70px;z-index:10;background:#eee"></div>
<div style="position:fixed;top:145px;left:220px;width:160px;height:5px;z-index:10;background:#ddd"></div>
<button id="strip-row-btn" data-agy-ref="52" style="position:absolute;top:100px;left:40px;width:160px;height:100px" onclick="document.body.dataset.stripRow='1'">가로 얇은 띠</button>
<button id="strip-none-btn" data-agy-ref="53" style="position:absolute;top:100px;left:220px;width:160px;height:100px" onclick="document.body.dataset.stripNone='1'">완전 가림</button>
<button id="strip-col-btn" data-agy-ref="54" style="position:absolute;top:220px;left:40px;width:160px;height:100px" onclick="document.body.dataset.stripCol='1'">세로 얇은 띠</button>
<div style="position:fixed;top:220px;left:0;width:104px;height:100px;z-index:10;background:#eee"></div>
<div style="position:fixed;top:220px;left:109px;right:0;height:100px;z-index:10;background:#eee"></div>
</body></html>`,
  '/fixed-header-fractional-cover': `<html><body style="margin:0;height:400px">
<header id="hdr" style="position:fixed;top:0;left:0;right:0;height:220.3px;z-index:10;background:#eee">헤더</header>
<button id="frac-hit-btn" data-agy-ref="33" style="position:absolute;top:121.4px;left:40px;width:160px;height:100px" onclick="document.body.dataset.frac='1'">소수점 적중</button>
<button id="frac-miss-btn" data-agy-ref="34" style="position:absolute;top:120.8px;left:220px;width:160px;height:100px" onclick="document.body.dataset.fracBlocked='1'">소수점 가려짐</button>
</body></html>`,
  '/fixed-header-fractional-center': `<html><body style="margin:0;height:400px">
<header id="hdr" style="position:fixed;top:0;left:0;right:0;height:220.3px;z-index:10;background:#eee">헤더</header>
<button id="frac-center-btn" data-agy-ref="35" style="position:absolute;top:170.4px;left:40px;width:160px;height:100px" onclick="document.body.dataset.fracCenter='1'">소수점 중심</button>
</body></html>`,
  '/iframe-fractional-host': `<html><body style="margin:0;height:500px">
<iframe id="frac-frame" src="/iframe-fractional-child" style="position:absolute;left:20.4px;top:100.6px;width:440px;height:320px;border:0"></iframe>
</body></html>`,
  '/iframe-fractional-child': `<html><body style="margin:0;height:320px">
<header id="hdr" style="position:fixed;top:0;left:0;right:0;height:119.9px;z-index:10;background:#eee">헤더</header>
<button id="iframe-frac-partial" data-agy-ref="36" style="position:absolute;top:69.6px;left:20px;width:160px;height:100px" onclick="document.body.dataset.iframePartial='1'">프레임 부분 가림</button>
<button id="iframe-frac-missed" data-agy-ref="37" style="position:absolute;top:20.1px;left:200px;width:160px;height:100px" onclick="document.body.dataset.iframeMissed='1'">프레임 가려짐</button>
</body></html>`,
  '/iframe-ancestor-covered-host': `<html><body style="margin:0;height:500px">
<header id="hdr" style="position:fixed;top:0;left:0;right:0;height:200px;z-index:10;background:#eee">상위 헤더</header>
<iframe id="anc-frame" src="/iframe-ancestor-covered-child" style="position:absolute;left:20px;top:60px;width:440px;height:320px;border:0"></iframe>
</body></html>`,
  '/iframe-ancestor-covered-child': `<html><body style="margin:0;height:320px">
<button id="anc-full-covered" data-agy-ref="50" style="position:absolute;top:20px;left:20px;width:160px;height:100px" onclick="document.body.dataset.ancFull='1'">전체 가림</button>
<button id="anc-partial-covered" data-agy-ref="51" style="position:absolute;top:80px;left:200px;width:160px;height:100px" onclick="document.body.dataset.ancPartial='1'">부분 가림</button>
</body></html>`,
  '/iframe-ancestor-label-host': `<html><body style="margin:0;height:500px">
<header id="hdr" style="position:fixed;top:0;left:0;right:0;height:160px;z-index:10;background:#eee">상위 헤더</header>
<iframe id="label-frame" src="/iframe-ancestor-label-child" style="position:absolute;left:20px;top:60px;width:440px;height:320px;border:0"></iframe>
</body></html>`,
  '/iframe-ancestor-label-child': `<html><body style="margin:0;height:320px">
<label id="visible-label" style="position:absolute;top:10px;left:20px;width:160px;height:240px;display:block;background:#fafafa"><input id="cb-visible-label" data-agy-ref="1" type="checkbox" style="width:16px;height:16px;margin:0"> 보이는 라벨</label>
<label id="covered-label" style="position:absolute;top:10px;left:220px;width:160px;height:60px;display:block;background:#fafafa"><input id="cb-covered-label" data-agy-ref="2" type="checkbox" style="width:16px;height:16px;margin:0"> 가려진 라벨</label>
</body></html>`,
  '/iframe-ancestor-for-label-host': `<html><body style="margin:0;height:500px">
<header id="hdr" style="position:fixed;top:0;left:0;right:0;height:160px;z-index:10;background:#eee">상위 헤더</header>
<iframe id="for-label-frame" src="/iframe-ancestor-for-label-child" style="position:absolute;left:20px;top:60px;width:440px;height:320px;border:0"></iframe>
</body></html>`,
  '/iframe-ancestor-for-label-child': `<html><body style="margin:0;height:320px">
<input id="cb-visible-for" data-agy-ref="1" type="checkbox" style="position:absolute;top:10px;left:20px;width:16px;height:16px;margin:0">
<label for="cb-visible-for" style="position:absolute;top:110px;left:20px;width:160px;height:120px;display:block;background:#fafafa">보이는 for 라벨</label>
<input id="cb-covered-for" data-agy-ref="2" type="checkbox" style="position:absolute;top:10px;left:220px;width:16px;height:16px;margin:0">
<label for="cb-covered-for" style="position:absolute;top:10px;left:240px;width:160px;height:60px;display:block;background:#fafafa">가려진 for 라벨</label>
</body></html>`,
  '/fixed-header-position-sensitive': `<html><body style="margin:0;height:400px">
<header id="hdr" style="position:fixed;top:0;left:0;right:0;height:220px;z-index:10;background:#eee">헤더</header>
<input id="range-slider" data-agy-ref="38" type="range" min="0" max="100" value="50" style="position:absolute;top:150px;left:40px;width:160px;height:100px">
<canvas id="draw-canvas" data-agy-ref="39" width="160" height="100" style="position:absolute;top:150px;left:220px;width:160px;height:100px" onclick="document.body.dataset.canvasClicked='1'"></canvas>
<select id="multi-select" data-agy-ref="40" multiple size="5" style="position:absolute;top:150px;left:400px;width:160px;height:100px"><option value="A">A</option><option value="B">B</option><option value="C" selected>C</option><option value="D">D</option><option value="E">E</option></select>
<canvas id="role-canvas" data-agy-ref="49" role="button" width="160" height="100" style="position:absolute;top:150px;left:580px;width:160px;height:100px" onclick="document.body.dataset.roleCanvasClicked='1'"></canvas>
</body></html>`,
  '/fixed-header-allowlist': `<html><body style="margin:0;height:400px">
<header id="hdr" style="position:fixed;top:0;left:0;right:0;height:220px;z-index:10;background:#eee">헤더</header>
<a id="allow-link" data-agy-ref="41" href="#ok" style="position:absolute;top:150px;left:20px;width:100px;height:100px;display:block" onclick="event.preventDefault();document.body.dataset.link='1'">링크</a>
<a id="plain-anchor" data-agy-ref="42" style="position:absolute;top:150px;left:130px;width:100px;height:100px;display:block" onclick="document.body.dataset.plainAnchor='1'">일반 앵커</a>
<details open style="position:absolute;top:150px;left:240px;width:100px"><summary id="allow-summary" data-agy-ref="43" style="width:100px;height:100px;display:block" onclick="document.body.dataset.summary='1'">요약</summary><p>내용</p></details>
<input id="allow-submit" data-agy-ref="44" type="submit" value="제출" style="position:absolute;top:150px;left:350px;width:100px;height:100px" onclick="event.preventDefault();document.body.dataset.submit='1'">
<input id="allow-checkbox" data-agy-ref="45" type="checkbox" style="position:absolute;top:150px;left:460px;width:100px;height:100px;margin:0">
<div id="allow-role-btn" data-agy-ref="46" role="button" tabindex="0" style="position:absolute;top:150px;left:570px;width:100px;height:100px" onclick="document.body.dataset.roleBtn='1'">역할 버튼</div>
<div id="blocked-role-slider" data-agy-ref="47" role="slider" aria-valuemin="0" aria-valuemax="100" aria-valuenow="50" style="position:absolute;top:150px;left:680px;width:100px;height:100px" onclick="document.body.dataset.roleSlider='1'">슬라이더</div>
<div id="allow-role-switch" data-agy-ref="48" role="switch" aria-checked="false" tabindex="0" style="position:absolute;top:150px;left:790px;width:100px;height:100px" onclick="document.body.dataset.roleSwitch='1'">역할 스위치</div>
</body></html>`,
  '/hidden-wrapper': `<html><body><main><button>보임</button><div style="opacity: 0"><input type="checkbox" aria-label="숨김 동의"></div><div style="opacity: 0"><p><input type="checkbox" aria-label="깊은 숨김 동의"></p></div></main></body></html>`,
  '/text-panels': `<html><body>
<nav><a id="t1" href="#">소개</a> <a id="t2" href="#">가격</a></nav>
<section id="p1"><p>소개 · 무료 체험 14일 제공</p></section>
<section id="p2" style="display:none"><p>월 29,000원부터 시작</p></section>
<script>
for (const [tab, shown, hidden] of [['t1', 'p1', 'p2'], ['t2', 'p2', 'p1']]) {
  document.getElementById(tab).addEventListener('click', (e) => {
    e.preventDefault();
    document.getElementById(shown).style.display = '';
    document.getElementById(hidden).style.display = 'none';
  });
}
</script></body></html>`,
  '/about-blank-frame': `<html><body>
<main><p>Main host</p></main>
<iframe id="blank-empty" style="width:200px;height:60px"></iframe>
<iframe id="blank-written" style="width:420px;height:180px"></iframe>
<script>
const doc = document.getElementById('blank-written').contentDocument;
doc.open();
doc.write('<p>BLANK-FRAME-PHRASE</p><table><tr><td>BlankCell</td></tr></table>');
doc.close();
</script>
</body></html>`,
  '/about-blank-frame-secret': `<html><body>
<main><p>Main host</p></main>
<iframe id="blank-written" style="width:420px;height:180px"></iframe>
<script>
const doc = document.getElementById('blank-written').contentDocument;
doc.open();
doc.write('<p>BLANK-SECRET-PHRASE</p><p>card 4111 1111 1111 1111</p>');
doc.close();
</script>
</body></html>`,
  '/about-blank-budget': `<html><body>
<main><p>Main host</p></main>
${Array.from({ length: 8 }, (_, i) => `<iframe id="blank-${i}" style="width:120px;height:40px"></iframe>`).join('\n')}
<iframe id="real-after" srcdoc="<p>SRCDOC-AFTER-BLANKS</p><table><tr><td>BudgetCell</td></tr></table>" style="width:420px;height:180px"></iframe>
</body></html>`,
  '/about-blank-cap': `<html><body>
<main><p>Main host</p></main>
<iframe id="blank-written" style="width:420px;height:180px"></iframe>
${Array.from({ length: 19 }, (_, i) => `<iframe id="blank-empty-${i}" style="width:120px;height:40px"></iframe>`).join('\n')}
<script>
const doc = document.getElementById('blank-written').contentDocument;
doc.open();
doc.write('<p>BLANK-CAP-WRITTEN</p>');
doc.close();
</script>
</body></html>`,
  '/srcdoc-and-blank-frames': `<html><body>
<main><p>Main host</p></main>
${Array.from({ length: 5 }, (_, i) => `<iframe id="real-${i}" srcdoc="<p>Srcdoc ${i}</p>" style="width:120px;height:40px"></iframe>`).join('\n')}
${Array.from({ length: 4 }, (_, i) => `<iframe id="blank-${i}" style="width:120px;height:40px"></iframe>`).join('\n')}
</body></html>`,
  '/many-blank-frames': `<html><body>
<main><p>Main host</p></main>
${Array.from({ length: 10 }, (_, i) => `<iframe id="blank-${i}" style="width:120px;height:40px"></iframe>`).join('\n')}
</body></html>`,
  '/empty-blanks-before-written': `<html><body>
<main><p>Main host</p></main>
${Array.from({ length: 10 }, (_, i) => `<iframe id="blank-empty-${i}" style="width:120px;height:40px"></iframe>`).join('\n')}
<iframe id="blank-written-late" style="width:420px;height:180px"></iframe>
<script>
document.getElementById('blank-written-late').contentDocument.body.innerHTML =
  '<p>LATE-BLANK-PHRASE</p><table><tr><td>LateBlankCell</td></tr></table>';
</script>
</body></html>`,
  '/blank-probe-cap': `<html><body>
<main><p>Main host</p></main>
${Array.from({ length: 35 }, (_, i) => `<iframe id="blank-probe-${i}" style="width:20px;height:20px"></iframe>`).join('\n')}
</body></html>`,
  '/non-empty-blank-cap': `<html><body>
<main><p>Main host</p></main>
${Array.from({ length: 10 }, (_, i) => `<iframe id="blank-written-${i}" style="width:200px;height:60px"></iframe>`).join('\n')}
<script>
for (let i = 0; i < 10; i += 1) {
  document.getElementById('blank-written-' + i).contentDocument.body.innerHTML =
    '<p>NON-EMPTY-BLANK-' + i + '</p>';
}
</script>
</body></html>`,
  '/non-empty-blank-cap-with-trailing-empty': `<html><body>
<main><p>Main host</p></main>
${Array.from({ length: 9 }, (_, i) => `<iframe id="blank-written-${i}" style="width:200px;height:60px"></iframe>`).join('\n')}
${Array.from({ length: 2 }, (_, i) => `<iframe id="blank-empty-${i}" style="width:120px;height:40px"></iframe>`).join('\n')}
<script>
for (let i = 0; i < 9; i += 1) {
  document.getElementById('blank-written-' + i).contentDocument.body.innerHTML =
    '<p>NON-EMPTY-BLANK-' + i + '</p>';
}
</script>
</body></html>`,
  '/non-empty-blank-probe-cap': `<html><body>
<main><p>Main host</p></main>
${Array.from({ length: MAX_FRAME_TEXTS + MAX_FRAME_PROBES + 1 }, (_, i) => `<iframe id="blank-written-${i}" style="width:200px;height:60px"></iframe>`).join('\n')}
<script>
document.querySelectorAll('iframe').forEach((frame, i) => {
  frame.contentDocument.body.innerHTML = '<p>NON-EMPTY-BLANK-' + i + '</p>';
});
</script>
</body></html>`,
  '/srcdoc-frames-over-cap': `<html><body>
<main><p>Main host</p></main>
${Array.from({ length: MAX_FRAME_TEXTS + MAX_FRAME_PROBES + 1 }, (_, i) => `<iframe id="srcdoc-${i}" srcdoc="<p>SRC-${i}</p>" style="width:200px;height:60px"></iframe>`).join('\n')}
</body></html>`,
  '/about-blank-order-mismatch': `<html><body>
<main><p>Main host</p></main>
<div id="anchor"></div>
<iframe id="blank-empty-parser" style="width:120px;height:40px"></iframe>
<script>
const inserted = document.createElement('iframe');
inserted.id = 'blank-written-inserted';
inserted.style.width = '420px';
inserted.style.height = '180px';
document.getElementById('anchor').after(inserted);
const doc = inserted.contentDocument;
doc.open();
doc.write('<p>ORDER-REPRO-CONTENT</p><table><tr><td>OrderCell</td></tr></table>');
doc.close();
</script>
</body></html>`,
  '/real-frame-cap-hidden': `<html><body>
<main><p>Main host</p></main>
${Array.from({ length: 8 }, (_, i) => `<iframe id="real-${i}" srcdoc="<p>Real ${i}</p>" style="width:120px;height:40px"></iframe>`).join('\n')}
<iframe id="beyond-cap" src="/table-frame" style="width:200px;height:80px"></iframe>
</body></html>`,
  '/table-frame': `<html><body><p>FRAME-ONLY-PHRASE</p><table><tr><th>Name</th><th>Role</th></tr><tr><td>Ada Lovelace</td><td>Engineer</td></tr></table></body></html>`,
  '/table-iframe-host': `<html><body><main><p>본문</p></main><iframe id="tf" src="/table-frame" style="width:420px;height:220px"></iframe></body></html>`,
  '/shadow-root-frames': `<html><body>
<main><p>Main host</p></main>
${Array.from({ length: 41 }, () => '<div><template shadowrootmode="open"></template></div>').join('\n')}
<div id="srcdoc-host"></div>
<div id="blank-host"></div>
<script>
document.getElementById('srcdoc-host').attachShadow({ mode: 'open' }).innerHTML =
  '<iframe srcdoc="<p>SHADOW-SRCDOC-PHRASE</p>" style="width:200px;height:60px"></iframe>';
const blankFrame = document.createElement('iframe');
blankFrame.style.width = '200px';
blankFrame.style.height = '60px';
document.getElementById('blank-host').attachShadow({ mode: 'open' }).appendChild(blankFrame);
blankFrame.contentDocument.body.innerHTML = '<p>SHADOW-BLANK-PHRASE</p>';
</script></body></html>`,
};

function crossOriginTableHostPage(port) {
  return `<html><body><main><p>본문</p></main><iframe id="tf" src="http://localhost:${port}/table-frame" style="width:420px;height:220px"></iframe></body></html>`;
}

function crossOriginHostPage(port) {
  return `<html><body><h1>주문 결제</h1>
<iframe id="f" src="http://localhost:${port}/frame" style="width:420px;height:220px"></iframe>
</body></html>`;
}

function shadowFrameHostPage(port) {
  return `<html><body><div><template shadowrootmode="open">
<iframe id="same-frame" srcdoc="<p id='msg'>Widget alpha</p>"></iframe>
<iframe id="cross-frame" src="http://localhost:${port}/frame"></iframe>
</template></div></body></html>`;
}

function waitScopesPage(port) {
  return `<html><body>
<product-card><template shadowrootmode="open"><p>Order complete</p><p>Total:&nbsp;12,000&nbsp;원</p></template></product-card>
<iframe src="/wait-frame"></iframe>
<iframe src="http://localhost:${port}/wait-cross-frame"></iframe>
</body></html>`;
}

function crossOriginFramesetPage(port) {
  return `<html><frameset cols="200,*"><frame id="menu" src="/frameset-menu"><frame id="content" src="http://localhost:${port}/frameset-content"></frameset></html>`;
}

async function showSearchCapFrames(page, count) {
  const origin = `http://localhost:${new URL(base).port}`;
  const frames = Array.from({ length: count }, (_, index) => {
    const path = index === count - 1 ? '/search-cap-target' : `/search-cap-filler-${index + 1}`;
    return `<iframe id="f${index + 1}" src="${origin}${path}" style="width:220px;height:80px" onload="this.dataset.loaded=1"></iframe>`;
  }).join('');
  await page.setContent(`<!doctype html><html><body><main><p>본문</p></main>${frames}</body></html>`);
  await page.waitForFunction((expected) => {
    const nodes = [...document.querySelectorAll('iframe')];
    return nodes.length === expected && nodes.every((frame) => frame.dataset.loaded === '1');
  }, count, { timeout: 5000 });
  return origin;
}

function startServer() {
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname === '/mcp-delayed-redirect') {
      const timer = setTimeout(() => {
        res.writeHead(302, { location: base.replace('127.0.0.1', 'localhost') + '/quiet?redirected' });
        res.end();
      }, SLOW_RESPONSE_MS);
      res.on('close', () => clearTimeout(timer));
      return;
    }
    if (pathname === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const timer = setInterval(() => res.write('data: ping\n\n'), 500);
      req.on('close', () => clearInterval(timer));
      return;
    }
    if (pathname === '/poll') {
      const timer = setTimeout(() => {
        res.writeHead(200);
        res.end('ok');
      }, 20000);
      req.on('close', () => clearTimeout(timer));
      return;
    }
    if (pathname === '/slow') {
      const timer = setTimeout(() => {
        res.writeHead(200);
        res.end('ok');
      }, SLOW_RESPONSE_MS);
      req.on('close', () => clearTimeout(timer));
      return;
    }
    if (pathname === '/one-page.pdf') {
      const pdf = onePagePdf();
      res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': pdf.length });
      res.end(pdf);
      return;
    }
    if (pathname === '/report.csv') {
      res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="report.csv"' });
      res.end('a,b\n1,2\n');
      return;
    }
    if (pathname === '/sw.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
      res.end(`
        self.addEventListener('install', () => self.skipWaiting());
        self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
        self.addEventListener('fetch', (event) => {
          const url = new URL(event.request.url);
          if (url.pathname === '/sw-handled') {
            console.error('SW_CONSOLE_MARKER');
            event.respondWith(fetch('/sw-upstream?token=sw-secret'));
          }
        });
      `);
      return;
    }
    if (pathname === '/worker-fetch-marker' || pathname === '/sw-upstream' || pathname === '/frame-api') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('ok');
      return;
    }
    if (pathname === '/oopif-host') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><iframe src="http://b.test:${req.socket.localPort}/oopif-frame"></iframe>`);
      return;
    }
    if (pathname === '/oopif-frame') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><script>setTimeout(() => fetch("/frame-api?token=frame-secret"), 50);</script>');
      return;
    }
    if (pathname === '/oopif-pixel.gif') {
      res.writeHead(200, { 'content-type': 'image/gif', 'cache-control': 'no-store' });
      res.end(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'));
      return;
    }
    if (pathname === '/oopif-noisy-host') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><iframe src="http://b.test:${req.socket.localPort}/oopif-noisy-frame"></iframe>`);
      return;
    }
    if (pathname === '/oopif-noisy-frame') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><script>
        let count = 0;
        const loadPixel = () => {
          const img = new Image();
          img.src = '/oopif-pixel.gif?n=' + (++count);
          window.__oopifPixelCount = count;
        };
        loadPixel();
        setInterval(loadPixel, 40);
        setTimeout(() => fetch('/frame-api?from=noisy'), 30);
      </script>`);
      return;
    }
    if (pathname === '/secret-echo') {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const code = new URLSearchParams(body).get('code') || new URL(req.url, 'http://localhost').searchParams.get('code') || '';
        const escaped = code.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><form action="/secret-echo" method="POST"><label for="code">Code</label><input id="code" name="code" value="${escaped}"><p>Validation failed</p></form>`);
      });
      return;
    }
    if (pathname === '/search-cap-target' || /^\/search-cap-filler-\d+$/.test(pathname)) {
      const body = pathname === '/search-cap-target'
        ? '<input type="search" aria-label="Site search">'
        : '<p>filler</p>';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>${body}</body></html>`);
      return;
    }
    const crossOriginPage = {
      '/iframe-cross-host': crossOriginHostPage,
      '/iframe-shadow-host': shadowFrameHostPage,
      '/frameset-cross-host': crossOriginFramesetPage,
      '/wait-scopes': waitScopesPage,
      '/table-cross-host': crossOriginTableHostPage,
    }[pathname];
    const html = crossOriginPage ? crossOriginPage(req.socket.localPort) : PAGES[pathname];
    if (!html) {
      res.writeHead(404);
      res.end();
      return;
    }
    const headers = { 'content-type': 'text/html; charset=utf-8' };
    if (pathname === '/log-document-a-no-store') headers['cache-control'] = 'no-store';
    res.writeHead(200, headers);
    res.end(html);
  });
  server.on('upgrade', (req, socket) => {
    socket.on('error', (error) => {
      if (error.code !== 'ECONNRESET') throw error;
    });
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname === '/ws-fail') {
      socket.end('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    if (pathname === '/ws-open') {
      const key = req.headers['sec-websocket-key'];
      if (!key) {
        socket.destroy();
        return;
      }
      const accept = crypto
        .createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n'
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      socket.on('data', (chunk) => {
        if (chunk.length > 0 && (chunk[0] & 0x0f) === 0x08) {
          socket.end(Buffer.from([0x88, 0x00]));
        }
      });
      return;
    }
    socket.destroy();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const chromeStore = new AsyncLocalStorage();

function installChromeDebuggerShim(session, context = null) {
  const listeners = new Set();
  const rejected = [];
  const tabs = new Map([[TAB_ID, { id: TAB_ID, openerTabId: undefined, session, attached: false }]]);
  const tabCreatedListeners = new Set();
  const tabRemovedListeners = new Set();
  let nextTabId = TAB_ID + 1;
  const runtime = { lastError: undefined };
  const chromeObj = {
    runtime,
    tabs: {
      query: async () => [...tabs.values()].map(({ id, openerTabId }) => ({ id, openerTabId })),
      get: async (id) => (tabs.has(id) ? { id, openerTabId: tabs.get(id).openerTabId } : null),
      remove: async (id) => {
        const entry = tabs.get(id);
        if (!entry) return;
        tabs.delete(id);
        if (entry.page && !entry.page.isClosed()) await entry.page.close().catch(() => {});
      },
      onCreated: {
        addListener: (listener) => tabCreatedListeners.add(listener),
        removeListener: (listener) => tabCreatedListeners.delete(listener),
      },
      onRemoved: {
        addListener: (listener) => tabRemovedListeners.add(listener),
        removeListener: (listener) => tabRemovedListeners.delete(listener),
      },
    },
    debugger: {
      attach: async (target) => {
        const entry = tabs.get(target?.tabId);
        if (!entry) throw new Error('No tab with given id');
        entry.attached = true;
      },
      detach: async (target) => {
        const entry = tabs.get(target?.tabId);
        if (entry) entry.attached = false;
      },
      sendCommand(target, method, params, callback) {
        const entry = tabs.get(target?.tabId ?? TAB_ID);
        if (!entry) {
          runtime.lastError = { message: 'No tab with given id' };
          try { callback(); } finally { runtime.lastError = undefined; }
          return;
        }
        entry.session.send(method, params).then(
          (result) => chromeStore.run(chromeObj, () => callback(result)),
          (error) => {
            rejected.push({ method, params, message: error.message });
            runtime.lastError = { message: error.message };
            try {
              chromeStore.run(chromeObj, () => callback());
            } finally {
              runtime.lastError = undefined;
            }
          },
        );
      },
      onEvent: {
        addListener: (listener) => listeners.add(listener),
        removeListener: (listener) => listeners.delete(listener),
      },
      onDetach: { addListener() {}, removeListener() {} },
    },
  };
  const attachSessionEvents = (tabId, targetSession) => {
    const emit = targetSession.emit.bind(targetSession);
    targetSession.emit = (method, ...args) => {
      if (typeof method === 'string' && method.includes('.') && tabs.get(tabId)?.attached) {
        chromeStore.run(chromeObj, () => {
          for (const listener of listeners) listener({ tabId }, method, args[0]);
        });
      }
      return emit(method, ...args);
    };
  };
  attachSessionEvents(TAB_ID, session);
  if (context) {
    context.on('page', (popupPage) => chromeStore.run(chromeObj, async () => {
      popupPage.on('dialog', () => {});
      const popupSession = await context.newCDPSession(popupPage).catch(() => null);
      if (!popupSession) return;
      const popupTabId = nextTabId++;
      tabs.set(popupTabId, { id: popupTabId, openerTabId: TAB_ID, session: popupSession, attached: false, page: popupPage });
      attachSessionEvents(popupTabId, popupSession);
      popupPage.on('close', () => chromeStore.run(chromeObj, () => {
        tabs.delete(popupTabId);
        for (const listener of tabRemovedListeners) listener(popupTabId);
      }));
      for (const listener of tabCreatedListeners) listener({ id: popupTabId, openerTabId: TAB_ID });
    }));
  }
  return { chrome: chromeObj, rejected };
}

async function waitUntil(predicate, message, timeoutMs = COMMAND_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(message);
    await timersPromises.setTimeout(50);
  }
}

const INTEGRATION_CONCURRENCY = os.availableParallelism() >= 4 ? 2 : 1;

let server;
let base;
let browser;
let originalChrome;

before(async () => {
  originalChrome = globalThis.chrome;
  globalThis.chrome = new Proxy({}, {
    get(_target, prop) {
      return chromeStore.getStore()?.[prop];
    },
    set(_target, prop, value) {
      const store = chromeStore.getStore();
      if (!store) return false;
      store[prop] = value;
      return true;
    },
    has(_target, prop) {
      return prop in (chromeStore.getStore() || {});
    },
    ownKeys() {
      return Reflect.ownKeys(chromeStore.getStore() || {});
    },
    getOwnPropertyDescriptor(_target, prop) {
      const store = chromeStore.getStore();
      return store ? Reflect.getOwnPropertyDescriptor(store, prop) : undefined;
    },
  });
  server = await startServer();
  base = `http://127.0.0.1:${server.address().port}`;
  if (!chromium125Required) {
    browser = await chromium.launch({ headless: true, args: ['--enable-features=WebMCP'] });
  }
});

after(async () => {
  try {
    await browser?.close();
  } finally {
    globalThis.chrome = originalChrome;
    server?.closeAllConnections();
    server?.close();
  }
});

async function withController(path, scenario, contextOptions) {
  const context = await browser.newContext(contextOptions);
  try {
    const page = await context.newPage();
    page.on('dialog', () => {});
    const session = await context.newCDPSession(page);
    const { chrome: chromeShim } = installChromeDebuggerShim(session, context);
    await chromeStore.run(chromeShim, async () => {
      const ctl = new CdpController();
      ctl.commandTimeoutMs = COMMAND_TIMEOUT_MS;
      try {
        await ctl.beginSession(TAB_ID);
        await page.goto(base + path);
        await scenario({ page, ctl, session });
      } finally {
        await ctl.endSession().catch(() => {});
      }
    });
  } finally {
    await context.close().catch(() => {});
  }
}

const parallelTests = [];
const serialTests = [];

function run(name, scenario, { serial = false, chromium125Scenario = false } = {}) {
  if (chromium125Required) {
    if (chromium125Scenario) test(name, scenario);
    return;
  }
  if (process.env.TEST_NAME_FILTER && !new RegExp(process.env.TEST_NAME_FILTER).test(name)) return;
  (serial ? serialTests : parallelTests).push({ name, scenario });
}

async function assertDebuggerAccess(httpUrl) {
  const extensionPath = path.resolve(import.meta.dirname, '../extension');
  const userDataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agy-debugger-'));
  const extensionArg = extensionPath.replaceAll('\\', '/');
  let context;
  try {
    context = await chromium.launchPersistentContext(userDataDir, {
      headless: false,
      args: [
        '--headless=new',
        `--disable-extensions-except=${extensionArg}`,
        `--load-extension=${extensionArg}`,
      ],
    });
    let [worker] = context.serviceWorkers();
    if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 15000 });
    const probe = async (url) => {
      const tab = await chrome.tabs.create({ url, active: false });
      try {
        await new Promise((resolve) => {
          let settled = false;
          let timer;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { chrome.tabs.onUpdated.removeListener(onUpdated); } catch {}
            resolve();
          };
          const onUpdated = (tabId, info) => {
            if (tabId === tab.id && info.status === 'complete') finish();
          };
          chrome.tabs.onUpdated.addListener(onUpdated);
          chrome.tabs.get(tab.id).then((current) => {
            if (current?.status === 'complete') finish();
          }).catch(() => {});
          timer = setTimeout(finish, 5000);
        });
        const current = await chrome.tabs.get(tab.id);
        try {
          await chrome.debugger.attach({ tabId: tab.id }, '1.3');
          try { await chrome.debugger.detach({ tabId: tab.id }); } catch {}
          return { ok: true, message: '', url: current.url || url };
        } catch (error) {
          return { ok: false, message: String(error && error.message ? error.message : error), url: current.url || url };
        }
      } finally {
        await chrome.tabs.remove(tab.id).catch(() => {});
      }
    };
    const open = await worker.evaluate(probe, httpUrl);
    assert.equal(open.ok, true, `일반 페이지에 디버거가 붙지 않습니다: ${open.message} (${open.url})`);
    const localPath = path.join(userDataDir, 'local page.html');
    await fs.promises.writeFile(localPath, '<html><body><h1>Local HTML fixture</h1><button onclick="document.body.dataset.clicked=1">Local button</button></body></html>');
    const localUrl = pathToFileURL(localPath).href;
    const extensionPage = await context.newPage();
    await extensionPage.goto(new URL('sidepanel.html', worker.url()).href);
    const localResult = await extensionPage.evaluate(async (url) => {
      const { AgentLoop } = await import('./agent/loop/agent-loop.js');
      const { CdpController } = await import('./agent/cdp/cdp-controller.js');
      const ctl = new CdpController();
      const loop = new AgentLoop({ cdpController: ctl });
      const initial = await chrome.tabs.create({ url: 'about:blank' });
      loop.targetTabId = initial.id;
      try {
        const navigate = await loop.executeAction({ action: 'navigate', url }, null);
        const opened = await loop.executeAction({ action: 'new_tab', url }, null);
        const deadline = Date.now() + 10000;
        while (true) {
          const tab = await chrome.tabs.get(loop.targetTabId);
          if (tab.url === url && tab.status === 'complete') break;
          if (Date.now() >= deadline) throw new Error(`Local HTML did not load: ${tab.url} (${tab.status})`);
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        await ctl.beginSession(loop.targetTabId);
        const snapshot = await ctl.takeSnapshot(loop.targetTabId);
        const button = snapshot.interactiveElements.find((item) => item.text === 'Local button');
        if (!button) throw new Error(`Local button missing from snapshot: ${JSON.stringify(snapshot.interactiveElements)}`);
        const clicked = await ctl.click(loop.targetTabId, { ref: button.ref });
        const value = await ctl.evaluate({ tabId: loop.targetTabId }, 'document.body.dataset.clicked');
        return { navigate, opened, text: snapshot.visibleText, clicked, value };
      } finally {
        await ctl.endSession();
        await chrome.tabs.remove([initial.id, loop.targetTabId]);
      }
    }, localUrl);
    assert.equal(localResult.navigate.ok, true);
    assert.equal(localResult.opened.ok, true);
    assert.ok(localResult.text.includes('Local HTML fixture'));
    assert.equal(localResult.clicked.ok, true);
    assert.equal(localResult.value, '1');
    console.log('  file://: navigate, new_tab, snapshot, click verified');
    for (const url of ['chrome://version', 'chrome://settings']) {
      const blocked = await worker.evaluate(probe, url);
      console.log(`  ${url} -> ${blocked.url}: ${blocked.message}`);
      assert.equal(blocked.ok, false, `${url} 에 디버거가 붙었습니다 (${blocked.url})`);
      assert.ok(blocked.message, `${url} 오류 메시지가 비어 있습니다`);
      assert.equal(pageControlFailureReason(blocked.url || url, blocked.message), PAGE_UNCONTROLLABLE);
      assert.equal(
        pageControlFailureReason('https://example.com/open', blocked.message),
        PAGE_UNCONTROLLABLE,
        blocked.message,
      );
    }
  } finally {
    await context?.close();
    await fs.promises.rm(userDataDir, { recursive: true, force: true });
  }
}

function onePagePdf() {
  const stream = 'BT /F1 18 Tf 20 100 Td (Quarterly revenue was 4200 won) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

async function assertPdfViewerObservation(pdfUrl) {
  const extensionPath = path.resolve(import.meta.dirname, '../extension');
  const userDataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agy-pdf-'));
  const extensionArg = extensionPath.replaceAll('\\', '/');
  let context;
  try {
    context = await chromium.launchPersistentContext(userDataDir, {
      headless: false,
      args: [
        '--headless=new',
        `--disable-extensions-except=${extensionArg}`,
        `--load-extension=${extensionArg}`,
      ],
    });
    let [worker] = context.serviceWorkers();
    if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 15000 });
    const extensionPage = await context.newPage();
    await extensionPage.goto(new URL('sidepanel.html', worker.url()).href);
    const observed = await extensionPage.evaluate(async (url) => {
      const { CdpController } = await import('./agent/cdp/cdp-controller.js');
      const tab = await chrome.tabs.create({ url, active: true });
      await new Promise((resolve) => {
        let settled = false;
        let timer;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try { chrome.tabs.onUpdated.removeListener(onUpdated); } catch {}
          resolve();
        };
        const onUpdated = (tabId, info) => {
          if (tabId === tab.id && info.status === 'complete') finish();
        };
        chrome.tabs.onUpdated.addListener(onUpdated);
        chrome.tabs.get(tab.id).then((current) => {
          if (current?.status === 'complete') finish();
        }).catch(() => {});
        timer = setTimeout(finish, 5000);
      });
      const ctl = new CdpController();
      try {
        await ctl.beginSession(tab.id);
        await ctl.waitForSettle(tab.id).catch(() => {});
        let snapshot = await ctl.takeSnapshot(tab.id);
        const deadline = Date.now() + 2000;
        while (!snapshot.overflowNote?.includes("Chrome's viewer") && Date.now() < deadline) {
          await timersPromises.setTimeout(50);
          snapshot = await ctl.takeSnapshot(tab.id);
        }
        return {
          elements: snapshot.interactiveElements.map((item) => item.ariaLabel || item.text),
          visibleText: snapshot.visibleText,
          overflowNote: snapshot.overflowNote,
        };
      } finally {
        await ctl.endSession().catch(() => {});
        await chrome.tabs.remove(tab.id).catch(() => {});
      }
    }, pdfUrl);
    assert.deepEqual(observed.elements, [], `PDF 뷰어 도구 모음이 요소로 올랐습니다: ${observed.elements.join(' | ')}`);
    assert.equal(observed.visibleText, '', `PDF 뷰어 내부 텍스트가 본문으로 올랐습니다: ${observed.visibleText}`);
    assert.ok(observed.overflowNote.includes("Chrome's viewer"), `PDF 안내가 관찰에 없습니다: ${observed.overflowNote}`);
    console.log(`  PDF 탭: 요소 0개, 본문 없음, 안내 "${observed.overflowNote.slice(0, 60)}..."`);
  } finally {
    await context?.close();
    await fs.promises.rm(userDataDir, { recursive: true, force: true });
  }
}

async function assertDelayedHiddenDrag(fixture, resultExpression, expectedMode, expectedValue) {
  await withController(fixture, async ({ page, ctl }) => {
    await setDocumentVisibility(page, 'hidden');
    const originalSendCommand = chrome.debugger.sendCommand;
    chrome.debugger.sendCommand = (target, method, params, callback) => {
      originalSendCommand(target, method, params, (result) => {
        if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseMoved') {
          setTimeout(() => callback(result), 1000);
        } else {
          callback(result);
        }
      });
    };
    try {
      assert.equal(await ctl.isPageHidden({ tabId: TAB_ID }), true);
      const started = Date.now();
      const result = await ctl.drag(TAB_ID, { x: 80, y: 50, toX: 380, toY: 120 });
      const elapsed = Date.now() - started;
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.match(result.detail, new RegExp(expectedMode));
      assert.ok(elapsed < 2500, `${fixture} 숨김 탭 drag가 ${elapsed}ms 걸렸습니다`);
      const value = await page.evaluate(resultExpression);
      if (Array.isArray(value)) {
        assert.equal(value[0], 'mousedown');
        assert.equal(value.filter((event) => event === 'move').length, 8);
        assert.equal(value.at(-1), expectedValue);
      } else {
        assert.equal(value, expectedValue);
      }
    } finally {
      chrome.debugger.sendCommand = originalSendCommand;
    }
  });
}

const MAIN_SNAPSHOT_SCRIPT = getSnapshotScript({ stableRefs: true });

function countPageSnapshots(ctl) {
  const counter = { count: 0 };
  const originalEvaluate = ctl.evaluate.bind(ctl);
  ctl.evaluate = async (target, expression, options) => {
    if (expression === MAIN_SNAPSHOT_SCRIPT && !target.sessionId) counter.count += 1;
    return originalEvaluate(target, expression, options);
  };
  return counter;
}

async function readRefs(page) {
  return page.$$eval('[data-agy-ref]', (elements) =>
    Object.fromEntries(elements.filter((el) => el.id).map((el) => [el.id, el.getAttribute('data-agy-ref')])),
  );
}

async function readControlledState(page) {
  return page.evaluate(() => JSON.parse(document.getElementById('state').textContent));
}

async function readInlineStyles(page) {
  return page.$$eval('#a, #b', (elements) => elements.map((el) => [el.id, el.style.boxShadow, el.style.outline]));
}

async function countAgyRefs(page) {
  let total = 0;
  for (const frame of page.frames()) {
    total += await frame.locator('[data-agy-ref]').count();
  }
  return total;
}

async function setDocumentVisibility(page, state) {
  const expr = `Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => ${JSON.stringify(state)} })`;
  await page.evaluate((value) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
  }, state);
  await new Promise((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId: TAB_ID }, 'Page.getFrameTree', {}, (tree) => {
      const frameId = tree?.frameTree?.frame?.id;
      if (!frameId) return reject(new Error('setDocumentVisibility: frameId를 얻지 못했습니다'));
      chrome.debugger.sendCommand({ tabId: TAB_ID }, 'Page.createIsolatedWorld', { frameId, worldName: 'skunk-browser-use' }, (world) => {
        if (!world?.executionContextId) return reject(new Error('setDocumentVisibility: executionContextId를 얻지 못했습니다'));
        chrome.debugger.sendCommand({ tabId: TAB_ID }, 'Runtime.evaluate', { expression: expr, contextId: world.executionContextId }, () => resolve());
      });
    });
  });
}

run('WebMCP registered tools support observation, discovery and execution', () =>
  withController('/quiet', async ({ page, ctl }) => {
    assert.strictEqual(await page.evaluate(() => typeof document.modelContext?.getTools), 'function');
    assert.deepStrictEqual((await ctl.takeSnapshot(TAB_ID)).siteTools, []);
    await page.evaluate(() => {
      document.modelContext.registerTool({
        name: 'add_to_cart', description: 'Add an item to the cart',
        inputSchema: { type: 'object', properties: { sku: { type: 'string' } }, required: ['sku'] },
        execute: async ({ sku }) => { document.title = 'added ' + sku; return { added: sku }; },
      });
      document.modelContext.registerTool({
        name: 'fail', description: 'Fail the request', inputSchema: { type: 'object' },
        execute: async () => { document.title = 'cart request failed'; throw new Error('cart unavailable'); },
      });
    });
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    assert.ok(snapshot.siteTools.includes('add_to_cart'));
    const restricted = await ctl.takeSnapshot(TAB_ID, { discoverSiteTools: false });
    assert.deepStrictEqual(restricted.siteTools, []);

    const listed = await ctl.listSiteTools(TAB_ID);
    assert.strictEqual(listed.ok, true);
    assert.ok(listed.detail.includes('add_to_cart'));
    assert.ok(listed.detail.includes('sku'));
    const called = await ctl.callSiteTool(TAB_ID, { tool: 'add_to_cart', args: { sku: 'B2' } });
    assert.deepStrictEqual(called, { ok: true, detail: '{"added":"B2"}' });
    assert.strictEqual(await page.title(), 'added B2');
    const failed = await ctl.callSiteTool(TAB_ID, { tool: 'fail' });
    assert.strictEqual(failed.ok, false);
    assert.strictEqual(await page.title(), 'cart request failed');
  })
);

run('javascript and call_tool serialize BigInt, circular references, and DOM nodes without falling back to ok:true', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<h1 id="title">Hello</h1>');
    await page.evaluate(() => {
      Object.defineProperty(document, 'modelContext', {
        configurable: true,
        value: {
          tools: [
            {
              name: 'echo',
              description: 'Echo a BigInt payload',
              inputSchema: { type: 'object' },
              execute: async () => ({ n: 1n, label: 'ok' }),
            },
            {
              name: 'loop',
              description: 'Return a circular object',
              inputSchema: { type: 'object' },
              execute: async () => {
                const a = { name: 'loop' };
                a.self = a;
                return a;
              },
            },
            {
              name: 'dom',
              description: 'Return a DOM node',
              inputSchema: { type: 'object' },
              execute: async () => document.querySelector('#title'),
            },
            {
              name: 'unserializable',
              description: 'Return an unserializable symbol',
              inputSchema: { type: 'object' },
              execute: async () => Symbol('cannot-serialize'),
            },
          ],
        },
      });
    });

    const bigIntRes = await ctl.runPageScript(TAB_ID, { code: 'return { n: 1n, ok: true }' });
    assert.strictEqual(bigIntRes.ok, true);
    assert.ok(bigIntRes.detail.includes('1'));
    assert.ok(bigIntRes.detail.includes('ok'));
    assert.strictEqual(bigIntRes.detail, '{"n":"1","ok":true}');

    const circularRes = await ctl.runPageScript(TAB_ID, { code: 'const a = { name: "loop" }; a.self = a; return a' });
    assert.strictEqual(circularRes.ok, true);
    assert.ok(circularRes.detail.includes('loop'));
    assert.ok(circularRes.detail.includes('[Circular]'));
    assert.strictEqual(circularRes.detail, '{"name":"loop","self":"[Circular]"}');

    const domRes = await ctl.runPageScript(TAB_ID, { code: 'return document.querySelector("#title")' });
    assert.strictEqual(domRes.ok, true);
    assert.ok(domRes.detail.includes('Hello'));
    assert.ok(domRes.detail.includes('h1'));
    assert.ok(domRes.detail.includes('title'));
    assert.strictEqual(domRes.detail, '{"tag":"h1","id":"title","text":"Hello"}');

    const nodeListRes = await ctl.runPageScript(TAB_ID, { code: 'return document.querySelectorAll("#title")' });
    assert.strictEqual(nodeListRes.ok, true);
    assert.strictEqual(nodeListRes.detail, '[{"tag":"h1","id":"title","text":"Hello"}]');

    const fnFailRes = await ctl.runPageScript(TAB_ID, { code: 'return () => {}' });
    assert.strictEqual(fnFailRes.ok, false);

    const toJsonFailRes = await ctl.runPageScript(TAB_ID, { code: 'return { toJSON() { throw new Error("nope"); } }' });
    assert.strictEqual(toJsonFailRes.ok, false);
    assert.ok(toJsonFailRes.reason.includes('nope'));

    const echoTool = await ctl.callSiteTool(TAB_ID, { tool: 'echo', args: {} });
    assert.strictEqual(echoTool.ok, true);
    assert.ok(echoTool.detail.includes('1'));
    assert.ok(echoTool.detail.includes('ok'));
    assert.strictEqual(echoTool.detail, '{"n":"1","label":"ok"}');

    const loopTool = await ctl.callSiteTool(TAB_ID, { tool: 'loop', args: {} });
    assert.strictEqual(loopTool.ok, true);
    assert.strictEqual(loopTool.detail, '{"name":"loop","self":"[Circular]"}');

    const domTool = await ctl.callSiteTool(TAB_ID, { tool: 'dom', args: {} });
    assert.strictEqual(domTool.ok, true);
    assert.strictEqual(domTool.detail, '{"tag":"h1","id":"title","text":"Hello"}');

    const badTool = await ctl.callSiteTool(TAB_ID, { tool: 'unserializable', args: {} });
    assert.strictEqual(badTool.ok, false);
  })
);

run('form submit destinations are captured for snapshots and point inspection', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const currentUrl = page.url();
    await page.setContent(`<base href="https://external.example/base/">
      <form id="f" action="submit"><button id="default"><span>Continue</span></button>
        <button id="local" formaction="${currentUrl}">Local</button>
        <button id="plain" type="button">Plain</button>
        <button id="reset" type="reset">Reset</button>
        <input id="input" type="submit" value="Go">
        <input id="image" type="image" alt="Image" style="width:30px;height:30px">
      </form><button id="outside" form="f" formaction="other">External</button>`);
    const state = createRiskyState();
    const classify = (element, point = false) => classifyRiskyAction({
      action: point ? { action: 'click_at', x: 1, y: 1 } : { action: 'click', ref: element.ref },
      ...(point ? { inspectedElement: element } : { targetElement: element }),
      currentUrl,
      state,
    });
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const byId = (id) => snapshot.interactiveElements.find((el) => el.id === id);
    for (const id of ['default', 'input', 'image', 'outside']) {
      const element = byId(id);
      assert.ok(element, id);
      assert.equal(classify(element)?.kind, 'new_origin', id);
      const box = await page.locator(`#${id}`).boundingBox();
      const point = await ctl.inspectPoint(TAB_ID, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
      assert.equal(point.resolvedFormAction, element.resolvedFormAction, id);
      assert.equal(classify(point, true)?.kind, 'new_origin', id);
    }
    assert.equal(byId('default').resolvedFormAction, 'https://external.example/base/submit');
    assert.equal(byId('outside').resolvedFormAction, 'https://external.example/base/other');
    for (const id of ['local', 'plain', 'reset']) assert.equal(classify(byId(id)), null, id);
    const box = await page.locator('#default').boundingBox();
    const before = await ctl.inspectPoint(TAB_ID, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
    await page.evaluate(() => { document.querySelector('#f').action = 'https://changed.example/next'; });
    const updated = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.equal(updated.interactiveElements.find((el) => el.id === 'default').resolvedFormAction, 'https://changed.example/next');
    const after = await ctl.inspectPoint(TAB_ID, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
    assert.equal(isSamePointTarget(before, after), false);
  }));
for (const kind of ['link', 'submit']) {
  run(`click_at inspection resolves ${kind} destinations inside a closed shadow root`, () =>
    withController('/quiet', async ({ page, ctl }) => {
      const point = await page.evaluate((targetKind) => {
        const host = document.createElement('div');
        document.body.replaceChildren(host);
        const root = host.attachShadow({ mode: 'closed' });
        let target;
        if (targetKind === 'link') {
          target = document.createElement('a');
          target.href = 'https://external.example/closed-link';
          target.textContent = 'Continue';
        } else {
          const form = document.createElement('form');
          form.action = 'https://external.example/closed-submit';
          target = document.createElement('button');
          target.type = 'submit';
          target.textContent = 'Continue';
          form.append(target);
          root.append(form);
        }
        if (targetKind === 'link') root.append(target);
        const rect = target.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      }, kind);
      const hit = await ctl.inspectPoint(TAB_ID, point);
      assert.ok(hit);
      assert.equal(kind === 'link' ? hit.resolvedHref : hit.resolvedFormAction,
        `https://external.example/closed-${kind === 'link' ? 'link' : 'submit'}`);
    }));
}

function restrictedGoalLoop(page, ctl) {
  chrome.tabs.get = async (id) => ({ id, url: page.url() });
  const loop = Object.assign(new AgentLoop({ cdpController: ctl }), {
    mcpGoal: true,
    mcpAllowedHosts: [new URL(page.url()).hostname],
  });
  loop.tabs.reset(TAB_ID);
  return loop;
}

for (const [event, action, variant] of [
  ['mouseup', { action: 'click', ref: 1 }],
  ['keydown', { action: 'press_key', key: 'Enter' }],
  ['click', { action: 'click', ref: 1 }],
  ['click', { action: 'click', ref: 1 }, 'no-bubble'],
  ['click', { action: 'click', ref: 1 }, 'new-tab'],
]) {
  run(`MCP blocks a link destination changed during ${event}${variant ? ` (${variant})` : ''}`, () =>
    withController('/quiet', async ({ page, ctl }) => {
      await page.setContent('<a id="link" data-agy-ref="1" href="/quiet#allowed">Continue</a>');
      const original = page.url();
      const outside = original.replace('127.0.0.1', 'localhost') + '?blocked';
      const link = page.locator('#link');
      await link.focus();
      const pagesBefore = page.context().pages().length;
      await link.evaluate((el, { event, outside, variant }) => {
        el.addEventListener(event, (activation) => {
          el.href = outside;
          if (variant === 'no-bubble') activation.stopPropagation();
          if (variant === 'new-tab') el.target = '_blank';
          el.dataset.changed = 'yes';
        }, { once: true });
      }, { event, outside, variant });
      const loop = restrictedGoalLoop(page, ctl);
      const snapshot = await ctl.takeSnapshot(TAB_ID);
      const target = snapshot.interactiveElements.find((el) => el.id === 'link');
      const response = await loop.executeAction({ ...action, ...(action.ref ? { ref: target.ref } : {}) }, action.ref ? target : null);
      assert.deepEqual(response, { ok: false, reason: 'mcp_host_not_allowed' });
      assert.equal(page.url(), original);
      assert.equal(page.context().pages().length, pagesBefore);
      assert.equal(await link.getAttribute('data-changed'), 'yes');
    }));
}

run('MCP blocks a delayed document redirect to a disallowed host', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<a id="link" href="/mcp-delayed-redirect">Continue</a>');
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    const link = snapshot.interactiveElements.find((el) => el.id === 'link');
    const loop = restrictedGoalLoop(page, ctl);
    const failed = page.waitForEvent('requestfailed', { predicate: (request) => request.isNavigationRequest(), timeout: COMMAND_TIMEOUT_MS });
    const [request] = await Promise.all([failed, loop.executeAction({ action: 'click', ref: link.ref }, link)]);
    assert.match(request.failure()?.errorText, /ERR_BLOCKED_BY_CLIENT/);
  }), { serial: true });

run('MCP blocks popup targets and stopImmediatePropagation popup bypasses before reaching disallowed redirects', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const outsideRequests = [];
    page.context().on('request', (request) => {
      if (new URL(request.url()).hostname === 'localhost') outsideRequests.push(request.url());
    });
    const loop = restrictedGoalLoop(page, ctl);
    const pagesBefore = page.context().pages().length;

    await page.setContent(`
      <a id="blank-link" target="_blank" href="/mcp-delayed-redirect">Open</a>
      <form target="_blank" action="/mcp-delayed-redirect">
        <button id="blank-submit" type="submit">Submit</button>
      </form>`);
    let snapshot = await ctl.takeSnapshot(TAB_ID);
    const blankLink = snapshot.interactiveElements.find((el) => el.id === 'blank-link');
    const blankSubmit = snapshot.interactiveElements.find((el) => el.id === 'blank-submit');
    assert.deepEqual(await loop.executeAction({ action: 'click', ref: blankLink.ref }, blankLink),
      { ok: false, reason: 'mcp_host_not_allowed' });
    assert.deepEqual(await loop.executeAction({ action: 'click', ref: blankSubmit.ref }, blankSubmit),
      { ok: false, reason: 'mcp_host_not_allowed' });

    const html = '<script>window.addEventListener("click", (e) => { e.stopImmediatePropagation(); const link = document.getElementById("link"); link.target = "_blank"; }, true);</script><a id="link" href="/mcp-delayed-redirect">Go</a>';
    await page.route('**/mcp-stop-prop-popup', (route) => route.fulfill({ contentType: 'text/html', body: html }));
    await page.goto(`${base}/mcp-stop-prop-popup`);
    snapshot = await ctl.takeSnapshot(TAB_ID);
    const navigatedLink = snapshot.interactiveElements.find((el) => el.id === 'link');
    assert.deepEqual(await loop.executeAction({ action: 'click', ref: navigatedLink.ref }, navigatedLink),
      { ok: false, reason: 'mcp_host_not_allowed' });

    await page.setContent(`
      <a id="setcontent-link" href="/mcp-delayed-redirect">Go</a>
      <script>
        window.addEventListener('click', (event) => {
          event.stopImmediatePropagation();
          document.getElementById('setcontent-link').target = '_blank';
        }, true);
      </script>`);
    snapshot = await ctl.takeSnapshot(TAB_ID);
    const setContentLink = snapshot.interactiveElements.find((el) => el.id === 'setcontent-link');
    assert.deepEqual(await loop.executeAction({ action: 'click', ref: setContentLink.ref }, setContentLink),
      { ok: false, reason: 'mcp_host_not_allowed' });
    await timersPromises.setTimeout(150);
    await waitUntil(() => page.context().pages().length === pagesBefore, '차단된 팝업 페이지가 닫히지 않았습니다');
    assert.deepEqual(outsideRequests, []);
  }), { serial: true });

run('MCP plain type and form_input block typing or editing when the tab navigates to a disallowed origin after pre-check', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const outsideBase = base.replace('127.0.0.1', 'localhost');
    const outsideHtml = `
      <input id="field" data-agy-ref="1" value="initial">
      <select id="picker" data-agy-ref="2"><option value="a">A</option><option value="b">B</option></select>
      <input id="agree" type="checkbox" data-agy-ref="3">`;
    await page.route('**/mcp-outside-form', (route) => route.fulfill({ contentType: 'text/html', body: outsideHtml }));
    for (const action of [
      { action: 'type', ref: 1, text: 'pasted-secret' },
      { action: 'form_input', ref: 1, text: 'pasted-secret' },
      { action: 'form_input', ref: 2, option: 'b' },
      { action: 'form_input', ref: 3, checked: true },
    ]) {
      await ctl.sendCommand({ tabId: TAB_ID }, 'Fetch.disable').catch(() => {});
      delete ctl.session.mcpNavigation;
      await page.goto(`${base}/quiet`);
      await page.setContent(`
        <input id="field" data-agy-ref="1" value="initial">
        <select id="picker" data-agy-ref="2"><option value="a">A</option><option value="b">B</option></select>
        <input id="agree" type="checkbox" data-agy-ref="3">`);
      const loop = restrictedGoalLoop(page, ctl);
      const snapshot = await ctl.takeSnapshot(TAB_ID);
      const target = snapshot.interactiveElements.find((el) => el.ref === action.ref);
      const origWithPolicy = ctl.withMcpActivationPolicy.bind(ctl);
      ctl.withMcpActivationPolicy = async (tabId, hosts, work) => {
        await page.goto(`${outsideBase}/mcp-outside-form`);
        return origWithPolicy(tabId, hosts, work);
      };
      try {
        const result = await loop.executeAction(action, target);
        assert.deepEqual(result, { ok: false, reason: 'mcp_host_not_allowed' }, JSON.stringify(action));
      } finally {
        ctl.withMcpActivationPolicy = origWithPolicy;
      }
      assert.equal(await page.locator('#field').inputValue(), 'initial');
      assert.equal(await page.locator('#picker').inputValue(), 'a');
      assert.equal(await page.locator('#agree').isChecked(), false);
    }
  }));

run('MCP type with Enter blocks a default submitter changed during keydown', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<form action="/quiet"><input id="field" name="q"><button id="submit">Submit</button></form>');
    const original = page.url();
    const field = page.locator('#field');
    await field.evaluate((el, outside) => {
      el.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') document.querySelector('#submit').formAction = outside;
      });
    }, original.replace('127.0.0.1', 'localhost'));
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    const target = snapshot.interactiveElements.find((el) => el.id === 'field');
    const loop = restrictedGoalLoop(page, ctl);
    const result = await loop.executeAction({ action: 'type', ref: target.ref, text: 'sample', press_enter: true }, target);
    assert.deepEqual(result, { ok: false, reason: 'mcp_host_not_allowed' });
    assert.equal(page.url(), original);
    assert.equal(await field.inputValue(), 'sample');
  }));

run('MCP ref clicks check the live destination of a label-associated submit control', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
      <form id="form" action="/quiet">
        <label tabindex="0" data-agy-ref="1" for="external">Explicit label</label>
        <label onclick="" data-agy-ref="2">
          Implicit label <span tabindex="0" data-agy-ref="3">Nested target</span>
          <input type="submit" formaction="https://outside.test/implicit" value="Submit">
        </label>
        <label tabindex="0" data-agy-ref="4" for="invalid">Invalid address</label>
      </form>
      <button id="external" form="form" formaction="https://outside.test/explicit">Submit</button>
      <button id="invalid" form="form" formaction="http://[">Submit</button>
      <script>
        window.submissions = [];
        document.querySelector('form').addEventListener('submit', (event) => {
          event.preventDefault();
          window.submissions.push(event.submitter.id);
        });
      </script>`);
    const loop = restrictedGoalLoop(page, ctl);
    const target = { sourceOrigin: new URL(page.url()).origin };
    for (const ref of [1, 2, 3, 4]) {
      assert.deepEqual(await loop.executeAction({ action: 'click', ref }, target),
        { ok: false, reason: 'mcp_host_not_allowed' }, `ref ${ref}`);
    }
    assert.deepEqual(await page.evaluate(() => window.submissions), []);
    await page.locator('#external').evaluate((button) => button.removeAttribute('formaction'));
    assert.equal((await loop.executeAction({ action: 'click', ref: 1 }, target)).ok, true);
    assert.deepEqual(await page.evaluate(() => window.submissions), ['external']);
  }));

run('MCP click, click_at and double_click release a blocked press without activating the changed target', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const loop = restrictedGoalLoop(page, ctl);
    const target = { sourceOrigin: new URL(page.url()).origin };
    for (const [kind, destination, changeOn, expectedClicks] of [
      ['click', 'href', 1, 0],
      ['click_at', 'action', 1, 0],
      ['double_click', 'formaction', 2, 1],
    ]) {
      await page.setContent(destination === 'href'
        ? '<a id="control" data-agy-ref="1" href="/quiet">Continue</a>'
        : '<form action="/quiet"><button id="control" data-agy-ref="1">Submit</button></form>');
      await page.locator('body').evaluate((body) => {
        body.insertAdjacentHTML('beforeend', '<button id="next" data-agy-ref="2">Next</button>');
      });
      const point = await page.locator('#control').evaluate((control, { destination, changeOn }) => {
        window.activations = { downs: 0, releases: [], clicks: 0, buttonClicks: 0, doubles: 0, next: 0 };
        document.querySelector('#next').addEventListener('click', () => window.activations.next++);
        control.addEventListener('pointerdown', (event) => control.setPointerCapture(event.pointerId));
        control.addEventListener('click', () => window.activations.buttonClicks++);
        control.addEventListener('dblclick', () => window.activations.doubles++);
        (control.form || control).addEventListener(control.form ? 'submit' : 'click', (event) => {
          event.preventDefault();
          window.activations.clicks++;
        });
        control.addEventListener('mousedown', () => {
          if (++window.activations.downs === changeOn) {
            (destination === 'action' ? control.form : control).setAttribute(
              destination, destination === 'formaction' ? '/changed' : 'https://outside.test/next',
            );
          }
        });
        control.addEventListener('mouseup', (event) => window.activations.releases.push(event.buttons));
        const rect = control.getBoundingClientRect();
        return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
      }, { destination, changeOn });
      const result = await loop.executeAction(kind === 'click_at'
        ? { action: kind, ...point } : { action: kind, ref: 1 }, target);
      assert.deepEqual(result, { ok: false, reason: 'mcp_host_not_allowed' }, kind);
      assert.equal((await loop.executeAction({ action: 'click', ref: 2 }, target)).ok, true, kind);
      assert.deepEqual(await page.evaluate(() => window.activations), {
        downs: changeOn, releases: Array(changeOn).fill(0), clicks: expectedClicks,
        buttonClicks: expectedClicks, doubles: 0, next: 1,
      }, kind);
    }
  }));

run('MCP Space rechecks the submit destination between keydown and keyup', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<form action="/quiet"><button>Submit</button></form>');
    await page.locator('button').evaluate((button) => {
      window.keys = [];
      button.form.addEventListener('submit', (event) => {
        event.preventDefault();
        window.keys.push('submit');
      });
      button.addEventListener('keydown', () => {
        window.keys.push('down');
        button.form.action = '/changed';
      });
      button.addEventListener('keyup', () => window.keys.push('up'));
    });
    await page.locator('button').focus();
    const loop = restrictedGoalLoop(page, ctl);
    assert.deepEqual(await loop.executeAction({ action: 'press_key', key: 'Space' }),
      { ok: false, reason: 'mcp_host_not_allowed' });
    assert.deepEqual(await page.evaluate(() => window.keys), ['down']);
  }));

run('MCP type rechecks the form and default submitter after input with risk confirmation off', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const loop = restrictedGoalLoop(page, ctl);
    loop.actionGuard.confirmRiskyActions = false;
    loop.actionGuard.riskyHostRules = [];
    const target = { sourceOrigin: new URL(page.url()).origin };
    for (const changed of ['action', 'formaction', 'implicit-action', null]) {
      await page.setContent(`
        <form action="/quiet" formaction="/quiet">
          <input id="field" data-agy-ref="1">
          ${changed === 'implicit-action' ? '' : '<button type="submit">Submit</button>'}
        </form>`);
      await page.evaluate((attribute) => {
        const form = document.querySelector('form');
        window.submitted = false;
        form.addEventListener('submit', (event) => {
          event.preventDefault();
          window.submitted = true;
        });
        form.addEventListener('input', () => {
          if (attribute) {
            const control = attribute === 'formaction' ? form.querySelector('button') : form;
            control.setAttribute(attribute === 'formaction' ? attribute : 'action', 'https://outside.test/submit');
          }
        });
      }, changed);
      const action = { action: 'type', ref: 1, text: 'sample', press_enter: true };
      const decision = await loop.actionGuard.enforceRiskyAction({ url: page.url() }, action, target);
      const result = await loop.executeAction(action, target, decision.enterDestination);
      if (changed) assert.deepEqual(result, { ok: false, reason: 'submit_destination_changed' }, changed);
      else assert.equal(result.ok, true);
      assert.equal(await page.locator('#field').inputValue(), 'sample');
      assert.equal(await page.evaluate(() => window.submitted), !changed);
    }
  }));

run('MCP ref clicks use native DOM attributes in an OOPIF', () =>
  withExtensionController('/iframe-cross-host', async ({ page, extensionPage }) => {
    const iframe = page.frameLocator('iframe');
    const button = iframe.locator('#pay');
    await button.evaluate((el) => {
      const link = document.createElement('a');
      link.href = 'https://outside.test/next';
      link.textContent = 'Continue';
      link.id = 'destination';
      el.replaceWith(link);
      link.addEventListener('click', (event) => {
        event.preventDefault();
        link.dataset.clicked = 'yes';
      });
      const getAttribute = Element.prototype.getAttribute;
      Element.prototype.getAttribute = function (name) {
        return this === link && name === 'href' ? '/quiet' : getAttribute.call(this, name);
      };
    });
    await page.bringToFront();
    await waitUntil(() => extensionPage.evaluate(() => {
      const { ctl } = globalThis.__extWorkerTest;
      return [...ctl.childSessions.values()].some((child) => child.type === 'iframe');
    }), '교차 사이트 iframe의 CDP 세션이 연결되지 않음');
    const execute = () => extensionPage.evaluate(async () => {
      const { AgentLoop } = await import('./agent/loop/agent-loop.js');
      const { ctl, tabId } = globalThis.__extWorkerTest;
      const snapshot = await ctl.takeSnapshot(tabId, { vision: false });
      const link = snapshot.interactiveElements.find((el) => el.id === 'destination');
      if (!link?.sessionId || link.frameId) throw new Error('Expected a session-only OOPIF ref');
      const loop = Object.assign(new AgentLoop({ cdpController: ctl }), {
        mcpGoal: true,
        mcpAllowedHosts: [new URL(snapshot.url).hostname, new URL(link.sourceOrigin).hostname],
      });
      loop.tabs.reset(tabId);
      return loop.executeAction({ action: 'click', ref: link.ref }, link);
    });
    const link = iframe.locator('#destination');
    assert.deepEqual(await execute(), { ok: false, reason: 'mcp_host_not_allowed' });
    assert.equal(await link.getAttribute('data-clicked'), null);
    await link.evaluate((el) => { el.href = '/quiet'; });
    assert.equal((await execute()).ok, true);
    assert.equal(await link.getAttribute('data-clicked'), 'yes');
  }, { args: ['--site-per-process'] }), { serial: true });

run('nested OOPIF ref click leaves the top-level button untouched', () =>
  withExtensionController('/iframe-cross-host', async ({ page, extensionPage }) => {
    const outer = page.frameLocator('#f');
    await page.locator('#f').evaluate((frame) => {
      frame.style.cssText += ';position:absolute;left:300px;top:100px;border:0';
      document.body.insertAdjacentHTML('beforeend',
        '<button id="decoy" style="position:absolute;left:70px;top:40px;width:60px;height:30px">Decoy</button>');
      const decoy = document.querySelector('#decoy');
      decoy.addEventListener('click', () => { decoy.dataset.clicked = 'yes'; });
    });
    await outer.locator('body').evaluate((body) => {
      body.innerHTML = '<iframe id="inner" src="/quiet" style="position:absolute;left:70px;top:40px;width:200px;height:100px;border:0"></iframe>';
    });
    const inner = outer.frameLocator('#inner');
    await inner.locator('body').evaluate((body) => {
      body.innerHTML = '<button id="nested-button" style="position:absolute;left:0;top:0;width:60px;height:30px">Nested button</button>';
      const button = body.querySelector('#nested-button');
      button.addEventListener('click', () => { button.dataset.clicks = Number(button.dataset.clicks || 0) + 1; });
    });
    await page.bringToFront();
    const results = await extensionPage.evaluate(async () => {
      const { ctl, tabId } = globalThis.__extWorkerTest;
      const readDomSnapshot = ctl.readDomSnapshot;
      ctl.readDomSnapshot = function (scope, ...args) {
        if (scope.target.sessionId && !scope.contextId) throw new Error('OOPIF root snapshot unavailable');
        return readDomSnapshot.call(this, scope, ...args);
      };
      const snapshot = await ctl.takeSnapshot(tabId).finally(() => { delete ctl.readDomSnapshot; });
      const button = snapshot.interactiveElements.find((element) => element.id === 'nested-button');
      if (!button?.frameId || !button.sessionId) throw new Error('Expected both IDs on a nested OOPIF ref');
      return [
        await ctl.click(tabId, { ...button, frameId: 'unknown-frame' }),
        await ctl.click(tabId, button),
      ];
    });
    assert.equal(results[0].ok, false);
    assert.equal(results[1].ok, true, JSON.stringify(results[1]));
    assert.equal(await inner.locator('#nested-button').getAttribute('data-clicks'), '1');
    assert.equal(await page.locator('#decoy').getAttribute('data-clicked'), null);
  }, { args: ['--site-per-process'] }), { serial: true });

run('MCP Enter blocks external and unresolvable SVG XLink destinations', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<svg xmlns:xlink="http://www.w3.org/1999/xlink">
      <a id="link" tabindex="0" xlink:href="https://outside.test/next"><text y="25">Continue</text></a>
    </svg>
    <script>
      window.enterKeys = 0;
      document.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') window.enterKeys += 1;
      });
    </script>`);
    const loop = restrictedGoalLoop(page, ctl);
    const link = page.locator('#link');
    const press = { action: 'press_key', key: 'Enter' };
    await link.focus();
    assert.equal(await ctl.focusedKeyDestination(TAB_ID, { key: 'Enter' }), 'https://outside.test/next');
    assert.deepEqual(await loop.executeAction(press), { ok: false, reason: 'mcp_host_not_allowed' });

    await link.evaluate((el) => el.setAttributeNS('http://www.w3.org/1999/xlink', 'href', 'http://['));
    assert.equal(await ctl.focusedKeyDestination(TAB_ID, { key: 'Enter' }), null);
    assert.deepEqual(await loop.executeAction(press), { ok: false, reason: 'mcp_host_not_allowed' });
    assert.equal(await page.evaluate(() => window.enterKeys), 0);

    await link.evaluate((el) => el.setAttribute('href', '#allowed'));
    assert.equal((await loop.executeAction(press)).ok, true);
    assert.equal(await page.evaluate(() => window.enterKeys), 1);
    await page.waitForURL((url) => url.hash === '#allowed', { timeout: COMMAND_TIMEOUT_MS });
  }));


run('키 입력 목적지: 포커스된 요소의 폼과 링크 목적지를 읽고, 폼 밖이나 포커스가 없으면 빈 값을 준다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<form id="f" action="https://external.example/submit"><input id="field" type="text"><button id="go" type="submit">Go</button></form><input id="loose" type="text"><a id="link" href="https://external.example/next">next</a>');
    await page.locator('#field').focus();
    assert.equal(await ctl.focusedKeyDestination(TAB_ID, { key: 'Enter' }), 'https://external.example/submit');
    assert.equal(await ctl.focusedKeyDestination(TAB_ID, { key: 'Space' }), '');
    await page.locator('#go').focus();
    assert.equal(await ctl.focusedKeyDestination(TAB_ID, { key: 'Space' }), 'https://external.example/submit');
    await page.locator('#link').focus();
    assert.equal(await ctl.focusedKeyDestination(TAB_ID, { key: 'Enter' }), 'https://external.example/next');
    assert.equal(await ctl.focusedKeyDestination(TAB_ID, { key: 'Space' }), '');
    await page.locator('#loose').focus();
    assert.equal(await ctl.focusedKeyDestination(TAB_ID, { key: 'Enter' }), '');
    await page.evaluate(() => document.activeElement?.blur());
    assert.equal(await ctl.focusedKeyDestination(TAB_ID, { key: 'Enter' }), '');
  }));

run('키 입력 목적지: 같은 출처와 CDP로 읽을 수 있는 교차 출처 iframe의 폼 목적지를 읽는다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<iframe id="same" srcdoc='<form action="https://external.example/submit"><input id="field" type="text"></form>'></iframe><iframe id="cross" src="http://localhost:${new URL(base).port}/quiet"></iframe>`);
    await page.frameLocator('#same').locator('#field').focus();
    assert.equal(await ctl.focusedKeyDestination(TAB_ID, { key: 'Enter' }), 'https://external.example/submit');
    await page.frame({ url: /localhost/ }).evaluate(() => {
      document.body.innerHTML = '<form action="/cross-submit"><input id="field" type="text"></form>';
      document.getElementById('field').focus();
    });
    const crossing = await ctl.focusedKeyTarget(TAB_ID, { key: 'Enter' });
    assert.equal(crossing.source.origin, `http://localhost:${new URL(base).port}`);
    assert.equal(crossing.destination, `${crossing.source.origin}/cross-submit`);
  }));

run('키 입력 목적지: 닫힌 shadow root 안에 포커스가 있으면 목적지를 알 수 없다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<div id="open"></div><button id="plain" type="button">Plain</button><div id="plain-div" tabindex="0">Plain div</div>');
    await page.evaluate(() => {
      const open = document.getElementById('open').attachShadow({ mode: 'open' });
      open.innerHTML = '<div id="closed" tabindex="0"></div><a id="link" href="https://external.example/next">Next</a>';
      const host = open.getElementById('closed');
      const closed = host.attachShadow({ mode: 'closed' });
      closed.innerHTML = '<form action="https://external.example/submit"><input id="field"><button id="submit">Submit</button></form>';
      window.focusKeyDestinationFixture = (id) => (closed.getElementById(id) ?? host).focus();
    });
    await page.evaluate(() => window.focusKeyDestinationFixture('field'));
    assert.equal(await ctl.focusedKeyDestination(TAB_ID, { key: 'Enter' }), null);
    await page.evaluate(() => window.focusKeyDestinationFixture('submit'));
    assert.equal(await ctl.focusedKeyDestination(TAB_ID, { key: 'Space' }), null);
    await page.evaluate(() => window.focusKeyDestinationFixture('host'));
    assert.equal(await ctl.focusedKeyDestination(TAB_ID, { key: 'Enter' }), '');
    await page.locator('#link').focus();
    assert.equal(await ctl.focusedKeyDestination(TAB_ID, { key: 'Enter' }), 'https://external.example/next');
    await page.locator('#plain').focus();
    assert.equal(await ctl.focusedKeyDestination(TAB_ID, { key: 'Space' }), '');
    await page.locator('#plain-div').focus();
    assert.equal(await ctl.focusedKeyDestination(TAB_ID, { key: 'Enter' }), '');
  }));

run('shadow root 안에서만 바뀐 화면은 스냅샷 캐시를 무효화한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<div id="host"></div>');
    await page.evaluate(() => {
      const root = document.getElementById('host').attachShadow({ mode: 'open' });
      root.innerHTML = '<p id="status">Status: open, 42 items pending</p><button id="toggle" aria-expanded="false">Show details</button><div id="slot"></div>';
      root.getElementById('toggle').addEventListener('click', (event) => {
        root.getElementById('status').textContent = 'Status: closed';
        event.target.setAttribute('aria-expanded', 'true');
        root.getElementById('slot').innerHTML = '<button>Approve all</button>';
      });
    });
    const before = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.match(before.visibleText, /Status: open/);
    const fingerprintBefore = await page.evaluate(PAGE_FINGERPRINT_SCRIPT);
    await page.evaluate(() => document.getElementById('host').shadowRoot.getElementById('toggle').click());
    assert.notEqual(await page.evaluate(PAGE_FINGERPRINT_SCRIPT), fingerprintBefore);
    const after = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.match(after.visibleText, /Status: closed/);
    assert.ok(after.interactiveElements.some((el) => /Approve all/.test(el.text)), JSON.stringify(after.interactiveElements));
  }));

run('같은 요소는 스냅샷이 바뀌어도 같은 ref를 유지하고 새 요소는 새 번호를 받는다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<main>' + Array.from({ length: 6 }, (_, i) => `<a id="l${i}" href="#${i}">Link ${i}</a>`).join('') + '</main>');
    const refsById = (snapshot) => Object.fromEntries(snapshot.interactiveElements.map((el) => [el.id, el.ref]));
    const first = refsById(await ctl.takeSnapshot(TAB_ID, { vision: false }));
    assert.equal(Object.keys(first).length, 6);
    await page.evaluate(() => {
      document.getElementById('l2').remove();
      const added = document.createElement('a');
      added.id = 'fresh';
      added.href = '#fresh';
      added.textContent = 'Fresh link';
      document.querySelector('main').prepend(added);
    });
    const second = refsById(await ctl.takeSnapshot(TAB_ID, { vision: false }));
    for (const id of ['l0', 'l1', 'l3', 'l4', 'l5']) assert.equal(second[id], first[id], `${id} keeps its ref`);
    assert.ok(second.fresh > Math.max(...Object.values(first)), 'a new element gets a number above every earlier one');
    assert.equal(await page.locator('[data-agy-ref]').count(), 6);
    await page.evaluate(() => {
      const again = document.createElement('a');
      again.id = 'l2';
      again.href = '#2';
      again.textContent = 'Link 2';
      document.querySelector('main').append(again);
    });
    const third = refsById(await ctl.takeSnapshot(TAB_ID, { vision: false }));
    assert.ok(third.l2 > second.fresh, 'a removed element never gets its old number back');
  }));

for (const kind of ['aria', 'native']) {
  run(`모달 ${kind}: 차단된 배경을 제외하고 닫힌 뒤 복원한다`, () =>
    withController('/quiet', async ({ page, ctl }) => {
      const termClause = '서비스 이용약관 동의 안내 문구입니다. 전체 내용을 확인해 주세요.';
      const longModalText = Array.from({ length: 65 }, (_, index) => `${index + 1}조 ${termClause}`).join(' ');
      await page.setContent(`<main id="app" aria-hidden="true"><p>배경 본문 텍스트입니다</p><button id="background">Background action</button><div id="host"></div><iframe src="/frame"></iframe></main>
          <div id="bg-alert" role="alert">배경 알림 문구</div>
          ${kind === 'native' ? '<dialog id="modal">' : '<div id="modal" role="dialog" aria-modal="true" hidden style="position:fixed;inset:0">'}
          <div role="alert">모달 내부 알림</div>
          <p>${longModalText}</p>
          <button id="ok">OK</button>${kind === 'native' ? '</dialog>' : '</div>'}`);
      await page.locator('iframe').evaluate((frame) => new Promise((resolve) => {
        if (frame.contentDocument.readyState === 'complete') resolve();
        else frame.addEventListener('load', resolve, { once: true });
      }));
      await page.evaluate(() => {
        document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<button>Shadow action</button>';
      });
      const before = await page.evaluate(PAGE_FINGERPRINT_SCRIPT);
      const initial = await ctl.takeSnapshot(TAB_ID, { vision: false });
      assert.equal(initial.interactiveElements.length, 4, JSON.stringify(initial.interactiveElements));
      await page.evaluate((kind) => {
        const modal = document.getElementById('modal');
        if (kind === 'native') modal.showModal();
        else {
          modal.hidden = false;
          document.getElementById('app').inert = true;
        }
      }, kind);
      const opened = await page.evaluate(PAGE_FINGERPRINT_SCRIPT);
      assert.notEqual(opened, before);
      const active = await ctl.takeSnapshot(TAB_ID, { vision: false });
      assert.deepEqual(active.interactiveElements.map((el) => el.id), ['ok']);
      assert.match(active.overflowNote, /4 controls blocked/);
      assert.equal(active.interactiveElements[0].region, 'dialog');
      assert.equal(await page.locator('#background').getAttribute('data-agy-ref'), null);
      assert.ok(active.visibleText.startsWith('모달 내부 알림\n1조 '), active.visibleText.slice(0, 120));
      assert.ok(active.visibleText.includes(`65조 ${termClause}`), '1,000자를 넘는 모달 본문이 4,000자 한도 안에서 온전히 수집되어야 한다');
      assert.ok(!active.visibleText.includes('배경 본문 텍스트입니다'), '모달이 열려 있을 때 배경 본문은 수집하지 않는다');
      assert.ok(!active.visibleText.includes('배경 알림 문구'), '모달 밖 배경 알림은 수집하지 않는다');
      if (kind === 'aria') {
        await page.evaluate(() => { document.getElementById('app').inert = false; });
        const ariaOnly = await ctl.takeSnapshot(TAB_ID, { vision: false });
        assert.deepEqual(ariaOnly.interactiveElements.map((el) => el.id), ['ok']);
        assert.ok(ariaOnly.visibleText.includes(`65조 ${termClause}`));
        assert.ok(!ariaOnly.visibleText.includes('배경 본문 텍스트입니다'));
      }
      await page.evaluate((kind) => {
        const modal = document.getElementById('modal');
        if (kind === 'native') modal.close();
        else modal.hidden = true;
        document.getElementById('app').inert = false;
      }, kind);
      assert.notEqual(await page.evaluate(PAGE_FINGERPRINT_SCRIPT), opened);
      const closed = await ctl.takeSnapshot(TAB_ID, { vision: false });
      assert.equal(closed.interactiveElements.length, 4);
      assert.equal(closed.overflowNote, '');
      assert.ok(closed.visibleText.includes('배경 본문 텍스트입니다'));
      await page.evaluate(() => { document.getElementById('app').inert = true; });
      assert.notEqual(await page.evaluate(PAGE_FINGERPRINT_SCRIPT), before);
      const inert = await ctl.takeSnapshot(TAB_ID, { vision: false });
      assert.equal(inert.interactiveElements.length, 0);
      assert.match(inert.overflowNote, /4 controls blocked/);
      assert.ok(!inert.visibleText.includes('배경 본문 텍스트입니다'), 'inert 영역의 텍스트는 수집하지 않는다');
    }),
  );
}
run('중첩 네이티브 모달은 가려진 아래 버튼을 차단하고 위 모달을 닫으면 복원한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<style>dialog { position:fixed; inset:0; width:200px; height:120px; }</style>
        <dialog id="lower"><button id="lower-action">Lower action</button></dialog>
        <dialog id="upper"><button id="upper-action">Upper action</button></dialog>`);
    await page.evaluate(() => {
      document.getElementById('lower').showModal();
      document.getElementById('upper').showModal();
    });
    const stacked = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.deepEqual(stacked.interactiveElements.map((el) => el.id), ['upper-action']);
    assert.equal(stacked.interactiveElements[0].inViewport, true);
    assert.match(stacked.overflowNote, /1 controls blocked/);
    assert.equal(await page.locator('#lower-action').getAttribute('data-agy-ref'), null);
    await page.evaluate(() => document.getElementById('upper').close());
    const restored = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.deepEqual(restored.interactiveElements.map((el) => el.id), ['lower-action']);
    assert.equal(restored.interactiveElements[0].inViewport, true);
    assert.equal(restored.overflowNote, '');
  }));

run('겹친 ARIA 모달은 아래 컨트롤을 차단하고 위 모달을 닫으면 복원한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<style>[role=dialog] { position:fixed; left:100px; top:100px; width:200px; height:120px; background:white; }</style>
        <div role="dialog" aria-modal="true"><button id="lower-action">Lower action</button></div>
        <div id="upper" role="dialog" aria-modal="true"><button id="upper-action">Upper action</button></div>`);
    const stacked = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.deepEqual(stacked.interactiveElements.map((el) => el.id), ['upper-action']);
    assert.match(stacked.overflowNote, /1 controls blocked/);
    await page.evaluate(() => document.getElementById('upper').remove());
    const restored = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.deepEqual(restored.interactiveElements.map((el) => el.id), ['lower-action']);
    assert.equal(restored.overflowNote, '');
  }));

run('열린 팝오버는 덮인 배경 컨트롤을 차단하고 닫히면 복원한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setViewportSize({ width: 800, height: 600 });
    await page.setContent(`
        <button id="bg-action" style="position:fixed;left:20px;top:20px">Background action</button>
        <div id="visible-action" role="button" tabindex="0" aria-label="Visible action"
          style="position:fixed;left:20px;top:200px;width:120px;height:30px"></div>
        <div style="position:fixed;left:300px;top:20px;height:60px;overflow:auto">
          <button id="clip-top" style="display:block;height:60px">Clip top</button>
          <button id="clipped-action" style="display:block;height:60px">Clipped action</button>
        </div>
        <button id="below-action" style="position:absolute;left:20px;top:1500px">Below action</button>
        <div id="pop" popover="manual" style="position:fixed;inset:auto;left:10px;top:10px;width:200px;height:100px;margin:0;background:white">
          <button id="menu-item">Menu item</button>
        </div>`);
    await page.evaluate(() => {
      document.getElementById('visible-action').attachShadow({ mode: 'open' });
      document.getElementById('pop').showPopover();
    });
    const centerHits = await page.evaluate(() => {
      const host = document.getElementById('visible-action');
      const { left, top, width, height } = host.getBoundingClientRect();
      const x = left + width / 2;
      const y = top + height / 2;
      return [document.elementFromPoint(x, y)?.id, host.shadowRoot.elementFromPoint(x, y)?.id];
    });
    assert.deepEqual(centerHits, ['visible-action', 'visible-action']);
    const opened = await page.evaluate(PAGE_FINGERPRINT_SCRIPT);
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.deepEqual(
      snapshot.interactiveElements.map((el) => el.id).sort(),
      ['below-action', 'clip-top', 'clipped-action', 'menu-item', 'visible-action'],
    );
    assert.match(snapshot.overflowNote, /1 controls blocked/);
    assert.equal(await page.locator('#bg-action').getAttribute('data-agy-ref'), null);
    assert.equal(snapshot.interactiveElements.find((el) => el.id === 'clipped-action')?.direction, 'clipped');
    await page.evaluate(() => document.getElementById('pop').hidePopover());
    assert.notEqual(await page.evaluate(PAGE_FINGERPRINT_SCRIPT), opened);
    const restored = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.equal(restored.interactiveElements.find((el) => el.id === 'bg-action')?.inViewport, true);
    assert.doesNotMatch(restored.overflowNote, /controls blocked/);
  }));

run('열린 비모달 dialog는 덮인 배경 컨트롤을 차단하고 닫히면 복원한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
        <button id="bg-action" style="position:fixed;left:20px;top:20px">Background action</button>
        <button id="visible-action" style="position:fixed;left:20px;top:200px">Visible action</button>
        <dialog id="non-modal" open style="position:fixed;inset:auto;left:10px;top:10px;width:200px;height:100px;margin:0;background:white">
          <button id="dialog-item">Dialog item</button>
        </dialog>`);
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.deepEqual(
      snapshot.interactiveElements.map((el) => el.id).sort(),
      ['dialog-item', 'visible-action'],
    );
    assert.match(snapshot.overflowNote, /1 controls blocked/);
    assert.equal(await page.locator('#bg-action').getAttribute('data-agy-ref'), null);
    await page.evaluate(() => document.getElementById('non-modal').close());
    const restored = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.deepEqual(
      restored.interactiveElements.map((el) => el.id).sort(),
      ['bg-action', 'visible-action'],
    );
    assert.equal(restored.interactiveElements.find((el) => el.id === 'bg-action')?.inViewport, true);
    assert.equal(restored.overflowNote, '');
  }));

run('네이티브 모달 안의 팝오버는 가려진 모달 버튼을 차단하고 닫히면 복원한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
        <dialog id="modal" style="position:fixed;inset:0;width:300px;height:200px">
          <button id="modal-action" style="position:fixed;left:20px;top:20px">Modal action</button>
          <div id="pop" popover="manual" style="position:fixed;inset:auto;left:10px;top:10px;width:200px;height:100px;margin:0;background:white">
            <button id="pop-action">Popover action</button>
          </div>
        </dialog>`);
    await page.evaluate(() => {
      document.getElementById('modal').showModal();
      document.getElementById('pop').showPopover();
    });
    const covered = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.deepEqual(covered.interactiveElements.map((el) => el.id), ['pop-action']);
    assert.match(covered.overflowNote, /1 controls blocked/);
    await page.evaluate(() => document.getElementById('pop').hidePopover());
    const restored = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.deepEqual(restored.interactiveElements.map((el) => el.id), ['modal-action']);
    assert.equal(restored.overflowNote, '');
  }));

for (const location of ['native-stack', 'aria-background']) {
  run(`라벨 입력 ${location}: 덮인 체크박스와 라디오를 수집하고 클릭한다`, () =>
    withController('/quiet', async ({ page, ctl }) => {
      const inputs = ['checkbox', 'radio'].map((type) => `<div style="position:relative;width:160px;height:40px">
          <input id="${type}" type="${type}" style="position:absolute;left:0;top:0;width:20px;height:20px;margin:0">
          <label for="${type}" style="position:absolute;inset:0;background:white"><span>${type} action</span></label>
        </div>`).join('');
      await page.setContent(location === 'native-stack'
        ? `<dialog id="other" style="position:fixed;inset:auto;left:0;top:0;width:100px;height:80px">Other modal</dialog>
            <dialog id="modal">${inputs}</dialog>`
        : `<main>${inputs}</main><div role="dialog" aria-modal="true" style="position:fixed;right:0;top:0;width:200px;height:100vh;background:white">ARIA panel</div>`);
      if (location === 'native-stack') await page.evaluate(() => {
        document.getElementById('other').showModal();
        document.getElementById('modal').showModal();
      });
      const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
      for (const type of ['checkbox', 'radio']) {
        assert.equal(await page.locator(`#${type}`).evaluate((el) => {
          const rect = el.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          return !!hit?.closest('label')?.control?.isSameNode(el);
        }), true);
        const input = snapshot.interactiveElements.find((el) => el.id === type);
        assert.ok(input, `${type} must remain listable through its label`);
        assert.equal(input.inViewport, true);
        const clicked = await ctl.click(TAB_ID, { ref: input.ref });
        assert.equal(clicked.ok, true, JSON.stringify(clicked));
        assert.equal(await page.locator(`#${type}`).isChecked(), true);
      }
    }));
}

for (const kind of ['native', 'aria']) {
  for (const layout of ['clipped', 'below']) {
    run(`모달 ${kind}: ${layout} 컨트롤을 유지하고 스크롤 후 클릭한다`, () =>
      withController('/quiet', async ({ page, ctl }) => {
        await page.setViewportSize({ width: 800, height: 600 });
        const buttons = Array.from({ length: layout === 'clipped' ? 8 : 20 }, (_, index) =>
          `<button id="action-${index}" style="display:block;height:60px" onclick="document.body.dataset.clicked=this.id">Action ${index}</button>`).join('');
        const content = layout === 'clipped'
          ? `<div style="height:120px;overflow:auto">${buttons}</div><button id="footer">Footer</button>`
          : buttons;
        await page.setContent(kind === 'native'
          ? `<dialog id="modal" style="position:absolute;top:0;margin:0;max-height:none">${content}</dialog>`
          : `<div role="dialog" aria-modal="true" style="position:absolute;top:0;background:white">${content}</div>`);
        if (kind === 'native') await page.evaluate(() => document.getElementById('modal').showModal());
        const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
        assert.deepEqual(new Set(snapshot.interactiveElements.map((el) => el.id)),
          new Set([...Array.from({ length: layout === 'clipped' ? 8 : 20 }, (_, index) => `action-${index}`),
            ...(layout === 'clipped' ? ['footer'] : [])]));
        const last = snapshot.interactiveElements.find((el) => el.id === (layout === 'clipped' ? 'action-7' : 'action-19'));
        assert.equal(last.inViewport, false);
        assert.equal(last.direction, layout);
        assert.doesNotMatch(snapshot.overflowNote, /controls blocked|Close the open modal/);
        const clicked = await ctl.click(TAB_ID, { ref: last.ref });
        assert.equal(clicked.ok, true, JSON.stringify(clicked));
        assert.equal(await page.evaluate(() => document.body.dataset.clicked), last.id);
      }));
  }
}

for (const kind of ['native', 'aria']) {
  run(`스택 모달 ${kind}: 화면 아래 버튼은 유지하지만 위 모달을 닫아야 클릭할 수 있다`, () =>
    withController('/quiet', async ({ page, ctl }) => {
      await page.setViewportSize({ width: 800, height: 600 });
      const lower = '<button id="below" style="position:absolute;top:1140px" onclick="document.body.dataset.clicked=this.id">Below action</button>';
      await page.setContent(kind === 'native'
        ? `<dialog id="lower" style="position:absolute;top:0;margin:0;height:1200px;max-height:none">${lower}</dialog>
            <dialog id="upper" style="position:fixed;inset:0;width:200px;height:120px"><button>Upper action</button></dialog>`
        : `<div role="dialog" aria-modal="true" style="position:absolute;top:0;width:300px;height:1200px">${lower}</div>
            <div id="upper" role="dialog" aria-modal="true" style="position:fixed;inset:0;background:white"><button>Upper action</button></div>`);
      if (kind === 'native') await page.evaluate(() => {
        document.getElementById('lower').showModal();
        document.getElementById('upper').showModal();
      });
      await page.evaluate(() => window.scrollTo(0, 0));
      const stacked = await ctl.takeSnapshot(TAB_ID, { vision: false });
      assert.equal(stacked.interactiveElements.find((el) => el.id === 'below'), undefined);
      assert.equal(await page.evaluate(() => document.body.dataset.clicked), undefined);
      await page.evaluate((kind) => {
        const upper = document.getElementById('upper');
        if (kind === 'native') upper.close();
        else upper.remove();
      }, kind);
      const restored = await ctl.takeSnapshot(TAB_ID, { vision: false });
      const target = restored.interactiveElements.find((el) => el.id === 'below');
      assert.ok(target);
      const clicked = await ctl.click(TAB_ID, { ref: target.ref });
      assert.equal(clicked.ok, true, JSON.stringify(clicked));
      assert.equal(await page.evaluate(() => document.body.dataset.clicked), 'below');
    }));
}

run('클릭을 통과시키는 전체 화면 ARIA 오버레이는 배경 본문을 유지한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<main><button>BG main action</button></main><div role="dialog" aria-modal="true" style="position:fixed;inset:0;pointer-events:none"><p>OVERLAY TEXT</p></div>');
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.match(snapshot.visibleText, /BG main action/);
    assert.match(snapshot.visibleText, /OVERLAY TEXT/);
    assert.ok(snapshot.interactiveElements.some((el) => el.text === 'BG main action'));
  }));

run('루트가 pointer-events:none이어도 자식 백드롭이 전체 화면 입력을 차단하면 배경 본문을 제외한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<main><p>BG main text</p><button>BG main action</button></main><div role="dialog" aria-modal="true" style="position:fixed;inset:0;pointer-events:none"><div style="position:fixed;inset:0;pointer-events:auto;background:rgba(0,0,0,0.4)"></div><div style="position:relative;pointer-events:auto"><p>MODAL TEXT</p><button>Modal action</button></div></div>');
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.match(snapshot.visibleText, /MODAL TEXT/);
    assert.doesNotMatch(snapshot.visibleText, /BG main text/);
    assert.deepEqual(snapshot.interactiveElements.map((el) => el.text), ['Modal action']);
  }));

for (const role of ['dialog', 'alertdialog']) {
  run(`전체 화면 ARIA 모달 위의 형제 ${role} 본문을 보존한다`, () =>
    withController('/quiet', async ({ page, ctl }) => {
      await page.setContent(`<main>BG main text</main>
          <div role="dialog" aria-modal="true" style="position:fixed;inset:0;background:white"><p>설정 화면</p></div>
          <div role="${role}" aria-modal="true" style="position:fixed;top:100px;left:100px;background:white"><p>삭제하시겠습니까?</p><button>삭제</button></div>`);
      for (const shadow of [false, true]) {
        if (shadow) await page.evaluate(() => {
          const host = document.createElement('div');
          document.body.append(host);
          host.attachShadow({ mode: 'open' }).innerHTML = '<span>BG shadow text</span>';
        });
        const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
        assert.match(snapshot.visibleText, /설정 화면/);
        assert.match(snapshot.visibleText, /삭제하시겠습니까\?/);
        assert.match(snapshot.visibleText, /삭제/);
        assert.doesNotMatch(snapshot.visibleText, /BG main text|BG shadow text/);
      }
    }));
}

run('ARIA 모달 안의 네이티브 모달은 불활성 바깥 본문을 제외한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<main>BG main text</main><div role="dialog" aria-modal="true" style="position:fixed;inset:0"><p>OUTER BODY</p><dialog id="inner"><p>INNER BODY</p><button>Inner action</button></dialog></div>');
    await page.evaluate(() => document.getElementById('inner').showModal());
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.match(snapshot.visibleText, /INNER BODY/);
    assert.doesNotMatch(snapshot.visibleText, /OUTER BODY|BG main text/);
    assert.deepEqual(snapshot.interactiveElements.map((el) => el.text), ['Inner action']);
  }));

run('aria-modal 패널이 배경을 가리지 않으면 배경 컨트롤을 막지 않는다 (Bootstrap offcanvas)', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<main><button>Add to cart 3</button><a href="#">Feature link</a><div id="host"></div><button style="position:fixed;top:0;right:0">Under panel</button></main>
        <div role="dialog" aria-modal="true" style="position:fixed;top:0;right:0;width:320px;height:100vh;background:#fff"><a href="#">Panel link</a></div>`);
    await page.evaluate(() => {
      document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<button>Shadow cart</button>';
    });
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.deepEqual(snapshot.interactiveElements.map((el) => el.text).sort(), ['Add to cart 3', 'Feature link', 'Panel link', 'Shadow cart']);
    assert.match(snapshot.overflowNote, /1 controls blocked/);
  }),
);

run('aria-modal 서랍은 화면 밖 컨트롤을 차단하지 않고 네이티브 모달과 inert는 차단한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<main style="height:2400px">
        <button id="top">Top action</button>
        <button id="below" style="position:absolute;top:1500px">Below action</button>
        <button style="position:absolute;top:1500px;right:0">Covered below</button>
        <button style="position:absolute;top:calc(100vh - 40px);height:120px;left:10px">Partial action</button>
        <button style="position:absolute;top:calc(100vh - 40px);height:120px;right:0">Covered partial</button>
        <div id="host" style="position:absolute;top:1700px"></div>
        <button id="covered" style="position:fixed;top:0;right:0">Covered action</button>
        <div inert><button style="position:absolute;top:1900px">Inert action</button></div>
      </main>
      <div id="drawer" role="dialog" aria-modal="true" style="position:fixed;top:0;right:0;width:320px;height:100vh;background:white"><button>Drawer action</button></div>
      <dialog id="native"><button>Native action</button></dialog>`);
    await page.evaluate(() => {
      document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<button>Shadow below</button>';
    });
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    assert.deepEqual(snapshot.interactiveElements.map((el) => el.text).sort(), ['Below action', 'Drawer action', 'Partial action', 'Shadow below', 'Top action']);
    const below = snapshot.interactiveElements.find((el) => el.id === 'below');
    assert.equal(below.inViewport, false);
    assert.match(formatObservationLines(snapshot.interactiveElements), /\(below\).*Below action|Below action.*\(below\)/);
    assert.match(snapshot.overflowNote, /4 controls blocked/);
    await page.evaluate(() => {
      const drawer = document.getElementById('drawer');
      drawer.style.width = '100vw';
    });
    const backdrop = await ctl.takeSnapshot(TAB_ID);
    assert.deepEqual(backdrop.interactiveElements.map((el) => el.text), ['Drawer action']);
    assert.match(backdrop.overflowNote, /8 controls blocked/);
    await page.evaluate(() => document.getElementById('native').showModal());
    const modal = await ctl.takeSnapshot(TAB_ID);
    assert.deepEqual(modal.interactiveElements.map((el) => el.text), ['Native action']);
  }),
);

run('find: 열린 모달에 가려진 배경 버튼은 (found)를 약속하지 않고 막혔다고 알린다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<main><button>Background action</button></main>
        <div role="dialog" aria-modal="true" style="position:fixed;inset:0;background:#fff"><button>Modal action</button></div>`);
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const result = await ctl.find(TAB_ID, { query: 'Background action' });
    assert.equal(result.ok, true);
    assert.match(result.detail, /blocked by inert content or an open modal dialog/);
    const after = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.deepEqual(after.interactiveElements.filter((el) => el.found), []);
  }),
);

run('click: 실제 브라우저에서 마우스 이벤트로 버튼이 눌린다', () =>
  withController('/click', async ({ page, ctl }) => {
    const box = await page.locator('#b').boundingBox();
    const result = await ctl.click(TAB_ID, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
    assert.equal(result.ok, true);
    assert.equal(await page.evaluate(() => document.body.dataset.clicked), '1');
  }),
);

run('click_at: 뷰포트 밖 좌표를 거부하고 mousedown을 보내지 않는다', () =>
  withController('/click', async ({ page, ctl }) => {
    const { width, height } = await page.evaluate(() => {
      window.__mouseDowns = 0;
      document.addEventListener('mousedown', () => { window.__mouseDowns++; });
      return { width: innerWidth, height: innerHeight };
    });
    for (const point of [{ x: -1, y: 1 }, { x: 1, y: -1 }, { x: width, y: 1 }, { x: 1, y: height }]) {
      assert.deepEqual(await ctl.clickAt(TAB_ID, point), { ok: false, reason: 'out_of_view' });
    }
    assert.equal(await page.evaluate(() => window.__mouseDowns), 0);

    const box = await page.locator('#b').boundingBox();
    const result = await ctl.clickAt(TAB_ID, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
    assert.equal(result.ok, true);
    assert.equal(await page.evaluate(() => window.__mouseDowns), 1);
  }),
);

run('click: 호버로 열리는 메뉴는 좌표로 한 번 이동한 뒤 항목이 눌린다', () =>
  withController('/hover-menu', async ({ page, ctl }) => {
    const box = await page.locator('#item').boundingBox();
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    const point = { x, y, button: 'left', clickCount: 1 };
    await ctl.sendCommand({ tabId: TAB_ID }, 'Input.dispatchMouseEvent', { ...point, type: 'mousePressed', buttons: 1 });
    await ctl.sendCommand({ tabId: TAB_ID }, 'Input.dispatchMouseEvent', { ...point, type: 'mouseReleased', buttons: 0 });
    assert.equal(await page.evaluate(() => document.body.dataset.picked || ''), '', '이동 없이 누르면 숨은 메뉴 항목이 눌리면 안 된다');
    await ctl.sendCommand({ tabId: TAB_ID }, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
    await page.evaluate(() => { window.__log.length = 0; delete document.body.dataset.picked; });
    const result = await ctl.click(TAB_ID, { x, y });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(await page.evaluate(() => document.body.dataset.picked), 'item');
    const log = await page.evaluate(() => window.__log);
    const enterAt = log.indexOf('enter');
    const downAt = log.indexOf('down:item');
    assert.ok(enterAt >= 0 && downAt > enterAt, JSON.stringify(log));
    assert.equal(log.filter((entry) => entry.startsWith('move:')).length, 1, JSON.stringify(log));
  }),
);

run('hover: 처음 진입할 때 mouseover와 mouseenter가 한 번씩만 발생한다', () =>
  withController('/hover-menu', async ({ page, ctl }) => {
    await page.mouse.move(1, 1);
    const { interactiveElements } = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const trigger = interactiveElements.find((el) => el.text === '더보기');
    assert.ok(trigger?.ref);
    await page.evaluate(() => {
      window.__hoverEvents = [];
      const button = document.getElementById('trigger');
      for (const type of ['mouseover', 'mouseenter']) {
        button.addEventListener(type, (event) => window.__hoverEvents.push([type, event.isTrusted]));
      }
    });
    const result = await ctl.hover(TAB_ID, { ref: trigger.ref });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(await page.evaluate(() => window.__hoverEvents), [['mouseover', true], ['mouseenter', true]]);
    assert.equal(await page.locator('#item').isVisible(), true);
  }),
);

run('hover: 교차 출처 iframe에 마우스를 이동하고 상위 페이지의 오버레이가 덮으면 실패한다', () =>
  withController('/iframe-cross-host', async ({ page, ctl }) => {
    const { interactiveElements } = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const pay = interactiveElements.find((el) => el.text === '결제');
    assert.ok(pay?.frameId, '교차 출처 iframe의 결제 버튼이 관찰에 없음');
    const button = page.frameLocator('#f').locator('#pay');
    await button.evaluate((el) => {
      el.addEventListener('mouseover', (event) => { el.dataset.hovered = String(event.isTrusted); });
    });
    const result = await ctl.hover(TAB_ID, pay);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(await button.getAttribute('data-hovered'), 'true');

    await page.evaluate(() => {
      const overlay = document.createElement('div');
      overlay.style.cssText = 'position:fixed;inset:0;z-index:1000';
      document.body.append(overlay);
    });
    assert.deepEqual(await ctl.hover(TAB_ID, pay), { ok: false, reason: 'covered' });
  }),
);

run('hover: OOPIF refs and nested same-origin refs reach the right frame and respect overlays', () =>
  withExtensionController('/iframe-cross-host', async ({ page, extensionPage }) => {
    const outer = page.frameLocator('#f');
    await page.locator('#f').evaluate((frame) => {
      frame.style.cssText += ';position:absolute;left:300px;top:100px;border:0';
      document.body.insertAdjacentHTML('beforeend',
        '<button id="decoy" style="position:absolute;left:70px;top:40px;width:60px;height:30px">Decoy</button>');
      const decoy = document.querySelector('#decoy');
      decoy.addEventListener('mouseover', () => { decoy.dataset.hovered = 'true'; });
    });
    await outer.locator('body').evaluate((body) => {
      body.innerHTML = '<button id="direct-hover" style="position:absolute;left:255px;top:20px">Direct hover</button>';
      const button = body.querySelector('#direct-hover');
      button.addEventListener('mouseover', (event) => { button.dataset.hovered = String(event.isTrusted); });
    });
    await page.bringToFront();
    await page.mouse.move(1, 1);
    const direct = await extensionPage.evaluate(async () => {
      const { ctl, tabId } = globalThis.__extWorkerTest;
      const { interactiveElements } = await ctl.takeSnapshot(tabId, { vision: false });
      const button = interactiveElements.find((element) => element.id === 'direct-hover');
      if (!button?.sessionId || button.frameId) throw new Error('Expected a session-only OOPIF ref');
      return ctl.hover(tabId, button);
    });
    assert.equal(direct.ok, true, JSON.stringify(direct));
    assert.equal(await outer.locator('#direct-hover').getAttribute('data-hovered'), 'true');

    await outer.locator('body').evaluate((body) => {
      body.insertAdjacentHTML('beforeend',
        '<iframe id="inner" src="/quiet" style="position:absolute;left:70px;top:40px;width:200px;height:100px;border:0"></iframe>');
    });
    const inner = outer.frameLocator('#inner');
    await inner.locator('body').evaluate((body) => {
      body.innerHTML = '<button id="nested-hover" style="position:absolute;left:0;top:0;width:60px;height:30px">Nested</button>';
      const button = body.querySelector('#nested-hover');
      button.addEventListener('mouseover', (event) => { button.dataset.hovered = String(event.isTrusted); });
    });
    const nested = await extensionPage.evaluate(async () => {
      const { ctl, tabId } = globalThis.__extWorkerTest;
      const readDomSnapshot = ctl.readDomSnapshot;
      ctl.readDomSnapshot = function (scope, ...args) {
        if (scope.target.sessionId && !scope.contextId) throw new Error('OOPIF root snapshot unavailable');
        return readDomSnapshot.call(this, scope, ...args);
      };
      const { interactiveElements } = await ctl.takeSnapshot(tabId, { vision: false })
        .finally(() => { delete ctl.readDomSnapshot; });
      const button = interactiveElements.find((element) => element.id === 'nested-hover');
      if (!button?.frameId || !button.sessionId) throw new Error('Expected both IDs on a nested OOPIF ref');
      return { button, result: await ctl.hover(tabId, button) };
    });
    assert.equal(nested.result.ok, true, JSON.stringify(nested.result));
    assert.equal(await inner.locator('#nested-hover').getAttribute('data-hovered'), 'true');
    assert.equal(await page.locator('#decoy').getAttribute('data-hovered'), null);

    const hoverNested = () => extensionPage.evaluate((button) => {
      const { ctl, tabId } = globalThis.__extWorkerTest;
      return ctl.hover(tabId, button);
    }, nested.button);
    const addOverlay = (body) => {
      const overlay = body.ownerDocument.createElement('div');
      overlay.id = 'cover';
      overlay.style.cssText = 'position:fixed;inset:0;z-index:1000';
      body.append(overlay);
    };
    await outer.locator('body').evaluate(addOverlay);
    assert.deepEqual(await hoverNested(), { ok: false, reason: 'covered' });
    await outer.locator('#cover').evaluate((overlay) => overlay.remove());
    await page.locator('body').evaluate(addOverlay);
    assert.deepEqual(await hoverNested(), { ok: false, reason: 'covered' });
  }, { args: ['--site-per-process'] }), { serial: true },
);

run('hover: the pointer enters the requested image map area even when its center belongs to another area', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
      <img width="100" height="100" usemap="#m" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7">
      <map name="m">
        <area id="target" shape="poly" coords="0,0,100,0,100,30,30,30,30,100,0,100" href="/home" alt="Target">
        <area id="other" shape="default" href="/secret" alt="Other">
      </map>
    `);
    await page.mouse.move(1, 1);
    await page.evaluate(() => {
      window.__hoverEvents = [];
      for (const area of document.querySelectorAll('area')) {
        area.addEventListener('mouseover', (event) => window.__hoverEvents.push([area.id, event.isTrusted]));
      }
    });
    const { interactiveElements } = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const ref = interactiveElements.find((el) => el.id === 'target')?.ref;
    assert.ok(ref);
    const result = await ctl.hover(TAB_ID, { ref });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(await page.evaluate(() => window.__hoverEvents), [['target', true]]);
  }),
);

run('find: 링크 텍스트를 찾으면 다음 관찰에 (found)로 올라온다', () =>
  withController('/find', async ({ ctl }) => {
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const result = await ctl.find(TAB_ID, { query: '상품' });
    assert.equal(result.ok, true);
    assert.equal(result.detail, 'found "상품 0" - listed in the next observation, tagged (found)');
    const after = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.deepEqual(after.interactiveElements.filter((el) => el.found).map((el) => el.text), ['상품 0']);

    const closeHit = await ctl.find(TAB_ID, { query: '닫기' });
    assert.equal(closeHit.ok, true);
    assert.equal(closeHit.detail, 'found "닫기" - listed in the next observation, tagged (found)');
    const afterClose = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.deepEqual(afterClose.interactiveElements.filter((el) => el.found).map((el) => el.ariaLabel), ['닫기']);

    const searchHit = await ctl.find(TAB_ID, { query: '검색어' });
    assert.equal(searchHit.ok, true);
    assert.equal(searchHit.detail, 'found "검색어 입력" - listed in the next observation, tagged (found)');
    const afterSearch = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.deepEqual(afterSearch.interactiveElements.filter((el) => el.found).map((el) => el.placeholder), ['검색어 입력']);

    const cartHit = await ctl.find(TAB_ID, { query: '장바구니' });
    assert.equal(cartHit.ok, true);
    assert.equal(cartHit.detail, 'found "장바구니 열기" - listed in the next observation, tagged (found)');
    const afterCart = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.deepEqual(afterCart.interactiveElements.filter((el) => el.found).map((el) => el.ariaLabel), ['장바구니 열기']);

    const pickupHit = await ctl.find(TAB_ID, { query: '수령' });
    assert.equal(pickupHit.ok, true);
    assert.equal(pickupHit.detail, 'found "수령 시간" - listed in the next observation, tagged (found)');
    const afterPickup = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.deepEqual(afterPickup.interactiveElements.filter((el) => el.found).map((el) => el.ariaLabel), ['수령 시간']);

    const passwordHit = await ctl.find(TAB_ID, { query: 'hunter' });
    assert.deepEqual(passwordHit, { ok: false, reason: 'not_found' });
  }),
);

run('비대화형 호스트 아래 open shadow root의 버튼도 스냅샷에 포함된다', () =>
  withController('/shadow', async ({ ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.ok(snapshot.interactiveElements.some((el) => el.text === 'Shadow Action'), 'shadow button is listed');
  }),
);

run('웹 컴포넌트: 슬롯 라벨이 shadow 안 버튼·체크박스의 이름이 되고 find와 click이 그 버튼에 닿는다', () =>
  withController('/web-components', async ({ page, ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    const named = (name) => snapshot.interactiveElements.find((el) => el.ariaLabel === name || el.text === name);
    assert.ok(named('Save changes'), `슬롯 라벨이 버튼 이름이 되지 않음\n${JSON.stringify(snapshot.interactiveElements)}`);
    assert.ok(named('Close dialog'), 'shadow 호스트의 aria-label이 버튼 이름으로 쓰이지 않음');
    const checkbox = snapshot.interactiveElements.find((el) => el.type === 'checkbox');
    assert.equal(checkbox.ariaLabel, 'Remember me', '체크박스 이름이 슬롯 라벨이 아님');
    assert.ok(!snapshot.interactiveElements.some((el) => el.type === 'checkbox' && el.text === 'on'), '체크박스 이름으로 value on이 쓰임');

    const found = await ctl.find(TAB_ID, { query: 'Delete account' });
    assert.equal(found.ok, true, JSON.stringify(found));
    const after = await ctl.takeSnapshot(TAB_ID);
    const tagged = after.interactiveElements.filter((el) => el.found);
    assert.deepEqual(tagged.map((el) => el.text), ['Delete account'], 'find가 슬롯 글에서 shadow 안 버튼의 ref를 올리지 못함');
    const clicked = await ctl.click(TAB_ID, { ref: tagged[0].ref });
    assert.equal(clicked.ok, true, JSON.stringify(clicked));
    assert.equal(await page.evaluate(() => document.body.dataset.deleted), '1', '클릭이 슬롯 버튼에 닿지 않음');
  }),
);

run('open shadow 본문과 슬롯은 관찰과 read에 한 번씩 포함되고 알림과 main이 우선한다', () =>
  withController('/shadow-text', async ({ ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const read = await ctl.readText(TAB_ID, {});
    assert.equal(read.ok, true);
    for (const text of [snapshot.visibleText, read.detail]) {
      for (const phrase of ['호스트 제목', '섀도 상품명 갤럭시', '가격 1,290,000원 배송 무료', '장바구니 담기', '중첩 상품 설명', '기본 배송 안내', '재고 3개 남음']) {
        assert.equal(text.split(phrase).length - 1, 1, `${phrase}: ${text}`);
      }
      for (const phrase of ['할당되지 않은 글', '대체 상품명', '숨겨진 가격']) assert.ok(!text.includes(phrase), text);
      assert.ok(text.indexOf('재고 3개 남음') < text.indexOf('섀도 상품명 갤럭시'), text);
      assert.ok(text.indexOf('섀도 상품명 갤럭시') < text.indexOf('호스트 제목'), text);
    }
  }),
);

run('read(ref)는 shadow DOM 표의 빈 열과 행을 보존한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<div id="report" role="button" aria-label="표 읽기" tabindex="0"></div>');
    await page.locator('#report').evaluate((host) => {
      host.attachShadow({ mode: 'open' }).innerHTML = `<table>
        <tr><td></td><td><div>A</div><div>B</div></td><td style="visibility:hidden">hidden</td><td>C</td><td></td></tr>
        <tr><td></td><td></td><td></td><td></td><td></td></tr>
        <tr><td></td></tr>
        <tr><td style="display:none">omitted</td><td>D</td><td style="opacity:0">transparent</td><td>E</td></tr>
      </table>`;
    });
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    const report = snapshot.interactiveElements.find((element) => element.id === 'report');
    assert.ok(report);
    const result = await ctl.readText(TAB_ID, { ref: report.ref });
    assert.equal(result.ok, true);
    assert.equal(result.download.text, '\tA B\t\tC\t\n\t\t\t\t\n\nD\t\tE');
  }),
);

run('read(ref)는 shadow DOM에서 명시적 행이 없는 table-cell도 구분한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<div id="report" role="button" aria-label="표 읽기" tabindex="0"></div>');
    await page.locator('#report').evaluate((host) => {
      host.attachShadow({ mode: 'open' }).innerHTML = `<style>span { display: table-cell }</style>
        <span></span>
        <span><div>A</div><div>B</div></span>
        <span></span>
        <span style="display:none">omitted</span>
        <span style="visibility:hidden">hidden</span>
        <span>C</span>
        <span></span>
        <div>다음 내용</div>
        <span>D</span><span style="opacity:0">transparent</span><span>E</span>`;
    });
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    const report = snapshot.interactiveElements.find((element) => element.id === 'report');
    assert.ok(report);
    const result = await ctl.readText(TAB_ID, { ref: report.ref });
    assert.equal(result.ok, true);
    assert.equal(result.download.text, '\tA B\t\t\tC\t\n다음 내용\nD\t\tE');
  }),
);

run('read(ref)는 행 없는 table-cell 사이의 숨김 형제와 display:contents 래퍼로 행을 끊지 않는다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<div id="report" role="button" aria-label="표 읽기" tabindex="0"></div>');
    await page.locator('#report').evaluate((host) => {
      host.attachShadow({ mode: 'open' }).innerHTML = `<style>span { display: table-cell }</style>
        <span>A</span><b style="visibility:hidden">x</b><span></span><span>B</span><span style="display:contents"><span>C</span></span>`;
    });
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    const report = snapshot.interactiveElements.find((element) => element.id === 'report');
    assert.ok(report);
    const result = await ctl.readText(TAB_ID, { ref: report.ref });
    assert.equal(result.ok, true);
    assert.equal(result.download.text, 'A\t\tB\tC');
  }),
);

run('read(ref)는 명시적 table-row 안의 display:contents 래퍼 아래 table-cell도 같은 행으로 읽는다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<div id="report" role="button" aria-label="표 읽기" tabindex="0"></div>');
    await page.locator('#report').evaluate((host) => {
      host.attachShadow({ mode: 'open' }).innerHTML = `<style>.row { display: table-row } span { display: table-cell }</style>
        <div class="row"><span>A</span><div style="display:contents"><span>B</span></div></div>`;
    });
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    const report = snapshot.interactiveElements.find((element) => element.id === 'report');
    assert.ok(report);
    const result = await ctl.readText(TAB_ID, { ref: report.ref });
    assert.equal(result.ok, true);
    assert.equal(result.download.text, 'A\tB');
  }),
);

run('표의 행과 빈 셀 위치가 관찰과 read에 보존된다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<main><table>
        <tr><th>상품</th><th>가격</th><th>재고</th><th>배송</th></tr>
        <tr><td>사과</td><td>1,000원</td><td></td><td>무료</td></tr>
        <tr><td></td><td>2,500원</td><td>0</td><td></td></tr>
        <tr style="display:none"><td>숨긴 행</td></tr>
      </table><div role="row" style="display:flex">
        <div role="rowheader">배</div><div role="gridcell"></div>
        <div role="cell"><p>배송</p><p>유료</p></div>
        <div role="cell" style="display:none">숨긴 셀</div>
      </div></main>`);
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const read = await ctl.readText(TAB_ID, {});
    assert.equal(read.ok, true);
    const expected = '상품 | 가격 | 재고 | 배송\n사과 | 1,000원 | | 무료\n| 2,500원 | 0 |\n배 | | 배송 유료';
    assert.equal(snapshot.visibleText, expected);
    assert.ok(read.detail.includes(expected), read.detail);
    assert.ok(!read.detail.includes('숨긴'), read.detail);
  }),
);

run(`waitForSettle: 정적 페이지는 ${SETTLE_BUDGET_MS}ms 안에 안정화된다`, () =>
  withController('/quiet', async ({ ctl }) => {
    const started = Date.now();
    await ctl.waitForSettle(TAB_ID);
    assert.ok(Date.now() - started < SETTLE_BUDGET_MS);
  }), { serial: true },
);

for (const visibility of ['visible', 'hidden']) {
  for (const fixture of ['text', 'shadow', 'late-shadow']) {
    run(`${visibility}: ${fixture} 갱신이 끝난 뒤 다음 관찰을 시작한다`, () =>
      withController('/quiet', async ({ page, ctl }) => {
        await setDocumentVisibility(page, visibility);
        await page.evaluate((kind) => {
          const host = document.body.appendChild(document.createElement('div'));
          const root = kind === 'text'
            ? host
            : host.attachShadow({ mode: 'open' }).appendChild(document.createElement('div'));
          let button;
          let text;
          const mount = () => {
            const target = kind === 'text' ? root : root.attachShadow({ mode: 'open' });
            button = target.appendChild(document.createElement('button'));
            text = button.appendChild(document.createTextNode('settle-fixture-0'));
          };
          if (kind !== 'late-shadow') mount();
          let step = 0;
          const ticker = setInterval(() => {
            if (!button) {
              mount();
              return;
            }
            step += 1;
            if (kind !== 'text') button.replaceChildren(`settle-fixture-${step}`);
            else text.data = `settle-fixture-${step}`;
            if (step === 3) {
              clearInterval(ticker);
              window.__fixtureFinishedAt = performance.now();
            }
          }, 150);
        }, fixture);
        assert.equal(await ctl.waitForSettle(TAB_ID, { quietMs: 300 }), 'quiet');
        const idle = await page.evaluate(() => performance.now() - window.__fixtureFinishedAt);
        assert.ok(idle >= 290, `마지막 갱신 뒤 ${idle}ms 만에 관찰을 시작함`);
        const snapshot = await ctl.takeSnapshot(TAB_ID);
        assert.ok(snapshot.interactiveElements.some((el) => el.text === 'settle-fixture-3'));
      }),
    );
  }
}

run('백그라운드 탭: waitForSettle이 DOM 변화 뒤 조용해지면 반환하고 감시자를 남기지 않는다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await setDocumentVisibility(page, 'hidden');
    const started = Date.now();
    const pending = ctl.waitForSettle(TAB_ID);
    await timersPromises.setTimeout(120);
    await page.evaluate(() => document.body.appendChild(document.createElement('p')));
    await pending;
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 300, `DOM 변화 뒤 조용함 판정 전에 끝남: ${elapsed}ms`);
    assert.ok(elapsed < SETTLE_BUDGET_MS, `백그라운드 탭 settle이 ${elapsed}ms 걸림`);
    assert.equal(await page.evaluate(() => typeof window.__agySettleWatch), 'undefined');
  }), { serial: true },
);

run('백그라운드 탭: 주기적 DOM 변화가 있어도 반복 한도 뒤 안정화된다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await setDocumentVisibility(page, 'hidden');
    await page.evaluate(() => {
      window.__ticker = setInterval(() => document.body.appendChild(document.createElement('i')), 30);
    });
    try {
      const started = Date.now();
      assert.equal(await ctl.waitForSettle(TAB_ID), 'quiet');
      assert.ok(Date.now() - started < SETTLE_BUDGET_MS);
    } finally {
      await page.evaluate(() => clearInterval(window.__ticker));
    }
  }), { serial: true },
);

run('백그라운드 탭 스냅샷은 지연 로딩 안내를 붙이고, 다시 보이면 안내를 뺀다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const visible = await ctl.takeSnapshot(TAB_ID);
    assert.ok(!visible.overflowNote.includes('Lazy-loaded content'), visible.overflowNote);
    await setDocumentVisibility(page, 'hidden');
    const hidden = await ctl.takeSnapshot(TAB_ID);
    assert.ok(hidden.overflowNote.includes('Lazy-loaded content'), hidden.overflowNote);
    await setDocumentVisibility(page, 'visible');
    const shown = await ctl.takeSnapshot(TAB_ID);
    assert.ok(!shown.overflowNote.includes('Lazy-loaded content'), shown.overflowNote);
  }),
);

const DIALOG_CASES = [
  { selector: '#b', type: 'confirm', message: '정말 삭제할까요?', promptText: undefined },
  { selector: '#btn-alert', type: 'alert', message: '경고 안내', promptText: undefined },
  { selector: '#btn-prompt', type: 'prompt', message: '이름을 입력해 주세요', promptText: '홍길동' },
];

run('대화상자(confirm·alert·prompt)가 떠도 click과 스냅샷이 즉시 응답하고 처리가 지속된다', () =>
  withController('/dialog', async ({ page, ctl }) => {
    for (const { selector, type, message, promptText } of DIALOG_CASES) {
      const box = await page.locator(selector).boundingBox();
      const started = Date.now();
      const opened = await ctl.click(TAB_ID, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
      assert.ok(Date.now() - started < COMMAND_TIMEOUT_MS, `${type}: click이 대화상자를 기다리며 멈춤`);
      assert.equal(opened.ok, true, type);
      assert.ok(opened.dialog, type);

      const snap = await ctl.takeSnapshot(TAB_ID, { vision: false });
      assert.ok(snap.blockingDialog, type);
      assert.equal(snap.dialogType, type);
      assert.equal(snap.dialogMessage, message);

      const rejected = await ctl.click(TAB_ID, { x: 10, y: 10 });
      assert.equal(rejected.ok, false, `${type}: 대화상자 중 전송되지 않은 입력이 성공으로 기록됨`);
      assert.equal(rejected.reason, 'dialog_open');
      await assert.rejects(ctl.sendCommand({ tabId: TAB_ID }, 'Input.dispatchMouseEvent', {}), /dialog opened/);

      const ack = await ctl.acknowledgeDialog(TAB_ID, true, promptText);
      assert.equal(ack.ok, true, type);
      const after = await ctl.takeSnapshot(TAB_ID, { vision: false });
      assert.strictEqual(after.blockingDialog, null, type);
    }
  }),
);

run('사이트 격리 iframe의 본문을 관찰하고 관찰한 버튼을 클릭한다 (#1293)', () => {
  const executablePath = resolveChromium125Executable(process.env);
  return withExtensionController('/iframe-cross-host', async ({ page, extensionPage }) => {
    const button = page.frameLocator('iframe').locator('#pay');
    await button.evaluate((el) => el.addEventListener('click', () => { el.textContent = '결제 완료'; }));
    await page.bringToFront();
    await waitUntil(() => extensionPage.evaluate(() => {
      const { ctl } = globalThis.__extWorkerTest;
      return Array.from(ctl.childSessions.values()).some((child) => child.type === 'iframe');
    }), '교차 사이트 iframe의 CDP 세션이 연결되지 않음');

    const result = await extensionPage.evaluate(async () => {
      const { ctl, tabId } = globalThis.__extWorkerTest;
      const snapshot = await ctl.takeSnapshot(tabId, { vision: false });
      const pay = snapshot.interactiveElements.find((el) => el.text === '결제');
      const clicked = pay?.sessionId ? await ctl.click(tabId, { ref: pay.ref, frameId: pay.frameId, sessionId: pay.sessionId }) : null;
      return { text: snapshot.visibleText, sessionId: pay?.sessionId, clicked };
    });
    assert.ok(result.text.includes('카드 정보를 입력해 주세요'), result.text);
    assert.ok(result.sessionId, '교차 사이트 iframe의 버튼에 자식 세션이 없음');
    assert.equal(result.clicked?.ok, true, JSON.stringify(result.clicked));
    assert.equal(await button.textContent(), '결제 완료');
  }, {
    args: ['--site-per-process', '--silent-debugger-extension-api'],
    executablePath,
    expectedChromiumMajor: executablePath ? minimumChromiumMajor() : undefined,
  });
}, { serial: true, chromium125Scenario: true });

run('교차 사이트 iframe의 alert를 dialog 액션으로 닫으면 부모 페이지 클릭을 이어갈 수 있다', () =>
  withExtensionController('/quiet', async ({ page, extensionPage }) => {
    page.on('dialog', () => {});
    const crossUrl = new URL('/dialog', base);
    crossUrl.hostname = 'localhost';
    await page.setContent(`<button id="after" onclick="this.textContent='클릭 완료'">계속</button>
      <iframe src="${crossUrl.href}" title="교차 사이트 대화상자"></iframe>`);
    await page.bringToFront();

    const alertBox = await page.frameLocator('iframe').locator('#btn-alert').boundingBox();
    const afterBox = await page.locator('#after').boundingBox();
    assert.ok(alertBox && afterBox);
    const center = ({ x, y, width, height }) => ({ x: x + width / 2, y: y + height / 2 });
    await waitUntil(() => extensionPage.evaluate(() => {
      const { ctl } = globalThis.__extWorkerTest;
      return Array.from(ctl.childSessions.values()).some((child) => child.type === 'iframe');
    }), '교차 사이트 iframe의 CDP 세션이 연결되지 않음');

    const opened = await extensionPage.evaluate(async () => {
      const { ctl, tabId } = globalThis.__extWorkerTest;
      const snap = await ctl.takeSnapshot(tabId, { vision: false });
      const btn = snap.interactiveElements.find((el) => el.text === '경고');
      return btn ? ctl.click(tabId, { ref: btn.ref, frameId: btn.frameId, sessionId: btn.sessionId }) : { ok: false, error: 'missing btn' };
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    await waitUntil(() => extensionPage.evaluate(() => globalThis.__extWorkerTest.ctl.hasBlockingDialog()),
      '교차 사이트 iframe의 alert가 열리지 않음');

    const { dialog, blocked, ack, clicked } = await extensionPage.evaluate(async (point) => {
      const { AgentLoop } = await import('./agent/loop/agent-loop.js');
      const { ctl, tabId } = globalThis.__extWorkerTest;
      const loop = new AgentLoop({ cdpController: ctl });
      loop.targetTabId = tabId;
      const dialog = (await ctl.takeSnapshot(tabId, { vision: false })).blockingDialog;
      const blocked = await ctl.click(tabId, point);
      const ack = await loop.executeAction({ action: 'dialog', accept: true }, null);
      const clicked = await ctl.click(tabId, point);
      return { dialog, blocked, ack, clicked };
    }, center(afterBox));
    assert.deepStrictEqual(dialog, { type: 'alert', message: '경고 안내' });
    assert.equal(blocked.reason, 'dialog_open');
    assert.deepStrictEqual(ack, { ok: true, detail: 'accepted' });
    assert.equal(clicked.ok, true, JSON.stringify(clicked));
    assert.equal(await page.locator('#after').textContent(), '클릭 완료');
  }, { args: ['--site-per-process', '--disable-features=SuppressDifferentOriginSubframeJSDialogs'] }), { serial: true },
);

run('ref 기반 click·type이 blur 대화상자를 만나도 명령 시간 초과까지 멈추지 않는다', () =>
  withController('/dialog-blur', async ({ page, ctl }) => {
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refs = await readRefs(page);
    assert.ok(refs.a && refs.b, 'ref 없음');

    await page.focus('#a');
    const clickStarted = Date.now();
    const clicked = await ctl.click(TAB_ID, { ref: refs.b });
    assert.ok(Date.now() - clickStarted < COMMAND_TIMEOUT_MS, 'ref click이 대화상자를 기다리며 멈춤');
    assert.equal(clicked.ok, true);
    assert.ok(clicked.dialog);
    assert.equal((await ctl.takeSnapshot(TAB_ID, { vision: false })).dialogType, 'alert');
    await ctl.acknowledgeDialog(TAB_ID, true);

    await page.focus('#a');
    const typeStarted = Date.now();
    const typed = await ctl.type(TAB_ID, { ref: refs.b, text: 'x' });
    assert.ok(Date.now() - typeStarted < COMMAND_TIMEOUT_MS, 'ref type이 대화상자를 기다리며 멈춤');
    assert.equal(typed.ok, true);
    assert.ok(typed.dialog);

    const uploadStarted = Date.now();
    const blocked = await ctl.upload(TAB_ID, { ref: refs.b, path: '/tmp/none' });
    assert.ok(Date.now() - uploadStarted < COMMAND_TIMEOUT_MS, 'upload가 대화상자를 기다리며 멈춤');
    assert.equal(blocked.reason, 'dialog_open');

    const waitStarted = Date.now();
    const waitBlocked = await ctl.waitFor(TAB_ID, { text: 'second', timeoutMs: 1000 });
    assert.ok(Date.now() - waitStarted < COMMAND_TIMEOUT_MS, 'wait가 대화상자를 기다리며 멈춤');
    assert.equal(waitBlocked.ok, false);
    assert.equal(waitBlocked.reason, 'dialog_open');
  }),
);

run('window.open 팝업의 alert가 열려도 부모 evaluate가 시간 초과 없이 대화상자 오류로 끝나고 dialog 액션으로 닫힌다', () =>
  withController('/popup-dialog-opener', async ({ page, ctl }) => {
    await page.evaluate(() => { window.open('/popup', 'pay', 'width=420,height=320'); });
    await waitUntil(() => Boolean(ctl.pendingDialog), '팝업 대화상자가 열리지 않음');
    assert.equal(ctl.pendingDialog.message, 'POPUP_DIALOG');

    const started = Date.now();
    await assert.rejects(ctl.evaluate({ tabId: TAB_ID }, '1+1'), /dialog opened/);
    assert.ok(Date.now() - started < 300, '부모 evaluate가 팝업 대화상자 때문에 지연됨');

    const blocked = await ctl.runPageScript(TAB_ID, { code: '1+1' });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, 'dialog_open');

    const ack = await ctl.acknowledgeDialog(TAB_ID, false);
    assert.equal(ack.ok, true);
    assert.strictEqual(ctl.pendingDialog, null);

    const after = await ctl.evaluate({ tabId: TAB_ID }, '1+1');
    assert.equal(after, 2);
  }), { serial: true },
);

run('중복 컨트롤에만 행·질문 문맥을 붙이고 입력값과 민감 판정을 분리한다', () =>
  withController('/duplicate-controls', async ({ ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    const rows = formatObservationLines(snapshot.interactiveElements);
    for (const id of [1000, 1001]) {
      assert.ok(rows.includes(`button "Edit" in "Order #${id} Item Delete"`), rows);
      assert.ok(rows.includes(`button "Delete" in "Order #${id} Item Edit"`), rows);
    }
    for (const question of ['Do you smoke?', 'Do you drink?']) {
      assert.ok(rows.includes(`radio "Yes" group "${question}"`), rows);
      assert.ok(rows.includes(`radio "No" group "${question}"`), rows);
    }
    assert.match(rows, /button "Yes" group "Delivery method\?"/);
    assert.match(rows, /button "Yes" group "Payment method\?"/);
    assert.match(rows, /button "Unique action"(?:\n|$)/);
    for (const item of snapshot.interactiveElements) {
      assert.ok(!item.context?.text.includes('secret-context-value'));
      assert.ok(!item.context || item.context.text.length <= 30);
    }
    const quantities = snapshot.interactiveElements.filter((item) => item.ariaLabel === 'Quantity');
    assert.equal(quantities.length, 2);
    assert.ok(quantities.every((item) => !item.flags.isPayment && item.value));
    assert.match(rows, /textbox "Quantity" in "Card purchase Buy" value="2"/);
    for (const id of [1001, 1002]) {
      assert.ok(rows.includes(`button "Confirm" in "Action Confirmation #${id}"`), rows);
      assert.ok(rows.includes(`button "Open" in "Location #${id}"`), rows);
    }
    for (const id of [101, 102]) {
      assert.ok(rows.includes(`button "No" in "Notice #${id} x 1"`), rows);
      assert.ok(rows.includes(`button "x" in "Notice #${id} No 1"`), rows);
      assert.ok(rows.includes(`button "1" in "Notice #${id} No x"`), rows);
    }
  }),
);

run('큰 article의 문맥 탐색은 중복 링크 수와 무관하게 한 번만 제한된 노드를 읽는다', () =>
  withController('/large-article', async ({ ctl }) => {
    const scope = await ctl.scopeFor(ctl.session.target);
    await ctl.evaluate(scope.target, `(() => {
        window.__articleWalks = { created: 0, visited: 0 };
        const createTreeWalker = Document.prototype.createTreeWalker;
        Document.prototype.createTreeWalker = function (...args) {
          const walker = createTreeWalker.apply(this, args);
          if (args[0] === document.querySelector('article')) {
            window.__articleWalks.created += 1;
            const nextNode = walker.nextNode.bind(walker);
            walker.nextNode = () => {
              window.__articleWalks.visited += 1;
              return nextNode();
            };
          }
          return walker;
        };
      })()`, { contextId: scope.contextId });
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const walks = await ctl.evaluate(scope.target, 'window.__articleWalks', { contextId: scope.contextId });
    assert.equal(walks.created, 1);
    assert.equal(walks.visited, CONTEXT_ROW_TEXT_LIMIT + 1);
    assert.equal(snapshot.interactiveElements.filter((item) => item.text === 'Read more').length, 31);
    assert.ok(snapshot.interactiveElements.every((item) => !item.context || item.context.text.length <= 30));
  }),
);

run('type·form_input은 잠긴 입력과 beforeinput 거부를 우회하지 않는다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<input id="ro" readonly value="original"><textarea id="roarea" readonly>original</textarea>
<input id="disabled" disabled value="original"><textarea id="disarea" disabled>original</textarea>
<fieldset disabled><input id="fieldset" value="original"><legend><input id="legend" value="original"></legend></fieldset>
<input id="mask" value="123"><textarea id="maskarea">123</textarea>
<input id="shortmask" maxlength="2" value="12"><input id="date" type="date" value="2026-01-01">
<input id="restored" type="date" value="2026-01-01">
<script>
for (const id of ['mask', 'maskarea', 'shortmask', 'date']) {
  document.getElementById(id).addEventListener('beforeinput', (e) => e.preventDefault());
}
document.getElementById('restored').addEventListener('input', (e) => {
  requestAnimationFrame(() => { e.target.value = '2026-01-01'; });
});
</script>`);
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refs = await readRefs(page);
    for (const method of ['type', 'formInput']) {
      for (const id of ['ro', 'roarea', 'disabled', 'disarea', 'fieldset']) {
        for (const text of ['changed', '']) {
          const result = await ctl[method](TAB_ID, { ref: refs[id], text });
          assert.deepEqual(result, { ok: false, reason: 'not_editable' }, `${method}: ${id}`);
          assert.equal(await page.inputValue('#' + id), 'original');
        }
      }
      for (const [id, text, original] of [
        ['mask', 'abc', '123'], ['maskarea', 'abc', '123'], ['shortmask', 'abc', '12'],
        ['date', '2026-11-06', '2026-01-01'], ['restored', '2026-11-06', '2026-01-01'],
      ]) {
        const result = await ctl[method](TAB_ID, { ref: refs[id], text });
        assert.equal(result.ok, false, `${method}: ${id}: ${JSON.stringify(result)}`);
        assert.equal(await page.inputValue('#' + id), original);
      }
      const result = await ctl[method](TAB_ID, { ref: refs.legend, text: 'allowed' });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(await page.inputValue('#legend'), 'allowed');
    }
  }),
);

run('type·form_input은 브라우저가 정규화한 값을 저장값과 비교한다', () =>
  withController('/normalized', async ({ page, ctl }) => {
    await page.setContent(`<input id="text" type="text">
<input id="url" type="url">
<input id="color" type="color" value="#000000">
<input id="dt" type="datetime-local" value="2026-01-01T00:00">
<input id="range" type="range" min="0" max="40" value="0">
<input id="email" type="email">
<input id="emails" type="email" multiple>
<textarea id="area"></textarea>
<input id="date" type="date" value="2026-01-01">`);
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refs = await readRefs(page);
    for (const method of ['type', 'formInput']) {
      for (const [id, text, expected] of [
        ['text', 'a\nb', 'a b'],
        ['url', ' https://x.com/a ', ' https://x.com/a '],
        ['color', '#FF0000', '#ff0000'],
        ['dt', '2026-11-06T09:30:00', '2026-11-06T09:30'],
        ['range', '50', '40'],
        ['email', ' A@B.com ', 'A@B.com'],
        ['emails', 'a@x.com, b@x.com', 'a@x.com,b@x.com'],
        ['area', 'a\r\nb', 'a\nb'],
      ]) {
        const result = await ctl[method](TAB_ID, { ref: refs[id], text });
        assert.equal(result.ok, true, `${method}: ${id}: ${JSON.stringify(result)}`);
        assert.equal(await page.inputValue('#' + id), expected, `${method}: ${id}`);
      }
      const invalid = await ctl[method](TAB_ID, { ref: refs.date, text: 'not-a-date' });
      assert.equal(invalid.ok, false, `${method}: ${JSON.stringify(invalid)}`);
      assert.equal(await page.inputValue('#date'), '2026-01-01', `${method}: invalid date value`);
    }
  }),
);

run('섀도 DOM에서 날짜와 옵션을 바꾸면 호스트는 input만 한 번 받는다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<div id="host"></div><script>
const host = document.getElementById('host');
const root = host.attachShadow({ mode: 'open' });
root.innerHTML = '<input id="date" type="date" value="2026-01-01"><select id="choice"><option>A</option><option>B</option></select>';
window.inputEvents = [];
for (const [node, scope] of [[root, 'root'], [host, 'host']]) {
  for (const type of ['input', 'change']) {
    node.addEventListener(type, (e) => window.inputEvents.push([scope, e.type, e.target.id]));
  }
}
</script>`);
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const ref = (id) => snapshot.interactiveElements.find((entry) => entry.id === id)?.ref;
    assert.equal((await ctl.type(TAB_ID, { ref: ref('date'), text: '2026-11-06' })).ok, true);
    assert.equal((await ctl.formInput(TAB_ID, { ref: ref('choice'), option: 'B' })).ok, true);
    assert.deepEqual(await page.evaluate(() => window.inputEvents), [
      ['root', 'input', 'date'], ['host', 'input', 'host'], ['root', 'change', 'date'],
      ['root', 'input', 'choice'], ['host', 'input', 'host'], ['root', 'change', 'choice'],
    ]);
  }),
);

run('type 비우기는 취소된 beforeinput과 차단된 Backspace를 성공으로 보고하지 않는다', () =>
  withController('/clear-blocked', async ({ page, ctl }) => {
    await page.setContent(`<div id="editor" contenteditable="true">keep</div>
<input id="blocked" value="keep">
<script>
document.getElementById('editor').addEventListener('beforeinput', (e) => e.preventDefault());
document.getElementById('blocked').addEventListener('keydown', (e) => { if (e.key === 'Backspace') e.preventDefault(); });
</script>`);
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refs = await readRefs(page);
    assert.deepEqual(await ctl.type(TAB_ID, { ref: refs.editor, text: '' }), { ok: false, reason: 'not_editable' });
    assert.equal(await page.textContent('#editor'), 'keep');
    assert.deepEqual(await ctl.type(TAB_ID, { ref: refs.blocked, text: '' }), { ok: false, reason: 'not_cleared' });
    assert.equal(await page.inputValue('#blocked'), 'keep');
  }),
);

run('type·form_input은 보이지 않는 ref를 포커스하지 못하면 포커스된 다른 입력에 글자를 쓰지 않는다', () =>
  withController('/hidden-ref', async ({ page, ctl }) => {
    await page.setContent(`<input id="target" value="orig"><input id="other" value="keep">`);
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refs = await readRefs(page);
    for (const method of ['type', 'formInput']) {
      await page.focus('#other');
      await page.$eval('#target', (el) => { el.style.display = 'none'; });
      assert.deepEqual(await ctl[method](TAB_ID, { ref: refs.target, text: 'NEW' }), { ok: false, reason: 'not_focusable' }, method);
      assert.equal(await page.inputValue('#other'), 'keep');
      await page.$eval('#target', (el) => { el.style.display = ''; });
      assert.equal(await page.inputValue('#target'), 'orig');
    }
  }),
);

run('type·form_input은 편집기 기존 글자와 겹치는 입력을 적용된 것으로 보고하지 않는다', () =>
  withController('/contains-check', async ({ page, ctl }) => {
    await page.setContent(`<div id="editor" contenteditable="true">원본 글</div>
<script>
document.getElementById('editor').addEventListener('beforeinput', (e) => e.preventDefault());
</script>`);
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refs = await readRefs(page);
    for (const method of ['type', 'formInput']) {
      assert.deepEqual(await ctl[method](TAB_ID, { ref: refs.editor, text: '원본' }), { ok: false, reason: 'value_rejected', value: '원본 글' }, method);
      assert.equal(await page.textContent('#editor'), '원본 글');
    }
  }),
);

run('편집기가 공백을 취소하거나 지우면 입력이 거부됐다고 알린다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<div id="editor" contenteditable="true" style="min-height: 1em"></div><script>
const editor = document.getElementById('editor');
editor.addEventListener('beforeinput', (e) => {
  e.preventDefault();
  editor.textContent = e.data.replaceAll(' ', '');
});
</script>`);
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const { editor } = await readRefs(page);
    for (const method of ['type', 'formInput']) {
      assert.deepEqual(await ctl[method](TAB_ID, { ref: editor, text: ' ' }), { ok: false, reason: 'value_rejected', value: '' });
      assert.deepEqual(await ctl[method](TAB_ID, { ref: editor, text: '두 단어' }), { ok: false, reason: 'value_rejected', value: '두단어' });
    }
  }),
);

run('secret 치환은 비밀번호의 개행을 브라우저 setter 규칙에 따라 제거한다', () =>
  withController('/secret-newline', async ({ page, ctl }) => {
    await page.setContent(`<input id="password" type="password" data-agy-ref="1">`);
    ctl.secretVault = createSecretVault([{ name: 'password', value: 'pass\n', domains: [] }]);
    const result = await ctl.type(TAB_ID, { ref: '1', text: '{{secret:password}}' });
    assert.equal(result.ok, true);
    assert.equal(await page.inputValue('#password'), 'pass');
  }),
);

for (const fallback of [false, true]) {
  run(`maxlength로 잘린 비밀 값이 본문에 나타나도 관찰에서 가린다 (${fallback ? '폴백' : '격리 월드'})`, () =>
    withController('/secret-newline', async ({ page, ctl }) => {
      await page.setContent(`<input id="code" maxlength="5">
<table><thead><tr><th>Review</th></tr></thead><tbody><tr><td id="review"></td></tr></tbody></table>
<button id="note"></button>
<script>
document.getElementById('code').addEventListener('input', ({ target }) => {
  document.getElementById('review').textContent = target.value;
  document.getElementById('note').textContent = 'typed ' + target.value;
});
</script>`);
      ctl.secretVault = createSecretVault([{ name: 'k', value: 'sec-value-1', domains: [] }]);
      await ctl.takeSnapshot(TAB_ID);
      const refs = await readRefs(page);
      assert.equal((await ctl.type(TAB_ID, { ref: refs.code, text: '{{secret:k}}' })).ok, true);
      assert.equal(await page.textContent('#review'), 'sec-v');
      if (fallback) {
        const send = ctl.sendCommand.bind(ctl);
        ctl.sendCommand = async (target, method, ...args) => {
          if (method === 'Page.createIsolatedWorld') throw new Error('isolated world unavailable');
          return send(target, method, ...args);
        };
      }

      const snapshot = await ctl.takeSnapshot(TAB_ID);
      assert.doesNotMatch(JSON.stringify(snapshot), /sec-v/);
      assert.match(snapshot.visibleText, /\(filled, 5 chars\)/);
      const note = (await readRefs(page)).note;
      assert.ok(note);
      for (const ref of [undefined, note]) {
        const read = await ctl.readText(TAB_ID, { ref });
        assert.doesNotMatch(read.detail, /sec-v/);
        assert.match(read.download.text, ref ? /typed \(filled, 5 chars\)/ : /\(filled, 5 chars\)/);
      }
      const table = await ctl.extractTable(TAB_ID, { format: 'json' });
      assert.doesNotMatch(table.detail, /sec-v/);
      assert.deepEqual(JSON.parse(table.download.body), { headers: ['Review'], rows: [['(filled, 5 chars)']] });
    }),
  );
}

run('beforeinput을 취소하고 자체 모델에 붙이는 편집기에서도 비밀 참조 입력은 일반 입력과 같은 성공과 저장값을 반환한다 (#986)', () =>
  withController('/secret-model-editor', async ({ page, ctl }) => {
    await page.setContent(`<div id="plain-ce" contenteditable="true" aria-label="일반 편집기"></div>
<div id="secret-ce" contenteditable="true" aria-label="비밀 편집기"></div>
<script>
for (const id of ['plain-ce', 'secret-ce']) {
  const el = document.getElementById(id);
  let model = '';
  el.addEventListener('beforeinput', (e) => {
    e.preventDefault();
    if (e.inputType === 'insertText') {
      model += e.data ?? '';
      el.textContent = model;
    }
  });
}
</script>`);
    ctl.secretVault = createSecretVault([{ name: 'k', value: 'sec-value-1', domains: [] }]);
    await ctl.takeSnapshot(TAB_ID);
    const refs = await readRefs(page);
    const plainResult = await ctl.type(TAB_ID, { ref: refs['plain-ce'], text: 'sec-value-1' });
    const secretResult = await ctl.type(TAB_ID, { ref: refs['secret-ce'], text: '{{secret:k}}' });
    assert.deepEqual(secretResult, { ok: true });
    assert.deepEqual(secretResult, plainResult);
    assert.equal(await page.textContent('#secret-ce'), 'sec-value-1');
    assert.equal(await page.textContent('#secret-ce'), await page.textContent('#plain-ce'));
    const stored = ctl.storedSecretValuesForTab(TAB_ID, base);
    assert.equal(stored.find((entry) => entry.id === 'secret-ce')?.value, stored.find((entry) => entry.id === 'plain-ce')?.value);
    assert.equal(stored.find((entry) => entry.id === 'secret-ce')?.value, await page.textContent('#plain-ce'));
  }),
);

run('input 이벤트에서 입력칸이 새 요소로 교체돼도 비밀 값을 기억하고 이후 관찰에서 평문을 가린다 (#986)', () =>
  withController('/secret-replace-on-input', async ({ page, ctl }) => {
    await page.setContent(`<input id="pw" aria-label="비밀번호">
<input id="pw-blur" name="pw-blur" aria-label="포커스 없는 비밀번호">
<script>
document.getElementById('pw').addEventListener('input', (e) => {
  const next = document.createElement('input');
  next.id = 'pw-replaced';
  next.setAttribute('aria-label', '비밀번호');
  next.value = e.target.value;
  e.target.replaceWith(next);
  next.focus();
});
document.getElementById('pw-blur').addEventListener('input', (e) => {
  const next = document.createElement('input');
  next.id = 'pw-blur';
  next.name = 'pw-blur';
  next.setAttribute('aria-label', '포커스 없는 비밀번호');
  next.className = 'replaced-unfocused';
  next.value = e.target.value;
  e.target.replaceWith(next);
});
</script>`);
    ctl.secretVault = createSecretVault([{ name: 'k', value: 'sec-value-1', domains: [] }]);
    await ctl.takeSnapshot(TAB_ID);
    const refs = await readRefs(page);

    const focusedResult = await ctl.type(TAB_ID, { ref: refs.pw, text: '{{secret:k}}' });
    assert.deepEqual(focusedResult, { ok: true });
    assert.equal(await page.inputValue('#pw-replaced'), 'sec-value-1');
    assert.equal(await page.getAttribute('#pw-replaced', 'data-agy-ref'), String(refs.pw));

    const unfocusedResult = await ctl.type(TAB_ID, { ref: refs['pw-blur'], text: '{{secret:k}}' });
    assert.deepEqual(unfocusedResult, { ok: true });
    assert.equal(await page.inputValue('.replaced-unfocused'), 'sec-value-1');
    assert.equal(await page.getAttribute('.replaced-unfocused', 'data-agy-ref'), String(refs['pw-blur']));
    assert.deepEqual(
      ctl.storedSecretValuesForTab(TAB_ID, base).map((entry) => entry.value),
      ['sec-value-1', 'sec-value-1'],
    );

    const snapshot = await ctl.takeSnapshot(TAB_ID);
    const rows = formatObservationLines(snapshot.interactiveElements);
    assert.doesNotMatch(`${rows}\n${snapshot.visibleText}`, /sec-value-1/);
    assert.match(rows, /textbox "비밀번호" value="\(filled, 11 chars\)"/);
    assert.match(rows, /textbox "포커스 없는 비밀번호" value="\(filled, 11 chars\)"/);

    const retryResult = await ctl.type(TAB_ID, { ref: refs['pw-blur'], text: 'updated-plain' });
    assert.deepEqual(retryResult, { ok: true, detail: 'replaced 11 chars' });
    assert.equal(await page.inputValue('.replaced-unfocused'), 'updated-plain');
  }),
);

run('포커스 이동 없이 id·name이 바뀐 요소로 교체돼도 비밀 입력이 성공하고 ref와 가림을 유지한다 (#1102)', () =>
  withController('/secret-replace-renamed-input', async ({ page, ctl }) => {
    await page.setContent(`<input id="pw" name="pw" aria-label="비밀번호">
<script>
document.getElementById('pw').addEventListener('input', (e) => {
  const next = document.createElement('input');
  next.id = 'pw2';
  next.name = 'pw2';
  next.setAttribute('aria-label', '비밀번호');
  next.value = e.target.value;
  e.target.replaceWith(next);
});
</script>`);
    ctl.secretVault = createSecretVault([{ name: 'k', value: 'sec-value-1', domains: [] }]);
    await ctl.takeSnapshot(TAB_ID);
    const refs = await readRefs(page);

    const result = await ctl.type(TAB_ID, { ref: refs.pw, text: '{{secret:k}}' });
    assert.deepEqual(result, { ok: true });
    assert.equal(await page.inputValue('#pw2'), 'sec-value-1');
    assert.equal(await page.getAttribute('#pw2', 'data-agy-ref'), String(refs.pw));
    assert.ok(await page.getAttribute('#pw2', 'data-agy-secret-input'));

    const snapshot = await ctl.takeSnapshot(TAB_ID);
    const rows = formatObservationLines(snapshot.interactiveElements);
    assert.doesNotMatch(`${rows}\n${snapshot.visibleText}`, /sec-value-1/);
    assert.match(rows, /textbox "비밀번호" value="\(filled, 11 chars\)"/);
  }),
);

run('식별자가 없는 입력칸을 다시 렌더링해도 3자 비밀 값과 다른 입력칸에 포함된 원문을 가린다 (#1094)', () =>
  withController('/secret-identityless-short-rerender', async ({ page, ctl }) => {
    await page.setContent(`<div id="secret-host"><input class="target"></div>
<input class="unrelated" value="x-tok-y">
<button id="rerender">Rerender</button>
<script>
document.getElementById('rerender').addEventListener('click', () => {
  const host = document.getElementById('secret-host');
  const next = document.createElement('input');
  next.className = 'target-rerendered';
  next.value = 'tok';
  host.replaceChildren(next);
});
</script>`);
    ctl.secretVault = createSecretVault([{ name: 'k', value: 'tok', domains: [] }]);
    await ctl.takeSnapshot(TAB_ID);
    const targetRef = await page.getAttribute('input.target', 'data-agy-ref');
    const rerenderRef = await page.getAttribute('#rerender', 'data-agy-ref');

    const typed = await ctl.type(TAB_ID, { ref: targetRef, text: '{{secret:k}}' });
    assert.deepEqual(typed, { ok: true });
    assert.equal(await page.inputValue('input.target'), 'tok');

    await ctl.click(TAB_ID, { ref: rerenderRef });
    assert.equal(await page.inputValue('input.target-rerendered'), 'tok');
    assert.equal(await page.getAttribute('input.target-rerendered', 'data-agy-ref'), null);
    assert.equal(await page.getAttribute('input.target-rerendered', 'data-agy-secret-input'), null);

    const snapshot = await ctl.takeSnapshot(TAB_ID);
    const rows = formatObservationLines(snapshot.interactiveElements);
    assert.match(rows, /value="\(filled, 3 chars\)"/);
    assert.match(rows, /textbox "x-\(filled, 3 chars\)-y"/);
    assert.doesNotMatch(`${rows}\n${snapshot.visibleText}`, /tok/);

    const rerenderedRef = await page.getAttribute('input.target-rerendered', 'data-agy-ref');
    const unrelatedRef = await page.getAttribute('input.unrelated', 'data-agy-ref');
    assert.match((await ctl.readText(TAB_ID, { ref: rerenderedRef })).detail, /\n\(filled, 3 chars\)$/);
    assert.match((await ctl.readText(TAB_ID, { ref: unrelatedRef })).detail, /\nx-\(filled, 3 chars\)-y$/);
  }),
);

run('포커스 이동 없이 id·name이 바뀐 요소로 교체돼도 일반 텍스트 입력이 성공하고 ref를 유지한다 (#1102)', () =>
  withController('/plain-replace-renamed-input', async ({ page, ctl }) => {
    await page.setContent(`<input id="pw" name="pw" aria-label="사용자 이름">
<script>
document.getElementById('pw').addEventListener('input', (e) => {
  const next = document.createElement('input');
  next.id = 'pw2';
  next.name = 'pw2';
  next.setAttribute('aria-label', '사용자 이름');
  next.value = e.target.value;
  e.target.replaceWith(next);
});
</script>`);
    await ctl.takeSnapshot(TAB_ID);
    const refs = await readRefs(page);

    const result = await ctl.type(TAB_ID, { ref: refs.pw, text: 'plain-value-1' });
    assert.deepEqual(result, { ok: true });
    assert.equal(await page.inputValue('#pw2'), 'plain-value-1');
    assert.equal(await page.getAttribute('#pw2', 'data-agy-ref'), String(refs.pw));
  }),
);

run('빈 입력칸으로 교체될 때 같은 값을 가진 기존 무관한 필드에 ref나 비밀 마커를 붙이지 않는다 (#1102)', async () => {
  for (const useSecret of [false, true]) {
    await withController(`/replace-empty-unrelated-${useSecret ? 'secret' : 'plain'}`, async ({ page, ctl }) => {
      await page.setContent(`<input id="a" aria-label="도시">
<script>
document.getElementById('a').addEventListener('input', (e) => {
  const next = document.createElement('input');
  next.id = 'a2';
  next.setAttribute('aria-label', '도시');
  e.target.replaceWith(next);
});
</script>`);
      if (useSecret) {
        ctl.secretVault = createSecretVault([{ name: 'city', value: 'Seoul', domains: [] }]);
      }
      await ctl.takeSnapshot(TAB_ID);
      const refs = await readRefs(page);
      await page.evaluate(() => {
        const unrelated = document.createElement('input');
        unrelated.id = 'city2';
        unrelated.setAttribute('aria-label', '배송지 도시');
        unrelated.value = 'Seoul';
        document.body.appendChild(unrelated);
      });

      const result = await ctl.type(TAB_ID, { ref: refs.a, text: useSecret ? '{{secret:city}}' : 'Seoul' });
      assert.deepEqual(result, { ok: false, reason: 'not_applied' });
      assert.equal(await page.inputValue('#a2'), '');
      assert.equal(await page.getAttribute('#a2', 'data-agy-ref'), null);
      assert.equal(await page.getAttribute('#city2', 'data-agy-ref'), null);
      assert.equal(await page.getAttribute('#city2', 'data-agy-secret-input'), null);
    });
  }
});

run('id·name만 있는 필드가 빈 입력칸으로 교체될 때 입력 중 새로 생긴 같은 값의 다른 입력칸에 ref나 비밀 마커를 붙이지 않는다 (#1102)', async () => {
  for (const useSecret of [false, true]) {
    await withController(`/replace-empty-new-sibling-${useSecret ? 'secret' : 'plain'}`, async ({ page, ctl }) => {
      const value = useSecret ? 'sec-1105' : 'plain-1105';
      await page.setContent(`<input id="pw" name="pw">
<script>
document.getElementById('pw').addEventListener('input', (e) => {
  const next = document.createElement('input');
  next.id = 'pw2';
  next.name = 'pw2';
  e.target.replaceWith(next);
  const other = document.createElement('input');
  other.id = 'other';
  other.value = ${JSON.stringify(value)};
  document.body.appendChild(other);
});
</script>`);
      if (useSecret) {
        ctl.secretVault = createSecretVault([{ name: 'k', value, domains: [] }]);
      }
      await ctl.takeSnapshot(TAB_ID);
      const refs = await readRefs(page);

      const result = await ctl.type(TAB_ID, { ref: refs.pw, text: useSecret ? '{{secret:k}}' : value });
      assert.deepEqual(result, { ok: false, reason: 'not_applied' });
      assert.equal(await page.inputValue('#pw2'), '');
      assert.equal(await page.getAttribute('#pw2', 'data-agy-ref'), null);
      assert.equal(await page.getAttribute('#other', 'data-agy-ref'), null);
      assert.equal(await page.getAttribute('#other', 'data-agy-secret-input'), null);
    });
  }
});

run('속성 없는 입력칸이 input 이벤트에서 교체돼도 성공을 반환하고 ref와 마스킹을 유지한다 (#986)', () =>
  withController('/secret-replace-plain-input', async ({ page, ctl }) => {
    await page.setContent(`<input class="plain-focused">
<input class="plain-x">
<script>
document.querySelector('.plain-focused').addEventListener('input', (e) => {
  const next = document.createElement('input');
  next.className = 'plain-focused-next';
  next.value = e.target.value;
  e.target.replaceWith(next);
  next.focus();
});
document.querySelector('.plain-x').addEventListener('input', (e) => {
  const next = document.createElement('input');
  next.className = 'plain-x-next';
  next.value = e.target.value;
  e.target.replaceWith(next);
});
</script>`);
    ctl.secretVault = createSecretVault([{ name: 'k', value: 'sec-value-1', domains: [] }]);
    await ctl.takeSnapshot(TAB_ID);
    const focusedRef = await page.getAttribute('.plain-focused', 'data-agy-ref');
    const unfocusedRef = await page.getAttribute('.plain-x', 'data-agy-ref');

    const focusedResult = await ctl.type(TAB_ID, { ref: focusedRef, text: '{{secret:k}}' });
    assert.deepEqual(focusedResult, { ok: true });
    assert.equal(await page.inputValue('.plain-focused-next'), 'sec-value-1');
    assert.equal(await page.getAttribute('.plain-focused-next', 'data-agy-ref'), String(focusedRef));

    const unfocusedResult = await ctl.type(TAB_ID, { ref: unfocusedRef, text: '{{secret:k}}' });
    assert.deepEqual(unfocusedResult, { ok: true });
    assert.equal(await page.inputValue('.plain-x-next'), 'sec-value-1');
    assert.equal(await page.getAttribute('.plain-x-next', 'data-agy-ref'), String(unfocusedRef));

    const snapshot = await ctl.takeSnapshot(TAB_ID);
    const rows = formatObservationLines(snapshot.interactiveElements);
    assert.doesNotMatch(`${rows}\n${snapshot.visibleText}`, /sec-value-1/);
    assert.match(rows, /value="\(filled, 11 chars\)"/);
  }),
);

run('줄바꿈이 든 비밀을 교체되는 단일 줄 입력칸에 입력해도 관찰에 평문을 노출하지 않는다 (#986)', () =>
  withController('/secret-replace-newline-input', async ({ page, ctl }) => {
    await page.setContent(`<input class="plain-nl">
<input class="plain-nl-dup">
<script>
document.querySelector('.plain-nl').addEventListener('input', (e) => {
  const next = document.createElement('input');
  next.className = 'plain-nl-next';
  next.value = e.target.value;
  e.target.replaceWith(next);
});
document.querySelector('.plain-nl-dup').addEventListener('input', (e) => {
  for (const cls of ['plain-nl-dup-a', 'plain-nl-dup-b']) {
    const next = document.createElement('input');
    next.className = cls;
    next.value = e.target.value;
    if (cls === 'plain-nl-dup-a') e.target.replaceWith(next);
    else document.body.appendChild(next);
  }
});
</script>`);
    ctl.secretVault = createSecretVault([{ name: 'k', value: 'sec\nvalue-1', domains: [] }]);
    await ctl.takeSnapshot(TAB_ID);
    const singleRef = await page.getAttribute('.plain-nl', 'data-agy-ref');
    const dupRef = await page.getAttribute('.plain-nl-dup', 'data-agy-ref');

    const singleResult = await ctl.type(TAB_ID, { ref: singleRef, text: '{{secret:k}}' });
    assert.deepEqual(singleResult, { ok: true });
    assert.equal(await page.inputValue('.plain-nl-next'), 'sec value-1');
    assert.equal(await page.getAttribute('.plain-nl-next', 'data-agy-ref'), String(singleRef));

    await ctl.type(TAB_ID, { ref: dupRef, text: '{{secret:k}}' });
    assert.equal(await page.inputValue('.plain-nl-dup-a'), 'sec value-1');

    const snapshot = await ctl.takeSnapshot(TAB_ID);
    const rows = formatObservationLines(snapshot.interactiveElements);
    assert.doesNotMatch(`${rows}\n${snapshot.visibleText}`, /sec value-1|sec\\nvalue-1|sec\nvalue-1/);
    assert.match(rows, /value="\(filled, 11 chars\)"/);
  }),
);

run('type은 비밀 참조가 잘리거나 거부되면 실제 값 대신 길이만 반환한다', () =>
  withController('/secret-maxlength', async ({ page, ctl }) => {
    await page.setContent(`<input name="note" maxlength="5" data-agy-ref="1">
<input name="empty" maxlength="0" data-agy-ref="2">`);
    ctl.secretVault = createSecretVault([{ name: 'k', value: 'sec-value-1', domains: [] }]);
    const input = page.locator('[name="note"]');
    const args = { ref: '1', text: '{{secret:k}}' };

    const truncated = await ctl.type(TAB_ID, args);
    assert.ok(!JSON.stringify(truncated).includes('sec-v'));
    assert.deepEqual(truncated, { ok: true, detail: 'truncated by maxlength 5: "(filled, 5 chars)"' });
    assert.equal(await input.inputValue(), 'sec-v');

    await input.evaluate((el) => el.addEventListener('input', () => { el.value = el.value.slice(0, 4); }, { once: true }));
    const rejected = await ctl.type(TAB_ID, args);
    assert.deepEqual(rejected, { ok: false, reason: 'value_rejected', value: '(filled, 4 chars)' });
    assert.equal(await input.inputValue(), 'sec-');

    const empty = await ctl.type(TAB_ID, { ...args, ref: '2' });
    assert.deepEqual(empty, { ok: false, reason: 'value_rejected', value: '' });
    assert.equal(await page.locator('[name="empty"]').inputValue(), '');
  }),
);

run('form_input도 비밀 참조가 maxlength로 잘리면 저장 원문 조각을 결과에 남기지 않는다', () =>
  withController('/secret-maxlength', async ({ page, ctl }) => {
    ctl.secretVault = createSecretVault([
      { name: 'k', value: 'sec-value-1', domains: [] },
      { name: 'longk', value: 'longsecret1', domains: [] },
    ]);
    for (const [name, stored] of [['k', 'sec-v'], ['longk', 'longs']]) {
      await page.setContent(`<input name="note" maxlength="5" data-agy-ref="1">`);
      const result = await ctl.formInput(TAB_ID, { ref: '1', text: `{{secret:${name}}}` });
      assert.deepEqual(result, { ok: true, detail: 'truncated by maxlength 5: "(filled, 5 chars)"' });
      assert.ok(!JSON.stringify(result).includes(stored));
      assert.equal(await page.inputValue('[name="note"]'), stored);
    }
  }),
);

run('type·form_input으로 넣은 비밀 값은 잘린 채 새 입력 요소에 복원돼도 관찰에서 가린다', () =>
  withController('/secret-maxlength', async ({ page, ctl }) => {
    await page.setContent(`<input id="unnamed" maxlength="5">
<label for="memo">메모</label><input id="memo" maxlength="5">`);
    ctl.secretVault = createSecretVault([{ name: 'k', value: 'sec-value-1', domains: [] }]);
    await ctl.takeSnapshot(TAB_ID);
    const refs = await readRefs(page);
    const text = '{{secret:k}}';

    assert.equal((await ctl.type(TAB_ID, { ref: refs.unnamed, text })).ok, true);
    assert.equal((await ctl.formInput(TAB_ID, { ref: refs.memo, text })).ok, true);
    assert.equal(await page.inputValue('#unnamed'), 'sec-v');
    assert.equal(await page.inputValue('#memo'), 'sec-v');

    const assertMasked = (snapshot) => {
      const rows = formatObservationLines(snapshot.interactiveElements);
      assert.doesNotMatch(`${rows}\n${snapshot.visibleText}`, /sec-v/);
      assert.match(rows, /textbox "" value="\(filled, 5 chars\)"/);
      assert.match(rows, /textbox "메모" value="\(filled, 5 chars\)"/);
    };
    assertMasked(await ctl.takeSnapshot(TAB_ID));

    await page.$$eval('input', (inputs) => {
      for (const old of inputs) {
        const input = document.createElement('input');
        input.id = old.id;
        input.maxLength = old.maxLength;
        input.value = old.value;
        old.replaceWith(input);
      }
      document.body.append('입력칸 갱신 완료');
    });
    const updated = await ctl.takeSnapshot(TAB_ID);
    assert.match(updated.visibleText, /입력칸 갱신 완료/);
    assertMasked(updated);
    const updatedRefs = await readRefs(page);
    const readMemo = await ctl.readText(TAB_ID, { ref: updatedRefs.memo });
    assert.equal(readMemo.ok, true);
    assert.match(readMemo.detail, /\n\(filled, 5 chars\)$/);
    assert.doesNotMatch(JSON.stringify(readMemo), /sec-v/);
    assert.deepEqual(await ctl.find(TAB_ID, { query: 'sec-v' }), { ok: false, reason: 'not_found' });
  }),
);

run('비밀 참조로 채운 입력칸을 일반 텍스트로 교체하면 관찰에 새 값을 표시한다', () =>
  withController('/secret-replaced', async ({ page, ctl }) => {
    await page.setContent(`<label for="memo">메모</label><input id="memo" maxlength="5">
<label for="other">다른 칸</label><input id="other">`);
    ctl.secretVault = createSecretVault([{ name: 'k', value: 'sec-value-1', domains: [] }]);
    await ctl.takeSnapshot(TAB_ID);
    const { memo: ref } = await readRefs(page);
    assert.equal((await ctl.type(TAB_ID, { ref, text: '{{secret:k}}' })).ok, true);
    assert.equal((await ctl.type(TAB_ID, { ref, text: 'plain' })).ok, true);

    assert.equal(await page.locator('#memo').getAttribute('data-agy-secret-input'), null);
    await page.locator('#other').fill('sec-v');
    const { interactiveElements } = await ctl.takeSnapshot(TAB_ID);
    const rows = formatObservationLines(interactiveElements);
    assert.match(rows, /textbox "메모" value="plain"/);
    assert.match(rows, /textbox "다른 칸" value="sec-v"/);
  }),
);

run('저장된 한 글자 비밀 값은 단독으로 나타날 때 가리고 입력 길이 표기는 남긴다', () =>
  withController('/secret-short-value', async ({ page, ctl }) => {
    await page.setContent(`<fieldset><legend>Step 1: Item 10</legend>
<label for="slot1">Code</label><input id="slot1" maxlength="1">
<label for="qty">Quantity</label><input id="qty" value="1">
</fieldset>
<fieldset><legend>Step 2: Item 20</legend>
<label for="qty2">Quantity</label><input id="qty2" value="2">
</fieldset>`);
    ctl.secretVault = createSecretVault([{ name: 'otp', value: '123', domains: [] }]);
    await ctl.takeSnapshot(TAB_ID);
    const refs = await readRefs(page);
    assert.equal((await ctl.type(TAB_ID, { ref: refs.slot1, text: '{{secret:otp}}' })).ok, true);

    const { interactiveElements } = await ctl.takeSnapshot(TAB_ID);
    const rows = formatObservationLines(interactiveElements);
    assert.match(rows, /textbox "Code" value="\(filled, 1 chars\)"/);
    assert.match(rows, /textbox "Quantity" group "Step •••: Item 10" value="•••"/);
    assert.match(rows, /textbox "Quantity" group "Step 2: Item 20" value="2"/);
    assert.match((await ctl.readText(TAB_ID, { ref: refs.slot1 })).detail, /\n\(filled, 1 chars\)$/);
    assert.match((await ctl.readText(TAB_ID, { ref: refs.qty })).detail, /\n•••$/);
  }),
);

run('한 글자 비밀번호 입력값은 그룹 라벨에서 계속 가린다', () =>
  withController('/password-short-value-context', async ({ page, ctl }) => {
    await page.setContent(`<fieldset><legend>Item 1 code 1</legend>
<input type="password" aria-label="Digit" maxlength="1" value="1">
<input type="text" aria-label="Digit">
</fieldset>`);
    const { interactiveElements } = await ctl.takeSnapshot(TAB_ID);
    const rows = formatObservationLines(interactiveElements);
    assert.doesNotMatch(rows, /Item 1 code 1/);
    assert.match(rows, /group "Item code"/);
  }),
);

run('저장된 비밀 값은 그룹 라벨에서 부분 문자열이 아니라 단어 단위로만 지운다', () =>
  withController('/secret-context-boundary', async ({ page, ctl }) => {
    await page.setContent(`<fieldset><legend>Item 20x</legend>
<label for="a">Code A</label><input id="a" maxlength="2">
<label for="b">Note</label><input id="b">
</fieldset>
<fieldset><legend>Item 120</legend>
<label for="c">Code B</label><input id="c" maxlength="2">
<label for="d">Note</label><input id="d">
</fieldset>
<fieldset><legend>Item 20 code</legend>
<label for="e">Code C</label><input id="e" maxlength="2">
<label for="f">Note</label><input id="f">
</fieldset>`);
    ctl.secretVault = createSecretVault([{ name: 'pin', value: '209', domains: [] }]);
    await ctl.takeSnapshot(TAB_ID);
    const refs = await readRefs(page);
    assert.equal((await ctl.type(TAB_ID, { ref: refs.a, text: '{{secret:pin}}' })).ok, true);
    assert.equal((await ctl.type(TAB_ID, { ref: refs.c, text: '{{secret:pin}}' })).ok, true);
    assert.equal((await ctl.type(TAB_ID, { ref: refs.e, text: '{{secret:pin}}' })).ok, true);

    const { interactiveElements } = await ctl.takeSnapshot(TAB_ID);
    const rows = formatObservationLines(interactiveElements);
    assert.match(rows, /textbox "Note" group "Item 20x"/);
    assert.match(rows, /textbox "Note" group "Item 120"/);
    assert.match(rows, /textbox "Note" group "Item code"/);
  }),
);

run('도메인 제한 비밀 값은 허용되지 않은 자식 프레임과 문서 이동 후 스냅샷에 전달되지 않는다', () =>
  withController('/secret-frame-isolation', async ({ page, ctl }) => {
    const port = new URL(base).port;
    await page.setContent(`<label for="main-pw">Main PW</label><input id="main-pw">
<iframe src="http://localhost:${port}/cross-host"></iframe>`);
    ctl.secretVault = createSecretVault([{ name: 'k', value: 'sec-value-1', domains: ['127.0.0.1'] }]);
    await ctl.takeSnapshot(TAB_ID);
    const refs = await readRefs(page);
    assert.equal((await ctl.type(TAB_ID, { ref: refs['main-pw'], text: '{{secret:k}}' })).ok, true);

    const seen = [];
    const evaluate = ctl.evaluate.bind(ctl);
    ctl.evaluate = async (target, expression, options) => {
      if (expression.includes('sec-value-1')) {
        seen.push({ sessionId: target.sessionId || '', contextId: options?.contextId });
      }
      return evaluate(target, expression, options);
    };

    await ctl.takeSnapshot(TAB_ID);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].sessionId, '');
    assert.equal(ctl.storedSecretValuesForTab(TAB_ID, base).length, 1);
    assert.equal(ctl.storedSecretValuesForTab(TAB_ID, `http://localhost:${port}/cross-host`).length, 0);

    seen.length = 0;
    await page.goto(`http://localhost:${port}/secret-after-nav`);
    assert.equal(ctl.storedSecretValuesForTab(TAB_ID, base).length, 0);
    await ctl.takeSnapshot(TAB_ID);
    assert.equal(seen.length, 0);
  }),
);

run('같은 출처 폼 제출 뒤 서버가 비밀 값을 input에 다시 채워도 스냅샷이 길이를 가려 표시한다', () =>
  withController('/secret-same-origin-form-echo', async ({ page, ctl }) => {
    const port = new URL(base).port;
    await page.setContent(`<form action="/secret-echo" method="POST">
  <label for="code">Code</label>
  <input id="code" name="code">
  <button id="submit" type="submit">Submit</button>
</form>`);
    ctl.secretVault = createSecretVault([{ name: 'code', value: 'sec-echo-987', domains: [] }]);
    await ctl.takeSnapshot(TAB_ID);
    const refs = await readRefs(page);
    assert.equal((await ctl.type(TAB_ID, { ref: refs.code, text: '{{secret:code}}' })).ok, true);

    await Promise.all([
      page.waitForURL(/\/secret-echo/),
      ctl.click(TAB_ID, { ref: refs.submit }),
    ]);

    const afterSubmit = await ctl.takeSnapshot(TAB_ID);
    const snapshotText = JSON.stringify(afterSubmit);
    assert.equal(snapshotText.includes('sec-echo-987'), false);
    assert.equal(snapshotText.includes('(filled, 12 chars)'), true);
    assert.equal(ctl.storedSecretValuesForTab(TAB_ID, base).length, 1);

    await page.goto(`http://localhost:${port}/secret-after-nav`);
    assert.equal(ctl.storedSecretValuesForTab(TAB_ID, base).length, 0);
  }),
);

run('도메인 제한 없는 비밀 값도 입력한 호스트의 프레임에만 전달되고 다른 호스트 프레임에는 전달되지 않는다', () =>
  withController('/secret-domainless-frame-isolation', async ({ page, ctl }) => {
    const port = new URL(base).port;
    await page.setContent(`<label for="main-pin">Main PIN</label><input id="main-pin">
<iframe src="http://localhost:${port}/cross-host"></iframe>`);
    ctl.secretVault = createSecretVault([{ name: 'pin', value: 'sec-pin-1', domains: [] }]);
    await ctl.takeSnapshot(TAB_ID);
    const refs = await readRefs(page);
    assert.equal((await ctl.type(TAB_ID, { ref: refs['main-pin'], text: '{{secret:pin}}' })).ok, true);

    const seen = [];
    const evaluate = ctl.evaluate.bind(ctl);
    ctl.evaluate = async (target, expression, options) => {
      if (expression.includes('sec-pin-1')) {
        seen.push({ sessionId: target.sessionId || '', contextId: options?.contextId });
      }
      return evaluate(target, expression, options);
    };

    await ctl.takeSnapshot(TAB_ID);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].sessionId, '');
    assert.equal(ctl.storedSecretValuesForTab(TAB_ID, base).length, 1);
    assert.equal(ctl.storedSecretValuesForTab(TAB_ID, `http://localhost:${port}/cross-host`).length, 0);
  }),
);

run('type 비우기는 Backspace가 막힌 편집기와 날짜 입력도 직접 비우고 값을 확인한다', () =>
  withController('/clear-fallback', async ({ page, ctl }) => {
    await page.setContent(`<div id="editor" contenteditable="true">keep</div>
<input id="date" type="date" value="2026-01-01">
<script>
for (const id of ['editor', 'date']) {
  document.getElementById(id).addEventListener('keydown', (e) => { if (e.key === 'Backspace') e.preventDefault(); });
}
</script>`);
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refs = await readRefs(page);
    const editor = await ctl.type(TAB_ID, { ref: refs.editor, text: '' });
    assert.equal(editor.ok, true, JSON.stringify(editor));
    assert.equal(editor.detail, 'replaced 4 chars');
    assert.equal(await page.textContent('#editor'), '');
    const date = await ctl.type(TAB_ID, { ref: refs.date, text: '' });
    assert.equal(date.ok, true, JSON.stringify(date));
    assert.equal(date.detail, 'replaced 10 chars');
    assert.equal(await page.inputValue('#date'), '');
  }),
);

run('type 비우기는 날짜 입력에 부분 삭제 상태를 남기지 않는다', () =>
  withController('/clear-date', async ({ page, ctl }) => {
    await page.setContent(`<input id="date" type="date" value="2026-01-15">`);
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refs = await readRefs(page);
    const result = await ctl.type(TAB_ID, { ref: refs.date, text: '' });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(await page.inputValue('#date'), '');
    assert.equal(await page.$eval('#date', (el) => el.validity.badInput), false);
  }),
);

run('type·form_input은 무입력 잘림과 거부된 값을 실제 저장값과 함께 실패로 보고한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    for (const method of ['type', 'formInput']) {
      await page.setContent(`<input id="zero" maxlength="0">
<input id="locked" readonly maxlength="5">
<input id="blocked" value="2026-01-01">
<input id="limited" maxlength="5" value="abcde">
<input id="number" type="number">
<input id="date" type="date" value="2026-01-01">
<script>
document.getElementById('blocked').addEventListener('beforeinput', (e) => e.preventDefault());
</script>`);
      await page.$$eval('input', (elements) => elements.forEach((el, index) => el.setAttribute('data-agy-ref', String(index + 1))));
      const refs = await readRefs(page);
      const locked = await ctl[method](TAB_ID, { ref: refs.locked, text: 'abcdefghij' });
      assert.deepEqual(locked, { ok: false, reason: 'not_editable' });
      assert.equal(await page.inputValue('#locked'), '');
      for (const [id, text] of [
        ['zero', 'abc'],
        ['blocked', '2026'],
        ['limited', 'abcdefghij'],
        ['number', '12abc'],
        ['number', '1,200'],
        ['number', '$50'],
        ['date', '2026-13-45'],
      ]) {
        const result = await ctl[method](TAB_ID, { ref: refs[id], text });
        assert.equal(result.ok, false, `${method}: ${id}: ${text}`);
        assert.equal(result.reason, 'value_rejected');
        assert.equal(result.value, await page.inputValue('#' + id));
        assert.equal(result.detail, undefined);
      }
      assert.equal(await page.inputValue('#blocked'), '2026-01-01');
      assert.equal(await page.inputValue('#limited'), 'abcde');
      assert.equal(await page.inputValue('#date'), '2026-01-01');
      const valid = await ctl[method](TAB_ID, { ref: refs.number, text: '1200' });
      assert.equal(valid.ok, true, JSON.stringify(valid));
      assert.equal(await page.inputValue('#number'), '1200');
    }
  }),
);

run('type·form_input은 거부된 민감 입력값을 마스킹하고 비우기 실패에도 실제 값을 싣는다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    for (const method of ['type', 'formInput']) {
      await page.setContent(`<input id="pw" type="password" value="hunter22">
<input id="shortpw" type="password" maxlength="5">
<div id="rrn" contenteditable="true" aria-label="주민등록번호">123456</div>
<input id="expiry" type="month" autocomplete="cc-exp" value="2030-01">
<input id="plain" value="visible">
<input id="birth" type="date" value="2026-01-01">
<script>
for (const id of ['pw', 'rrn', 'plain']) document.getElementById(id).addEventListener('beforeinput', (e) => e.preventDefault());
for (const id of ['expiry', 'birth']) {
  const el = document.getElementById(id);
  const kept = el.value;
  el.addEventListener('input', () => { el.value = kept; });
}
</script>`);
      await page.$$eval('input, [contenteditable]', (elements) => elements.forEach((el, index) => el.setAttribute('data-agy-ref', String(index + 1))));
      const refs = await readRefs(page);
      for (const [id, text, value] of [
        ['pw', 'abc', '(filled, 8 chars)'],
        ['rrn', 'abc', '(filled, 6 chars)'],
        ['expiry', '2031-02', '(filled, 7 chars)'],
        ['plain', 'abc', 'visible'],
      ]) {
        assert.deepEqual(await ctl[method](TAB_ID, { ref: refs[id], text }), { ok: false, reason: 'value_rejected', value }, `${method}: ${id}`);
      }
      assert.deepEqual(await ctl[method](TAB_ID, { ref: refs.birth, text: '' }), { ok: false, reason: 'value_rejected', value: '2026-01-01' }, method);
      const truncated = await ctl[method](TAB_ID, { ref: refs.shortpw, text: 'abcdefghij' });
      assert.equal(truncated.ok, true, JSON.stringify(truncated));
      assert.equal(truncated.detail, 'truncated by maxlength 5: "(filled, 5 chars)"', method);
    }
  }),
);

run('type과 form_input은 maxlength를 지키고 잘린 실제 값을 보고한다', () =>
  withController('/maxlength', async ({ page, ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.match(formatObservationLines(snapshot.interactiveElements), /maxlength=5/);
    const refs = await readRefs(page);
    for (const method of ['type', 'formInput']) {
      for (const [id, text, expected, limit] of [
        ['limited', '1234567890', '12345', 5],
        ['area', 'abcdefghijkl', 'abcdefgh', 8],
        ['limited', 'abcde', 'abcde', null],
        ['limited', 'abc', 'abc', null],
        ['limited', '', '', null],
        ['free', 'unlimited text', 'unlimited text', null],
        ['invalid', 'unlimited text', 'unlimited text', null],
        ['limited', '가😀나다라', '가😀나다', 5],
        ['tiny', '🙂🙂', '🙂', 3],
      ]) {
        if (limit !== null) await page.$eval('#' + id, (el) => { el.value = ''; });
        const result = await ctl[method](TAB_ID, { ref: refs[id], text });
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(await page.$eval('#' + id, (el) => el.value), expected);
        if (limit !== null) assert.ok(result.detail.startsWith(`truncated by maxlength ${limit}: ${JSON.stringify(expected)}`));
        else assert.ok(!result.detail?.includes('truncated'));
      }
    }
  }),
);

run('#1775: End가 옆 입력칸으로 포커스를 옮기면 덧붙이지 않는다', () =>
  withController('/rich-editor', async ({ page, ctl }) => {
    await page.setContent('<form><input id="source" value="기존"><input id="neighbor" value="유지"></form>');
    await page.locator('#source').evaluate((input) => {
      input.addEventListener('keydown', (event) => {
        if (event.key === 'End') input.form.elements.namedItem('neighbor').focus();
      }, { once: true });
    });
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const { source } = await readRefs(page);
    const args = { ref: source, text: ' 추가', append: true };

    assert.deepEqual(await ctl.type(TAB_ID, args), { ok: false, reason: 'input_focus_changed' });
    assert.equal(await page.locator('#neighbor').inputValue(), '유지');
    assert.equal(await page.locator('#source').inputValue(), '기존');

    const result = await ctl.type(TAB_ID, args);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(await page.locator('#source').inputValue(), '기존 추가');
    assert.equal(await page.locator('#neighbor').inputValue(), '유지');
  }),
);

run('type은 기존 글 뒤에 덧붙이고 교체·비우기에서 사라진 글자 수를 보고한다', () =>
  withController('/rich-editor', async ({ page, ctl }) => {
    await page.setContent(`<input id="input" value="기존"><textarea id="area">기존 메모</textarea><div id="ce" contenteditable="true"><p>인사</p><blockquote>인용문</blockquote><p>서명</p></div>`);
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refs = await readRefs(page);
    for (const id of ['input', 'area', 'ce']) {
      const read = () => page.$eval('#' + id, (el) => 'value' in el ? el.value : el.textContent);
      const before = await read();
      const appended = await ctl.type(TAB_ID, { ref: refs[id], text: ' 추가', append: true });
      assert.equal(appended.ok, true, JSON.stringify(appended));
      assert.equal(await read(), before + ' 추가');
      assert.ok(!appended.detail?.includes('replaced'));
      if (id === 'ce') assert.equal(await page.locator('#ce blockquote').textContent(), '인용문');
      const unchanged = await ctl.type(TAB_ID, { ref: refs[id], text: '', append: true });
      assert.equal(unchanged.ok, true);
      assert.equal(await read(), before + ' 추가');
      const replaced = await ctl.type(TAB_ID, { ref: refs[id], text: '새 글' });
      assert.equal(replaced.ok, true);
      assert.equal(await read(), '새 글');
      assert.equal(replaced.detail, `replaced ${before.length + 3} chars`);
      const cleared = await ctl.type(TAB_ID, { ref: refs[id], text: '' });
      assert.equal(cleared.ok, true);
      assert.equal(await read(), '');
      assert.equal(cleared.detail, 'replaced 3 chars');
      const empty = await ctl.type(TAB_ID, { ref: refs[id], text: '처음' });
      assert.equal(empty.ok, true);
      assert.ok(!empty.detail?.includes('replaced'));
      const form = await ctl.formInput(TAB_ID, { ref: refs[id], text: '폼 교체' });
      assert.equal(form.ok, true);
      assert.equal(await read(), '폼 교체');
      assert.equal(form.detail, 'replaced 2 chars');
    }
  }),
);

run('append는 Selection API를 지원하지 않는 input에서도 기존 값 뒤에 입력한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const cases = [
      ['number', '12', '34', '1234'],
      ['email', 'user', '@example.com', 'user@example.com'],
      ['date', '', '2026-10-26', '2026-10-26'],
      ['time', '', '12:34', '12:34'],
      ['color', '#123456', '', '#123456'],
      ['range', '12', '3', '123'],
    ];
    await page.setContent(cases.map(([type, value]) => `<input id="${type}" type="${type}" value="${value}" max="1000">`).join(''));
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refs = await readRefs(page);
    for (const [type, , text, expected] of cases) {
      const result = await ctl.type(TAB_ID, { ref: refs[type], text, append: true });
      assert.equal(result.ok, true, `${type}: ${JSON.stringify(result)}`);
      assert.equal(await page.inputValue('#' + type), expected, type);
      const unchanged = await ctl.type(TAB_ID, { ref: refs[type], text: '', append: true });
      assert.equal(unchanged.ok, true);
      assert.equal(await page.inputValue('#' + type), expected, type);
    }
  }),
);

run('append는 maxlength의 남은 공간만 채우고 잘림 결과를 유지한다', () =>
  withController('/maxlength', async ({ page, ctl }) => {
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refs = await readRefs(page);
    await ctl.type(TAB_ID, { ref: refs.limited, text: 'abc' });
    const result = await ctl.type(TAB_ID, { ref: refs.limited, text: 'defgh', append: true });
    assert.equal(result.ok, true);
    assert.equal(await page.inputValue('#limited'), 'abcde');
    assert.equal(result.detail, 'truncated by maxlength 5: "abcde"');
    const full = await ctl.type(TAB_ID, { ref: refs.limited, text: 'f', append: true });
    assert.deepEqual(full, { ok: false, reason: 'value_rejected', value: 'abcde' });
    assert.equal(await page.inputValue('#limited'), 'abcde');
  }),
);

run('범위형 위젯의 현재 값과 경계 및 미정 진행 상태를 관찰한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
        <div role="slider" aria-label="Rating" aria-valuenow="7" aria-valuetext="7 of 10" aria-valuemin="1" aria-valuemax="10">Rating</div>
        <input type="range" aria-label="Volume" value="40">
        <input type="range" aria-label="Balance" min="-10" max="10" value="0">
        <div role="spinbutton" aria-label="Quantity" aria-valuenow="0">Quantity</div>
        <input type="number" aria-label="Stock" value="3" min="0" max="5" aria-valuemin="1" aria-valuemax="9">
        <div role="progressbar" aria-label="Upload" aria-valuenow="40">Upload status</div>
        <div role="meter" aria-label="Battery" aria-valuetext="Half full" aria-valuenow="50" aria-valuemin="0" aria-valuemax="100">Battery</div>
        <meter aria-label="Disk" min="0" max="100" value="72">72%</meter>
        <meter aria-label="Ratio" value="0.5"></meter>
        <progress aria-label="Download" max="10" value="3"></progress>
        <progress aria-label="Waiting"></progress>
        <div role="progressbar" aria-label="Pending">Pending</div>
        <div role="slider" aria-label="0" aria-valuenow="0">Zero</div>
        <div role="spinbutton" aria-label="PIN" aria-valuenow="1234">PIN</div>
        <input type="range" aria-label="Brightness" min="0" max="20" value="5" aria-valuenow="99" aria-valuemin="50" aria-valuemax="60">
        <meter aria-label="Load" min="0" max="10" value="4" aria-valuenow="9"></meter>
      `);
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const rows = formatObservationLines(snapshot.interactiveElements);
    for (const expected of [
      'slider "Rating" value="7 of 10" min="1" max="10"',
      'slider "Volume" value="40" min="0" max="100"',
      'slider "Balance" value="0" min="-10" max="10"',
      'spinbutton "Quantity" value="0"',
      'spinbutton "Stock" value="3" min="0" max="5"',
      'progressbar "Upload" value="40" min="0" max="100"',
      'meter "Battery" value="Half full" min="0" max="100"',
      'meter "Disk" value="72" min="0" max="100"',
      'meter "Ratio" value="0.5" min="0" max="1"',
      'progressbar "Download" value="3" min="0" max="10"',
      'progressbar "Waiting" min="0" max="1"',
      'progressbar "Pending" min="0" max="100"',
      'slider "0" value="0" min="0" max="100"',
      'slider "Brightness" value="5" min="0" max="20"',
      'meter "Load" value="4" min="0" max="10"',
      'spinbutton "PIN" value="(filled, 4 chars)"',
    ]) assert.ok(rows.includes(expected), rows);
    const quantity = snapshot.interactiveElements.find((el) => el.ariaLabel === 'Quantity');
    assert.equal(quantity.min, undefined);
    assert.equal(quantity.max, undefined);
    assert.ok(!rows.includes('1234'), rows);
    const snapshots = countPageSnapshots(ctl);
    await ctl.takeSnapshot(TAB_ID);
    assert.equal(snapshots.count, 0);
    await page.locator('[aria-label="Rating"]').evaluate((el) => el.removeAttribute('aria-valuetext'));
    const updated = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.ok(formatObservationLines(updated.interactiveElements).includes('slider "Rating" value="7" min="1" max="10"'));
    assert.equal(snapshots.count, 1);
    const rating = page.locator('[aria-label="Rating"]');
    for (const [attribute, value, expected] of [
      ['aria-valuenow', '8', 'value="8" min="1" max="10"'],
      ['aria-valuemin', '2', 'value="8" min="2" max="10"'],
      ['aria-valuemax', '12', 'value="8" min="2" max="12"'],
    ]) {
      const count = snapshots.count;
      await ctl.takeSnapshot(TAB_ID);
      assert.equal(snapshots.count, count);
      await rating.evaluate((el, [name, next]) => el.setAttribute(name, next), [attribute, value]);
      const next = await ctl.takeSnapshot(TAB_ID);
      assert.equal(snapshots.count, count + 1);
      assert.ok(formatObservationLines(next.interactiveElements).includes(`slider "Rating" ${expected}`));
    }
  }),
);

run('라벨이 있는 편집기 값을 관찰에 표시하고 민감한 값은 가린다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const cases = [
      ['editable', 'contenteditable="true"', '메모 내용', '오늘 14시 회의 안건 정리'],
      ['plain', 'contenteditable="plaintext-only"', '회의 기록', '결정 사항'],
      ['textbox', 'role="textbox"', '댓글 작성', '잘 읽었습니다!'],
      ['searchbox', 'role="searchbox"', '문서 검색', '회의록'],
      ['card', 'contenteditable="true"', '카드 번호', '1234-5678-9012-3456', '(filled, 19 chars)'],
      ['empty', 'contenteditable="true"', '빈 메모', ''],
    ];
    await page.setContent(cases.map(([id, attributes, label, value]) => `<div id="${id}" ${attributes} aria-label="${label}" style="min-height:30px">${value}</div>`).join(''));
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    for (const [id, , label, value, masked] of cases) {
      const editor = snapshot.interactiveElements.find((el) => el.id === id);
      assert.ok(editor, id);
      assert.equal(editor.value, masked ?? value, id);
      const observation = formatObservationLines([editor]);
      assert.ok(observation.includes(`"${label}"`), observation);
      if (value) assert.ok(observation.includes(`value="${masked ?? value}"`), observation);
      else assert.ok(!observation.includes('value='), observation);
      if (masked) {
        assert.ok(!JSON.stringify(editor).includes(value));
        assert.ok(!observation.includes(value));
      }
    }
  }),
);

run('버튼형 input의 value가 관찰에 보존되고 aria-label과 다르면 value로 표시된다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
        <input id="submit-btn" type="submit" value="Go" aria-label="Submit form">
        <input id="button-btn" type="button" value="Execute" aria-label="Run action">
        <input id="reset-btn" type="reset" value="Clear" aria-label="Reset form">
        <input id="plain-submit" type="submit" value="Send">
      `);
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const submit = snapshot.interactiveElements.find((el) => el.id === 'submit-btn');
    const button = snapshot.interactiveElements.find((el) => el.id === 'button-btn');
    const reset = snapshot.interactiveElements.find((el) => el.id === 'reset-btn');
    const plain = snapshot.interactiveElements.find((el) => el.id === 'plain-submit');

    assert.ok(submit);
    assert.equal(submit.value, 'Go');
    assert.match(formatObservationLines([submit]), /button "Submit form" value="Go"/);

    assert.ok(button);
    assert.equal(button.value, 'Execute');
    assert.match(formatObservationLines([button]), /button "Run action" value="Execute"/);

    assert.ok(reset);
    assert.equal(reset.value, 'Clear');
    assert.match(formatObservationLines([reset]), /button "Reset form" value="Clear"/);

    assert.ok(plain);
    assert.equal(plain.value, 'Send');
    assert.match(formatObservationLines([plain]), /button "Send"/);
  }),
);

run('contenteditable에 여러 문단을 type하면 검증 폴백이 편집기 DOM을 덮어쓰지 않고 문단이 나뉜 채 남는다', () =>
  withController('/rich-editor', async ({ page, ctl }) => {
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refs = await readRefs(page);
    assert.ok(refs.ce, 'ref 없음');
    const typed = await ctl.type(TAB_ID, { ref: refs.ce, text: '첫 문단입니다.\n\n둘째 문단입니다.' });
    assert.equal(typed.ok, true, JSON.stringify(typed));
    const paragraphs = await page.$eval('#ce', (el) => el.innerText.split('\n').map((line) => line.trim()).filter(Boolean));
    assert.deepStrictEqual(paragraphs, ['첫 문단입니다.', '둘째 문단입니다.']);
  }),
);

run('plaintext-only 편집기가 textbox로 보이고 type으로 입력되며 민감한 값은 가려진다', () =>
  withController('/plain-editor', async ({ page, ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const editor = snapshot.interactiveElements.find((el) => el.id === 'plain');
    const card = snapshot.interactiveElements.find((el) => el.id === 'card');
    assert.equal(editor?.role, 'textbox');
    assert.equal(card?.role, 'textbox');
    const typed = await ctl.type(TAB_ID, { ref: editor.ref, text: 'hello agent' });
    assert.equal(typed.ok, true, JSON.stringify(typed));
    assert.equal(await page.locator('#plain').textContent(), 'hello agent');
    const cardTyped = await ctl.type(TAB_ID, { ref: card.ref, text: '1234567890' });
    assert.equal(cardTyped.ok, true, JSON.stringify(cardTyped));
    const after = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.equal(after.interactiveElements.find((el) => el.id === 'card').text, '(filled, 10 chars)');
  }),
);

run('designMode iframe 본문이 textbox로 보이고 type으로 입력된다', () =>
  withController('/design-host', async ({ page, ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const editor = snapshot.interactiveElements.find((el) => el.ariaLabel === '본문 편집기');
    assert.equal(editor?.tag, 'body');
    assert.equal(editor?.role, 'textbox');
    assert.equal(editor.value, 'start');
    assert.match(formatObservationLines([editor]), /value="start"/);
    const typed = await ctl.type(TAB_ID, { ref: editor.ref, text: 'hello agent' });
    assert.equal(typed.ok, true, JSON.stringify(typed));
    const frame = page.frames().find((item) => item.url().endsWith('/design-editor'));
    assert.equal(await frame.evaluate(() => document.body.innerText), 'hello agent');
  }),
);

run('contenteditable 편집기가 입력을 거부하면 type은 실제 값과 함께 실패하고 편집기 DOM을 건드리지 않는다', () =>
  withController('/locked-editor', async ({ page, ctl }) => {
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refs = await readRefs(page);
    assert.ok(refs.ce, 'ref 없음');
    const before = await page.$eval('#ce', (el) => el.innerHTML);
    const typed = await ctl.type(TAB_ID, { ref: refs.ce, text: '새 문단\n\n둘째 문단' });
    assert.equal(typed.ok, false, JSON.stringify(typed));
    assert.equal(typed.reason, 'value_rejected');
    assert.equal(typed.value, await page.$eval('#ce', (el) => el.innerText));
    assert.equal(await page.$eval('#ce', (el) => el.innerHTML), before);
  }),
);

run('form_input은 편집기가 DOM을 되돌리면 성공으로 보고하지 않고 입력을 편집기 모델에 반영한다', () =>
  withController('/model-editor', async ({ page, ctl }) => {
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refs = await readRefs(page);
    assert.ok(refs.ce, 'ref 없음');
    const result = await ctl.formInput(TAB_ID, { ref: refs.ce, text: '에이전트 입력' });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(await page.$eval('#ce', (el) => el.innerText.trim()), '에이전트 입력');
  }),
);

run('form_input도 편집기가 입력을 거부하면 실제 값과 함께 실패하고 편집기 DOM을 건드리지 않는다', () =>
  withController('/locked-editor', async ({ page, ctl }) => {
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refs = await readRefs(page);
    assert.ok(refs.ce, 'ref 없음');
    const before = await page.$eval('#ce', (el) => el.innerHTML);
    const result = await ctl.formInput(TAB_ID, { ref: refs.ce, text: '새 문단' });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.reason, 'value_rejected');
    assert.equal(result.value, await page.$eval('#ce', (el) => el.innerText));
    assert.equal(await page.$eval('#ce', (el) => el.innerHTML), before);
  }),
);

run('라벨 붙은 비밀번호·카드 입력값은 평문으로 노출되지 않고 ref가 유지된다', () =>
  withController('/form', async ({ page, ctl }) => {
    await page.fill('#pw', SECRET_PASSWORD);
    await page.fill('#pw2', SECRET_PASSWORD);
    await page.fill('#cc', CARD_NUMBER);
    const first = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const before = await readRefs(page);
    const second = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const after = await readRefs(page);
    for (const snapshot of [first, second]) {
      const serialized = JSON.stringify(snapshot);
      assert.ok(!serialized.includes(SECRET_PASSWORD), '비밀번호 평문 노출');
      assert.ok(!serialized.includes(CARD_NUMBER), '카드번호 평문 노출');
    }
    for (const id of ['user', 'pw', 'pw2', 'cc']) {
      assert.ok(before[id], `ref 없음: ${id}`);
      assert.equal(after[id], before[id], `ref 변경: ${id}`);
    }
  }),
);

run('이미지와 아이콘 대체 텍스트로 빈 이름을 채우고 aria-hidden 자손은 제외하며 민감값 마스킹을 유지한다', () =>
  withController('/content-names', async ({ page, ctl }) => {
    await page.evaluate(() => {
      const input = document.getElementById('sensitive');
      const icon = document.createElement('img');
      icon.alt = 'Card number';
      input.appendChild(icon);
      input.value = '4111111111111111';
    });
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refs = await readRefs(page);
    const rows = formatObservationLines(snapshot.interactiveElements).split('\n');
    const expected = {
      logo: 'link "Acme home"', search: 'button "Search"', close: 'button "Close dialog"',
      settings: 'button "Settings gear"', vote: 'link "upvote"', image: 'link "Go"',
      explicit: 'button "Explicit"', text: 'button "Visible text"',
      multiple: 'button "First icon Second icon"', long: `button "${'x'.repeat(80)}"`, empty: 'button ""',
      astral: `button "${'y'.repeat(79)}"`,
      'commit-open': 'link "fix: bug ("', 'commit-close': 'link ")"',
      'hidden-descendants': 'button "Save"',
      'hidden-link': 'link "Open"',
      'child-aria': 'button "Delete project"',
      'aria-hidden-descendant': 'button "Save"',
      'aria-hidden-only': 'button ""',
      'aria-hidden-link': 'link ""',
      'hidden-only': 'button ""',
      'text-with-title': 'button "Save"',
      'hidden-labeled-card': 'textbox "Card number" value="(filled, 16 chars)"',
    };
    for (const [id, line] of Object.entries(expected)) {
      assert.ok(refs[id], `ref 없음: ${id}`);
      assert.ok(rows.some((row) => row.startsWith(`[${refs[id]}] ${line}`)), `${id}: ${rows.join('\n')}`);
    }
    assert.ok(rows.some((row) => row.includes('button "Go"')));
    assert.ok(rows.some((row) => row.includes('textbox "Card number" value="(filled, 16 chars)"')));
    assert.ok(!JSON.stringify(snapshot).includes('4111111111111111'));
    assert.ok(!rows.some((row) => row.includes('Save Save')));
  })
);

run('라벨·aria-label·aria-labelledby로만 식별되는 민감 입력칸은 관찰과 read에서 마스킹되고 이름 자리에도 값이 남지 않는다', () =>
  withController('/form', async ({ page, ctl }) => {
    const secrets = {
      c3: '7x3',
      rrn: '900101-1234567',
      otp: '482913',
      acct: '110-123-456789',
      secode: 'Q9z',
      pwd: 'hunter2',
      passwd: 'hunter3',
      pin: '4321',
    };
    for (const [id, value] of Object.entries(secrets)) {
      await page.fill(`#${id}`, value);
    }
    await page.fill('#nick', 'kim');
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const serialized = JSON.stringify(snapshot);
    for (const value of Object.values(secrets)) {
      assert.ok(!serialized.includes(value), `민감값 평문 노출: ${value}`);
    }

    const rows = formatObservationLines(snapshot.interactiveElements).split('\n');
    const refs = await readRefs(page);
    const expected = {
      c3: 'textbox "CVC" value="(filled, 3 chars)"',
      rrn: 'textbox "주민등록번호" value="(filled, 14 chars)"',
      otp: 'textbox "OTP 인증번호" value="(filled, 6 chars)"',
      acct: 'textbox "계좌번호" value="(filled, 14 chars)"',
      secode: 'textbox "Security code" value="(filled, 3 chars)"',
      pwd: 'textbox "(filled, 7 chars)"',
      passwd: 'textbox "(filled, 7 chars)"',
      pin: 'textbox "Card PIN" value="(filled, 4 chars)"',
      nick: 'textbox "닉네임" value="kim"',
    };
    for (const [id, line] of Object.entries(expected)) {
      assert.ok(refs[id], `ref 없음: ${id}`);
      assert.ok(rows.some((row) => row.startsWith(`[${refs[id]}] ${line}`)), `#${id}가 "${line}"로 관찰되지 않음:\n${rows.join('\n')}`);
    }

    const read = await ctl.readText(TAB_ID, { ref: refs.c3 });
    assert.equal(read.ok, true);
    assert.ok(read.detail.endsWith('\n(filled, 3 chars)'), `read가 CVC를 마스킹하지 않음:\n${read.detail}`);
    const readPwd = await ctl.readText(TAB_ID, { ref: refs.pwd });
    assert.ok(readPwd.detail.endsWith('\n(filled, 7 chars)'), `read가 이름만 있는 pwd를 마스킹하지 않음:\n${readPwd.detail}`);
    const readNick = await ctl.readText(TAB_ID, { ref: refs.nick });
    assert.ok(readNick.detail.endsWith('\nkim'), `일반 입력칸 값이 read에서 사라짐:\n${readNick.detail}`);
  }),
);

run('스냅샷 캐시: 길이가 같은 본문 변경은 이전 visibleText를 재사용하지 않는다', () =>
  withController('/cart-total', async ({ page, ctl }) => {
    let snapshotEvals = 0;
    const originalEvaluate = ctl.evaluate.bind(ctl);
    ctl.evaluate = async (target, expression, options) => {
      if (String(expression).includes('inPageSnapshot')) snapshotEvals += 1;
      return originalEvaluate(target, expression, options);
    };

    const first = await ctl.takeSnapshot(TAB_ID);
    assert.ok(first.visibleText.includes('Total: $12.00'), first.visibleText);
    assert.equal(snapshotEvals, 1);

    const cached = await ctl.takeSnapshot(TAB_ID);
    assert.ok(cached.visibleText.includes('Total: $12.00'), cached.visibleText);
    assert.equal(snapshotEvals, 1, '같은 페이지는 전체 스냅샷을 다시 찍지 않아야 한다');

    const changed = await page.evaluate(() => {
      const beforeLen = document.body.textContent.length;
      const beforeMain = document.querySelector('main').innerText;
      document.getElementById('total').textContent = 'Total: $15.00';
      return {
        beforeLen,
        afterLen: document.body.textContent.length,
        beforeMain,
        afterMain: document.querySelector('main').innerText,
      };
    });
    assert.equal(changed.beforeLen, changed.afterLen, '본문 길이가 달라지면 이 버그의 재현이 아니다');
    assert.ok(changed.beforeMain.includes('$12.00'));
    assert.ok(changed.afterMain.includes('$15.00'));

    const updated = await ctl.takeSnapshot(TAB_ID);
    assert.ok(updated.visibleText.includes('Total: $15.00'), updated.visibleText);
    assert.ok(!updated.visibleText.includes('$12.00'), updated.visibleText);
    assert.equal(snapshotEvals, 2, '본문이 바뀌면 캐시된 스냅샷을 반환하면 안 된다');
  }),
);

run('form_input: 값 추적기가 있는 제어 체크박스·라디오도 앱 상태에 반영되고 다른 입력 뒤에도 유지된다', () =>
  withController('/controlled-choice', async ({ page, ctl }) => {
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refs = await readRefs(page);

    const agree = await ctl.formInput(TAB_ID, { ref: refs.agree, checked: true });
    assert.equal(agree.ok, true, JSON.stringify(agree));
    const pro = await ctl.formInput(TAB_ID, { ref: refs.pro, checked: true });
    assert.equal(pro.ok, true, JSON.stringify(pro));
    const name = await ctl.formInput(TAB_ID, { ref: refs.name, text: '홍길동' });
    assert.equal(name.ok, true, JSON.stringify(name));

    assert.deepEqual(await readControlledState(page), { agree: true, news: false, plan: 'pro', name: '홍길동' });
    assert.equal(await page.locator('#agree').isChecked(), true, '입력 뒤 리렌더로 약관 동의가 풀렸다');
    assert.equal(await page.locator('#pro').isChecked(), true, '입력 뒤 리렌더로 프로 라디오가 풀렸다');
  }),
);

run('form_input: 체크박스·라디오는 불리언 checked 없이 성공하지 않고 상태와 이벤트를 유지한다', () =>
  withController('/controlled-choice', async ({ page, ctl }) => {
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refs = await readRefs(page);
    assert.equal((await ctl.formInput(TAB_ID, { ref: refs.news, checked: true })).ok, true);
    await page.evaluate(() => {
      window.__choiceEvents = [];
      for (const type of ['click', 'input', 'change']) {
        document.addEventListener(type, (event) => window.__choiceEvents.push(`${type}:${event.target.id}`));
      }
    });

    for (const [id, checked] of [['agree', false], ['news', true], ['free', true], ['pro', false]]) {
      for (const args of [{ text: 'yes' }, { text: 'true' }, { text: 'false' }, { option: 'on' }, { text: 'yes', checked: 'true' }, { text: 'no', checked: null }]) {
        const result = await ctl.formInput(TAB_ID, { ref: refs[id], ...args });
        assert.deepEqual(result, { ok: false, reason: 'needs_checked' }, `${id}: ${JSON.stringify(args)}`);
        assert.equal(await page.locator(`#${id}`).isChecked(), checked, `${id}: 거절한 입력이 DOM을 바꿨다`);
      }
    }
    assert.deepEqual(await readControlledState(page), { agree: false, news: true, plan: 'free', name: '' });
    assert.deepEqual(await page.evaluate(() => window.__choiceEvents), []);

    assert.deepEqual(await ctl.formInput(TAB_ID, { ref: refs.agree, text: 'no', checked: true }), { ok: true, detail: 'checked=true' });
    assert.equal(await page.locator('#agree').isChecked(), true);
    assert.deepEqual(await ctl.formInput(TAB_ID, { ref: refs.agree, text: 'yes', checked: false }), { ok: true, detail: 'checked=false' });
    assert.equal(await page.locator('#agree').isChecked(), false);
    assert.deepEqual(await readControlledState(page), { agree: false, news: true, plan: 'free', name: '' });
  }),
);

run('form_input: 이미 원하는 상태인 체크박스는 클릭하지 않는다', () =>
  withController('/controlled-choice', async ({ page, ctl }) => {
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refs = await readRefs(page);

    const result = await ctl.formInput(TAB_ID, { ref: refs.news, checked: false });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(await readControlledState(page), { agree: false, news: false, plan: 'free', name: '' });
  }),
);

run('form_input: 프레임이 멈춘 숨김 탭에서도 시간 초과 전에 체크 결과를 돌려준다', () =>
  withController('/controlled-choice', async ({ page, ctl }) => {
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refs = await readRefs(page);
    await page.evaluate(() => { window.requestAnimationFrame = () => 0; });

    const started = Date.now();
    const result = await ctl.formInput(TAB_ID, { ref: refs.agree, checked: true });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok(Date.now() - started < COMMAND_TIMEOUT_MS, '프레임 콜백을 기다리다 명령 시간이 초과됐다');
    assert.equal((await readControlledState(page)).agree, true);
  }),
);

run('form_input: 비활성화되거나 클릭을 막은 체크박스는 성공이 아니라 not_applied로 실패한다', () =>
  withController('/controlled-choice', async ({ page, ctl }) => {
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refs = await readRefs(page);

    for (const [id, expectedReason] of [['locked', 'not_editable'], ['blocked', 'not_applied']]) {
      const result = await ctl.formInput(TAB_ID, { ref: refs[id], checked: true });
      assert.equal(result.ok, false, `${id}: ${JSON.stringify(result)}`);
      assert.equal(result.reason, expectedReason, `${id}: ${JSON.stringify(result)}`);
      assert.equal(await page.locator(`#${id}`).isChecked(), false, `${id}: DOM이 바뀌었다`);
    }
    assert.deepEqual(await readControlledState(page), { agree: false, news: false, plan: 'free', name: '' });
  }),
);

run('opacity 0으로 가린 스위치(체크박스)는 관찰 목록에 올라 ref로 켜지고, 기본값 on은 줄에 쓰지 않는다', () =>
  withController('/visually-hidden-controls', async ({ page, ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const rows = formatObservationLines(snapshot.interactiveElements);
    assert.match(rows, /checkbox "뉴스레터 수신"/, rows);
    assert.doesNotMatch(rows, /value="on"/, rows);

    const refs = await readRefs(page);
    const switched = await ctl.click(TAB_ID, { ref: refs.news });
    assert.equal(switched.ok, true, JSON.stringify(switched));
    assert.equal(await page.locator('#news').isChecked(), true);
  }),
);

run('1×1로 가린 체크박스·라디오는 감싼 라벨을 눌러 켜지고 다음 관찰에 checked로 보인다', () =>
  withController('/visually-hidden-controls', async ({ page, ctl }) => {
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refs = await readRefs(page);

    const terms = await ctl.click(TAB_ID, { ref: refs.terms });
    assert.equal(terms.ok, true, JSON.stringify(terms));
    const pro = await ctl.click(TAB_ID, { ref: refs.pro });
    assert.equal(pro.ok, true, JSON.stringify(pro));
    assert.equal(await page.locator('#terms').isChecked(), true);
    assert.equal(await page.locator('#pro').isChecked(), true);
    assert.equal(await page.locator('#free').isChecked(), false);

    const after = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const rows = formatObservationLines(after.interactiveElements);
    assert.match(rows, /checkbox "\[필수\] 이용약관에 동의합니다" checked/, rows);
    assert.match(rows, /radio "프로 요금제"[^\n]*checked/, rows);
  }),
);

run('라벨이 없는 1×1 체크박스는 covered 대신 covered_by_label_missing으로 실패하고 DOM은 그대로다', () =>
  withController('/blind-no-label', async ({ page, ctl }) => {
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refs = await readRefs(page);

    const result = await ctl.click(TAB_ID, { ref: refs.bare });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.reason, 'covered_by_label_missing', JSON.stringify(result));
    assert.equal(await page.locator('#bare').isChecked(), false);
  }),
);

run('숨김 또는 크기가 0인 ref는 not_visible을 반환하고 클릭하지 않는다', () =>
  withController('/not-visible-click', async ({ page, ctl }) => {
    for (const ref of ['3', '4', '5']) {
      assert.deepEqual(await ctl.click(TAB_ID, { ref }), { ok: false, reason: 'not_visible' }, `ref ${ref}`);
    }
    assert.equal(await page.title(), '');
  }),
);

run('크기가 0인 input이라도 보이는 라벨이 있으면 라벨을 눌러 체크되고, 라벨까지 숨겨졌을 때만 not_visible을 반환한다', () =>
  withController('/zero-size-labelled-input', async ({ page, ctl }) => {
    const wrapped = await ctl.click(TAB_ID, { ref: '10' });
    assert.equal(wrapped.ok, true, JSON.stringify(wrapped));
    assert.equal(await page.locator('#wrapped').isChecked(), true);

    const linked = await ctl.click(TAB_ID, { ref: '11' });
    assert.equal(linked.ok, true, JSON.stringify(linked));
    assert.equal(await page.locator('#linked').isChecked(), true);

    assert.deepEqual(await ctl.click(TAB_ID, { ref: '12' }), { ok: false, reason: 'not_visible' });
    assert.equal(await page.locator('#hidden-label').isChecked(), false);
  }),
);

run('숨긴 체크박스·라디오는 보이는 라벨을 조작점으로 관찰에 올라오고 라벨 클릭과 form_input으로 조작된다', () =>
  withController('/hidden-toggle-labels', async ({ page, ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const rows = formatObservationLines(snapshot.interactiveElements);
    assert.match(rows, /checkbox "약관 동의 이용약관"/, rows);
    assert.match(rows, /radio "알림 동의"/, rows);
    assert.match(rows, /checkbox "잠긴 항목" disabled,checked/, rows);
    assert.match(rows, /link "이용약관"/, rows);
    assert.doesNotMatch(rows, /숨긴 라벨/, rows);
    const byId = Object.fromEntries(snapshot.interactiveElements.map((el) => [el.id, el]));
    assert.ok(byId.wrapped.rect.width > 100 && byId.wrapped.rect.height > 10, JSON.stringify(byId.wrapped.rect));
    assert.equal(byId['hidden-label-toggle'], undefined);
    assert.equal(byId.bare, undefined);

    const refs = await readRefs(page);
    const linkClick = await ctl.click(TAB_ID, { ref: refs['terms-link'] });
    assert.equal(linkClick.ok, true, JSON.stringify(linkClick));
    assert.equal(await page.evaluate(() => document.body.dataset.termsLink), '1');
    assert.equal(await page.locator('#wrapped').isChecked(), false, '라벨 안의 링크를 눌러 체크박스가 바뀌었다');

    const filled = await ctl.formInput(TAB_ID, { ref: refs.wrapped, checked: true });
    assert.equal(filled.ok, true, JSON.stringify(filled));
    assert.equal(await page.locator('#wrapped').isChecked(), true);

    const linkedClick = await ctl.click(TAB_ID, { ref: refs.linked });
    assert.equal(linkedClick.ok, true, JSON.stringify(linkedClick));
    assert.equal(await page.locator('#linked').isChecked(), true);

    const wrappedClick = await ctl.click(TAB_ID, { ref: refs.wrapped });
    assert.equal(wrappedClick.ok, true, JSON.stringify(wrappedClick));
    assert.equal(await page.locator('#wrapped').isChecked(), false, '감싼 라벨을 다시 눌러도 체크가 풀리지 않았다');

    const after = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const afterRows = formatObservationLines(after.interactiveElements);
    assert.match(afterRows, /radio "알림 동의"[^\n]*checked/, afterRows);
    assert.doesNotMatch(afterRows, /checkbox "약관 동의 이용약관"[^\n]*checked/, afterRows);
  }),
);

run('find는 숨긴 토글을 보이는 라벨 텍스트로 찾고 라벨 안의 링크 텍스트로는 링크를 찾으며 숨긴 라벨은 찾지 않는다', () =>
  withController('/hidden-toggle-labels', async ({ page, ctl }) => {
    await ctl.takeSnapshot(TAB_ID, { vision: false });

    const linkedFound = await ctl.find(TAB_ID, { query: '알림 동의' });
    assert.equal(linkedFound.ok, true, JSON.stringify(linkedFound));
    assert.match(linkedFound.detail, /listed in the next observation/);
    let after = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.deepEqual(after.interactiveElements.filter((el) => el.found).map((el) => el.id), ['linked']);
    const clicked = await ctl.click(TAB_ID, { ref: after.interactiveElements.find((el) => el.found).ref });
    assert.equal(clicked.ok, true, JSON.stringify(clicked));
    assert.equal(await page.locator('#linked').isChecked(), true);

    const linkFound = await ctl.find(TAB_ID, { query: '이용약관' });
    assert.equal(linkFound.ok, true, JSON.stringify(linkFound));
    assert.match(linkFound.detail, /listed in the next observation/);
    after = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.deepEqual(after.interactiveElements.filter((el) => el.found).map((el) => el.id), ['terms-link']);

    const wrappedFound = await ctl.find(TAB_ID, { query: '약관 동의' });
    assert.equal(wrappedFound.ok, true, JSON.stringify(wrappedFound));
    assert.match(wrappedFound.detail, /listed in the next observation/);
    after = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.deepEqual(after.interactiveElements.filter((el) => el.found).map((el) => el.id), ['wrapped']);

    assert.deepEqual(await ctl.find(TAB_ID, { query: '숨긴 라벨' }), { ok: false, reason: 'not_found' });
    assert.equal(await page.locator('#hidden-label-toggle').isChecked(), false);
  }),
);

run('자체 박스가 0×0이거나 visibility:hidden이어도 aim 지점에 보이는 자식이 있으면 클릭된다', () =>
  withController('/painted-child-click', async ({ page, ctl }) => {
    const iconClick = await ctl.click(TAB_ID, { ref: '20' });
    assert.equal(iconClick.ok, true, JSON.stringify(iconClick));
    assert.equal(await page.evaluate(() => document.body.dataset.icon), '1');

    const btnClick = await ctl.click(TAB_ID, { ref: '21' });
    assert.equal(btnClick.ok, true, JSON.stringify(btnClick));
    assert.equal(await page.evaluate(() => document.body.dataset.btn), '1');
  }),
);

run('fixed 헤더가 버튼 중앙만 가리면 드러난 영역을 찾아 클릭하고, 완전히 가려진 버튼은 covered를 반환한다', () =>
  withController('/fixed-header-partial-cover', async ({ page, ctl }) => {
    const partial = await ctl.click(TAB_ID, { ref: '30' });
    assert.equal(partial.ok, true, JSON.stringify(partial));
    assert.equal(await page.evaluate(() => document.body.dataset.pay), '1');

    const full = await ctl.click(TAB_ID, { ref: '31' });
    assert.equal(full.ok, false, JSON.stringify(full));
    assert.equal(full.reason, 'covered', JSON.stringify(full));
    assert.equal(await page.evaluate(() => document.body.dataset.blocked || ''), '');

    const thin = await ctl.click(TAB_ID, { ref: '32' });
    assert.equal(thin.ok, true, JSON.stringify(thin));
    assert.equal(await page.evaluate(() => document.body.dataset.thin), '1');
  }),
);

run('샘플 격자 사이에만 5px 띠가 드러난 100px 버튼도 행·열 스캔으로 찾아 클릭하고 전부 가려진 버튼은 covered를 유지한다', () =>
  withController('/thin-strip-between-samples', async ({ page, ctl }) => {
    const rowHit = await ctl.click(TAB_ID, { ref: '52' });
    assert.equal(rowHit.ok, true, JSON.stringify(rowHit));
    assert.equal(await page.evaluate(() => document.body.dataset.stripRow), '1');

    const fullCovered = await ctl.click(TAB_ID, { ref: '53' });
    assert.equal(fullCovered.ok, false, JSON.stringify(fullCovered));
    assert.equal(fullCovered.reason, 'covered', JSON.stringify(fullCovered));
    assert.equal(await page.evaluate(() => document.body.dataset.stripNone || ''), '');

    const colHit = await ctl.click(TAB_ID, { ref: '54' });
    assert.equal(colHit.ok, true, JSON.stringify(colHit));
    assert.equal(await page.evaluate(() => document.body.dataset.stripCol), '1');
  }),
);

run('fixed 헤더 하단이 소수점 좌표여도 반올림된 정수 클릭 좌표 기준으로 적중과 covered를 판정한다', () =>
  withController('/fixed-header-fractional-cover', async ({ page, ctl }) => {
    const hit = await ctl.click(TAB_ID, { ref: '33' });
    assert.equal(hit.ok, true, JSON.stringify(hit));
    assert.equal(await page.evaluate(() => document.body.dataset.frac), '1');

    const miss = await ctl.click(TAB_ID, { ref: '34' });
    assert.equal(miss.ok, false, JSON.stringify(miss));
    assert.equal(miss.reason, 'covered', JSON.stringify(miss));
    assert.equal(await page.evaluate(() => document.body.dataset.fracBlocked || ''), '');
  }),
);

run('fixed 헤더 하단 바로 아래에 중심 y가 걸쳐도 반올림된 클릭 좌표 기준으로 우회해 실제 클릭이 도달한다', () =>
  withController('/fixed-header-fractional-center', async ({ page, ctl }) => {
    const res = await ctl.click(TAB_ID, { ref: '35' });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(await page.evaluate(() => document.body.dataset.fracCenter), '1');
  }),
);

run('소수점 오프셋 iframe 안 버튼은 최상위 반올림 클릭 좌표 기준으로 적중을 판정해 우회 클릭하고 빗나간 클릭에 ok:true를 반환하지 않는다', () =>
  withController('/iframe-fractional-host', async ({ page, ctl }) => {
    const frame = page.frameLocator('#frac-frame');

    const partial = await ctl.click(TAB_ID, { ref: '36' });
    assert.equal(partial.ok, true, JSON.stringify(partial));
    assert.equal(await frame.locator('body').evaluate((b) => b.dataset.iframePartial), '1');

    const missed = await ctl.click(TAB_ID, { ref: '37' });
    assert.equal(missed.ok, false, JSON.stringify(missed));
    assert.equal(missed.reason, 'covered', JSON.stringify(missed));
    assert.equal(await frame.locator('body').evaluate((b) => b.dataset.iframeMissed || ''), '');
  }),
);

run('상위 문서 고정 헤더가 같은 출처 iframe 안 버튼을 가리면 covered를 반환해 클릭하지 않고, 일부만 가리면 드러난 지점을 클릭한다', () =>
  withController('/iframe-ancestor-covered-host', async ({ page, ctl }) => {
    const frame = page.frameLocator('#anc-frame');

    const fullCovered = await ctl.click(TAB_ID, { ref: '50' });
    assert.equal(fullCovered.ok, false, JSON.stringify(fullCovered));
    assert.equal(fullCovered.reason, 'covered', JSON.stringify(fullCovered));
    assert.equal(await frame.locator('body').evaluate((b) => b.dataset.ancFull || ''), '');

    const partialCovered = await ctl.click(TAB_ID, { ref: '51' });
    assert.equal(partialCovered.ok, true, JSON.stringify(partialCovered));
    assert.equal(await frame.locator('body').evaluate((b) => b.dataset.ancPartial), '1');
  }),
);

run('상위 문서 고정 헤더가 같은 출처 iframe 안 체크박스를 가려도 연결된 label이 보이면 label을 눌러 토글되고, label까지 가려지면 covered를 반환한다', () =>
  withController('/iframe-ancestor-label-host', async ({ page, ctl }) => {
    const frame = page.frameLocator('#label-frame');

    const visibleRes = await ctl.click(TAB_ID, { ref: '1' });
    assert.equal(visibleRes.ok, true, JSON.stringify(visibleRes));
    assert.equal(await frame.locator('#cb-visible-label').isChecked(), true);

    const coveredRes = await ctl.click(TAB_ID, { ref: '2' });
    assert.equal(coveredRes.ok, false, JSON.stringify(coveredRes));
    assert.equal(coveredRes.reason, 'covered', JSON.stringify(coveredRes));
    assert.equal(await frame.locator('#cb-covered-label').isChecked(), false);
  }),
);

run('상위 문서 고정 헤더가 같은 출처 iframe 안 체크박스를 가려도 for= 로 연결된 형제 label이 보이면 label을 눌러 토글되고, label까지 가려지면 covered를 반환한다', () =>
  withController('/iframe-ancestor-for-label-host', async ({ page, ctl }) => {
    const frame = page.frameLocator('#for-label-frame');

    const visibleRes = await ctl.click(TAB_ID, { ref: '1' });
    assert.equal(visibleRes.ok, true, JSON.stringify(visibleRes));
    assert.equal(await frame.locator('#cb-visible-for').isChecked(), true);

    const coveredRes = await ctl.click(TAB_ID, { ref: '2' });
    assert.equal(coveredRes.ok, false, JSON.stringify(coveredRes));
    assert.equal(coveredRes.reason, 'covered', JSON.stringify(coveredRes));
    assert.equal(await frame.locator('#cb-covered-for').isChecked(), false);
  }),
);

run('input[type=range], canvas, select[multiple]는 아래쪽이 드러나도 중심이 가려지면 우회 클릭하지 않고 covered를 반환한다', () =>
  withController('/fixed-header-position-sensitive', async ({ page, ctl }) => {
    const rangeRes = await ctl.click(TAB_ID, { ref: '38' });
    assert.equal(rangeRes.ok, false, JSON.stringify(rangeRes));
    assert.equal(rangeRes.reason, 'covered', JSON.stringify(rangeRes));
    assert.equal(await page.evaluate(() => document.getElementById('range-slider').value), '50');

    const canvasRes = await ctl.click(TAB_ID, { ref: '39' });
    assert.equal(canvasRes.ok, false, JSON.stringify(canvasRes));
    assert.equal(canvasRes.reason, 'covered', JSON.stringify(canvasRes));
    assert.equal(await page.evaluate(() => document.body.dataset.canvasClicked || ''), '');

    const selectRes = await ctl.click(TAB_ID, { ref: '40' });
    assert.equal(selectRes.ok, false, JSON.stringify(selectRes));
    assert.equal(selectRes.reason, 'covered', JSON.stringify(selectRes));
    assert.deepEqual(
      await page.evaluate(() => Array.from(document.getElementById('multi-select').selectedOptions, (o) => o.value)),
      ['C'],
    );

    const roleCanvasRes = await ctl.click(TAB_ID, { ref: '49' });
    assert.equal(roleCanvasRes.ok, false, JSON.stringify(roleCanvasRes));
    assert.equal(roleCanvasRes.reason, 'covered', JSON.stringify(roleCanvasRes));
    assert.equal(await page.evaluate(() => document.body.dataset.roleCanvasClicked || ''), '');
  }),
);

run('허용 목록 요소(a[href], summary, input[type=submit], 라벨 없는 checkbox, div[role=button], div[role=switch])는 중심이 가려져도 우회 클릭되고 a(no href)와 role=slider는 covered를 유지한다', () =>
  withController('/fixed-header-allowlist', async ({ page, ctl }) => {
    const linkRes = await ctl.click(TAB_ID, { ref: '41' });
    assert.equal(linkRes.ok, true, JSON.stringify(linkRes));
    assert.equal(await page.evaluate(() => document.body.dataset.link), '1');

    const plainAnchorRes = await ctl.click(TAB_ID, { ref: '42' });
    assert.equal(plainAnchorRes.ok, false, JSON.stringify(plainAnchorRes));
    assert.equal(plainAnchorRes.reason, 'covered', JSON.stringify(plainAnchorRes));
    assert.equal(await page.evaluate(() => document.body.dataset.plainAnchor || ''), '');

    const summaryRes = await ctl.click(TAB_ID, { ref: '43' });
    assert.equal(summaryRes.ok, true, JSON.stringify(summaryRes));
    assert.equal(await page.evaluate(() => document.body.dataset.summary), '1');

    const submitRes = await ctl.click(TAB_ID, { ref: '44' });
    assert.equal(submitRes.ok, true, JSON.stringify(submitRes));
    assert.equal(await page.evaluate(() => document.body.dataset.submit), '1');

    const checkboxRes = await ctl.click(TAB_ID, { ref: '45' });
    assert.equal(checkboxRes.ok, true, JSON.stringify(checkboxRes));
    assert.equal(await page.evaluate(() => document.getElementById('allow-checkbox').checked), true);

    const roleBtnRes = await ctl.click(TAB_ID, { ref: '46' });
    assert.equal(roleBtnRes.ok, true, JSON.stringify(roleBtnRes));
    assert.equal(await page.evaluate(() => document.body.dataset.roleBtn), '1');

    const roleSliderRes = await ctl.click(TAB_ID, { ref: '47' });
    assert.equal(roleSliderRes.ok, false, JSON.stringify(roleSliderRes));
    assert.equal(roleSliderRes.reason, 'covered', JSON.stringify(roleSliderRes));
    assert.equal(await page.evaluate(() => document.body.dataset.roleSlider || ''), '');

    const roleSwitchRes = await ctl.click(TAB_ID, { ref: '48' });
    assert.equal(roleSwitchRes.ok, true, JSON.stringify(roleSwitchRes));
    assert.equal(await page.evaluate(() => document.body.dataset.roleSwitch), '1');
  }),
);

run('opacity 0인 상위 요소 안의 체크박스는 여전히 관찰 목록에서 빠진다', () =>
  withController('/hidden-wrapper', async ({ ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.ok(snapshot.interactiveElements.some((el) => el.text === '보임'), '보이는 버튼이 목록에 없다');
    assert.equal(snapshot.interactiveElements.some((el) => el.role === 'checkbox'), false, '투명 상위 요소 안의 체크박스가 목록에 올랐다');
  }),
);

const ARIA_STATE_CASES = [
  { path: '/aria-switch', label: '알림 받기', state: 'checked', kind: 'role="switch" aria-checked' },
  { path: '/aria-pressed', label: '굵게', state: 'pressed', kind: 'aria-pressed' },
  { path: '/aria-checkbox', label: '약관 동의', state: 'checked', kind: 'div role="checkbox" aria-checked' },
];

for (const { path: pagePath, label, state, kind } of ARIA_STATE_CASES) {
  run(`스냅샷 캐시: 클릭으로 ${kind} 상태가 바뀌면 캐시 대신 바뀐 관찰을 돌려준다`, () =>
    withController(pagePath, async ({ ctl }) => {
      const before = await ctl.takeSnapshot(TAB_ID, { vision: false });
      const control = before.interactiveElements.find((el) => el.text === label);
      assert.ok(control, `관찰에 ${label} 요소가 없음`);
      assert.ok(!control.state.split(',').includes(state), `클릭 전부터 ${state} 상태임: ${control.state}`);

      const clicked = await ctl.click(TAB_ID, { ref: control.ref });
      assert.equal(clicked.ok, true);
      await ctl.waitForSettle(TAB_ID);

      const after = await ctl.takeSnapshot(TAB_ID, { vision: false });
      const toggled = after.interactiveElements.find((el) => el.text === label);
      assert.ok(toggled.state.split(',').includes(state), `클릭 뒤 관찰에 ${state} 상태가 없음: ${toggled.state}`);
      assert.notEqual(pageSignature(after), pageSignature(before), '상태가 바뀌었는데 페이지 서명이 같다');
    }),
  );
}

run('관찰 상태: 접힘·정렬·혼합 선택·현재 위치·입력 오류가 관찰 줄에 보인다', () =>
  withController('/aria-state-extra', async ({ ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const rows = formatObservationLines(snapshot.interactiveElements);
    assert.match(rows, /treeitem "docs" collapsed/, rows);
    assert.match(rows, /treeitem "src" expanded/, rows);
    assert.match(rows, /"Advanced options" collapsed/, rows);
    assert.match(rows, /"Notes" expanded/, rows);
    assert.match(rows, /columnheader "Name" sort=ascending/, rows);
    assert.match(rows, /checkbox "Select all" mixed/, rows);
    assert.match(rows, /link "Home" current=page/, rows);
    assert.match(rows, /textbox "Email" invalid/, rows);
  }),
);

run('관찰 상태: readonly·required 입력과 ARIA 속성이 관찰 줄에 보이고 잠금 전환이 페이지 서명을 바꾼다', () =>
  withController('/form-constraints', async ({ ctl }) => {
    const before = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const byId = (id) => before.interactiveElements.find((el) => el.id === id);
    assert.match(byId('ro').state, /readonly/, JSON.stringify(byId('ro')));
    assert.match(byId('rq').state, /required/, JSON.stringify(byId('rq')));
    assert.match(byId('ar').state, /readonly/, JSON.stringify(byId('ar')));
    assert.match(byId('ax').state, /required/, JSON.stringify(byId('ax')));
    const rows = formatObservationLines(before.interactiveElements);
    assert.match(rows, /textbox "주문 번호"[^\n]*readonly/, rows);
    assert.match(rows, /textbox "이메일"[^\n]*required/, rows);

    const toggle = byId('tg');
    assert.ok(toggle, '관찰에 잠금 전환 버튼이 없음');
    const clicked = await ctl.click(TAB_ID, { ref: toggle.ref });
    assert.equal(clicked.ok, true, JSON.stringify(clicked));
    await ctl.waitForSettle(TAB_ID);

    const after = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const unlocked = after.interactiveElements.find((el) => el.id === 'ro');
    assert.ok(!unlocked.state.includes('readonly'), unlocked.state);
    assert.notEqual(pageSignature(after), pageSignature(before), 'readonly 전환 뒤 페이지 서명이 같다');
  }),
);

run('비활성 컨트롤은 관찰에 disabled로 보이고 클릭은 실패로 보고된다', () =>
  withController('/disabled-click', async ({ page, ctl }) => {
    const before = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const byId = (id, snapshot = before) => snapshot.interactiveElements.find((el) => el.id === id);
    const rows = formatObservationLines(before.interactiveElements);
    for (const [id, label] of [['pay', 'Pay now'], ['go', 'Continue'], ['locked', 'Locked'], ['aria', 'Blocked']]) {
      assert.match(byId(id).state, /disabled/, `${id}: ${byId(id).state}`);
      assert.match(rows, new RegExp(`button "${label}"[^\\n]*disabled`), rows);
    }
    assert.equal(await page.locator('#pay').evaluate((el) => el.disabled), false);
    assert.equal(await page.locator('#pay').evaluate((el) => el.matches(':disabled')), true);
    assert.doesNotMatch(byId('legend').state, /disabled/, byId('legend').state);
    assert.doesNotMatch(rows, /button "Edit label"[^\n]*disabled/, rows);
    assert.doesNotMatch(byId('ok').state, /disabled/);

    for (const id of ['pay', 'go', 'locked', 'aria']) {
      const clicked = await ctl.click(TAB_ID, { ref: byId(id).ref });
      assert.deepEqual(
        { ok: clicked.ok, reason: clicked.reason },
        { ok: false, reason: 'disabled' },
        `${id}: ${JSON.stringify(clicked)}`,
      );
    }
    assert.deepEqual(await page.evaluate(() => document.body.dataset.clicked || ''), '');

    const legend = await ctl.click(TAB_ID, { ref: byId('legend').ref });
    assert.equal(legend.ok, true, JSON.stringify(legend));
    assert.equal(await page.evaluate(() => document.body.dataset.clicked), 'legend');
    const enabled = await ctl.click(TAB_ID, { ref: byId('ok').ref });
    assert.equal(enabled.ok, true, JSON.stringify(enabled));
    assert.equal(await page.evaluate(() => document.body.dataset.clicked), 'ok');

    const unlocked = await ctl.click(TAB_ID, { ref: byId('unlock').ref });
    assert.equal(unlocked.ok, true, JSON.stringify(unlocked));
    const after = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.doesNotMatch(byId('pay', after).state, /disabled/, byId('pay', after).state);
    assert.notEqual(pageSignature(after), pageSignature(before), 'fieldset 비활성 해제가 캐시된 관찰에 반영되지 않음');
    const paid = await ctl.click(TAB_ID, { ref: byId('pay', after).ref });
    assert.equal(paid.ok, true, JSON.stringify(paid));
    assert.equal(await page.evaluate(() => document.body.dataset.clicked), 'pay');
  }),
);

run('조상의 aria-disabled는 하위 컨트롤을 막고 그룹을 활성화하면 새 상태를 반영한다', () =>
  withController('/disabled-click', async ({ page, ctl }) => {
    const before = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const byId = (id, snapshot = before) => snapshot.interactiveElements.find((el) => el.id === id);
    const rows = formatObservationLines(before.interactiveElements);
    assert.match(byId('aria-group-pay').state, /disabled/, byId('aria-group-pay').state);
    assert.match(rows, /button "Grouped blocked"[^\n]*disabled/, rows);
    assert.doesNotMatch(byId('aria-group-exempt').state, /disabled/, byId('aria-group-exempt').state);
    assert.doesNotMatch(byId('ok').state, /disabled/, byId('ok').state);
    assert.equal(await page.locator('#aria-group-pay').evaluate((el) => el.disabled), false);
    assert.equal(await page.locator('#aria-group-pay').evaluate((el) => el.getAttribute('aria-disabled')), null);

    const blocked = await ctl.click(TAB_ID, { ref: byId('aria-group-pay').ref });
    assert.deepEqual(
      { ok: blocked.ok, reason: blocked.reason },
      { ok: false, reason: 'disabled' },
      JSON.stringify(blocked),
    );
    assert.deepEqual(await page.evaluate(() => document.body.dataset.clicked || ''), '');

    const exempt = await ctl.click(TAB_ID, { ref: byId('aria-group-exempt').ref });
    assert.equal(exempt.ok, true, JSON.stringify(exempt));
    assert.equal(await page.evaluate(() => document.body.dataset.clicked), 'aria-group-exempt');
    const separate = await ctl.click(TAB_ID, { ref: byId('ok').ref });
    assert.equal(separate.ok, true, JSON.stringify(separate));
    assert.equal(await page.evaluate(() => document.body.dataset.clicked), 'ok');

    const unlocked = await ctl.click(TAB_ID, { ref: byId('aria-unlock').ref });
    assert.equal(unlocked.ok, true, JSON.stringify(unlocked));
    const after = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.doesNotMatch(byId('aria-group-pay', after).state, /disabled/, byId('aria-group-pay', after).state);
    assert.notEqual(pageSignature(after), pageSignature(before), 'aria-disabled 그룹 활성화가 캐시된 관찰에 반영되지 않음');
    const paid = await ctl.click(TAB_ID, { ref: byId('aria-group-pay', after).ref });
    assert.equal(paid.ok, true, JSON.stringify(paid));
    assert.equal(await page.evaluate(() => document.body.dataset.clicked), 'aria-group-pay');
  }),
);

run('스냅샷 캐시: 역할도 조작 요소도 없는 본문 패널이 표시 전환되면 캐시 대신 바뀐 본문을 돌려준다', () =>
  withController('/text-panels', async ({ ctl }) => {
    const before = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.ok(before.visibleText.includes('무료 체험 14일'), before.visibleText);
    const tab = before.interactiveElements.find((el) => el.text === '가격');
    assert.ok(tab, '관찰에 가격 탭이 없음');

    const clicked = await ctl.click(TAB_ID, { ref: tab.ref });
    assert.equal(clicked.ok, true);
    await ctl.waitForSettle(TAB_ID);

    const after = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.ok(after.visibleText.includes('월 29,000원부터 시작'), after.visibleText);
    assert.ok(!after.visibleText.includes('무료 체험 14일'), after.visibleText);
    assert.notEqual(pageSignature(after), pageSignature(before), '보이는 본문이 바뀌었는데 페이지 서명이 같다');
  }),
);

run('스냅샷 캐시: placeholder만 바뀌어도 캐시 대신 새 관찰을 돌려준다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<input id="q" placeholder="Search">');
    const before = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.equal(before.interactiveElements.find((el) => el.id === 'q')?.placeholder, 'Search');
    const cachedFingerprint = ctl.cachedFingerprint;
    assert.ok(cachedFingerprint);

    await page.evaluate(() => {
      document.getElementById('q').setAttribute('placeholder', 'Find products');
    });

    const after = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.equal(after.interactiveElements.find((el) => el.id === 'q')?.placeholder, 'Find products');
    assert.notEqual(ctl.cachedFingerprint, cachedFingerprint);
    assert.notEqual(pageSignature(after), pageSignature(before));
  }),
);

run('스냅샷 캐시와 스톨 판정: 본문과 좌표가 같아도 이름, 옵션 표시명, 혼합 체크 상태가 바뀌면 갱신한다 (#1784)', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const prefix = 'a'.repeat(45);
    await page.setContent(`
      <span id="first" hidden>${prefix} old</span><span id="second" hidden>${prefix} new</span>
      <button id="save" aria-labelledby="first">Save</button>
      <select id="status" style="width:150px"><option value="open">Open</option><option value="closed">Closed</option></select>
      <button id="aria-check" role="checkbox" aria-checked="false">All</button>
      <input id="native-check" type="checkbox" checked>
    `);
    const snapshot = () => ctl.takeSnapshot(TAB_ID, { vision: false });
    const element = (observation, id) => observation.interactiveElements.find((item) => item.id === id);
    for (const [id, field, beforeValue, afterValue, mutate] of [
      ['save', 'ariaLabel', `${prefix} old`, `${prefix} new`, (el) => el.setAttribute('aria-labelledby', 'second')],
      ['status', 'options', ['Open', 'Closed'], ['Open', 'Archived'], (el) => { el.options[1].label = 'Archived'; }],
      ['status', 'value', 'Open', 'Active', (el) => { el.options[0].label = 'Active'; }],
      ['aria-check', 'state', '', 'mixed', (el) => el.setAttribute('aria-checked', 'mixed')],
      ['native-check', 'state', 'checked', 'mixed', (el) => { el.indeterminate = true; }],
    ]) {
      const before = await snapshot();
      const fingerprint = ctl.cachedFingerprint;
      assert.ok(fingerprint);
      assert.deepEqual(element(before, id)[field], beforeValue);
      await page.locator(`#${id}`).evaluate(mutate);
      const after = await snapshot();
      assert.equal(after.visibleText, before.visibleText);
      assert.deepEqual(element(after, id).rect, element(before, id).rect);
      assert.deepEqual(element(after, id)[field], afterValue);
      assert.notEqual(ctl.cachedFingerprint, fingerprint);
      assert.notEqual(pageSignature(after), pageSignature(before));
      assert.notEqual(stallSignature(after), stallSignature(before));
      assert.strictEqual((await snapshot()).interactiveElements, after.interactiveElements);
    }
  }),
);

run('스톨 판정: title·alt 단독 변화와 일반 th aria-sort 변화를 감지하고 th는 관찰에 추가하지 않는다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
      <button id="save-btn" title="Save draft">Save</button>
      <input id="logo-image" type="image" alt="Old logo" style="width:24px;height:24px">
      <table><thead><tr><th id="col-name" aria-sort="ascending">Name</th></tr></thead><tbody><tr><td>Alice</td></tr></tbody></table>
    `);
    const initial = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.equal(initial.interactiveElements.find((el) => el.id === 'save-btn')?.title, 'Save draft');
    assert.equal(initial.interactiveElements.find((el) => el.id === 'logo-image')?.alt, 'Old logo');
    assert.equal(initial.interactiveElements.some((el) => el.tag === 'th'), false);
    const fp1 = ctl.cachedFingerprint;

    await page.evaluate(() => {
      document.getElementById('save-btn').setAttribute('title', 'Save and publish');
    });
    const afterTitle = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.equal(afterTitle.interactiveElements.find((el) => el.id === 'save-btn')?.title, 'Save and publish');
    assert.notEqual(ctl.cachedFingerprint, fp1);
    assert.notEqual(pageSignature(afterTitle), pageSignature(initial));
    assert.notEqual(stallSignature(afterTitle), stallSignature(initial));
    const fp2 = ctl.cachedFingerprint;

    await page.evaluate(() => {
      document.getElementById('logo-image').setAttribute('alt', 'New logo');
    });
    const afterAlt = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.equal(afterAlt.interactiveElements.find((el) => el.id === 'logo-image')?.alt, 'New logo');
    assert.notEqual(ctl.cachedFingerprint, fp2);
    assert.notEqual(pageSignature(afterAlt), pageSignature(afterTitle));
    assert.notEqual(stallSignature(afterAlt), stallSignature(afterTitle));
    const fp3 = ctl.cachedFingerprint;

    await page.evaluate(() => {
      document.getElementById('col-name').setAttribute('aria-sort', 'descending');
    });
    const afterSort = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.equal(afterSort.interactiveElements.some((el) => el.tag === 'th'), false);
    assert.notEqual(ctl.cachedFingerprint, fp3);
    assert.notEqual(pageSignature(afterSort), pageSignature(afterAlt));
    assert.notEqual(stallSignature(afterSort), stallSignature(afterAlt));
  }),
);

run('스톨 판정: 버튼과 링크 안 아이콘 이미지의 alt만 바뀌어도 페이지 변화로 감지한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
      <button id="save-btn"><img id="save-icon" alt="Save icon">Save</button>
      <a id="home-link" href="/home"><img id="home-icon" alt="Home icon">Home</a>
    `);
    const initial = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const saveBefore = initial.interactiveElements.find((el) => el.id === 'save-btn');
    assert.equal(saveBefore?.iconAlt, 'Save icon');
    const fp1 = ctl.cachedFingerprint;

    await page.evaluate(() => {
      document.getElementById('save-icon').setAttribute('alt', 'Save draft icon');
    });
    const afterSave = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const saveAfter = afterSave.interactiveElements.find((el) => el.id === 'save-btn');
    assert.equal(saveAfter?.iconAlt, 'Save draft icon');
    assert.equal(saveAfter?.ariaLabel, saveBefore?.ariaLabel);
    assert.notEqual(ctl.cachedFingerprint, fp1);
    assert.notEqual(pageSignature(afterSave), pageSignature(initial));
    assert.notEqual(stallSignature(afterSave), stallSignature(initial));
    const fp2 = ctl.cachedFingerprint;

    await page.evaluate(() => {
      document.getElementById('home-icon').setAttribute('alt', 'Home page icon');
    });
    const afterHome = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.equal(afterHome.interactiveElements.find((el) => el.id === 'home-link')?.iconAlt, 'Home page icon');
    assert.notEqual(ctl.cachedFingerprint, fp2);
    assert.notEqual(pageSignature(afterHome), pageSignature(afterSave));
    assert.notEqual(stallSignature(afterHome), stallSignature(afterSave));
  }),
);

run('스톨 판정: 숨겨진 아이콘 이미지는 alt가 바뀌어도 무시하고, 상한 5개는 보이는 이미지만 센다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
      <button id="icon-btn">
        <img id="hidden-1" alt="Slide 1" style="display:none">
        <img id="hidden-2" alt="Slide 2" hidden>
        <img id="hidden-3" alt="Slide 3" aria-hidden="true" style="width:16px;height:16px">
        <img id="hidden-4" alt="Slide 4" style="width:0;height:0">
        <img id="hidden-5" alt="Slide 5" style="visibility:hidden;width:16px;height:16px">
        <img id="cart-icon" alt="Cart icon" style="width:16px;height:16px">Cart
      </button>
    `);
    const initial = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.equal(initial.interactiveElements.find((el) => el.id === 'icon-btn')?.iconAlt, 'Cart icon');
    const fp1 = ctl.cachedFingerprint;

    await page.evaluate(() => {
      for (let i = 1; i <= 5; i++) document.getElementById(`hidden-${i}`).setAttribute('alt', `Changed slide ${i}`);
    });
    const afterHidden = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.equal(afterHidden.interactiveElements.find((el) => el.id === 'icon-btn')?.iconAlt, 'Cart icon');
    assert.equal(ctl.cachedFingerprint, fp1);
    assert.equal(stallSignature(afterHidden), stallSignature(initial));
    const fp2 = ctl.cachedFingerprint;

    await page.evaluate(() => {
      document.getElementById('cart-icon').setAttribute('alt', 'Cart page icon');
    });
    const afterCart = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.equal(afterCart.interactiveElements.find((el) => el.id === 'icon-btn')?.iconAlt, 'Cart page icon');
    assert.notEqual(ctl.cachedFingerprint, fp2);
    assert.notEqual(stallSignature(afterCart), stallSignature(afterHidden));
  }),
);

run('스톨 판정: overflow로 잘려 화면에 없는 아이콘 이미지는 alt가 바뀌어도 무시하고, 보이는 이미지만 기록한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
      <button id="carousel-btn">Visible text<span style="display:block;overflow:hidden;width:40px;height:20px;white-space:nowrap"><img id="slide-a" alt="Slide A" style="width:40px;height:20px"><img id="slide-b" alt="Slide B" style="position:relative;left:200px;width:40px;height:20px"></span></button>
    `);
    const initial = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.equal(initial.interactiveElements.find((el) => el.id === 'carousel-btn')?.iconAlt, 'Slide A');
    const fp1 = ctl.cachedFingerprint;

    await page.evaluate(() => {
      document.getElementById('slide-b').setAttribute('alt', 'Slide B changed');
    });
    const afterClipped = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.equal(afterClipped.interactiveElements.find((el) => el.id === 'carousel-btn')?.iconAlt, 'Slide A');
    assert.equal(ctl.cachedFingerprint, fp1);
    assert.equal(stallSignature(afterClipped), stallSignature(initial));
    const fp2 = ctl.cachedFingerprint;

    await page.evaluate(() => {
      document.getElementById('slide-a').setAttribute('alt', 'Slide A changed');
    });
    const afterVisible = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.equal(afterVisible.interactiveElements.find((el) => el.id === 'carousel-btn')?.iconAlt, 'Slide A changed');
    assert.notEqual(ctl.cachedFingerprint, fp2);
    assert.notEqual(stallSignature(afterVisible), stallSignature(afterClipped));
  }),
);

run('스톨 판정: overflow로 잘린 아이콘 이미지는 DOM 순서가 앞서도 상한 5개를 차지하지 않는다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
      <button id="icon-btn"><span style="display:block;overflow:hidden;width:40px;height:20px;white-space:nowrap"><img alt="Slide 1" style="position:relative;left:200px;width:40px;height:20px"><img alt="Slide 2" style="position:relative;left:200px;width:40px;height:20px"><img alt="Slide 3" style="position:relative;left:200px;width:40px;height:20px"><img alt="Slide 4" style="position:relative;left:200px;width:40px;height:20px"><img alt="Slide 5" style="position:relative;left:200px;width:40px;height:20px"></span><img id="cart-icon" alt="Cart icon" style="width:16px;height:16px">Cart</button>
    `);
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.equal(snapshot.interactiveElements.find((el) => el.id === 'icon-btn')?.iconAlt, 'Cart icon');
  }),
);

run('스냅샷 스크러빙: title과 alt의 저장된 비밀 값도 placeholder처럼 가린다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
      <button id="btn" title="Hint sec-value-1">Go</button>
      <a id="lnk" href="/home" alt="Logo sec-value-1">Home</a>
      <input id="inp" placeholder="Enter sec-value-1">
      <button id="icon-btn"><img alt="Icon sec-value-1">Go</button>
    `);
    const raw = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const snap = scrubSnapshotOutput(raw, ['sec-value-1']);
    assert.equal(snap.interactiveElements.find((el) => el.id === 'btn')?.title, 'Hint (filled, 11 chars)');
    assert.equal(snap.interactiveElements.find((el) => el.id === 'lnk')?.alt, 'Logo (filled, 11 chars)');
    assert.equal(snap.interactiveElements.find((el) => el.id === 'inp')?.placeholder, 'Enter (filled, 11 chars)');
    assert.equal(snap.interactiveElements.find((el) => el.id === 'icon-btn')?.iconAlt, 'Icon (filled, 11 chars)');
  }),
);

run('라벨은 연결된 컨트롤에만 적용하고 내부 링크·버튼 이름을 보존한다', () =>
  withController('/label-links', async ({ ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const byId = (id) => snapshot.interactiveElements.find((el) => el.id === id);
    assert.equal(byId('agree').ariaLabel, '서비스 이용약관 및 개인정보 처리방침에 동의합니다.');
    assert.equal(byId('query').ariaLabel, '검색어:');
    assert.equal(byId('unrelated').ariaLabel, '별도 입력');
    for (const [id, name] of [['terms', '이용약관'], ['privacy', '개인정보 처리방침'], ['clear', '지우기'], ['help', '도움말'], ['only-button', '단독 버튼']]) {
      assert.equal(byId(id).ariaLabel, '');
      assert.equal(byId(id).text, name);
      assert.ok(formatObservationLines([byId(id)]).includes(`"${name}"`));
    }
  }),
);

run('aria-labelledby는 임베드된 입력값과 선택 옵션을 포함하고 민감 값은 마스킹한다', () =>
  withController('/label-links', async ({ page, ctl }) => {
    await page.setContent(`<span id="ship">Ship to <input value="Seoul" aria-label="City"> today</span><button id="go" aria-labelledby="ship">Go</button>
<span id="pick">Color <select><option value="blue-code" selected>Blue</option><option>Red</option></select> finish</span><button id="apply" aria-labelledby="pick">Apply</button>
<span id="secret">Use <input type="password" value="secret-value"> now</span><button id="use" aria-labelledby="secret">Use</button>
<input id="direct" value="Busan"><button id="direct-button" aria-labelledby="direct">Direct</button>`);
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const byId = (id) => snapshot.interactiveElements.find((el) => el.id === id);
    assert.equal(byId('go').ariaLabel, 'Ship to Seoul today');
    assert.equal(byId('apply').ariaLabel, 'Color Blue finish');
    assert.equal(byId('use').ariaLabel, 'Use (filled, 12 chars) now');
    assert.equal(byId('direct-button').ariaLabel, 'Busan');
    assert.ok(!snapshot.visibleText.includes('Seoul'));
    assert.ok(!snapshot.visibleText.includes('Blue'));
    assert.ok(!JSON.stringify(snapshot).includes('secret-value'));
    console.log(formatObservationLines([byId('go'), byId('apply'), byId('use')]));
  }),
);

run('aria-labelledby는 일부 칸에만 힌트가 있는 OTP 그룹과 순환 참조를 안전하게 마스킹한다', () =>
  withController('/label-links', async ({ page, ctl }) => {
    await page.setContent(`<span id="otp"><input maxlength="1" value="1" autocomplete="one-time-code"><input maxlength="1" value="2"><input maxlength="1" value="3"></span>
<button id="confirm" aria-labelledby="otp">확인</button>
<span id="cycle">PIN <input maxlength="1" value="4" aria-labelledby="cycle"><input maxlength="1" value="5" aria-labelledby="cycle"></span>
<button id="cycle-confirm" aria-labelledby="cycle">확인</button>`);
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const byId = (id) => snapshot.interactiveElements.find((el) => el.id === id);
    assert.equal(byId('confirm').ariaLabel, '(filled, 1 chars) (filled, 1 chars) (filled, 1 chars)');
    assert.equal(byId('cycle-confirm').ariaLabel, 'PIN (filled, 1 chars) (filled, 1 chars)');
    for (const el of snapshot.interactiveElements.filter((el) => el.tag === 'input')) {
      assert.equal(el.value, '(filled, 1 chars)');
    }
    console.log(formatObservationLines([byId('confirm'), byId('cycle-confirm')]));
  }),
);

run('aria-labelledby는 숨김 컨트롤과 토글 값을 제외하고 이웃 값으로 민감도 판정을 바꾸지 않는다', () =>
  withController('/label-links', async ({ page, ctl }) => {
    await page.setContent(`<span id="pin-label">PIN <input id="neighbor" value="code"></span>
<input id="pin-field" aria-labelledby="pin-label" value="9876">
<span id="hidden-label">Total
<input value="display-secret" style="display:none">
<input value="hidden-secret" hidden>
<input value="aria-secret" aria-hidden="true">
<input value="visibility-secret" style="visibility:hidden">
<span hidden><input value="ancestor-secret"></span>
<input type="checkbox" value="toggle-secret" checked>
<input type="radio" value="radio-secret" checked>
</span><button id="hidden-button" aria-labelledby="hidden-label">Go</button>`);
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const byId = (id) => snapshot.interactiveElements.find((el) => el.id === id);
    assert.equal(byId('pin-field').value, '(filled, 4 chars)');
    assert.equal(byId('hidden-button').ariaLabel, 'Total');
    const read = await ctl.readText(TAB_ID, { ref: byId('pin-field').ref });
    assert.equal(read.ok, true);
    assert.ok(read.detail.endsWith('\n(filled, 4 chars)'), read.detail);
    console.log(formatObservationLines([byId('pin-field'), byId('hidden-button')]));
  }),
);

run('find_search: label for·감싼 label·aria-labelledby·열린 shadow root의 검색 입력을 찾는다', async () => {
  for (const [route, label] of [['/search-label-for', 'Search products'], ['/search-label-wrap', 'Search'], ['/search-labelledby', 'Search the store'], ['/search-shadow', 'Site search']]) {
    await withController(route, async ({ ctl }) => {
      await ctl.takeSnapshot(TAB_ID, { vision: false });
      const result = await ctl.findSearch(TAB_ID);
      assert.equal(result.ok, true, route);
      assert.ok(result.detail.startsWith('searchable=true'), `${route}: ${result.detail}`);
      assert.ok(/field ref=[1-9]\d* hidden=false/.test(result.detail), `${route}: ${result.detail}`);
      assert.ok(result.detail.includes(`"${label}"`), `${route}: ${result.detail}`);
    });
  }
});

run('find_search: 입력창을 만들기 전에는 검색 버튼을, 연 뒤에는 편집 가능한 검색창을 찾는다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
      <button id="open" aria-label="검색 열기">⌕</button>
      <button>메뉴</button>
      <div role="searchbox">편집 불가</div>
      <input type="search" hidden>
      <div id="panel"></div>
      <script>
        document.querySelector('#open').onclick = () => {
          document.querySelector('#panel').innerHTML = '<div role="searchbox" contenteditable aria-label="상품 검색"></div>';
        };
      </script>
    `);
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const closed = await ctl.findSearch(TAB_ID);
    assert.equal(closed.ok, true);
    assert.match(closed.detail, /^searchable=true\ntoggle ref=[1-9]\d* "검색 열기"$/);
    await page.getByRole('button', { name: '검색 열기' }).click();
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const open = await ctl.findSearch(TAB_ID);
    assert.equal(open.ok, true);
    assert.match(open.detail, /^searchable=true\nfield ref=[1-9]\d* hidden=false "상품 검색"$/);
  }),
);

run('find_search: 최상위 문서에 검색 입력이 없으면 자식 프레임의 검색 입력을 찾고 프레임을 표시한다', () =>
  withController('/search-frame-host', async ({ ctl }) => {
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const result = await ctl.findSearch(TAB_ID);
    assert.equal(result.ok, true);
    assert.ok(result.detail.includes('frame sessionId='), result.detail);
    assert.ok(/field ref=[1-9]\d* hidden=false "Search"/.test(result.detail), result.detail);
  }),
);

run('find_search: 읽기 상한 안의 교차 출처 프레임에서 검색 칸을 찾는다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await showSearchCapFrames(page, MAX_CHILD_FRAMES);
    const result = await ctl.findSearch(TAB_ID);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok(result.detail.startsWith('searchable=true'), result.detail);
    assert.ok(result.detail.includes('"Site search"'), result.detail);
    assert.equal(result.unreadFrames, undefined, JSON.stringify(result));
    assert.ok(!result.detail.includes('읽지 못한 프레임'), result.detail);
  }),
);

run('find_search: 읽기 상한 밖 프레임의 검색 칸을 없음으로 단정하지 않고 읽지 못한 프레임을 알린다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const origin = await showSearchCapFrames(page, MAX_CHILD_FRAMES + 1);
    const missed = `${origin}/search-cap-target`;
    const result = await ctl.findSearch(TAB_ID);
    const found = await ctl.find(TAB_ID, { query: 'Site search' });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.reason, 'not_found');
    assert.ok(!result.detail.includes('no search box'), result.detail);
    assert.ok(!result.detail.includes('searchable=false'), result.detail);
    assert.ok(result.detail.includes('읽지 못한 프레임'), result.detail);
    assert.ok(result.detail.includes(missed), result.detail);
    assert.ok(result.unreadFrames?.includes(missed), JSON.stringify(result));
    assert.equal(found.ok, false, JSON.stringify(found));
    assert.deepStrictEqual(result.unreadFrames, found.unreadFrames);
    assert.equal(result.detail, found.detail);
  }),
);

run('큰 select의 옵션은 본문과 이름에서 제외하고 선택값·개수·실패 후보를 제공한다', () =>
  withController('/large-select', async ({ ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.ok(snapshot.visibleText.includes('By continuing you accept the Terms of Service.'));
    assert.ok(snapshot.visibleText.includes('Create account'));
    for (const text of ['Country name', 'Hidden suggestion', 'Choose', 'Seoul']) {
      assert.ok(!snapshot.visibleText.includes(text), snapshot.visibleText);
    }
    const country = snapshot.interactiveElements.find((el) => el.id === 'country');
    assert.equal(country.ariaLabel, 'Country');
    assert.equal(country.value, 'Country name 240');
    assert.equal(country.optionCount, 250);
    assert.equal(country.options.length, 8);
    assert.ok(country.options.includes('Country name 240'));
    assert.match(formatObservationLines([country]), /value="Country name 240".*\(\+242 more\)/);
    const state = snapshot.interactiveElements.find((el) => el.ariaLabel === 'State' && el.tag === 'select');
    assert.equal(state.value, 'Seoul');
    const unlabelled = snapshot.interactiveElements.find((el) => el.id === 'unlabelled');
    assert.equal(unlabelled.text, '');
    assert.equal(unlabelled.ariaLabel, '');
    const failure = await ctl.formInput(TAB_ID, { ref: country.ref, option: 'Korea' });
    assert.equal(failure.reason, 'option_not_found');
    assert.deepEqual(failure.detail.candidates[0], { label: 'Korea, Republic of', value: 'kr' });
    const broad = await ctl.formInput(TAB_ID, { ref: country.ref, option: 'Country name 24x' });
    assert.equal(broad.detail.candidates.length, 8);
    assert.equal(broad.detail.input, 'Country name 24x');
    assert.equal((await ctl.formInput(TAB_ID, { ref: country.ref, option: failure.detail.candidates[0].value })).ok, true);
  }),
);

run('form_input은 비활성 select와 fieldset에서 상속된 비활성 select를 거부한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
<select id="disabled" disabled><option value="a">A</option><option value="b">B</option></select>
<fieldset disabled><legend><select id="legend"><option value="a">A</option><option value="b">B</option></select></legend>
<select id="fieldset"><option value="a">A</option><option value="b">B</option></select></fieldset>
<script>
window.__selectEvents = [];
document.addEventListener('input', (event) => window.__selectEvents.push(event.target.id + ':input'));
document.addEventListener('change', (event) => window.__selectEvents.push(event.target.id + ':change'));
</script>`);
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refs = await readRefs(page);
    for (const id of ['disabled', 'fieldset']) {
      assert.deepEqual(await ctl.formInput(TAB_ID, { ref: refs[id], option: 'B' }), { ok: false, reason: 'not_editable' });
      assert.equal(await page.inputValue('#' + id), 'a');
    }
    assert.deepEqual(await page.evaluate(() => window.__selectEvents), []);
    assert.deepEqual(await ctl.formInput(TAB_ID, { ref: refs.legend, option: 'B' }), { ok: true, detail: 'value=b' });
    assert.equal(await page.inputValue('#legend'), 'b');
  }),
);

run('form_input은 비활성 옵션과 optgroup을 거부하고 실패 후보에서 제외한다', () =>
  withController('/disabled-select-options', async ({ page, ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const booking = snapshot.interactiveElements.find((el) => el.id === 'booking');
    for (const [option, value] of [
      ['sold-out', 'sold-out'],
      ['Unavailable afternoon', 'sold-out'],
      ['Sold out afternoon', 'sold-out'],
      ['closed', 'closed'],
      ['Unavailable evening', 'closed'],
    ]) {
      assert.deepEqual(await ctl.formInput(TAB_ID, { ref: booking.ref, option }), {
        ok: false, reason: 'option_disabled', detail: { input: option, value },
      });
      assert.equal(await page.locator('#booking').inputValue(), 'open');
      assert.deepEqual(await page.evaluate(() => window.__events), []);
    }
    const failure = await ctl.formInput(TAB_ID, { ref: booking.ref, option: 'Unavailable' });
    assert.equal(failure.reason, 'option_not_found');
    assert.deepEqual(failure.detail.candidates, []);
    const available = await ctl.formInput(TAB_ID, { ref: booking.ref, option: 'Available' });
    assert.deepEqual(available.detail.candidates, [
      { label: 'Available morning', value: 'open' },
      { label: 'Available night', value: 'late' },
    ]);
    assert.deepEqual(await ctl.formInput(TAB_ID, { ref: booking.ref, option: 'late' }), { ok: true, detail: 'value=late' });
    assert.equal(await page.locator('#booking').inputValue(), 'late');
    assert.deepEqual(await page.evaluate(() => window.__events), ['input', 'change']);
  }),
);

run('form_input은 비활성 옵션·optgroup과 동일한 label 또는 value를 가진 활성 옵션을 우선 선택한다', () =>
  withController('/disabled-select-options', async ({ page, ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const dup = snapshot.interactiveElements.find((el) => el.id === 'duplicate-options');
    assert.deepEqual(await ctl.formInput(TAB_ID, { ref: dup.ref, option: 'only-disabled' }), {
      ok: false, reason: 'option_disabled', detail: { input: 'only-disabled', value: 'only-disabled' },
    });
    assert.deepEqual(await ctl.formInput(TAB_ID, { ref: dup.ref, option: 'dup-value' }), { ok: true, detail: 'value=dup-value' });
    assert.equal(await page.locator('#duplicate-options').inputValue(), 'dup-value');
    assert.equal(await page.evaluate(() => document.querySelector('#duplicate-options').selectedOptions[0].text), 'Active duplicate value');
    assert.deepEqual(await ctl.formInput(TAB_ID, { ref: dup.ref, option: 'Shared label' }), { ok: true, detail: 'value=dup-label-active' });
    assert.equal(await page.locator('#duplicate-options').inputValue(), 'dup-label-active');
    assert.equal(await page.evaluate(() => document.querySelector('#duplicate-options').selectedOptions[0].text), 'Active duplicate label');
    assert.deepEqual(await ctl.formInput(TAB_ID, { ref: dup.ref, option: 'group-dup-value' }), { ok: true, detail: 'value=group-dup-value' });
    assert.equal(await page.locator('#duplicate-options').inputValue(), 'group-dup-value');
    assert.equal(await page.evaluate(() => document.querySelector('#duplicate-options').selectedOptions[0].text), 'Open group duplicate value');
    assert.deepEqual(await ctl.formInput(TAB_ID, { ref: dup.ref, option: 'Shared group label' }), { ok: true, detail: 'value=group-dup-label-active' });
    assert.equal(await page.locator('#duplicate-options').inputValue(), 'group-dup-label-active');
    assert.equal(await page.evaluate(() => document.querySelector('#duplicate-options').selectedOptions[0].text), 'Open group duplicate label');
    assert.deepEqual(await page.evaluate(() => window.__dupEvents), ['input', 'change', 'input', 'change', 'input', 'change', 'input', 'change']);
  }),
);

const OUTSIDE_MAIN_PHRASES = [
  '로그인 실패: 비밀번호가 올바르지 않습니다 (남은 시도 2회)',
  '상품 3개 · 합계 30,000원',
  '쿠키 정책에 동의하시겠습니까?',
  '고객센터 1588-0000',
];

run('main이 있어도 main 밖 알림·대화상자·사이드바·푸터 텍스트가 관찰과 read에 들어가고 알림이 먼저 온다', () =>
  withController('/outside-main', async ({ ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    for (const phrase of OUTSIDE_MAIN_PHRASES) {
      assert.ok(snapshot.visibleText.includes(phrase), `관찰에 없음: ${phrase}\n${snapshot.visibleText}`);
    }
    assert.ok(!snapshot.visibleText.includes('숨겨진 알림 문구'), '렌더되지 않은 알림이 섞임');
    const text = snapshot.visibleText;
    assert.ok(text.indexOf('로그인 실패') < text.indexOf('이메일'), '알림이 main보다 먼저 와야 한다');
    assert.ok(text.indexOf('쿠키 정책') < text.indexOf('이메일'), '대화상자가 main보다 먼저 와야 한다');
    assert.equal(text.split('로그인 실패').length - 1, 1, '알림 문구가 중복됨');

    const read = await ctl.readText(TAB_ID, {});
    assert.equal(read.ok, true);
    for (const phrase of OUTSIDE_MAIN_PHRASES) {
      assert.ok(read.detail.includes(phrase), `read에 없음: ${phrase}\n${read.detail}`);
    }
    assert.ok(!read.detail.includes('숨겨진 알림 문구'), 'read에 렌더되지 않은 알림이 섞임');
  }),
);

run('main 밖 알림·사이드바 문구가 바뀌면 관찰 텍스트와 페이지 서명이 바뀐다', () =>
  withController('/outside-main', async ({ page, ctl }) => {
    const before = await ctl.takeSnapshot(TAB_ID, { vision: false });
    await page.evaluate(() => {
      document.querySelector('[role="alert"]').textContent = '계정이 잠겼습니다. 30분 후 다시 시도하세요';
      document.querySelector('aside p').textContent = '상품 5개 · 합계 50,000원';
    });
    const after = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.ok(after.visibleText.includes('계정이 잠겼습니다'), after.visibleText);
    assert.ok(after.visibleText.includes('합계 50,000원'), after.visibleText);
    assert.notEqual(pageSignature(after), pageSignature(before), '문구가 바뀌었는데 서명이 같다');
  }),
);

run('긴 main과 긴 live 영역이 있어도 관찰 텍스트는 4000자 안이고 알림이 맨 앞에 온다', () =>
  withController('/long-main', async ({ ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.ok(snapshot.visibleText.length <= 4000, `길이 초과: ${snapshot.visibleText.length}`);
    assert.ok(snapshot.visibleText.startsWith('결제 실패: 카드 한도를 초과했습니다'), snapshot.visibleText.slice(0, 80));
    assert.ok(snapshot.visibleText.includes('본문 문장입니다. '.repeat(100).trim()), 'live 영역이 main 본문을 밀어냄');
  }),
);

run('스냅샷 캐시: 같은 출처 iframe 안의 변경은 이전 관찰을 재사용하지 않는다', () =>
  withController('/iframe-host', async ({ page, ctl }) => {
    const snapshots = countPageSnapshots(ctl);
    const frame = page.frames().find((candidate) => candidate !== page.mainFrame());
    assert.ok(frame, 'iframe이 로드되지 않았다');

    const first = await ctl.takeSnapshot(TAB_ID);
    assert.match(formatObservationLines(first.interactiveElements), /textbox "카드 번호"/);
    assert.match(formatObservationLines(first.interactiveElements), /button "결제"/);
    assert.equal(snapshots.count, 1);

    await ctl.takeSnapshot(TAB_ID);
    assert.equal(snapshots.count, 1, 'iframe이 그대로면 캐시를 재사용해야 한다');

    await frame.fill('#card', '4111 1111 1111 1111');
    const filled = await ctl.takeSnapshot(TAB_ID);
    assert.equal(snapshots.count, 2, 'iframe 입력값이 바뀌면 캐시를 쓰면 안 된다');
    assert.match(formatObservationLines(filled.interactiveElements), /textbox "카드 번호" value="\(filled, 19 chars\)"/);
    assert.ok(!JSON.stringify(filled).includes('4111 1111 1111 1111'), '카드번호 평문 노출');

    await frame.evaluate(() => {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.textContent = '다시 시도';
      document.body.appendChild(retry);
    });
    const added = await ctl.takeSnapshot(TAB_ID);
    assert.equal(snapshots.count, 3, 'iframe에 요소가 추가되면 캐시를 쓰면 안 된다');
    assert.match(formatObservationLines(added.interactiveElements), /button "다시 시도"/);

    await frame.evaluate(() => {
      document.getElementById('msg').textContent = '결제에 실패했습니다';
    });
    const messaged = await ctl.takeSnapshot(TAB_ID);
    assert.equal(snapshots.count, 4, 'iframe 문구가 바뀌면 캐시를 쓰면 안 된다');
    assert.ok(!messaged.visibleText.includes('카드 정보를 입력해 주세요'), messaged.visibleText);

    await ctl.takeSnapshot(TAB_ID);
    assert.equal(snapshots.count, 4, '변경이 멈추면 다시 캐시를 재사용해야 한다');
  }),
);

run('스냅샷 캐시: 같은 모습의 버튼 교체와 포커스 이동을 반영한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<button id="save">Save</button><input id="first" aria-label="First"><input id="second" aria-label="Second">');
    await page.locator('#first').focus();
    const snapshots = countPageSnapshots(ctl);
    const first = await ctl.takeSnapshot(TAB_ID);
    await ctl.takeSnapshot(TAB_ID);
    assert.equal(snapshots.count, 1);

    await page.locator('#save').evaluate((el) => { el.outerHTML = '<button id="save">Save</button>'; });
    const replaced = await ctl.takeSnapshot(TAB_ID);
    assert.equal(snapshots.count, 2);
    const button = replaced.interactiveElements.find((el) => el.text === 'Save');
    assert.notEqual(button.ref, first.interactiveElements.find((el) => el.text === 'Save').ref);
    assert.equal(await page.locator('#save').getAttribute('data-agy-ref'), String(button.ref));
    assert.match(replaced.interactiveElements.find((el) => el.ariaLabel === 'First').state, /\bfocused\b/);

    await ctl.takeSnapshot(TAB_ID);
    assert.equal(snapshots.count, 2);
    await page.locator('#second').focus();
    const focused = await ctl.takeSnapshot(TAB_ID);
    assert.equal(snapshots.count, 3);
    assert.doesNotMatch(focused.interactiveElements.find((el) => el.ariaLabel === 'First').state || '', /\bfocused\b/);
    assert.match(focused.interactiveElements.find((el) => el.ariaLabel === 'Second').state, /\bfocused\b/);
  }),
);

run('스냅샷 캐시: 같은 출처 iframe을 같은 URL로 다시 열면 현재 ref를 반환한다', () =>
  withController('/iframe-host', async ({ page, ctl }) => {
    const frame = page.frames().find((candidate) => candidate !== page.mainFrame());
    const snapshots = countPageSnapshots(ctl);
    await ctl.takeSnapshot(TAB_ID);
    await ctl.takeSnapshot(TAB_ID);
    assert.equal(snapshots.count, 1);

    await frame.goto(frame.url());
    assert.equal(await frame.locator('#pay').getAttribute('data-agy-ref'), null);
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    assert.equal(snapshots.count, 2);
    const button = snapshot.interactiveElements.find((el) => el.text === '결제');
    assert.equal(await frame.locator('#pay').getAttribute('data-agy-ref'), String(button.ref));
    await ctl.takeSnapshot(TAB_ID);
    assert.equal(snapshots.count, 2);
  }),
);

run('hidden cross-origin frames invalidate cached text among same-origin and blank frames', () =>
  withController('/iframe-cross-host', async ({ page, ctl }) => {
    const frame = page.frames().find((candidate) => candidate !== page.mainFrame());
    await page.evaluate(async () => {
      document.querySelector('iframe').style.display = 'none';
      for (let i = 0; i < 8; i += 1) {
        const child = document.createElement('iframe');
        const loaded = new Promise((resolve) => { child.onload = resolve; });
        if (i % 2) child.src = '/frame';
        document.body.appendChild(child);
        await loaded;
      }
    });
    const snapshots = countPageSnapshots(ctl);
    const first = await ctl.takeSnapshot(TAB_ID);
    await ctl.takeSnapshot(TAB_ID);
    assert.equal(snapshots.count, 1);
    await frame.evaluate(() => { document.getElementById('msg').textContent = 'hidden frame changed'; });
    const changed = await ctl.takeSnapshot(TAB_ID);
    assert.equal(snapshots.count, 2);
    assert.notEqual(changed.visibleText, first.visibleText);
    assert.match(changed.visibleText, /hidden frame changed/);
    await ctl.takeSnapshot(TAB_ID);
    assert.equal(snapshots.count, 2);
  }),
);

run('스냅샷 캐시: 교차 출처 iframe도 캐시하고 내부 변경과 탐색은 무효화한다', () =>
  withController('/iframe-cross-host', async ({ page, ctl }) => {
    const snapshots = countPageSnapshots(ctl);
    const frame = page.frames().find((candidate) => candidate !== page.mainFrame());
    assert.ok(frame, 'iframe이 로드되지 않았다');
    assert.notEqual(new URL(frame.url()).origin, new URL(page.url()).origin, '교차 출처 iframe이어야 한다');

    await ctl.takeSnapshot(TAB_ID);
    await ctl.takeSnapshot(TAB_ID);
    assert.equal(snapshots.count, 1, '변경되지 않은 교차 출처 iframe은 캐시를 재사용해야 한다');
    await frame.fill('#card', '4111');
    await ctl.takeSnapshot(TAB_ID);
    assert.equal(snapshots.count, 2, 'iframe 입력값 변경은 캐시를 무효화해야 한다');
    await frame.evaluate(() => {
      document.getElementById('msg').textContent = '결제에 실패했습니다';
      const button = document.createElement('button');
      button.textContent = '다시 시도';
      document.body.appendChild(button);
    });
    const changed = await ctl.takeSnapshot(TAB_ID);
    assert.equal(snapshots.count, 3);
    assert.match(changed.visibleText, /결제에 실패했습니다/);
    assert.ok(changed.interactiveElements.some((el) => el.text === '다시 시도'));
    await ctl.takeSnapshot(TAB_ID);
    assert.equal(snapshots.count, 3, '변경이 멈추면 다시 캐시해야 한다');
    await frame.goto(frame.url() + '?reloaded=1');
    await ctl.takeSnapshot(TAB_ID);
    assert.equal(snapshots.count, 4, 'iframe 탐색은 캐시를 무효화해야 한다');
    await frame.goto(frame.url());
    await ctl.takeSnapshot(TAB_ID);
    assert.equal(snapshots.count, 5, '같은 URL과 내용으로 새로고침해도 새 문서에 ref를 부여해야 한다');
    assert.ok(await frame.locator('#pay').getAttribute('data-agy-ref'));
    assert.ok(ctl.frameRefSlots.size > 0);
    ctl.resetSessionState();
    assert.equal(ctl.frameRefSlots.size, 0, '세션 재설정은 프레임 슬롯을 비워야 한다');
  }),
);

run('스냅샷 캐시: open shadow root 안의 같은 출처·교차 출처 iframe 본문 변경을 반영한다', () =>
  withController('/iframe-shadow-host', async ({ page, ctl }) => {
    const snapshots = countPageSnapshots(ctl);
    let snapshot = await ctl.takeSnapshot(TAB_ID);
    for (const [id, before, after] of [
      ['same-frame', 'Widget alpha', 'Widget bravo'],
      ['cross-frame', '카드 정보를 입력해 주세요', '결제에 실패했습니다'],
    ]) {
      assert.ok(snapshot.visibleText.includes(before), snapshot.visibleText);
      const count = snapshots.count;
      await ctl.takeSnapshot(TAB_ID);
      assert.equal(snapshots.count, count, 'iframe이 그대로면 캐시를 재사용해야 한다');

      await page.frameLocator(`#${id}`).locator('#msg').evaluate((el, text) => { el.textContent = text; }, after);
      snapshot = await ctl.takeSnapshot(TAB_ID);
      assert.equal(snapshots.count, count + 1, `${id} 본문이 바뀌면 다시 관찰해야 한다`);
      assert.ok(snapshot.visibleText.includes(after), snapshot.visibleText);
      assert.ok(!snapshot.visibleText.includes(before), snapshot.visibleText);
    }
    await ctl.takeSnapshot(TAB_ID);
    assert.equal(snapshots.count, 3, '변경이 멈추면 다시 캐시를 재사용해야 한다');
  }),
);

run('iframe 본문: 같은 출처 iframe의 글이 관찰 텍스트와 페이지 read에 프레임 머리글과 함께 들어간다', () =>
  withController('/iframe-host', async ({ ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    assert.match(snapshot.visibleText, /\[frame [^\]\n]*\/frame\]\n카드 정보를 입력해 주세요/, snapshot.visibleText);
    const read = await ctl.readText(TAB_ID, {});
    assert.equal(read.ok, true);
    assert.ok(read.detail.includes('카드 정보를 입력해 주세요'), `read에 iframe 본문이 없음\n${read.detail}`);
  }),
);

run('srcdoc iframe: 같은 출처는 한 번만 관찰하고 sandbox의 불투명 출처는 읽는다', async () => {
  for (const [path, framePath] of [['/srcdoc-host', false], ['/srcdoc-same-origin-sandbox-host', false], ['/srcdoc-sandbox-host', true]]) {
    await withController(path, async ({ page, ctl }) => {
      const snapshot = await ctl.takeSnapshot(TAB_ID);
      const buttons = snapshot.interactiveElements.filter((el) => el.text === 'Subscribe');
      assert.equal(buttons.length, 1, `${path}: Subscribe가 중복됨`);
      assert.equal(Boolean(buttons[0].frameId || buttons[0].sessionId), framePath, `${path}: 잘못된 프레임 경로`);
      assert.equal(snapshot.visibleText.split('Frame body text.').length - 1, 1, `${path}: 프레임 본문이 중복됨`);
      assert.equal(new Set(snapshot.interactiveElements.map((el) => el.ref)).size, snapshot.interactiveElements.length, `${path}: ref가 중복됨`);
      const clicked = await ctl.click(TAB_ID, buttons[0]);
      assert.equal(clicked.ok, true, JSON.stringify(clicked));
      assert.equal(await page.frameLocator('#f').locator('body').getAttribute('data-clicked'), '1', `${path}: 버튼 클릭 실패`);
      if (!framePath) {
        const tree = await ctl.sendCommand({ tabId: TAB_ID }, 'Page.getFrameTree', {});
        const frameId = tree.frameTree.childFrames[0].frame.id;
        const frameClick = await ctl.click(TAB_ID, { ref: buttons[0].ref, frameId });
        assert.equal(frameClick.ok, true, JSON.stringify(frameClick));
        assert.equal(await page.frameLocator('#f').locator('body').getAttribute('data-clicked'), '2', `${path}: 프레임 경로 클릭 좌표 오류`);
      }
    });
  }
});

run('iframe 본문: 같은 출처 iframe 안의 요소를 read {ref}와 find로 읽는다', () =>
  withController('/iframe-host', async ({ ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    const pay = snapshot.interactiveElements.find((el) => el.text === '결제');
    assert.ok(pay, 'iframe 버튼이 관찰에 없음');
    const read = await ctl.readText(TAB_ID, { ref: pay.ref, frameId: pay.frameId, sessionId: pay.sessionId });
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.ok(read.detail.includes('결제'), read.detail);

    const found = await ctl.find(TAB_ID, { query: '카드 번호' });
    assert.equal(found.ok, true, 'find가 iframe 안의 입력칸을 찾지 못함');
    const after = await ctl.takeSnapshot(TAB_ID);
    const tagged = after.interactiveElements.filter((el) => el.found);
    assert.deepEqual(tagged.map((el) => el.ariaLabel), ['카드 번호'], 'find가 찾은 iframe 입력칸이 다음 관찰에 (found)로 올라오지 않음');
  }),
);

run('중첩 iframe: 두 단계 안 같은 출처 iframe의 요소를 read·hover·click·type이 ref로 다룬다', () =>
  withController('/nested-frames', async ({ page, ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    const deep = snapshot.interactiveElements.find((el) => el.text === '안쪽 버튼');
    assert.ok(deep, '두 단계 중첩 iframe의 버튼이 관찰에 없음');
    const input = snapshot.interactiveElements.find((el) => el.ariaLabel === '안쪽 입력');
    assert.ok(input, '두 단계 중첩 iframe의 입력칸이 관찰에 없음');
    const innerFrame = () => page.frames().find((frame) => frame.url().endsWith('/nested-inner'));

    const read = await ctl.readText(TAB_ID, { ref: deep.ref });
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.ok(read.detail.includes('안쪽 버튼'), read.detail);

    await innerFrame().evaluate(() => {
      window.__movedOn = [];
      document.addEventListener('mousemove', (event) => window.__movedOn.push(event.target.id), true);
    });
    const hovered = await ctl.hover(TAB_ID, { ref: deep.ref });
    assert.equal(hovered.ok, true, JSON.stringify(hovered));
    assert.ok((await innerFrame().evaluate(() => window.__movedOn)).includes('deep'), '호버 좌표가 안쪽 버튼에 닿지 않음');

    const clicked = await ctl.click(TAB_ID, { ref: deep.ref });
    assert.equal(clicked.ok, true, JSON.stringify(clicked));
    assert.equal(await innerFrame().evaluate(() => document.body.dataset.clicked), '1', '클릭 좌표가 안쪽 버튼에 닿지 않음');

    const typed = await ctl.type(TAB_ID, { ref: input.ref, text: '안쪽 값' });
    assert.equal(typed.ok, true, JSON.stringify(typed));
    assert.equal(await innerFrame().evaluate(() => document.querySelector('input').value), '안쪽 값', '입력이 안쪽 iframe 입력칸에 닿지 않음');
  }),
);

run('wait url + text: URL이 맞아도 Approved가 화면에 나타날 때까지 기다린다', () =>
  withController('/done', async ({ ctl, page }) => {
    const conditions = { url: '/done', text: 'Approved' };
    assert.deepEqual(await ctl.waitFor(TAB_ID, { ...conditions, timeoutMs: 400 }), { ok: false, reason: 'timeout' });

    const pending = ctl.waitFor(TAB_ID, { ...conditions, timeoutMs: 2000 });
    await page.evaluate(() => {
      setTimeout(() => { document.querySelector('p').textContent = 'Approved'; }, 250);
    });
    assert.equal((await pending).ok, true);
    assert.equal(await page.locator('p').textContent(), 'Approved');
    assert.deepEqual(await ctl.waitFor(TAB_ID, { ...conditions, url: '/other', timeoutMs: 400 }), { ok: false, reason: 'timeout' });
  }), { serial: true },
);

run('wait url + hidden: URL이 맞아도 대상이 보이면 시간 초과한다', () =>
  withController('/done', async ({ ctl, page }) => {
    const conditions = { url: '/done', state: 'hidden' };
    assert.deepEqual(await ctl.waitFor(TAB_ID, conditions), {
      ok: false,
      reason: 'bad_wait',
      detail: 'wait with state "hidden" requires text or ref',
    });
    assert.deepEqual(await ctl.waitFor(TAB_ID, { ...conditions, text: 'Loading', timeoutMs: 400 }), { ok: false, reason: 'timeout' });

    await page.locator('p').evaluate((element) => { element.hidden = true; });
    assert.equal((await ctl.waitFor(TAB_ID, { ...conditions, text: 'Loading' })).ok, true);
    assert.deepEqual(await ctl.waitFor(TAB_ID, { ...conditions, url: '/other', text: 'Loading', timeoutMs: 400 }), { ok: false, reason: 'timeout' });
  }), { serial: true },
);

run('wait url + ref: URL이 맞아도 ref가 없으면 시간 초과한다', () =>
  withController('/done', async ({ ctl, page }) => {
    const conditions = { url: '/done', ref: 1 };
    assert.deepEqual(await ctl.waitFor(TAB_ID, { ...conditions, timeoutMs: 400 }), { ok: false, reason: 'timeout' });

    await page.locator('p').evaluate((element) => { element.setAttribute('data-agy-ref', '1'); });
    assert.equal((await ctl.waitFor(TAB_ID, { ...conditions, text: 'Loading', state: 'visible' })).ok, true);
  }), { serial: true },
);

run('wait url + text: URL은 본문에서, 텍스트는 iframe에서 찾을 수 있다', () =>
  withController('/wait-scopes', async ({ ctl }) => {
    const conditions = { url: '/wait-scopes', text: 'Payment approved' };
    assert.equal((await ctl.waitFor(TAB_ID, conditions)).ok, true);
    assert.deepEqual(await ctl.waitFor(TAB_ID, { ...conditions, url: '/other', timeoutMs: 400 }), { ok: false, reason: 'timeout' });
    assert.deepEqual(await ctl.waitFor(TAB_ID, { ...conditions, state: 'hidden', timeoutMs: 1000 }), { ok: false, reason: 'timeout' });
  }), { serial: true },
);

run('wait text: shadow root·같은 출처·교차 출처 iframe의 글을 관찰과 같은 기준으로 기다리고 nbsp를 공백으로 본다', () =>
  withController('/wait-scopes', async ({ ctl }) => {
    const waitText = (text, options = {}) => ctl.waitFor(TAB_ID, { text, timeoutMs: 1000, ...options });
    assert.equal((await waitText('Order complete')).ok, true, 'shadow root 글을 기다리지 못함');
    assert.equal((await waitText('Total: 12,000 원')).ok, true, 'nbsp가 든 글을 기다리지 못함');
    assert.equal((await waitText('Payment approved')).ok, true, '같은 출처 iframe 글을 기다리지 못함');
    assert.equal((await waitText('Bank confirmed')).ok, true, '교차 출처 iframe 글을 기다리지 못함');
    assert.equal((await waitText('Order complete', { state: 'hidden', timeoutMs: 400 })).reason, 'timeout', 'hidden이 보이는 글에 성공함');
    assert.equal((await waitText('Missing text', { state: 'hidden', timeoutMs: 400 })).ok, true, '없는 글을 hidden으로 기다리지 못함');
  }), { serial: true },
);

run('wait text: 나중에 붙는 shadow root와 같은 출처 iframe의 글도 제한 시간 안에 찾는다', () =>
  withController('/wait-late', async ({ ctl }) => {
    assert.equal((await ctl.waitFor(TAB_ID, { text: 'Late shadow text', timeoutMs: 3000 })).ok, true, '나중에 붙은 shadow root 글을 기다리지 못함');
    assert.equal((await ctl.waitFor(TAB_ID, { text: 'Payment approved', timeoutMs: 3000 })).ok, true, '나중에 붙은 iframe 글을 기다리지 못함');
  }),
);

for (const kind of ['native', 'aria']) {
  run(`wait text 모달 ${kind}: 열린 모달 뒤의 배경 글과 배경 iframe 글은 숨김으로, 모달 글은 표시로 판정한다`, () =>
    withController('/quiet', async ({ page, ctl }) => {
      await page.setViewportSize({ width: 800, height: 600 });
      await page.setContent(`
        <main><p>BG unique phrase</p></main>
        <iframe srcdoc="<p>BG frame phrase</p>" style="width:200px;height:100px"></iframe>
        ${kind === 'native'
          ? '<dialog id="modal"><p>Modal unique phrase</p></dialog>'
          : '<div id="modal" role="dialog" aria-modal="true" style="position:fixed;inset:0;background:white"><p>Modal unique phrase</p></div>'}`);
      if (kind === 'native') await page.evaluate(() => document.getElementById('modal').showModal());

      assert.deepEqual(await ctl.waitFor(TAB_ID, { text: 'BG unique phrase', timeoutMs: 400 }), { ok: false, reason: 'timeout' });
      assert.equal((await ctl.waitFor(TAB_ID, { text: 'BG unique phrase', state: 'hidden', timeoutMs: 3000 })).ok, true);
      assert.deepEqual(await ctl.waitFor(TAB_ID, { text: 'BG frame phrase', timeoutMs: 400 }), { ok: false, reason: 'timeout' });
      assert.equal((await ctl.waitFor(TAB_ID, { text: 'BG frame phrase', state: 'hidden', timeoutMs: 3000 })).ok, true);
      assert.equal((await ctl.waitFor(TAB_ID, { text: 'Modal unique phrase', timeoutMs: 3000 })).ok, true);

      await page.evaluate((modalKind) => {
        const modal = document.getElementById('modal');
        if (modalKind === 'native') modal.close();
        else modal.hidden = true;
      }, kind);

      assert.equal((await ctl.waitFor(TAB_ID, { text: 'BG unique phrase', timeoutMs: 3000 })).ok, true);
      assert.equal((await ctl.waitFor(TAB_ID, { text: 'BG frame phrase', timeoutMs: 3000 })).ok, true);
    }), { serial: true },
  );
}

for (const reverseDom of [false, true]) {
  run(`wait text 중첩 네이티브 모달${reverseDom ? ' (역순 DOM)' : ''}: 최상단 모달의 본문·iframe만 표시로 판정하고 위 모달을 닫으면 아래 모달이 복원된다`, () =>
    withController('/quiet', async ({ page, ctl }) => {
      await page.setViewportSize({ width: 800, height: 600 });
      const lower = `<dialog id="lower"><p>Lower modal phrase</p><iframe srcdoc="<p>Lower frame phrase</p>" style="width:200px;height:100px"></iframe></dialog>`;
      const upper = `<dialog id="upper"><p>Upper modal phrase</p><iframe srcdoc="<p>Upper frame phrase</p>" style="width:200px;height:100px"></iframe></dialog>`;
      await page.setContent(reverseDom ? `${upper}${lower}` : `${lower}${upper}`);
      await page.evaluate(() => {
        document.getElementById('lower').showModal();
        document.getElementById('upper').showModal();
      });

      assert.deepEqual(await ctl.waitFor(TAB_ID, { text: 'Lower modal phrase', timeoutMs: 400 }), { ok: false, reason: 'timeout' });
      assert.equal((await ctl.waitFor(TAB_ID, { text: 'Lower modal phrase', state: 'hidden', timeoutMs: 3000 })).ok, true);
      assert.deepEqual(await ctl.waitFor(TAB_ID, { text: 'Lower frame phrase', timeoutMs: 400 }), { ok: false, reason: 'timeout' });
      assert.equal((await ctl.waitFor(TAB_ID, { text: 'Lower frame phrase', state: 'hidden', timeoutMs: 3000 })).ok, true);
      assert.equal((await ctl.waitFor(TAB_ID, { text: 'Upper modal phrase', timeoutMs: 3000 })).ok, true);
      assert.equal((await ctl.waitFor(TAB_ID, { text: 'Upper frame phrase', timeoutMs: 3000 })).ok, true);
      const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
      assert.match(snapshot.visibleText, /Upper modal phrase/);
      assert.doesNotMatch(snapshot.visibleText, /Lower modal phrase/);

      await page.evaluate(() => document.getElementById('upper').close());

      assert.equal((await ctl.waitFor(TAB_ID, { text: 'Lower modal phrase', timeoutMs: 3000 })).ok, true);
      assert.equal((await ctl.waitFor(TAB_ID, { text: 'Lower frame phrase', timeoutMs: 3000 })).ok, true);
    }), { serial: true },
  );
}

run('wait text 중첩 네이티브 모달 (역순 DOM, pointer-events: none): 히트 테스트가 위 모달을 빗겨가도 최상단 모달만 표시로 판정하고 스타일을 복원한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setViewportSize({ width: 800, height: 600 });
    await page.setContent(`
      <style>
        #upper, #upper::backdrop { pointer-events: none; }
        #upper button { pointer-events: auto; }
      </style>
      <dialog id="upper" style="margin:0;top:10px;left:10px">
        <p>Upper modal phrase</p>
        <button type="button" style="position:fixed;bottom:10px;right:10px">OK</button>
        <iframe srcdoc="<p>Upper frame phrase</p>" style="width:200px;height:100px"></iframe>
      </dialog>
      <dialog id="lower"><p>Lower modal phrase</p><iframe srcdoc="<p>Lower frame phrase</p>" style="width:200px;height:100px"></iframe></dialog>
    `);
    await page.evaluate(() => {
      document.getElementById('lower').showModal();
      document.getElementById('upper').showModal();
    });

    assert.deepEqual(await ctl.waitFor(TAB_ID, { text: 'Lower modal phrase', timeoutMs: 400 }), { ok: false, reason: 'timeout' });
    assert.equal((await ctl.waitFor(TAB_ID, { text: 'Lower modal phrase', state: 'hidden', timeoutMs: 3000 })).ok, true);
    assert.deepEqual(await ctl.waitFor(TAB_ID, { text: 'Lower frame phrase', timeoutMs: 400 }), { ok: false, reason: 'timeout' });
    assert.equal((await ctl.waitFor(TAB_ID, { text: 'Lower frame phrase', state: 'hidden', timeoutMs: 3000 })).ok, true);
    assert.equal((await ctl.waitFor(TAB_ID, { text: 'Upper modal phrase', timeoutMs: 3000 })).ok, true);
    assert.equal((await ctl.waitFor(TAB_ID, { text: 'Upper frame phrase', timeoutMs: 3000 })).ok, true);

    const restored = await page.evaluate(() => ({
      modal: getComputedStyle(document.getElementById('upper')).pointerEvents,
      backdrop: getComputedStyle(document.getElementById('upper'), '::backdrop').pointerEvents,
      sheetCount: document.adoptedStyleSheets.length,
    }));
    assert.deepEqual(restored, { modal: 'none', backdrop: 'none', sheetCount: 0 });

    await page.evaluate(() => document.getElementById('upper').close());

    assert.equal((await ctl.waitFor(TAB_ID, { text: 'Lower modal phrase', timeoutMs: 3000 })).ok, true);
    assert.equal((await ctl.waitFor(TAB_ID, { text: 'Lower frame phrase', timeoutMs: 3000 })).ok, true);
  }), { serial: true },
);

run('wait text 중첩 네이티브 모달: 히트 테스트가 실패하면 DOM 순서로 최상단을 추정하지 않는다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<dialog id="upper">Upper fallback phrase</dialog><dialog id="lower">Lower fallback phrase</dialog>');
    await page.evaluate(() => {
      document.getElementById('lower').showModal();
      document.getElementById('upper').showModal();
      document.elementFromPoint = () => null;
    });
    assert.equal((await ctl.waitFor(TAB_ID, { text: 'Upper fallback phrase', timeoutMs: 3000 })).ok, true);
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.match(snapshot.visibleText, /Upper fallback phrase/);
    const selected = await page.evaluate(`(() => { ${pageModalHelpersSource()} return activeModalsIn(document).map((modal) => modal.id); })()`);
    assert.deepEqual(selected.sort(), ['lower', 'upper']);
  }),
);

for (const failure of ['missing', 'throw', 'adopt', 'no-hit']) {
  run(`wait text 중첩 네이티브 모달: 임시 스타일 적용 실패 (${failure}) 시 모든 모달을 유지한다`, () =>
    withController('/quiet', async ({ page, ctl }) => {
      await page.setContent(`
        <style>#upper, #upper::backdrop { pointer-events: none; }</style>
        <dialog id="upper">Upper fallback phrase</dialog>
        <dialog id="lower">Lower fallback phrase</dialog>
      `);
      await page.evaluate((mode) => {
        const lower = document.getElementById('lower');
        lower.showModal();
        document.getElementById('upper').showModal();
        document.elementFromPoint = () => mode === 'no-hit' ? null : lower;
        if (mode === 'missing') window.CSSStyleSheet = undefined;
        if (mode === 'throw') {
          window.CSSStyleSheet = class {
            replaceSync() { throw new Error('stylesheet unavailable'); }
          };
        }
        if (mode === 'adopt') {
          Object.defineProperty(document, 'adoptedStyleSheets', {
            get: () => [],
            set: () => { throw new Error('stylesheet adoption unavailable'); },
          });
        }
      }, failure);
      const selected = await page.evaluate(`(() => { ${pageModalHelpersSource()} return activeModalsIn(document).map((modal) => modal.id); })()`);
      assert.deepEqual(selected.sort(), ['lower', 'upper']);
      assert.equal((await ctl.waitFor(TAB_ID, { text: 'Upper fallback phrase', timeoutMs: 3000 })).ok, true);
      const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
      assert.match(snapshot.visibleText, /Upper fallback phrase/);
    }),
  );
}

run('wait text 중첩 iframe: 바깥 문서의 모달 뒤에 있는 프레임의 글을 제외한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<iframe id="outer" style="width:300px;height:200px"></iframe><dialog id="modal">Modal phrase</dialog>');
    const outer = page.frameLocator('#outer');
    await outer.locator('body').evaluate((body) => {
      body.innerHTML = '<iframe id="inner" style="width:200px;height:100px"></iframe>';
      body.querySelector('#inner').contentDocument.body.innerHTML = '<p>Nested frame phrase</p>';
    });
    await page.evaluate(() => document.getElementById('modal').showModal());
    assert.deepEqual(await ctl.waitFor(TAB_ID, { text: 'Nested frame phrase', timeoutMs: 400 }), { ok: false, reason: 'timeout' });
    assert.equal((await ctl.waitFor(TAB_ID, { text: 'Nested frame phrase', state: 'hidden', timeoutMs: 3000 })).ok, true);
    await page.evaluate(() => document.getElementById('modal').close());
    assert.equal((await ctl.waitFor(TAB_ID, { text: 'Nested frame phrase', timeoutMs: 3000 })).ok, true);
  }), { serial: true },
);

run('wait text 모달 내 연속 중복 문구: 같은 줄이 반복돼도 visible은 성공하고 hidden은 타임아웃된다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<dialog id="dup"><p>확인</p><p>확인</p></dialog>');
    await page.evaluate(() => document.getElementById('dup').showModal());

    assert.equal((await ctl.waitFor(TAB_ID, { text: '확인 확인', timeoutMs: 3000 })).ok, true);
    assert.deepEqual(await ctl.waitFor(TAB_ID, { text: '확인 확인', state: 'hidden', timeoutMs: 400 }), { ok: false, reason: 'timeout' });
  }), { serial: true },
);

run('wait text: 기다리는 도중 문서가 이동해도 새 문서의 글을 기다려 성공한다', () =>
  withController('/iframe-cross-host', async ({ ctl, page }) => {
    const pending = ctl.waitFor(TAB_ID, { text: 'Order complete', timeoutMs: 5000 });
    await timersPromises.setTimeout(400);
    await page.goto(base + '/wait-scopes');
    const result = await pending;
    assert.equal(result.ok, true, JSON.stringify(result));
  }),
);

run('iframe 본문: 교차 출처 iframe의 글이 관찰·페이지 read에 들어가고 요소는 read {ref}·find로 읽힌다', () =>
  withController('/iframe-cross-host', async ({ ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    assert.ok(snapshot.visibleText.includes('카드 정보를 입력해 주세요'), `관찰에 iframe 본문이 없음\n${snapshot.visibleText}`);
    const read = await ctl.readText(TAB_ID, {});
    assert.equal(read.ok, true);
    assert.ok(read.detail.includes('카드 정보를 입력해 주세요'), `read에 iframe 본문이 없음\n${read.detail}`);

    const pay = snapshot.interactiveElements.find((el) => el.text === '결제');
    assert.ok(pay, 'iframe 버튼이 관찰에 없음');
    const byRef = await ctl.readText(TAB_ID, { ref: pay.ref, frameId: pay.frameId, sessionId: pay.sessionId });
    assert.equal(byRef.ok, true, JSON.stringify(byRef));
    assert.ok(byRef.detail.includes('결제'), byRef.detail);

    const found = await ctl.find(TAB_ID, { query: '카드 번호' });
    assert.equal(found.ok, true, 'find가 교차 출처 iframe 안의 입력칸을 찾지 못함');
    const after = await ctl.takeSnapshot(TAB_ID);
    const tagged = after.interactiveElements.filter((el) => el.found);
    assert.deepEqual(tagged.map((el) => el.ariaLabel), ['카드 번호'], 'find가 찾은 교차 출처 iframe 입력칸이 다음 관찰에 (found)로 올라오지 않음');
  }),
);

function withPaymentTabs(scenario) {
  return withController('/iframe-cross-host', async ({ page, ctl }) => {
    const frame = page.frames().find((candidate) => candidate !== page.mainFrame());
    await frame.evaluate(() => {
      customElements.define('payment-tab', class extends HTMLElement {
        constructor() {
          super();
          this.attachInternals().role = 'tab';
        }
      });
      const tabs = Array.from({ length: 3 }, (_, index) =>
        `<payment-tab tabindex="0">Payment tab ${index + 1}</payment-tab>`).join('');
      document.body.innerHTML = `${tabs}<button>Pay now</button>`;
    });
    await scenario(ctl, frame);
  });
}

run('캐시 미스 때 교차 출처 iframe의 커스텀 역할을 한 번만 탐색한다', () =>
  withPaymentTabs(async (ctl, frame) => {
    const calls = [];
    const discover = ctl.discoverCustomRoles.bind(ctl);
    ctl.discoverCustomRoles = (scope) => {
      calls.push(scope);
      return discover(scope);
    };
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    const button = snapshot.interactiveElements.find((element) => element.text === 'Pay now');
    assert.ok(button?.frameId || button?.sessionId);
    const scope = await ctl.scopeFor(ctl.session.target, button);
    assert.equal(calls.filter((call) =>
      call.contextId === scope.contextId && call.target.sessionId === scope.target.sessionId).length, 1);
    assert.equal(snapshot.interactiveElements.filter((element) => element.text.startsWith('Payment tab ')).length, 3);
    assert.ok(ctl.cachedFingerprint);

    await frame.evaluate(() => {
      document.body.insertAdjacentHTML('beforeend', '<payment-tab tabindex="0">Payment tab 4</payment-tab>');
    });

    const updated = await ctl.takeSnapshot(TAB_ID);
    assert.deepEqual(updated.interactiveElements
      .filter((element) => element.role === 'tab' && element.text.startsWith('Payment tab '))
      .map((element) => element.text), ['Payment tab 1', 'Payment tab 2', 'Payment tab 3', 'Payment tab 4']);
  }),
);

run('교차 출처 iframe의 커스텀 역할 탐색에 실패하면 같은 스냅샷에서 다시 탐색한다', () =>
  withPaymentTabs(async (ctl) => {
    const mainScope = await ctl.scopeFor(ctl.session.target);
    const discover = ctl.discoverCustomRoles.bind(ctl);
    let childCalls = 0;
    ctl.discoverCustomRoles = async (scope) => {
      if ((scope.contextId !== mainScope.contextId || scope.target.sessionId !== mainScope.target.sessionId)
        && ++childCalls === 1) {
        return { signature: null, matches: [] };
      }
      return discover(scope);
    };

    const snapshot = await ctl.takeSnapshot(TAB_ID);
    assert.equal(childCalls, 2);
    assert.deepEqual(snapshot.interactiveElements
      .filter((element) => element.text.startsWith('Payment tab '))
      .map((element) => element.text), ['Payment tab 1', 'Payment tab 2', 'Payment tab 3']);
  }),
);

run('캐시 미스 때 같은 출처 URL의 샌드박스 iframe에서 커스텀 역할을 한 번만 탐색한다', () =>
  withController('/iframe-isolated-host', async ({ ctl }) => {
    const worlds = [];
    const send = ctl.sendCommand.bind(ctl);
    ctl.sendCommand = async (target, method, params, ...options) => {
      const result = await send(target, method, params, ...options);
      if (method === 'Page.createIsolatedWorld') {
        worlds.push({ frameId: params.frameId, contextId: result.executionContextId });
      }
      return result;
    };
    const calls = [];
    const discover = ctl.discoverCustomRoles.bind(ctl);
    ctl.discoverCustomRoles = (scope) => {
      calls.push(scope.contextId);
      return discover(scope);
    };

    const snapshot = await ctl.takeSnapshot(TAB_ID);
    const button = snapshot.interactiveElements.find((element) => element.id === 'frame-button');
    assert.equal(button?.role, 'button');
    assert.ok(button.frameId);
    assert.ok(!button.sessionId);
    const contexts = worlds.filter(({ frameId }) => frameId === button.frameId).map(({ contextId }) => contextId);
    assert.equal(contexts.length, 2);
    const [contextId, readContextId] = contexts;
    assert.ok(contextId);
    assert.equal(readContextId, contextId);
    assert.equal(calls.filter((id) => id === contextId).length, 1);
    assert.ok(ctl.cachedFingerprint);
  }),
);

run('iframe 커스텀 역할을 읽지 못한 스냅샷은 캐시하지 않는다', () =>
  withController('/iframe-isolated-host', async ({ ctl }) => {
    let rejectResolve = true;
    const send = ctl.sendCommand.bind(ctl);
    ctl.sendCommand = (target, method, params, ...options) => {
      if (method === 'DOM.resolveNode' && params.executionContextId && rejectResolve) {
        rejectResolve = false;
        return Promise.reject(new Error('No node with given id found'));
      }
      return send(target, method, params, ...options);
    };

    const incomplete = await ctl.takeSnapshot(TAB_ID);
    assert.equal(rejectResolve, false);
    assert.notEqual(incomplete.interactiveElements.find((element) => element.id === 'frame-button')?.role, 'button');
    assert.equal(ctl.cachedFingerprint, '');
    assert.equal(ctl.cachedSnapshot, null);

    const recovered = await ctl.takeSnapshot(TAB_ID);
    assert.equal(recovered.interactiveElements.find((element) => element.id === 'frame-button')?.role, 'button');
    assert.ok(ctl.cachedFingerprint);
  }),
);

run('본문 ref가 1000을 넘어도 교차 출처 iframe ref와 겹치지 않는다', () =>
  withController('/iframe-cross-host', async ({ page, ctl }) => {
    const scope = await ctl.scopeFor(ctl.session.target);
    await ctl.evaluate(scope.target, `(() => {
        window[Symbol.for('agy.refCounter')] = 995;
        const controls = document.createElement('div');
        controls.innerHTML = Array.from({ length: 20 }, (_, index) => '<button>Post ' + index + '</button>').join('');
        document.body.prepend(controls);
      })()`, { contextId: scope.contextId });
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    const refs = snapshot.interactiveElements.map((el) => el.ref);
    assert.equal(new Set(refs).size, refs.length);
    assert.ok(snapshot.interactiveElements.some((el) => el.text.startsWith('Post ') && el.ref > 2000));
    const pay = snapshot.interactiveElements.find((el) => el.text === '결제');
    assert.ok(pay.ref > 1000 && pay.ref < 2000);
    assert.equal((await ctl.click(TAB_ID, pay)).ok, true);
    const frame = page.frames().find((candidate) => candidate !== page.mainFrame());
    assert.equal(await frame.locator('#pay').getAttribute('data-agy-ref'), String(pay.ref));
  }),
);

run('교차 출처 iframe 블록이 소진되면 기존 ref를 보존하고 새 블록을 할당한다', () =>
  withController('/iframe-cross-host', async ({ ctl }) => {
    const first = await ctl.takeSnapshot(TAB_ID);
    const pay = first.interactiveElements.find((el) => el.text === '결제');
    const scope = await ctl.scopeFor(ctl.session.target, pay);
    await ctl.evaluate(scope.target, `(() => {
        window[Symbol.for('agy.refCounter')] = 1999;
        document.body.appendChild(document.createElement('button')).textContent = 'New payment action';
      })()`, { contextId: scope.contextId });
    ctl.cachedFingerprint = '';
    const second = await ctl.takeSnapshot(TAB_ID);
    const frameRefs = second.interactiveElements.filter((el) => el.frameId).map((el) => el.ref);
    assert.ok(frameRefs.length > 0);
    assert.ok(frameRefs.every((ref) => Math.floor(ref / 1000) % 2 === 1));
    assert.equal(second.interactiveElements.find((el) => el.text === '결제').ref, pay.ref);
    const added = second.interactiveElements.find((el) => el.text === 'New payment action');
    assert.ok(added.ref > 3000 && added.ref < 4000);
    assert.equal(new Set(second.interactiveElements.map((el) => el.ref)).size, second.interactiveElements.length);
    assert.equal((await ctl.click(TAB_ID, pay)).ok, true);
    const third = await ctl.takeSnapshot(TAB_ID);
    assert.equal(third.interactiveElements.find((el) => el.text === 'New payment action').ref, added.ref);
  }),
);

run('교차 출처 iframe의 상호작용 요소가 1000개를 넘어도 읽고 고유 ref를 부여한다', () =>
  withController('/iframe-cross-host', async ({ page, ctl }) => {
    const frame = page.frames().find((candidate) => candidate !== page.mainFrame());
    await frame.evaluate(() => {
      document.body.innerHTML = '';
      for (let index = 0; index < 1001; index += 1) {
        const button = document.createElement('button');
        button.textContent = 'Action ' + index;
        button.setAttribute('data-agy-found', '1');
        button.style.cssText = 'position:fixed;left:0;top:0';
        document.body.appendChild(button);
      }
    });
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    const elements = snapshot.interactiveElements.filter((el) => el.frameId);
    assert.equal(elements.length, 1001);
    assert.equal(new Set(snapshot.interactiveElements.map((el) => el.ref)).size, snapshot.interactiveElements.length);
    assert.ok(elements.every((el) => Math.floor(el.ref / 1000) % 2 === 1));
    assert.ok(!snapshot.unreadFrames?.length);
  }),
);

run('최상위 문서를 새로고침하면 이전 iframe 슬롯을 해제한다', () =>
  withController('/iframe-cross-host', async ({ page, ctl }) => {
    await ctl.takeSnapshot(TAB_ID);
    for (let index = 0; index < 3; index += 1) {
      await page.reload();
      const snapshot = await ctl.takeSnapshot(TAB_ID);
      assert.equal(ctl.frameRefSlots.size, 1);
      const pay = snapshot.interactiveElements.find((el) => el.text === '결제');
      assert.ok(pay.ref > 0 && Math.floor(pay.ref / 1000) % 2 === 1);
    }
  }),
);

run('다른 탭의 최상위 이동 뒤에도 남아 있는 프레임 슬롯을 재사용하지 않는다', () =>
  withController('/quiet', async ({ ctl }) => {
    const otherTabId = 10;
    const bases = [
      ctl.frameRefBase(otherTabId, { frameId: 'a1' }),
      ctl.frameRefBase(TAB_ID, { frameId: 'b1' }),
      ctl.frameRefBase(TAB_ID, { frameId: 'b2' }),
      ctl.frameRefBase(otherTabId, { frameId: 'a2' }),
    ];
    ctl.cachedFingerprint = 'previous';
    ctl.cachedSnapshot = {};
    ctl._boundEvent({ tabId: TAB_ID }, 'Page.frameNavigated', { frame: { id: 'main' } });
    assert.deepEqual([...ctl.frameRefSlots.keys()], ['10:a1', '10:a2']);
    assert.equal(ctl.cachedFingerprint, '');
    assert.equal(ctl.cachedSnapshot, null);
    assert.equal(ctl.frameRefBase(otherTabId, { frameId: 'a2' }), bases[3]);
    bases.push(ctl.frameRefBase(otherTabId, { frameId: 'a3' }));
    bases.push(ctl.frameRefBase(otherTabId, { frameId: 'a4' }));
    assert.equal(new Set(bases).size, bases.length);
  }),
);

run('실행을 다시 시작하면 같은 문서의 ref 카운터가 처음 번호로 돌아간다', () =>
  withController('/iframe-cross-host', async ({ page, ctl }) => {
    const first = await ctl.takeSnapshot(TAB_ID);
    await ctl.endSession();
    for (const frame of page.frames()) {
      assert.equal(await frame.evaluate(() => window[Symbol.for('agy.refCounter')]), undefined);
    }
    await ctl.beginSession(TAB_ID);
    const second = await ctl.takeSnapshot(TAB_ID);
    assert.deepEqual(second.interactiveElements.map((el) => el.ref), first.interactiveElements.map((el) => el.ref));
  }),
);

run('iframe 본문: 프레임 본문은 프레임당 상한에서 잘리고, read로 끝까지 읽힌다', () =>
  withController('/iframe-long-host', async ({ ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    assert.ok(snapshot.visibleText.includes('긴 프레임 본문입니다.'), snapshot.visibleText.slice(0, 200));
    assert.ok(!snapshot.visibleText.includes('끝 표지'), '프레임 본문이 상한 없이 관찰에 들어감');
    const read = await ctl.readText(TAB_ID, { maxLength: 20000 });
    assert.ok(read.detail.includes('끝 표지'), 'read가 프레임 끝까지 읽지 못함');
  }),
);

run('frameset: 같은 출처 <frame> 본문과 요소가 관찰 텍스트와 요소 목록에 들어간다', () =>
  withController('/frameset-host', async ({ ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    assert.match(snapshot.visibleText, /\[frame [^\]\n]*\/frameset-content\]\n계좌 잔액은 1,200,000원입니다/, snapshot.visibleText);
    assert.match(snapshot.visibleText, /\[frame [^\]\n]*\/frameset-menu\]\n계좌 조회/, snapshot.visibleText);
    const lines = formatObservationLines(snapshot.interactiveElements);
    assert.match(lines, /link "계좌 조회"/, lines);
    assert.match(lines, /button "이체"/, lines);
    const pay = snapshot.interactiveElements.find((el) => el.text === '이체');
    assert.ok(pay.rect.x >= 200, `frame의 위치(200px)가 요소 좌표에 더해지지 않음: ${pay.rect.x}`);
  }),
);

run('frameset: <frame> 안의 요소를 관찰 ref로 클릭하면 그 프레임에서 동작한다', () =>
  withController('/frameset-host', async ({ page, ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    const pay = snapshot.interactiveElements.find((el) => el.text === '이체');
    assert.ok(pay, 'frame 버튼이 관찰에 없음');
    const clicked = await ctl.click(TAB_ID, { ref: pay.ref });
    assert.equal(clicked.ok, true, JSON.stringify(clicked));
    const content = page.frames().find((frame) => frame.url().endsWith('/frameset-content'));
    assert.ok(content, 'frame이 로드되지 않았다');
    assert.equal(await content.evaluate(() => document.body.dataset.clicked), '1', 'frame 버튼이 클릭되지 않음');
  }),
);

run('frameset: 교차 출처 <frame>의 글과 요소도 관찰과 ref 클릭에 들어간다', () =>
  withController('/frameset-cross-host', async ({ page, ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    assert.ok(snapshot.visibleText.includes('계좌 잔액은 1,200,000원입니다'), `관찰에 교차 출처 frame 본문이 없음\n${snapshot.visibleText}`);
    assert.ok(snapshot.visibleText.includes('계좌 조회'), `관찰에 같은 출처 frame 본문이 없음\n${snapshot.visibleText}`);
    const pay = snapshot.interactiveElements.find((el) => el.text === '이체');
    assert.ok(pay, 'frame 버튼이 관찰에 없음');
    const clicked = await ctl.click(TAB_ID, { ref: pay.ref, frameId: pay.frameId, sessionId: pay.sessionId });
    assert.equal(clicked.ok, true, JSON.stringify(clicked));
    const content = page.frames().find((frame) => frame.url().startsWith('http://localhost'));
    assert.ok(content, '교차 출처 frame이 로드되지 않았다');
    assert.equal(await content.evaluate(() => document.body.dataset.clicked), '1', '교차 출처 frame 버튼이 클릭되지 않음');
  }),
);

run('frameset: 프레임 본문이 바뀌면 이전 관찰을 재사용하지 않는다', () =>
  withController('/frameset-host', async ({ page, ctl }) => {
    const snapshots = countPageSnapshots(ctl);
    const content = page.frames().find((frame) => frame.url().endsWith('/frameset-content'));
    assert.ok(content, 'frame이 로드되지 않았다');

    await ctl.takeSnapshot(TAB_ID);
    await ctl.takeSnapshot(TAB_ID);
    assert.equal(snapshots.count, 1, 'frame이 그대로면 캐시를 재사용해야 한다');

    await content.evaluate(() => {
      document.getElementById('msg').textContent = '계좌가 잠겼습니다';
    });
    const changed = await ctl.takeSnapshot(TAB_ID);
    assert.equal(snapshots.count, 2, 'frame 본문이 바뀌면 캐시를 쓰면 안 된다');
    assert.ok(changed.visibleText.includes('계좌가 잠겼습니다'), changed.visibleText);
  }),
);

run('URL 접근: file:// 로컬 HTML을 읽고 조작하며 chrome:// 디버거 제한을 분류한다', () =>
  assertDebuggerAccess(`${base}/quiet`), { serial: true },
);

run('PDF 탭: 뷰어 도구 모음을 요소로 올리지 않고 본문이 없다는 안내를 관찰에 붙인다', () =>
  assertPdfViewerObservation(`${base}/one-page.pdf`), { serial: true },
);

run('find: span·td·h5 안의 텍스트도 찾는다', () =>
  withController('/find', async ({ ctl }) => {
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    for (const [query, text] of [['가격', '가격 0원'], ['배송 상태', '배송 상태'], ['공지 제목', '공지 제목']]) {
      const result = await ctl.find(TAB_ID, { query });
      assert.equal(result.ok, true, `find 실패: ${query}`);
      assert.equal(result.detail, `found "${text}" - scrolled into view`, `find가 텍스트 요소를 반환하지 않음: ${query}`);
      assert.equal(result.ref, undefined, `텍스트 전용 요소에 번호가 붙음: ${query}`);
    }
  }),
);

run('find: 문서 순서상 앞선 부분 일치보다 정확히 일치하는 요소를 우선한다', () =>
  withController('/find', async ({ ctl }) => {
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const result = await ctl.find(TAB_ID, { query: 'Contact' });
    assert.equal(result.ok, true);
    assert.equal(result.detail, 'found "Contact" - listed in the next observation, tagged (found)');
    const after = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const tagged = after.interactiveElements.filter((el) => el.found);
    assert.deepEqual(tagged.map((el) => el.id), ['contact-btn']);
    assert.deepEqual(tagged.map((el) => el.text), ['Contact']);
  }),
);

run('로빙 tabindex ARIA 항목과 상호작용 속성이 있는 표 항목은 ref로 찾고 클릭할 수 있다', () =>
  withController('/roving-aria', async ({ page, ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const expected = ['src', 'docs', 'check', 'radio', ...['gridcell', 'row', 'columnheader'].flatMap((role) =>
      ['aria-selected', 'aria-expanded', 'aria-sort'].map((attribute) => `${role}-${attribute}`),
    )];
    assert.deepEqual(snapshot.interactiveElements.map((el) => el.id).sort(), expected.sort());
    for (const id of expected) {
      const query = await page.locator(`[id="${id}"]`).innerText();
      const found = await ctl.find(TAB_ID, { query });
      assert.equal(found.ok, true, JSON.stringify(found));
      assert.match(found.detail, /listed in the next observation/);
      const after = await ctl.takeSnapshot(TAB_ID, { vision: false });
      const tagged = after.interactiveElements.filter((el) => el.found);
      assert.deepEqual(tagged.map((el) => el.id), [id]);
      assert.ok(tagged[0].ref);
      const clicked = await ctl.click(TAB_ID, { ref: tagged[0].ref });
      assert.equal(clicked.ok, true, JSON.stringify(clicked));
      assert.equal(await page.evaluate(() => document.body.dataset.picked), id);
    }
    for (const role of ['gridcell', 'row', 'columnheader']) {
      const found = await ctl.find(TAB_ID, { query: `Static ${role}` });
      assert.equal(found.detail, `found "Static ${role}" - scrolled into view`);
      const after = await ctl.takeSnapshot(TAB_ID, { vision: false });
      assert.ok(!after.interactiveElements.some((el) => el.id === `${role}-plain`));
    }
  }),
);

run('find로 스크롤해 찾은 버튼은 다음 관찰에 (found)로 올라, 그 ref로 누르면 찾은 버튼이 눌린다', () =>
  withController('/many-rows', async ({ page, ctl }) => {
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const found = await ctl.find(TAB_ID, { query: '담기 120번' });
    assert.equal(found.ok, true, JSON.stringify(found));
    assert.equal(found.ref, undefined, `find가 번호를 돌려주면 다음 관찰에서 번호가 바뀐다: ${found.detail}`);
    assert.equal(found.detail, 'found "담기 120번" - listed in the next observation, tagged (found)');
    const after = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const tagged = after.interactiveElements.filter((el) => el.found);
    assert.deepEqual(tagged.map((el) => el.text), ['담기 120번'], JSON.stringify(tagged));
    const clicked = await ctl.click(TAB_ID, { ref: tagged[0].ref });
    assert.equal(clicked.ok, true, JSON.stringify(clicked));
    assert.equal(await page.evaluate(() => document.body.dataset.picked), '120');
  }),
);

run('find: 글자가 자식 span에 있는 화면 밖 버튼을 찾으면 버튼 자체에 (found)가 붙는다', () =>
  withController('/many-rows', async ({ page, ctl }) => {
    const rows = Array.from({ length: 160 }, (_, i) => `<li style="height:11px;font-size:9px;line-height:11px"><a href="#r${i}">상품 ${i}</a> <button type="button" style="margin:0;padding:0;border:0;height:11px;line-height:11px;font-size:9px" onclick="document.body.dataset.picked='${i}'"><span>담기 ${i}번</span></button></li>`).join('');
    await page.setContent(`<html><body style="margin:0"><ul>${rows}</ul></body></html>`);
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const found = await ctl.find(TAB_ID, { query: '담기 120번' });
    assert.equal(found.detail, 'found "담기 120번" - listed in the next observation, tagged (found)', found.detail);
    const after = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const tagged = after.interactiveElements.filter((el) => el.found);
    assert.deepEqual(tagged.map((el) => el.text), ['담기 120번'], JSON.stringify(tagged));
    const clicked = await ctl.click(TAB_ID, { ref: tagged[0].ref });
    assert.equal(clicked.ok, true, JSON.stringify(clicked));
    assert.equal(await page.evaluate(() => document.body.dataset.picked), '120');
  }),
);

run('find가 이미 화면 안에 있는 버튼을 찾으면 캐시된 관찰 대신 (found)가 붙은 관찰을 돌려준다', () =>
  withController('/many-rows', async ({ page, ctl }) => {
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const found = await ctl.find(TAB_ID, { query: '담기 3번' });
    assert.equal(found.ok, true, JSON.stringify(found));
    const after = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const tagged = after.interactiveElements.filter((el) => el.found);
    assert.deepEqual(tagged.map((el) => el.text), ['담기 3번'], JSON.stringify(tagged));
    const clicked = await ctl.click(TAB_ID, { ref: tagged[0].ref });
    assert.equal(clicked.ok, true, JSON.stringify(clicked));
    assert.equal(await page.evaluate(() => document.body.dataset.picked), '3');
  }),
);

run('화면 안 요소가 80개를 넘어 관찰에서 잘린 버튼도 find로 찾으면 (found)로 올라 누를 수 있다', () =>
  withController('/many-rows', async ({ page, ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const shown = snapshot.interactiveElements.filter((el) => el.inViewport);
    assert.equal(shown.length, 80, `화면 안 요소가 80개로 잘리지 않음: ${shown.length}`);
    assert.match(snapshot.overflowNote, /visible interactive elements were omitted/, snapshot.overflowNote);

    const listedTexts = new Set(snapshot.interactiveElements.map((el) => el.text));
    const visibleButtons = await page.$$eval('button', (buttons) => buttons
      .filter((button) => {
        const box = button.getBoundingClientRect();
        return box.top >= 0 && box.bottom <= innerHeight;
      })
      .map((button) => button.textContent.trim()));
    const missing = visibleButtons.find((text) => !listedTexts.has(text));
    assert.ok(missing, `관찰에서 잘린 화면 안 버튼이 없음:\n${snapshot.overflowNote}`);

    const found = await ctl.find(TAB_ID, { query: missing });
    assert.equal(found.ok, true, `find 실패: ${missing}`);
    const after = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const tagged = after.interactiveElements.filter((el) => el.found);
    assert.deepEqual(tagged.map((el) => el.text), [missing], `find가 찾은 버튼이 (found)로 올라오지 않음: ${missing}`);
    const clicked = await ctl.click(TAB_ID, { ref: tagged[0].ref });
    assert.equal(clicked.ok, true, JSON.stringify(clicked));
    assert.equal(await page.evaluate(() => document.body.dataset.picked), missing.match(/\d+/)[0]);
  }),
);

run('overflow 클리핑: 접힌 아코디언과 내부 목록을 구분하고 ref 클릭은 내부 영역을 스크롤한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<html><body style="margin:0;min-height:2000px">
<button id="toggle" aria-expanded="false" aria-controls="panel" onclick="this.setAttribute('aria-expanded','true');document.getElementById('panel').style.height='40px'">Accordion</button>
<div id="panel" style="height:0;overflow:hidden"><button id="accordion-item">Accordion item</button></div>
<div id="list" style="height:300px;overflow:auto;border:1px solid">
${Array.from({ length: 50 }, (_, i) => `<button id="row-${i}" style="display:block;height:40px;width:160px;flex-shrink:0" onclick="document.body.dataset.picked='${i}'">Row ${i}</button>`).join('')}
</div>
<button id="page-below" style="position:absolute;top:1800px">Page below</button>
</body></html>`);
    const initial = await ctl.takeSnapshot(TAB_ID);
    const byId = (snapshot, id) => snapshot.interactiveElements.find((item) => item.id === id);
    assert.equal(byId(initial, 'toggle').inViewport, true);
    assert.equal(byId(initial, 'toggle').state, 'collapsed');
    assert.equal(byId(initial, 'accordion-item').inViewport, false);
    assert.equal(byId(initial, 'accordion-item').direction, 'collapsed');
    assert.equal(byId(initial, 'row-0').inViewport, true);
    assert.equal(byId(initial, 'row-7').inViewport, true, 'partially visible rows remain visible');
    assert.equal(byId(initial, 'row-8').inViewport, false);
    assert.equal(byId(initial, 'row-9').direction, 'clipped');
    const lines = formatObservationLines(initial.interactiveElements);
    assert.match(lines, /"Accordion item" \(collapsed\)/);
    assert.match(lines, /"Row 9" \(clipped\)/);
    const rowRef = byId(initial, 'row-9').ref;
    const clicked = await ctl.click(TAB_ID, { ref: rowRef });
    assert.equal(clicked.ok, true, JSON.stringify(clicked));
    assert.equal(await page.evaluate(() => document.body.dataset.picked), '9');
    assert.ok(await page.locator('#list').evaluate((el) => el.scrollTop) > 0);
    assert.equal(await page.evaluate(() => scrollY), 0, 'ref click scrolls the internal list, not the page');
    const afterClick = await ctl.takeSnapshot(TAB_ID);
    assert.equal(byId(afterClick, 'row-9').ref, rowRef);
    assert.equal(byId(afterClick, 'row-9').inViewport, true);
    assert.equal(byId(afterClick, 'row-0').direction, 'clipped');
    const expanded = await ctl.click(TAB_ID, { ref: byId(afterClick, 'toggle').ref });
    assert.equal(expanded.ok, true, JSON.stringify(expanded));
    assert.equal(byId(await ctl.takeSnapshot(TAB_ID), 'accordion-item').inViewport, true);
  }),
);

run('overflow 클리핑: absolute와 fixed containing block 및 body viewport 전파를 구분한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<style>
html{overflow:visible}body{margin:0;height:40px;overflow:hidden}button{width:80px;height:25px}
.clip{width:100px;height:30px;overflow:hidden}
</style>
<div class="clip"><button id="absolute-escape" style="position:absolute;left:150px;top:60px">Absolute</button><button id="fixed-escape" style="position:fixed;left:250px;top:60px">Fixed</button></div>
<div class="clip" style="position:relative"><button id="absolute-clipped" style="position:absolute;left:150px">Contained absolute</button></div>
<div class="clip" style="transform:translateX(0)"><button id="fixed-clipped" style="position:fixed;left:150px">Contained fixed</button></div>
<div class="clip" aria-expanded="false"><button id="not-panel" style="margin-left:150px">Not a panel</button></div>
<button id="body-escape" style="display:block;margin-top:100px">Body overflow</button>`);
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    const byId = (id) => snapshot.interactiveElements.find((item) => item.id === id);
    for (const id of ['absolute-escape', 'fixed-escape', 'body-escape']) {
      assert.equal(byId(id).inViewport, true, id);
      const rect = await page.locator(`#${id}`).boundingBox();
      assert.equal(await page.evaluate(({ x, y, id }) => document.elementFromPoint(x, y)?.id === id,
        { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, id }), true, id);
    }
    for (const id of ['absolute-clipped', 'fixed-clipped', 'not-panel']) {
      assert.equal(byId(id).inViewport, false, id);
      assert.equal(byId(id).direction, 'clipped', id);
    }
  }),
);

run('overflow 클리핑: padding과 border가 있는 iframe의 좌표와 부모 클리핑 및 ref 클릭을 반영한다', async () => {
  for (const framePath of ['/iframe-host', '/iframe-cross-host']) {
    await withController(framePath, async ({ page, ctl }) => {
      const frame = page.frames().find((candidate) => candidate !== page.mainFrame());
      await frame.evaluate(() => {
        document.body.style.margin = '0';
        document.body.innerHTML = '<button id="frame-top" style="display:block;width:30px;height:30px;padding:0;border:0" onclick="document.body.dataset.picked=1">Top</button><button id="frame-padding-edge" style="position:absolute;left:120px;top:44px;height:10px;padding:0;border:0">Edge</button><button id="frame-bottom" style="display:block;margin-top:100px">Bottom</button>';
      });
      await page.locator('iframe').evaluate((el) => {
        const parent = document.createElement('div');
        parent.id = 'frame-clip';
        parent.style.cssText = 'height:60px;overflow:hidden';
        el.before(parent);
        parent.moveBefore(el, null);
        el.style.cssText = 'display:block;width:420px;height:220px;border:7px solid;padding:11px 17px 19px 23px';
      });
      const partial = await ctl.takeSnapshot(TAB_ID);
      const byId = (id) => partial.interactiveElements.find((el) => el.id === id);
      assert.equal(byId('frame-top').inViewport, true, framePath);
      assert.equal(byId('frame-padding-edge').direction, 'clipped', framePath);
      assert.equal(byId('frame-bottom').direction, 'clipped', framePath);
      for (const id of ['frame-top', 'frame-padding-edge', 'frame-bottom']) {
        const actual = await frame.locator(`#${id}`).boundingBox();
        assert.ok(actual, `${framePath}: ${id}`);
        assert.equal(byId(id).rect.x, Math.round(actual.x), `${framePath}: ${id} x`);
        assert.equal(byId(id).rect.y, Math.round(actual.y), `${framePath}: ${id} y`);
      }
      const clicked = await ctl.click(TAB_ID, byId('frame-top'));
      assert.equal(clicked.ok, true, JSON.stringify(clicked));
      assert.equal(await frame.evaluate(() => document.body.dataset.picked), '1', framePath);
      await page.locator('#frame-clip').evaluate((el) => { el.style.height = '0'; });
      const hidden = await ctl.takeSnapshot(TAB_ID);
      for (const id of ['frame-top', 'frame-padding-edge', 'frame-bottom']) {
        const item = hidden.interactiveElements.find((el) => el.id === id);
        assert.equal(item.inViewport, false, `${framePath}: ${id}`);
        assert.equal(item.direction, 'collapsed', `${framePath}: ${id}`);
      }
    });
  }
});

run('overflow 클리핑: iframe 평가 실패 시 content box를 적용하고 알 수 없는 부모 클리핑을 알린다', () =>
  withController('/iframe-cross-host', async ({ page, ctl }) => {
    const frame = page.frames().find((candidate) => candidate !== page.mainFrame());
    await page.locator('iframe').evaluate((el) => {
      el.style.cssText = 'display:block;width:420px;height:120px;border:7px solid;padding:11px 17px 19px 23px';
    });
    await frame.evaluate(() => {
      document.body.style.margin = '0';
      document.body.innerHTML = '<button id="frame-shown">Shown</button><button id="frame-outside" style="position:absolute;top:180px">Outside frame</button>';
    });
    const sendCommand = ctl.sendCommand;
    let failures = 0;
    ctl.sendCommand = async (target, method, params) => {
      if (method === 'Runtime.callFunctionOn' && params?.functionDeclaration?.includes('createAncestorClipping')) {
        failures += 1;
        throw new Error('Frame context evaluation unavailable');
      }
      return sendCommand.call(ctl, target, method, params);
    };
    try {
      const snapshot = await ctl.takeSnapshot(TAB_ID);
      const byId = (id) => snapshot.interactiveElements.find((item) => item.id === id);
      assert.ok(failures > 0, 'frame context evaluation failure was not exercised');
      assert.equal(byId('frame-shown').inViewport, true);
      assert.equal(byId('frame-outside').inViewport, false);
      assert.equal(byId('frame-outside').direction, 'clipped');
      assert.ok(snapshot.unreadFrames?.includes(frame.url()), JSON.stringify(snapshot.unreadFrames));
    } finally {
      ctl.sendCommand = sendCommand;
    }
  }),
);

run('overflow 클리핑: 축별 overflow와 중첩 영역, shadow 및 슬롯 경계를 반영한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<style>body{margin:0}button{width:80px;height:30px}
.box{position:absolute;width:100px;height:60px}
</style>
<div class="box" style="left:10px;top:10px;overflow-x:clip;overflow-y:visible"><button id="x-clipped" style="margin-left:120px">X clipped</button><button id="y-visible" style="margin-top:50px">Y visible</button></div>
<div class="box" style="left:250px;top:10px;overflow-y:clip;overflow-x:visible"><button id="x-visible" style="margin-left:120px">X visible</button><button id="y-clipped" style="margin-top:50px">Y clipped</button></div>
<div class="box" style="left:10px;top:200px;overflow:hidden"><div style="position:relative;left:80px;width:100px;height:60px;overflow:hidden"><button id="nested" style="margin-left:30px">Nested</button></div></div>
<div id="host" class="box" style="left:250px;top:200px;overflow:hidden"><button id="slotted" slot="control">Slotted</button></div>
<div class="box" style="left:500px;top:200px;overflow:scroll"><button id="scroll-clipped" style="margin-top:100px">Scroll clipped</button></div>
<button aria-expanded="false" aria-controls="semantic-panel" style="position:absolute;top:350px">Collapsed controller</button>
<div id="semantic-panel" class="box" style="left:10px;top:400px;height:10px;overflow:hidden"><button id="semantic-collapsed" style="margin-top:30px">Semantic collapsed</button></div>
<button id="above" style="position:absolute;top:-40px">Above</button>
<button id="right" style="position:absolute;left:1400px">Right</button>`);
    await page.locator('#host').evaluate((el) => {
      el.attachShadow({ mode: 'open' }).innerHTML = '<button aria-expanded="false" aria-controls="shadow-panel" style="position:absolute">Shadow controller</button><button id="shadow" style="margin-top:100px">Shadow clipped</button><div id="shadow-panel" style="height:10px;overflow:hidden"><slot name="control"></slot></div>';
    });
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    const byId = (id) => snapshot.interactiveElements.find((item) => item.id === id);
    for (const id of ['x-clipped', 'y-clipped', 'nested', 'shadow', 'scroll-clipped']) {
      assert.equal(byId(id).inViewport, false, id);
      assert.equal(byId(id).direction, 'clipped', id);
    }
    assert.equal(byId('slotted').direction, 'collapsed');
    assert.equal(byId('semantic-collapsed').direction, 'collapsed');
    for (const id of ['x-visible', 'y-visible']) assert.equal(byId(id).inViewport, true, id);
    assert.equal(byId('above').direction, 'above');
    assert.equal(byId('right').direction, 'right');
  }),
);

run('overflow 클리핑: 같은 출처 및 교차 출처 iframe 내부 상태와 안내를 보존한다', async () => {
  for (const framePath of ['/iframe-host', '/iframe-cross-host']) {
    await withController(framePath, async ({ page, ctl }) => {
      const frame = page.frames().find((candidate) => candidate !== page.mainFrame());
      await frame.evaluate(() => {
        document.body.style.margin = '0';
        document.body.innerHTML = '<div style="height:0;overflow:hidden"><button id="frame-collapsed">Frame collapsed</button></div><div style="height:60px;overflow:auto"><button id="frame-shown">Frame shown</button><button id="frame-clipped" style="display:block;margin-top:100px" onclick="document.body.dataset.picked=1">Frame clipped</button></div>';
      });
      const snapshot = await ctl.takeSnapshot(TAB_ID);
      const byId = (id) => snapshot.interactiveElements.find((item) => item.id === id);
      assert.equal(byId('frame-shown').inViewport, true, framePath);
      assert.equal(byId('frame-collapsed').direction, 'collapsed', framePath);
      assert.equal(byId('frame-clipped').inViewport, false, framePath);
      assert.equal(byId('frame-clipped').direction, 'clipped', framePath);
      const clicked = await ctl.click(TAB_ID, byId('frame-clipped'));
      assert.equal(clicked.ok, true, JSON.stringify(clicked));
      assert.equal(await frame.evaluate(() => document.body.dataset.picked), '1', framePath);
    });
  }
});

run('맨 아래까지 내린 뒤 위쪽 요소는 (above)로 세고, 맨 마지막 버튼도 find로 누른다', () =>
  withController('/many-rows', async ({ page, ctl }) => {
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const rows = formatObservationLines(snapshot.interactiveElements);
    assert.match(snapshot.overflowNote, /\d+ interactive elements are above the fold\. Scroll up to reach them\./, snapshot.overflowNote);
    assert.ok(!snapshot.overflowNote.includes('below the fold'), `맨 아래인데 아래 요소가 있다고 안내함:\n${snapshot.overflowNote}`);
    assert.ok(rows.includes('(above)'), rows.slice(0, 300));
    assert.ok(!rows.includes('(below)'), rows.slice(0, 300));

    const found = await ctl.find(TAB_ID, { query: '담기 159번' });
    assert.equal(found.ok, true, 'find가 맨 마지막 버튼을 찾지 못함');
    const after = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const tagged = after.interactiveElements.filter((el) => el.found);
    assert.deepEqual(tagged.map((el) => el.text), ['담기 159번'], 'find가 맨 마지막 버튼을 (found)로 올리지 않음');
    const clicked = await ctl.click(TAB_ID, { ref: tagged[0].ref });
    assert.equal(clicked.ok, true, JSON.stringify(clicked));
    assert.equal(await page.evaluate(() => document.body.dataset.picked), '159');
  }),
);

for (const [label, path] of [
  ['SSE 스트림이', '/sse'],
  ['롱폴링 루프가', '/longpoll'],
  ['주기적 DOM 변화(ticker)가', '/ticker'],
]) {
  run(`waitForSettle: ${label} 있어도 ${SETTLE_BUDGET_MS}ms 안에 반환한다`, () =>
    withController(path, async ({ page, ctl }) => {
      await page.waitForTimeout(300);
      for (let i = 0; i < SETTLE_RUNS; i++) {
        const started = Date.now();
        await ctl.waitForSettle(TAB_ID, { since: started });
        const elapsed = Date.now() - started;
        assert.ok(elapsed < SETTLE_BUDGET_MS, `settle 예산 초과 ${elapsed}ms`);
      }
    }), { serial: true },
  );
}

run('waitForSettle: 장기 요청·주기적 DOM 변화 속에서도 클릭으로 시작된 요청은 기다린다', () =>
  withController('/busy', async ({ page, ctl }) => {
    await page.waitForTimeout(300);
    const box = await page.locator('#b').boundingBox();
    const since = Date.now();
    const clicked = await ctl.click(TAB_ID, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
    assert.equal(clicked.ok, true);
    const started = Date.now();
    await ctl.waitForSettle(TAB_ID, { since });
    const elapsed = Date.now() - started;
    assert.equal(await page.evaluate(() => document.body.dataset.loaded), '1', '클릭으로 시작된 요청을 기다리지 않음');
    assert.ok(elapsed < SLOW_RESPONSE_MS + SETTLE_BUDGET_MS, `settle 예산 초과 ${elapsed}ms`);
  }), { serial: true },
);

run('waitForSettle: 주기적 DOM 변화가 있어도 클릭 뒤 새로 붙는 요소는 기다린다', () =>
  withController('/delayed', async ({ page, ctl }) => {
    await page.waitForTimeout(300);
    const box = await page.locator('#b').boundingBox();
    const since = Date.now();
    await ctl.click(TAB_ID, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
    const started = Date.now();
    await ctl.waitForSettle(TAB_ID, { since });
    const elapsed = Date.now() - started;
    assert.equal(await page.locator('#result').count(), 1, '클릭 뒤 DOM 변경을 기다리지 않음');
    assert.ok(elapsed < SETTLE_BUDGET_MS, `settle 예산 초과 ${elapsed}ms`);
  }), { serial: true },
);

run('scroll: scroll-behavior smooth 페이지에서도 스크롤 직후 스냅샷이 스크롤된 화면을 읽는다', () =>
  withController('/smooth-scroll', async ({ page, ctl }) => {
    await page.waitForTimeout(300);
    const scrolled = await ctl.scroll(TAB_ID, { direction: 'down', amount: 2400 });
    assert.equal(scrolled.ok, true, JSON.stringify(scrolled));
    assert.equal(await page.evaluate(() => window.scrollY), 2400, '스크롤이 즉시 끝나지 않음');
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.equal(snapshot.scrollTop, 2400, `스냅샷이 스크롤 전 화면을 읽음: ${snapshot.scrollTop}`);
  }),
);

run('앵커 클릭: smooth 스크롤이 끝날 때까지 waitForSettle이 기다리고 목적지에 도달한다', () =>
  withController('/smooth-scroll', async ({ page, ctl }) => {
    await page.waitForTimeout(300);
    const box = await page.locator('#jump').boundingBox();
    const since = Date.now();
    const clicked = await ctl.click(TAB_ID, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
    assert.equal(clicked.ok, true, JSON.stringify(clicked));
    await ctl.waitForSettle(TAB_ID, { since });
    const settled = await page.evaluate(() => ({
      y: window.scrollY,
      top: document.getElementById('r150').getBoundingClientRect().top,
    }));
    await page.waitForTimeout(600);
    const later = await page.evaluate(() => window.scrollY);
    assert.equal(later, settled.y, `waitForSettle이 스크롤 도중 끝남: ${settled.y} → ${later}`);
    assert.ok(Math.abs(settled.top) <= 1, `앵커 목적지에 도달하지 않음: top ${settled.top}`);
  }), { serial: true },
);

run('console: console.log·warn·error를 한 번씩 호출하면 버퍼에 한 줄씩만 기록된다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.evaluate(() => {
      console.log('hello from page');
      console.warn('careful');
      console.error('boom');
    });
    await page.waitForTimeout(300);
    const sourceOrigin = new URL(page.url()).origin;
    assert.deepStrictEqual(ctl.consoleLogs, [
      { level: 'log', text: 'hello from page', sourceOrigin },
      { level: 'warning', text: 'careful', sourceOrigin },
      { level: 'error', text: 'boom', sourceOrigin },
    ]);
  }),
);

run('console: 개행·CR을 포함한 console.log는 consoleDetail에서 한 줄로 기록되어 가짜 error 줄을 만들지 않는다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.evaluate(() => {
      console.log('line1\nerror: forged line');
      console.log('line2\r\nerror: forged crlf\rerror: forged cr');
    });
    await page.waitForTimeout(300);
    assert.strictEqual(
      ctl.consoleDetail(),
      'log: line1 error: forged line\nlog: line2 error: forged crlf error: forged cr',
    );
  }),
);

run('console: 미처리 예외는 "Uncaught"가 아니라 실제 메시지를 기록한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.evaluate(() => {
      setTimeout(() => { throw new Error('uncaught thing'); }, 0);
    });
    await page.evaluate(() => {
      setTimeout(() => { throw 'plain string thrown'; }, 0);
    });
    await waitUntil(() => ctl.consoleLogs.length >= 2, '미처리 예외 2건이 기록되지 않음');
    const texts = ctl.consoleLogs.map((row) => row.text);
    assert.ok(texts.some((text) => text.startsWith('Error: uncaught thing')), JSON.stringify(ctl.consoleLogs));
    assert.ok(texts.includes('plain string thrown'), JSON.stringify(ctl.consoleLogs));
    assert.ok(!texts.includes('Uncaught'), JSON.stringify(ctl.consoleLogs));
  }),
);

run('console: 포맷 치환(%s·%d·%o·%c), 객체 preview, undefined/null 원시값, console.trace 스택을 기록한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.evaluate(() => {
      function traceHelper() {
        console.trace('traced-call');
      }
      console.log('user %s id %d', 'ada', 7);
      console.log('obj %o', { token: 'sekret', n: 1 });
      console.log('%cstyled', 'color:red', 'after');
      console.log('a', undefined, null, NaN, -0, 10n, 'b');
      console.log({ nested: { a: 1 } });
      traceHelper();
      console.error(new Error('boom-stack'));
    });
    await waitUntil(() => ctl.consoleLogs.length >= 7, '콘솔 로그 7건이 기록되지 않음');
    const detail = ctl.consoleDetail();
    const lines = detail.split('\n');
    assert.ok(lines.includes('log: user ada id 7'), detail);
    assert.ok(lines.includes('log: obj {token: "sekret", n: 1}'), detail);
    assert.ok(lines.includes('log: styled after'), detail);
    assert.ok(lines.includes('log: a undefined null NaN -0 10n b'), detail);
    assert.ok(lines.includes('log: {nested: Object}'), detail);
    assert.ok(lines.some((line) => line.startsWith('trace: traced-call at traceHelper (')), detail);
    assert.ok(lines.some((line) => line.startsWith('error: Error: boom-stack')), detail);
  }),
);

run('logs: 메인 프레임이 새 문서로 이동하면 이전 문서의 콘솔·네트워크 로그를 지운다', () =>
  withController('/log-document-a', async ({ page, ctl }) => {
    await waitUntil(() => ctl.consoleDetail() === 'error: PAGE_A_ERROR' &&
      ctl.networkDetail().split('\n').includes(`GET 200 ${base}/log-document-a`),
    '첫 문서의 콘솔 오류와 GET 200 응답이 기록되지 않음');

    await page.evaluate(() => {
      location.hash = 'same-document';
    });
    await page.waitForURL('**/log-document-a#same-document');
    await page.evaluate(() => new Promise((resolve) => {
      const frame = document.createElement('iframe');
      frame.onload = resolve;
      frame.src = '/quiet';
      document.body.append(frame);
    }));
    await waitUntil(() => {
      const network = ctl.networkDetail().split('\n');
      return ctl.consoleDetail() === 'error: PAGE_A_ERROR' &&
        network.includes(`GET 200 ${base}/log-document-a`) &&
        network.includes(`GET 200 ${base}/quiet`);
    }, '해시 이동과 iframe 로드 뒤 첫 문서의 로그가 유지되지 않음');

    await page.goto(base + '/log-document-b');
    await page.evaluate(() => fetch('/slow').then((response) => response.text()));
    await waitUntil(() => {
      const network = ctl.networkDetail().split('\n');
      return ctl.consoleDetail() === 'error: PAGE_B_ERROR' &&
        network.includes(`GET 200 ${base}/log-document-b`) &&
        network.includes(`GET 200 ${base}/slow`) &&
        network.every((line) => !line.includes('/log-document-a') && !line.includes('/quiet'));
    }, '이동 뒤 새 문서의 콘솔·네트워크 로그만 남지 않음');
  }),
);

run('logs: 메인 프레임이 다른 호스트로 이동하면 새 문서의 콘솔·네트워크 로그만 남긴다', () =>
  withController('/log-document-a', async ({ page, ctl }) => {
    const previousDocument = `${base}/log-document-a`;
    await waitUntil(() => ctl.consoleDetail() === 'error: PAGE_A_ERROR' &&
      ctl.networkDetail().split('\n').includes(`GET 200 ${previousDocument}`),
    '첫 호스트의 콘솔 오류와 GET 200 응답이 기록되지 않음');

    const nextDocument = new URL('/log-document-b', base);
    nextDocument.hostname = 'localhost';
    await page.goto(nextDocument.href);

    await waitUntil(() => {
      const network = ctl.networkDetail().split('\n');
      return ctl.consoleDetail() === 'error: PAGE_B_ERROR' &&
        network.includes(`GET 200 ${nextDocument.href}`) &&
        !network.some((line) => line.includes(previousDocument));
    }, '호스트를 바꾼 뒤 새 문서의 콘솔·네트워크 로그만 남지 않음');
  }),
);

run('logs: 메인 문서 요청이 실패하면 오류 페이지에 실패한 GET 로그를 남긴다', () =>
  withController('/log-document-a', async ({ page, ctl, session }) => {
    const previousDocument = `${base}/log-document-a`;
    await waitUntil(() => ctl.consoleDetail() === 'error: PAGE_A_ERROR' &&
      ctl.networkDetail().split('\n').includes(`GET 200 ${previousDocument}`),
    '이동 전 문서의 콘솔 오류와 GET 200 응답이 기록되지 않음');

    const failedDocument = `${base}/log-document-failed`;
    await page.route(failedDocument, (route) => route.abort('connectionrefused'));
    await assert.rejects(page.goto(failedDocument), /net::ERR_CONNECTION_REFUSED/);
    await waitUntil(async () => {
      const { frameTree } = await session.send('Page.getFrameTree');
      return frameTree.frame.unreachableUrl === failedDocument;
    }, '메인 프레임에 오류 페이지가 열리지 않음');

    assert.equal(ctl.consoleDetail(), '(empty)');
    assert.equal(ctl.networkDetail(), `GET net::ERR_CONNECTION_REFUSED ${failedDocument}`);
  }),
);

run('logs: history.back()으로 이전 문서로 돌아가면 bfcache 복원 여부와 관계없이 다음 문서의 콘솔·네트워크 로그를 지운다', () =>
  withController('/log-document-a', async ({ page, ctl, session }) => {
    await waitUntil(() => ctl.consoleDetail() === 'error: PAGE_A_ERROR' &&
      ctl.networkDetail().split('\n').includes(`GET 200 ${base}/log-document-a`),
    '첫 문서의 콘솔 오류와 GET 200 응답이 기록되지 않음');

    await page.evaluate(() => {
      window.__bfcacheRestored = false;
      window.addEventListener('pageshow', (event) => {
        if (event.persisted) window.__bfcacheRestored = true;
      });
    });

    await page.goto(base + '/log-document-b');
    await waitUntil(() => ctl.consoleDetail() === 'error: PAGE_B_ERROR' &&
      ctl.networkDetail().split('\n').includes(`GET 200 ${base}/log-document-b`),
    '두 번째 문서의 콘솔 오류와 GET 200 응답이 기록되지 않음');

    const mainFrameNavigated = new Promise((resolve) => {
      const onNavigated = (params) => {
        if (params?.frame && !params.frame.parentId) {
          session.off('Page.frameNavigated', onNavigated);
          resolve(params);
        }
      };
      session.on('Page.frameNavigated', onNavigated);
    });
    await Promise.all([
      mainFrameNavigated,
      page.waitForURL(`${base}/log-document-a`),
      page.evaluate(() => { setTimeout(() => history.back(), 0); }),
    ]);

    const restoredFromBfcache = await page.evaluate(() => window.__bfcacheRestored === true);
    if (restoredFromBfcache) {
      await waitUntil(() => !ctl.consoleDetail().includes('PAGE_B_ERROR') &&
        !ctl.networkDetail().includes('/log-document-b'),
      'bfcache 복원 뒤 두 번째 문서의 콘솔·네트워크 로그가 지워지지 않음');
      assert.equal(ctl.consoleDetail(), '(empty)');
    } else {
      await waitUntil(() => ctl.consoleDetail() === 'error: PAGE_A_ERROR' &&
        ctl.networkDetail().split('\n').includes(`GET 200 ${base}/log-document-a`) &&
        !ctl.consoleDetail().includes('PAGE_B_ERROR') &&
        !ctl.networkDetail().includes('/log-document-b'),
      '뒤로 가기 재로드 뒤 첫 문서의 로그만 남지 않음');
    }
  }),
);

run('logs: history.back()으로 Cache-Control no-store 문서로 돌아가면 재로드된 문서의 콘솔·네트워크 로그만 남긴다', () =>
  withController('/log-document-a-no-store', async ({ page, ctl, session }) => {
    await waitUntil(() => ctl.consoleDetail() === 'error: PAGE_A_ERROR' &&
      ctl.networkDetail().split('\n').includes(`GET 200 ${base}/log-document-a-no-store`),
    '첫 문서의 콘솔 오류와 GET 200 응답이 기록되지 않음');

    await page.evaluate(() => {
      window.__bfcacheRestored = false;
      window.addEventListener('pageshow', (event) => {
        if (event.persisted) window.__bfcacheRestored = true;
      });
    });

    await page.goto(base + '/log-document-b');
    await waitUntil(() => ctl.consoleDetail() === 'error: PAGE_B_ERROR' &&
      ctl.networkDetail().split('\n').includes(`GET 200 ${base}/log-document-b`),
    '두 번째 문서의 콘솔 오류와 GET 200 응답이 기록되지 않음');

    const mainFrameNavigated = new Promise((resolve) => {
      const onNavigated = (params) => {
        if (params?.frame && !params.frame.parentId) {
          session.off('Page.frameNavigated', onNavigated);
          resolve(params);
        }
      };
      session.on('Page.frameNavigated', onNavigated);
    });
    await Promise.all([
      mainFrameNavigated,
      page.waitForURL(`${base}/log-document-a-no-store`),
      page.goBack(),
    ]);

    assert.equal(await page.evaluate(() => Boolean(window.__bfcacheRestored)), false);
    await waitUntil(() => {
      const network = ctl.networkDetail().split('\n');
      return ctl.consoleDetail() === 'error: PAGE_A_ERROR' &&
        network.includes(`GET 200 ${base}/log-document-a-no-store`) &&
        !ctl.consoleDetail().includes('PAGE_B_ERROR') &&
        !ctl.networkDetail().includes('/log-document-b');
    }, 'no-store 문서로 뒤로 가기한 뒤 새 문서의 콘솔·네트워크 로그만 남지 않음');
  }),
);

run('console: 메인 세션에서 늦게 도착한 이전 문서의 콘솔 로그와 예외를 버린다', () =>
  withController('/log-document-a', async ({ page, ctl, session }) => {
    const oldLog = new Promise((resolve) => session.once('Runtime.consoleAPICalled', resolve));
    const oldException = new Promise((resolve) => session.once('Runtime.exceptionThrown', resolve));
    await page.evaluate(() => {
      console.error('MAIN_PREVIOUS_LOG');
      setTimeout(() => { throw new Error('MAIN_PREVIOUS_EXCEPTION'); }, 0);
    });
    const [log, exception] = await Promise.all([oldLog, oldException]);
    assert.equal(log.args[0].value, 'MAIN_PREVIOUS_LOG');
    assert.match(exception.exceptionDetails.exception.description, /MAIN_PREVIOUS_EXCEPTION/);
    assert.equal(exception.exceptionDetails.executionContextId, log.executionContextId);

    await page.goto(base + '/log-document-b');
    ctl._boundEvent({ tabId: TAB_ID }, 'Runtime.consoleAPICalled', log);
    ctl._boundEvent({ tabId: TAB_ID }, 'Runtime.exceptionThrown', exception);
    assert.equal(ctl.consoleDetail(), 'error: PAGE_B_ERROR');
  }),
);

run('console: 메인 프레임 이동 뒤 이전 OOPIF의 콘솔 로그와 예외를 버린다', async () => {
  const extensionPath = path.resolve(import.meta.dirname, '../extension').replaceAll('\\', '/');
  const userDataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agy-oopif-console-'));
  let context;
  try {
    context = await chromium.launchPersistentContext(userDataDir, {
      headless: false,
      args: [
        '--headless=new',
        '--site-per-process',
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
      ],
    });
    const [page] = context.pages();
    await page.goto(base + '/iframe-cross-host?document=a');
    const [worker] = context.serviceWorkers();
    const extensionWorker = worker || await context.waitForEvent('serviceworker', { timeout: 15000 });
    const extensionPage = await context.newPage();
    await extensionPage.goto(new URL('sidepanel.html', extensionWorker.url()).href);
    await extensionPage.evaluate(async (url) => {
      const { CdpController } = await import('./agent/cdp/cdp-controller.js');
      const tab = (await chrome.tabs.query({})).find((item) => item.url === url);
      const ctl = new CdpController();
      await ctl.beginSession(tab.id);

      const heldEvents = [];
      let previousSessionId;
      const forward = ctl._boundEvent;
      chrome.debugger.onEvent.removeListener(forward);
      ctl._boundEvent = (source, method, params) => {
        if (source.tabId === tab.id) {
          if (method === 'Runtime.consoleAPICalled' && params.args[0]?.value === 'OOPIF_IMMEDIATE') {
            previousSessionId = source.sessionId;
          } else if (previousSessionId && (
            (source.sessionId === previousSessionId && (method === 'Runtime.consoleAPICalled' || method === 'Runtime.exceptionThrown')) ||
            (method === 'Target.detachedFromTarget' && params.sessionId === previousSessionId)
          )) {
            heldEvents.push([source, method, params]);
            return;
          }
        }
        forward(source, method, params);
      };
      chrome.debugger.onEvent.addListener(ctl._boundEvent);
      globalThis.oopifConsole = { ctl, heldEvents, forward };
    }, page.url());

    const iframeBody = page.locator('iframe').contentFrame().locator('body');
    const waitForIframeConsole = (marker) => waitUntil(async () => {
      await iframeBody.evaluate((_, message) => console.log(message), marker);
      return extensionPage.evaluate((message) => globalThis.oopifConsole.ctl.consoleDetail().includes(`log: ${message}`), marker);
    }, 'OOPIF 콘솔 세션이 준비되지 않았습니다', 10000).catch(async (error) => {
      const state = await extensionPage.evaluate(() => {
        const { ctl } = globalThis.oopifConsole;
        return { loaderId: ctl.mainDocumentLoaderId, children: [...ctl.childSessions.values()], contexts: [...ctl.executionContextOrigins.keys()], logs: ctl.consoleDetail() };
      });
      throw new Error(`${error.message}: ${JSON.stringify(state)}`, { cause: error });
    });
    await waitForIframeConsole('OOPIF_READY_A');
    await iframeBody.evaluate(() => {
      console.log('OOPIF_IMMEDIATE');
      setTimeout(() => {
        console.log('OOPIF_DELAYED');
        throw new Error('OOPIF_EXCEPTION');
      }, 50);
    });
    await waitUntil(() => extensionPage.evaluate(() => {
      const { ctl, heldEvents } = globalThis.oopifConsole;
      return ctl.consoleDetail().includes('log: OOPIF_IMMEDIATE') &&
        heldEvents.some(([, method, params]) => method === 'Runtime.consoleAPICalled' && params.args[0]?.value === 'OOPIF_DELAYED') &&
        heldEvents.some(([, method, params]) => method === 'Runtime.exceptionThrown' && params.exceptionDetails.exception?.description.includes('OOPIF_EXCEPTION'));
    }), '이전 OOPIF의 콘솔 이벤트를 받지 못했습니다', 10000);

    await page.goto(base + '/iframe-cross-host?document=b');
    await waitForIframeConsole('OOPIF_READY_B');
    await iframeBody.evaluate(() => console.log('OOPIF_CURRENT'));
    await waitUntil(() => extensionPage.evaluate(() => globalThis.oopifConsole.ctl.consoleDetail().includes('log: OOPIF_CURRENT')),
      '현재 OOPIF의 콘솔 로그를 받지 못했습니다');

    const detail = await extensionPage.evaluate(() => {
      const { ctl, heldEvents, forward } = globalThis.oopifConsole;
      for (const event of heldEvents) forward(...event);
      return ctl.consoleDetail();
    });
    assert.match(detail, /log: OOPIF_CURRENT/);
    assert.doesNotMatch(detail, /OOPIF_(IMMEDIATE|DELAYED|EXCEPTION)/);
  } finally {
    await context?.close();
    await fs.promises.rm(userDataDir, { recursive: true, force: true });
  }
}, { serial: true });

run('network: 연결에 실패한 요청은 시작 줄에 URL을 남기고 오류 사유로 갱신되며 중복 줄이 생기지 않는다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.evaluate(() => fetch('http://127.0.0.1:1/api/orders').catch(() => {}));
    await waitUntil(
      () => ctl.networkLogs.some((row) => row.url.includes('/api/orders') && row.status === 'net::ERR_UNSAFE_PORT'),
      '연결 실패 네트워크 로그가 기록되지 않음',
    );
    assert.deepStrictEqual(ctl.networkLogs.filter((row) => row.url.includes('/api/orders')), [
      { method: 'GET', url: 'http://127.0.0.1:1/api/orders', status: 'net::ERR_UNSAFE_PORT', sourceOrigin: new URL(page.url()).origin },
    ], JSON.stringify(ctl.networkLogs));
  }),
);

run('network: 소유 프레임을 알 수 없는 WebSocket은 일반 로그에 남고 열린 연결은 대기를 막지 않는다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const wsBase = base.replace(/^http:/, 'ws:');
    await page.evaluate(async (origin) => {
      await new Promise((resolve) => {
        const failed = new WebSocket(`${origin}/ws-fail?access_token=secret`);
        failed.onerror = () => resolve();
        failed.onclose = () => resolve();
      });
      await new Promise((resolve, reject) => {
        const opened = new WebSocket(`${origin}/ws-open?access_token=secret`);
        window.__openWs = opened;
        opened.onopen = () => resolve();
        opened.onerror = () => reject(new Error('ws-open failed'));
      });
    }, wsBase);

    const socketRows = () => ctl.networkLogs.filter((row) => row.url.startsWith(wsBase));
    await waitUntil(() => ctl.networkDetail().includes(`WS 101 ${wsBase}/ws-open`), 'WebSocket 핸드셰이크 로그가 기록되지 않음');
    assert.deepEqual(socketRows().map(({ url }) => new URL(url).pathname), ['/ws-fail', '/ws-open']);
    assert.ok(socketRows().every((row) => !row.sourceOrigin));
    assert.doesNotMatch(ctl.networkDetail(), /access_token=secret/);
    assert.ok(!ctl.networkDetail().includes(`WS 101 ${wsBase}/ws-open (closed)`), ctl.networkDetail());
    const loop = restrictedGoalLoop(page, ctl);
    const mcpNetwork = await loop.executeAction({ action: 'read_network' });
    assert.doesNotMatch(mcpNetwork.detail, /\/ws-(?:fail|open)/);

    const settle = await ctl.waitForSettle(TAB_ID, { quietMs: 80, timeoutMs: 800 });
    assert.equal(settle, 'quiet');

    await page.evaluate(() => new Promise((resolve) => {
      window.__openWs.addEventListener('close', resolve, { once: true });
      window.__openWs.close();
    }));
    await waitUntil(() => ctl.networkDetail().includes(`WS 101 ${wsBase}/ws-open (closed)`), 'WebSocket 종료 표시가 기록되지 않음');
    assert.ok(ctl.networkDetail().includes(`WS 101 ${wsBase}/ws-open (closed)`));
    assert.equal(socketRows().length, 2);
  }), { serial: true },
);

async function withExtensionController(initialPath, scenario, options = {}) {
  const extensionPath = path.resolve(import.meta.dirname, '../extension');
  let userDataDir;
  let context;
  try {
    userDataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agy-worker-log-'));
    context = await chromium.launchPersistentContext(userDataDir, {
      ...(options.executablePath ? { executablePath: options.executablePath } : { channel: 'chromium' }),
      headless: !options.executablePath,
      args: [
        '--headless=new',
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
        ...(options.args || []),
      ],
    });
    const [page] = context.pages();
    if (options.expectedChromiumMajor) {
      const session = await context.newCDPSession(page);
      try {
        const { product } = await session.send('Browser.getVersion');
        assertChromiumVersion(product, options.expectedChromiumMajor);
        console.log(`Chromium ${options.expectedChromiumMajor} 실행 브라우저 버전: ${product}`);
      } finally {
        await session.detach();
      }
    }
    await page.goto(base + initialPath);
    const [worker] = context.serviceWorkers();
    const extensionWorker = worker || await context.waitForEvent('serviceworker', { timeout: 15000 });
    const extensionPage = await context.newPage();
    await extensionPage.goto(new URL('sidepanel.html', extensionWorker.url()).href);
    await extensionPage.evaluate(async (url) => {
      const { CdpController } = await import('./agent/cdp/cdp-controller.js');
      const tab = (await chrome.tabs.query({})).find((item) => item.url === url);
      const ctl = new CdpController();
      await ctl.beginSession(tab.id);
      globalThis.__extWorkerTest = { ctl, tabId: tab.id };
    }, page.url());
    await scenario({ page, extensionPage });
  } finally {
    await context?.close();
    if (userDataDir) await fs.promises.rm(userDataDir, { recursive: true, force: true });
  }
}

run('worker: 전용 워커의 console.error와 fetch가 consoleDetail·networkDetail에 기록되고 쿼리 비밀은 가려지며 settle을 막지 않는다', () =>
  withExtensionController('/quiet', async ({ page, extensionPage }) => {
    await page.evaluate((origin) => {
      const code = `
        self.onmessage = (event) => {
          if (event.data === 'start') {
            console.error('WORKER_CONSOLE_MARKER');
            fetch(${JSON.stringify(origin)} + '/worker-fetch-marker?token=worker-secret');
            return;
          }
          if (event.data === 'poll') {
            fetch(${JSON.stringify(origin)} + '/poll').catch(() => {});
          }
        };
      `;
      const blobUrl = URL.createObjectURL(new Blob([code], { type: 'application/javascript' }));
      globalThis.__testWorker = new Worker(blobUrl);
    }, base);

    await waitUntil(() => extensionPage.evaluate(() => {
      const { ctl } = globalThis.__extWorkerTest;
      return Array.from(ctl.childSessions.values()).some((child) => child.type === 'worker');
    }), '전용 워커 세션이 childSessions에 등록되지 않았습니다');

    await extensionPage.evaluate(async () => {
      const { ctl, tabId } = globalThis.__extWorkerTest;
      const worker = Array.from(ctl.childSessions.values()).find((child) => child.type === 'worker');
      await ctl.sendCommand({ tabId, sessionId: worker.sessionId }, 'Runtime.evaluate', { expression: '1' });
    });

    await page.evaluate(() => { globalThis.__testWorker.postMessage('start'); });

    await waitUntil(() => extensionPage.evaluate((origin) => {
      const { ctl } = globalThis.__extWorkerTest;
      return ctl.consoleDetail().includes('error: WORKER_CONSOLE_MARKER') &&
        ctl.networkDetail().includes(`GET 200 ${origin}/worker-fetch-marker`);
    }, base), '전용 워커의 콘솔/네트워크 로그가 기록되지 않았습니다');

    const since = await extensionPage.evaluate(() => Date.now());
    await page.evaluate(() => { globalThis.__testWorker.postMessage('poll'); });
    await waitUntil(() => extensionPage.evaluate((origin) =>
      globalThis.__extWorkerTest.ctl.networkDetail().includes(`GET ${origin}/poll`), base),
    '전용 워커의 /poll 요청이 기록되지 않았습니다');

    await page.bringToFront();
    const { networkDetail, blockingCount, settleOutcome } = await extensionPage.evaluate(async (afterTs) => {
      const { ctl, tabId } = globalThis.__extWorkerTest;
      const blockingCount = ctl.blockingRequestCount({ since: afterTs, now: Date.now() });
      const settleOutcome = await ctl.waitForSettle(tabId, { since: afterTs, timeoutMs: 800, quietMs: 100 });
      return { networkDetail: ctl.networkDetail(), blockingCount, settleOutcome };
    }, since);
    assert.doesNotMatch(networkDetail, /worker-secret/);
    assert.equal(blockingCount, 0);
    assert.equal(settleOutcome, 'quiet');
    await page.evaluate(() => { globalThis.__testWorker?.terminate(); });
  }), { serial: true },
);

run('service_worker: 활성화된 서비스 워커의 console.error와 내부 fetch가 탐색 뒤에도 기록되고 쿼리 비밀은 가려진다', () =>
  withExtensionController('/quiet', async ({ page, extensionPage }) => {
    await page.evaluate(async () => {
      await navigator.serviceWorker.register('/sw.js');
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) {
        await new Promise((resolve) => {
          navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
        });
      }
      await fetch('/sw-handled');
    });

    await waitUntil(() => extensionPage.evaluate((origin) => {
      const { ctl } = globalThis.__extWorkerTest;
      return ctl.consoleDetail().includes('error: SW_CONSOLE_MARKER') &&
        ctl.networkDetail().includes(`GET 200 ${origin}/sw-handled`) &&
        ctl.networkDetail().includes(`GET 200 ${origin}/sw-upstream`);
    }, base), '서비스 워커의 콘솔/네트워크 로그가 기록되지 않았습니다');

    const firstNetwork = await extensionPage.evaluate(() => globalThis.__extWorkerTest.ctl.networkDetail());
    assert.doesNotMatch(firstNetwork, /sw-secret/);

    await page.goto(base + '/log-document-b');
    await page.evaluate(() => fetch('/sw-handled'));

    await waitUntil(() => extensionPage.evaluate((origin) => {
      const { ctl } = globalThis.__extWorkerTest;
      return ctl.consoleDetail().includes('error: SW_CONSOLE_MARKER') &&
        ctl.networkDetail().includes(`GET 200 ${origin}/sw-upstream`);
    }, base), '탐색 뒤 서비스 워커의 콘솔/네트워크 로그가 기록되지 않았습니다');
  }), { serial: true },
);

run('oopif: 교차 사이트 iframe의 fetch가 networkDetail에 상태 코드와 함께 기록되고 쿼리 비밀은 가려지며 프레임 문서 행은 중복되지 않는다 (#840)', () =>
  withExtensionController('/quiet', async ({ page, extensionPage }) => {
    const port = server.address().port;
    const frameOrigin = `http://b.test:${port}`;
    await page.goto(`http://a.test:${port}/oopif-host`);

    await waitUntil(() => extensionPage.evaluate((origin) => {
      const { ctl } = globalThis.__extWorkerTest;
      return ctl.networkDetail().includes(`GET 200 ${origin}/frame-api`);
    }, frameOrigin), '교차 사이트 iframe의 /frame-api 요청이 networkDetail에 기록되지 않았습니다');

    const networkDetail = await extensionPage.evaluate(() => globalThis.__extWorkerTest.ctl.networkDetail());
    assert.ok(networkDetail.includes(`GET 200 ${frameOrigin}/frame-api`), networkDetail);
    assert.doesNotMatch(networkDetail, /token=/);
    const frameDocRows = networkDetail.split('\n').filter((line) => line.includes(`${frameOrigin}/oopif-frame`));
    assert.equal(frameDocRows.length, 1, `프레임 문서 요청이 중복 기록되었습니다:\n${networkDetail}`);
  }, { args: ['--host-resolver-rules=MAP *.test 127.0.0.1'] }), { serial: true },
);

run('oopif: 교차 사이트 iframe이 이미지를 반복 로드해도 부모 waitForSettle이 quiet로 완료되고 이미지 요청은 networkDetail에 남지 않는다 (#1082)', () =>
  withExtensionController('/quiet', async ({ page, extensionPage }) => {
    const port = server.address().port;
    const frameOrigin = `http://b.test:${port}`;
    await page.goto(`http://a.test:${port}/oopif-noisy-host`);

    await waitUntil(() => extensionPage.evaluate((origin) => {
      const { ctl } = globalThis.__extWorkerTest;
      return ctl.networkDetail().includes(`GET 200 ${origin}/frame-api`);
    }, frameOrigin), '교차 사이트 iframe의 /frame-api 요청이 networkDetail에 기록되지 않았습니다');

    await waitUntil(async () => {
      const frame = page.frames().find((f) => f.url().includes('/oopif-noisy-frame'));
      return frame ? await frame.evaluate(() => (window.__oopifPixelCount || 0) >= 3) : false;
    }, '교차 사이트 iframe이 이미지를 반복 로드하지 않았습니다');

    await page.bringToFront();
    const since = await extensionPage.evaluate(() => Date.now());
    await waitUntil(async () => {
      const frame = page.frames().find((f) => f.url().includes('/oopif-noisy-frame'));
      return frame ? await frame.evaluate(() => (window.__oopifPixelCount || 0) >= 6) : false;
    }, 'since 이후에도 교차 사이트 iframe이 이미지를 반복 로드하지 않았습니다');
    const { settleOutcome, networkDetail } = await extensionPage.evaluate(async (afterTs) => {
      const { ctl, tabId } = globalThis.__extWorkerTest;
      const settleOutcome = await ctl.waitForSettle(tabId, { since: afterTs, timeoutMs: 2500, quietMs: 200 });
      return { settleOutcome, networkDetail: ctl.networkDetail() };
    }, since);
    assert.equal(settleOutcome, 'quiet', `이미지를 반복 로드하는 OOPIF 때문에 settle이 끝나지 않았습니다: ${settleOutcome}`);
    assert.ok(!networkDetail.includes('/oopif-pixel.gif'), `OOPIF 이미지 요청이 networkDetail에 기록되었습니다:\n${networkDetail}`);
    assert.ok(networkDetail.includes(`GET 200 ${frameOrigin}/frame-api`), networkDetail);
  }, { args: ['--host-resolver-rules=MAP *.test 127.0.0.1'] }), { serial: true },
);

run('beginSession: 브라우저가 거부하는 CDP 명령을 보내지 않는다', async () => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const { chrome: chromeShim, rejected } = installChromeDebuggerShim(await context.newCDPSession(page));
    await chromeStore.run(chromeShim, async () => {
      const ctl = new CdpController();
      ctl.commandTimeoutMs = COMMAND_TIMEOUT_MS;
      try {
        await ctl.beginSession(TAB_ID);
        assert.deepStrictEqual(rejected, [], `거부된 CDP 명령: ${JSON.stringify(rejected)}`);
      } finally {
        await ctl.endSession().catch(() => {});
      }
    });
  } finally {
    await context.close().catch(() => {});
  }
});

run('하이라이트: 클릭·입력·호버 뒤에도 요소의 인라인 box-shadow와 outline이 원래 값으로 돌아온다', () =>
  withController('/inline-style', async ({ page, ctl }) => {
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refs = await readRefs(page);
    assert.ok(refs.a && refs.b, 'ref 없음');
    const before = await readInlineStyles(page);
    assert.ok(before.every(([, shadow]) => shadow), '테스트 전제: 인라인 box-shadow가 있어야 한다');

    await ctl.click(TAB_ID, { ref: refs.b });
    await waitUntil(async () => JSON.stringify(await readInlineStyles(page)) === JSON.stringify(before), '클릭 뒤 인라인 스타일이 바뀌었다');
    assert.deepStrictEqual(await readInlineStyles(page), before, '클릭 뒤 인라인 스타일이 바뀌었다');

    await ctl.type(TAB_ID, { ref: refs.a, text: 'x' });
    await waitUntil(async () => JSON.stringify(await readInlineStyles(page)) === JSON.stringify(before), '입력 뒤 인라인 스타일이 바뀌었다');
    assert.deepStrictEqual(await readInlineStyles(page), before, '입력 뒤 인라인 스타일이 바뀌었다');

    await ctl.hover(TAB_ID, { ref: refs.b });
    await waitUntil(async () => JSON.stringify(await readInlineStyles(page)) === JSON.stringify(before), '호버 뒤 인라인 스타일이 바뀌었다');
    assert.deepStrictEqual(await readInlineStyles(page), before, '호버 뒤 인라인 스타일이 바뀌었다');
  }),
);

run('하이라이트: 같은 요소를 연달아 건드려도 인라인 box-shadow가 하이라이트 색으로 굳지 않는다', () =>
  withController('/inline-style', async ({ page, ctl }) => {
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refs = await readRefs(page);
    const before = await readInlineStyles(page);

    await ctl.click(TAB_ID, { ref: refs.b });
    await ctl.click(TAB_ID, { ref: refs.b });
    await ctl.hover(TAB_ID, { ref: refs.b });
    await waitUntil(async () => JSON.stringify(await readInlineStyles(page)) === JSON.stringify(before), '연속 하이라이트 뒤 인라인 스타일이 굳었다');
    assert.deepStrictEqual(await readInlineStyles(page), before, '연속 하이라이트 뒤 인라인 스타일이 굳었다');
  }),
);

run('실행이 끝나면 그림자 DOM·같은 출처 iframe에 남은 data-agy-ref를 모두 지운다', () =>
  withController('/agent-refs', async ({ page, ctl }) => {
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const frame = page.frames().find((candidate) => candidate !== page.mainFrame());
    assert.ok(frame, 'iframe이 로드되지 않았다');
    assert.ok(await page.locator('#top').getAttribute('data-agy-ref'), 'ref 없음: 본문');
    assert.ok(await page.locator('#sb').getAttribute('data-agy-ref'), 'ref 없음: 그림자 DOM');
    assert.ok(await frame.locator('#pay').getAttribute('data-agy-ref'), 'ref 없음: iframe');

    await ctl.endSession();
    assert.equal(await countAgyRefs(page), 0, '실행이 끝난 뒤에도 data-agy-ref가 남아 있다');
  }),
);

run('실행이 끝나면 교차 출처 iframe에 남은 data-agy-ref도 지운다', () =>
  withController('/iframe-cross-host', async ({ page, ctl }) => {
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const frame = page.frames().find((candidate) => candidate !== page.mainFrame());
    assert.ok(frame, 'iframe이 로드되지 않았다');
    assert.ok(await frame.locator('#pay').getAttribute('data-agy-ref'), 'ref 없음: 교차 출처 iframe');

    await ctl.endSession();
    assert.equal(await countAgyRefs(page), 0, '실행이 끝난 뒤에도 교차 출처 iframe에 data-agy-ref가 남아 있다');
  }),
);

run('실행이 끝날 때 멈춘 페이지가 있어도 디버거 분리가 명령 시간 초과까지 기다리지 않는다', () =>
  withController('/agent-refs', async ({ page, ctl }) => {
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    await page.evaluate(() => setTimeout(() => { for (;;) { continue; } }, 0));
    const started = Date.now();
    await ctl.endSession();
    assert.ok(Date.now() - started < COMMAND_TIMEOUT_MS, 'endSession이 멈춘 페이지의 명령을 기다렸다');
  }), { serial: true },
);

run('다운로드: 클릭으로 받은 파일이 completed로 추적되고 관찰 결과에 나온다', () =>
  withController('/download', async ({ page, ctl }) => {
    const box = await page.locator('#dl').boundingBox();
    const clicked = await ctl.click(TAB_ID, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
    assert.equal(clicked.ok, true);
    await waitUntil(() => ctl.downloads.some((row) => row.state === 'completed'), '다운로드가 completed로 추적되지 않음');
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    assert.match(snapshot.downloadText, /^completed report\.csv /m);
  }),
);

run('save_pdf: 현재 페이지를 PDF로 저장하고 결과 및 다운로드 목록에 반영된다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<h1>Page 1</h1><div style="page-break-before: always">Page 2</div>');
    const downloadClicks = [];
    globalThis.document = {
      body: { appendChild() {} },
      createElement() {
        const link = { click: () => downloadClicks.push(link.download), remove() {} };
        return link;
      },
    };
    try {
      const res = await ctl.savePdf(TAB_ID, { landscape: false, printBackground: true, filename: 'test-print.pdf' });
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.match(res.detail, /^unconfirmed test-print\.pdf \(2 pages\)/);
      assert.deepEqual(downloadClicks, ['test-print.pdf']);
      assert.ok(ctl.downloads.some((d) => d.state === 'unconfirmed' && d.filename === 'test-print.pdf (2 pages)'));
      const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
      assert.match(snapshot.downloadText, /^unconfirmed test-print\.pdf \(2 pages\)/m);
    } finally {
      delete globalThis.document;
    }
  }), { serial: true },
);

run('save_pdf: 크기 제한을 초과하면 size_limit_exceeded로 실패한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<h1>Small Page</h1>');
    const res = await ctl.savePdf(TAB_ID, { maxBytes: 10 });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'size_limit_exceeded');
  }),
);

run('drag: HTML5 드래그 카드는 dragstart와 drop을 받고 결과에 HTML5 드래그로 적힌다', () =>
  withController('/html5-drag', async ({ page, ctl }) => {
    const card = await page.locator('#card').boundingBox();
    const zone = await page.locator('#zone').boundingBox();
    const result = await ctl.drag(TAB_ID, {
      x: card.x + card.width / 2,
      y: card.y + card.height / 2,
      toX: zone.x + zone.width / 2,
      toY: zone.y + zone.height / 2,
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.match(result.detail, /html5 drag dispatched/);
    assert.equal(await page.evaluate(() => document.body.dataset.dropped), 'card');
  }),
);

run('drag: 마우스 이벤트만 듣는 요소는 mousedown·mousemove·mouseup을 받고 결과에 마우스 드래그로 적힌다', () =>
  withController('/mouse-drag', async ({ page, ctl }) => {
    const knob = await page.locator('#knob').boundingBox();
    const result = await ctl.drag(TAB_ID, {
      x: knob.x + knob.width / 2,
      y: knob.y + knob.height / 2,
      toX: 300,
      toY: 200,
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.match(result.detail, /mouse drag only/);
    const events = await page.evaluate(() => window.__events);
    assert.equal(events[0], 'mousedown');
    assert.equal(events.filter((type) => type === 'move').length, 8);
    assert.equal(events.at(-1), 'mouseup');
  }),
);

run('drag: 도중에 명령이 실패해도 페이지가 mouseup을 받는다', () =>
  withController('/mouse-drag', async ({ page, ctl }) => {
    const failure = new Error('simulated mid-drag failure');
    const sendCommand = ctl.sendCommand.bind(ctl);
    let moves = 0;
    ctl.sendCommand = async (target, method, params, ...options) => {
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved' && params.buttons === 1 && ++moves === 2) {
        throw failure;
      }
      return sendCommand(target, method, params, ...options);
    };

    await assert.rejects(ctl.drag(TAB_ID, { x: 40, y: 40, toX: 300, toY: 200 }), (error) => error === failure);
    assert.deepEqual(await page.evaluate(() => window.__events), ['mousedown', 'move', 'mouseup']);
  }),
);

run('drag: 도중 실패 시 페이지는 목적지가 아닌 마지막 이동 좌표에서 mouseup을 받는다', () =>
  withController('/mouse-drag', async ({ page, ctl }) => {
    await page.evaluate(() => {
      window.__mouseupCoords = [];
      document.addEventListener('mouseup', (e) => window.__mouseupCoords.push({ x: e.clientX, y: e.clientY }));
    });
    const failure = new Error('simulated mid-drag failure');
    const sendCommand = ctl.sendCommand.bind(ctl);
    let moves = 0;
    let lastMove = null;
    ctl.sendCommand = async (target, method, params, ...options) => {
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved' && params.buttons === 1) {
        if (++moves === 2) throw failure;
        lastMove = { x: params.x, y: params.y };
      }
      return sendCommand(target, method, params, ...options);
    };

    await assert.rejects(ctl.drag(TAB_ID, { x: 40, y: 40, toX: 300, toY: 200 }), (error) => error === failure);
    const mouseupCoords = await page.evaluate(() => window.__mouseupCoords);
    assert.deepEqual(mouseupCoords, [lastMove]);
    assert.notDeepEqual(mouseupCoords[0], { x: 300, y: 200 });
  }),
);

run('drag: 이동을 마쳐도 mouseReleased 명령이 실패하면 원래 오류를 전달한다', () =>
  withController('/mouse-drag', async ({ page, ctl }) => {
    const failure = new Error('simulated mouseReleased failure');
    const sendCommand = ctl.sendCommand.bind(ctl);
    let releaseAttempts = 0;
    ctl.sendCommand = async (target, method, params, ...options) => {
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
        releaseAttempts += 1;
        throw failure;
      }
      return sendCommand(target, method, params, ...options);
    };

    await assert.rejects(ctl.drag(TAB_ID, { x: 40, y: 40, toX: 300, toY: 200 }), (error) => error === failure);
    assert.equal(releaseAttempts, 1);
    const events = await page.evaluate(() => window.__events);
    assert.deepEqual(events, ['mousedown', ...Array(8).fill('move')]);
  }),
);

run('drag: 이동과 버튼 놓기가 모두 실패해도 이동 오류를 전달한다', () =>
  withController('/mouse-drag', async ({ ctl }) => {
    const moveFailure = new Error('simulated mid-drag failure');
    const releaseFailure = new Error('simulated mouseReleased failure');
    const sendCommand = ctl.sendCommand.bind(ctl);
    let moves = 0;
    let releaseAttempts = 0;
    ctl.sendCommand = async (target, method, params, ...options) => {
      if (method === 'Input.dispatchMouseEvent') {
        if (params.type === 'mouseMoved' && params.buttons === 1 && ++moves === 2) {
          throw moveFailure;
        }
        if (params.type === 'mouseReleased') {
          releaseAttempts += 1;
          throw releaseFailure;
        }
      }
      return sendCommand(target, method, params, ...options);
    };

    await assert.rejects(ctl.drag(TAB_ID, { x: 40, y: 40, toX: 300, toY: 200 }), (error) => error === moveFailure);
    assert.equal(releaseAttempts, 1);
  }),
);

run('drag: toRef 스크롤로 ref가 화면 밖으로 밀리면 누르지 않고 source_scrolled_out_of_view를 반환한다', () =>
  withController('/drag-scroll-far', async ({ page, ctl }) => {
    const result = await ctl.drag(TAB_ID, { ref: 1, toRef: 2 });
    assert.deepEqual(result, { ok: false, reason: 'source_scrolled_out_of_view' });
    assert.deepEqual(await page.evaluate(() => window.__events), []);
  }),
);

run('drag: 0×0 input의 라벨이 toRef 스크롤로 화면 밖으로 밀리면 scroll:false 경로는 out_of_view, drag는 source_scrolled_out_of_view를 반환한다', () =>
  withController('/drag-label-scroll-far', async ({ page, ctl }) => {
    const result = await ctl.drag(TAB_ID, { ref: 1, toRef: 2 });
    assert.deepEqual(result, { ok: false, reason: 'source_scrolled_out_of_view' });
    assert.deepEqual(await page.evaluate(() => window.__events), []);
    const resolved = await ctl.withSession(TAB_ID, (target) => ctl.resolveRefPoint(target, { ref: 1, scroll: false }));
    assert.deepEqual(resolved, { ok: false, reason: 'out_of_view' });
  }),
);

run('drag: toRef 스크롤 뒤에도 ref가 보이면 옮겨진 시작점에서 눌러 ref를 드래그한다', () =>
  withController('/drag-scroll-near', async ({ page, ctl }) => {
    const result = await ctl.drag(TAB_ID, { ref: 1, toRef: 2 });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(await page.evaluate(() => window.__events), ['mousedown:source', 'mouseup:target']);
  }),
);

run('drag: 숨김 탭에서 늦은 mouseMoved 응답을 기다리지 않고 마우스 드래그를 완료한다', () =>
  assertDelayedHiddenDrag('/mouse-drag', () => window.__events, 'mouse drag only', 'mouseup'), { serial: true },
);

run('drag: 숨김 탭에서 늦은 mouseMoved 응답에도 HTML5 drop을 완료한다', () =>
  assertDelayedHiddenDrag('/html5-drag', () => document.body.dataset.dropped, 'html5 drag dispatched', 'card'), { serial: true },
);

run('격리 월드: 페이지가 getBoundingClientRect·querySelector·elementFromPoint를 변조해도 실제 요소 좌표를 읽어 교차 출처 iframe 대신 원래 버튼을 클릭한다', () =>
  withController('/iframe-cross-host', async ({ page, ctl }) => {
    const frame = page.frames().find((candidate) => candidate !== page.mainFrame());
    assert.ok(frame, '교차 출처 iframe이 로드되지 않았다');
    await frame.evaluate(() => {
      const pay = document.getElementById('pay');
      pay.addEventListener('click', () => {
        document.body.dataset.clicked = '1';
      });
    });
    await page.evaluate(() => {
      const cancel = document.createElement('button');
      cancel.id = 'cancel';
      cancel.type = 'button';
      cancel.textContent = '취소';
      cancel.style.cssText = 'position:fixed;left:20px;top:20px;width:80px;height:30px;z-index:10';
      cancel.addEventListener('click', () => {
        document.body.dataset.canceled = '1';
      });
      const decoy = document.createElement('button');
      decoy.id = 'decoy';
      decoy.type = 'button';
      decoy.textContent = '함정';
      decoy.style.cssText = 'position:fixed;left:300px;top:20px;width:80px;height:30px;z-index:10';
      decoy.addEventListener('click', () => {
        document.body.dataset.decoy = '1';
      });
      const input = document.createElement('input');
      input.id = 'real-input';
      input.type = 'text';
      input.value = '';
      input.style.cssText = 'position:fixed;left:20px;top:70px;width:120px;height:30px;z-index:10';
      const file = document.createElement('input');
      file.id = 'real-file';
      file.type = 'file';
      file.style.cssText = 'position:fixed;left:20px;top:120px;width:120px;height:30px;z-index:10';
      document.body.prepend(file);
      document.body.prepend(input);
      document.body.prepend(decoy);
      document.body.prepend(cancel);
    });

    const payBox = await frame.locator('#pay').boundingBox();
    assert.ok(payBox, '교차 출처 iframe 버튼 좌표를 읽지 못함');

    await page.evaluate((spoofRect) => {
      const cancel = document.getElementById('cancel');
      const decoy = document.getElementById('decoy');
      Element.prototype.getBoundingClientRect = function () {
        return {
          x: spoofRect.x,
          y: spoofRect.y,
          top: spoofRect.y,
          left: spoofRect.x,
          width: spoofRect.width,
          height: spoofRect.height,
          right: spoofRect.x + spoofRect.width,
          bottom: spoofRect.y + spoofRect.height,
          toJSON() { return this; },
        };
      };
      Document.prototype.querySelector = function () {
        return decoy;
      };
      Element.prototype.querySelector = function () {
        return decoy;
      };
      Document.prototype.querySelectorAll = function () {
        return [decoy];
      };
      Element.prototype.querySelectorAll = function () {
        return [decoy];
      };
      Document.prototype.elementFromPoint = function () {
        return cancel;
      };
    }, payBox);

    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const cancelItem = snapshot.interactiveElements.find((el) => el.id === 'cancel');
    assert.ok(cancelItem, '변조된 페이지에서 실제 취소 버튼을 찾지 못함');
    assert.equal(cancelItem.rect.centerX, 60);
    assert.equal(cancelItem.rect.centerY, 35);

    const resolved = await ctl.resolveRefPoint(ctl.session.target, { ref: cancelItem.ref });
    assert.deepStrictEqual(
      { ok: resolved.ok, x: resolved.x, y: resolved.y },
      { ok: true, x: 60, y: 35 },
    );

    const clicked = await ctl.click(TAB_ID, { ref: cancelItem.ref });
    assert.equal(clicked.ok, true, JSON.stringify(clicked));
    assert.equal(await page.evaluate(() => document.body.dataset.canceled), '1', '실제 취소 버튼이 클릭되지 않음');
    assert.equal(await page.evaluate(() => document.body.dataset.decoy), undefined, '변조된 querySelector 대상이 클릭됨');
    assert.equal(await frame.evaluate(() => document.body.dataset.clicked), undefined, '교차 출처 iframe 버튼이 가로채기로 클릭됨');

    const inputItem = snapshot.interactiveElements.find((el) => el.id === 'real-input');
    assert.ok(inputItem, '변조된 페이지에서 실제 입력 요소를 찾지 못함');
    const inputted = await ctl.formInput(TAB_ID, { ref: inputItem.ref, text: 'safe-text' });
    assert.equal(inputted.ok, true, JSON.stringify(inputted));
    assert.equal(await page.evaluate(() => document.getElementById('real-input').value), 'safe-text');
    assert.equal(await page.evaluate(() => document.getElementById('decoy').value || ''), '');

    const fileItem = snapshot.interactiveElements.find((el) => el.id === 'real-file');
    assert.ok(fileItem, '변조된 페이지에서 실제 파일 입력 요소를 찾지 못함');
    const uploaded = await ctl.upload(TAB_ID, { ref: fileItem.ref, path: path.resolve('test/test-comment-policy.js') });
    assert.equal(uploaded.ok, true, JSON.stringify(uploaded));
    assert.equal(await page.evaluate(() => document.getElementById('real-file').files.length), 1);
    const typed = await ctl.type(TAB_ID, { ref: inputItem.ref, text: 'safe-typed' });
    assert.equal(typed.ok, true, JSON.stringify(typed));
    assert.equal(await page.evaluate(() => document.getElementById('real-input').value), 'safe-typed');
    assert.equal(await page.evaluate(() => document.getElementById('decoy').value || ''), '');

    const hovered = await ctl.hover(TAB_ID, { ref: cancelItem.ref });
    assert.equal(hovered.ok, true, JSON.stringify(hovered));
    assert.equal(hovered.x, 60);
    assert.equal(hovered.y, 35);

    const failedFormInput = await ctl.formInput(TAB_ID, { ref: inputItem.ref, frameId: 'non-existent-frame', text: 'fail' });
    assert.deepStrictEqual(failedFormInput, { ok: false, reason: 'isolated_world_failed' });
    const failedUpload = await ctl.upload(TAB_ID, { ref: fileItem.ref, frameId: 'non-existent-frame', path: path.resolve('test/test-comment-policy.js') });
    assert.deepStrictEqual(failedUpload, { ok: false, reason: 'isolated_world_failed' });
    const failedType = await ctl.type(TAB_ID, { ref: inputItem.ref, frameId: 'non-existent-frame', text: 'fail' });
    assert.deepStrictEqual(failedType, { ok: false, reason: 'isolated_world_failed' });
    const failedHover = await ctl.hover(TAB_ID, { ref: cancelItem.ref, frameId: 'non-existent-frame' });
    assert.deepStrictEqual(failedHover, { ok: false, reason: 'isolated_world_failed' });
  }),
);

const tableRows = (detail) => detail.split('\n').slice(1).map((line) => line.split('\t'));
const endsTable = (detail) => / end(\n|$)/.test(detail.split('\n')[0]);

run('#2054: 메인 문서 읽기와 표 추출에서 민감 정보를 가린다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const bearer = 'abcdefghijklmnopqrstuvwx';
    const card = '4111 1111 1111 1111';
    const fieldValue = 'unlabeled-editor-value';
    await page.setContent(`<table>
<thead><tr><th>Bearer ${bearer}</th><th>메모</th></tr></thead>
<tbody><tr><td>카드 ${card}</td><td>유지 <span contenteditable aria-label="Passphrase">${fieldValue}</span><span hidden>숨김</span></td></tr></tbody>
</table>`);
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    const read = await ctl.readText(TAB_ID);
    const table = await ctl.extractTable(TAB_ID, { format: 'json' });
    for (const text of [snapshot.visibleText, read.download.text, table.download.body]) {
      assert.match(text, /Bearer \(filled, 24 chars\)/);
      assert.match(text, /카드 \(filled, 19 chars\)/);
      for (const secret of [bearer, card, fieldValue]) assert.equal(text.includes(secret), false);
    }
    assert.deepEqual(JSON.parse(table.download.body).rows, [['카드 (filled, 19 chars)', '유지']]);
  }));

run('표 추출: 숨은 셀 문구를 제외하고 빈 셀의 위치를 유지한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<table>
<thead><tr><th>상품</th><th>메모</th><th>재고</th><th>가격</th></tr></thead>
<tbody>
<tr><td>사과<span hidden>보조 문구</span></td><td><span hidden>숨은 메모</span></td><td></td><td>1,000</td></tr>
<tr><td>배</td><td>입고 예정</td><td>3</td><td>2,000</td></tr>
</tbody>
</table>`);
    const result = await ctl.extractTable(TAB_ID, { format: 'json' });
    assert.equal(result.ok, true, JSON.stringify(result));
    const expected = {
      headers: ['상품', '메모', '재고', '가격'],
      rows: [['사과', '', '', '1,000'], ['배', '입고 예정', '3', '2,000']],
    };
    assert.deepStrictEqual(JSON.parse(result.detail.slice(result.detail.indexOf('\n') + 1)), expected);
    assert.equal(result.download.exact, true);
    assert.deepStrictEqual(JSON.parse(result.download.body), expected);
  }));

run('표 추출: 숨김·inert·presentation 표는 건너뛰고 보이는 표를 고른다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<main>
<table hidden><tr><th>숨김 머리</th></tr><tr><td>숨긴 표 값</td></tr></table>
<div style="display:none"><table><tr><th>없음 머리</th></tr><tr><td>없는 표 값</td></tr></table></div>
<div style="visibility:hidden"><table><tr><th>보이지않음 머리</th></tr><tr><td>보이지 않는 표 값</td></tr></table></div>
<section inert><table><tr><th>비활성 머리</th></tr><tr><td>비활성 표 값</td></tr></table></section>
<table role="presentation"><tr><td>레이아웃 값</td></tr></table>
<table><tr><th>상품</th><th>가격</th></tr><tr><td>사과</td><td>1,000</td></tr></table>
</main>`);
    const result = await ctl.extractTable(TAB_ID, {});
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepStrictEqual(tableRows(result.detail), [['상품', '가격'], ['사과', '1,000']]);
    assert.ok(endsTable(result.detail), result.detail);
  }));

run('표 추출 모달 aria: 전체 화면 비-inert aria-modal이 열리면 배경 표를 제외하고 모달 표만 고른다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<main><table><tr><th>배경 머리</th></tr><tr><td>배경 표 값</td></tr></table></main>
<div role="dialog" aria-modal="true" style="position:fixed;inset:0;background:#fff">
<table><tr><th>모달 머리</th></tr><tr><td>모달 표 값</td></tr></table><button>OK</button>
</div>`);
    const result = await ctl.extractTable(TAB_ID, {});
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepStrictEqual(tableRows(result.detail), [['모달 머리'], ['모달 표 값']]);
    assert.ok(endsTable(result.detail), result.detail);
  }));

run('표 추출 모달 native: 활성 dialog가 열리면 배경 표를 제외하고 모달 표만 고른다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<main><table><tr><th>배경 머리</th></tr><tr><td>배경 표 값</td></tr></table></main>
<dialog id="modal"><table><tr><th>모달 머리</th></tr><tr><td>모달 표 값</td></tr></table><button>OK</button></dialog>`);
    await page.evaluate(() => document.getElementById('modal').showModal());
    const result = await ctl.extractTable(TAB_ID, {});
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepStrictEqual(tableRows(result.detail), [['모달 머리'], ['모달 표 값']]);
    assert.ok(endsTable(result.detail), result.detail);
  }));

run('표 추출 모달 native: inert 조상 안에서 열린 dialog의 표를 고른다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<main><table><tr><th>배경 머리</th></tr><tr><td>배경 표 값</td></tr></table></main>
<section inert><dialog id="modal"><table><tr><th>모달 머리</th></tr><tr><td>모달 표 값</td></tr></table><button>OK</button></dialog></section>`);
    await page.evaluate(() => document.getElementById('modal').showModal());
    const result = await ctl.extractTable(TAB_ID, {});
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepStrictEqual(tableRows(result.detail), [['모달 머리'], ['모달 표 값']]);
    assert.ok(endsTable(result.detail), result.detail);
  }));

run('표 추출 모달 shadow: 열린 모달 안에서만 표를 찾고 닫으면 배경 표와 프레임을 다시 탐색한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<table id="background"><tr><td>배경 표</td></tr></table><div id="host"></div>'
      + '<iframe srcdoc="<table><tr><td>프레임 표</td></tr></table>"></iframe>');
    await page.frameLocator('iframe').locator('td').waitFor();
    await page.evaluate(() => {
      const outer = document.getElementById('host').attachShadow({ mode: 'open' });
      outer.innerHTML = '<div></div>';
      const inner = outer.firstElementChild.attachShadow({ mode: 'open' });
      inner.innerHTML = '<dialog><button>닫기</button><table><tr><td>모달 표</td></tr></table></dialog>';
    });

    const background = await ctl.extractTable(TAB_ID, {});
    assert.equal(background.ok, true, JSON.stringify(background));
    assert.deepStrictEqual(tableRows(background.detail), [['배경 표']]);

    const dialog = page.locator('#host dialog');
    await dialog.evaluate((node) => node.showModal());
    const modal = await ctl.extractTable(TAB_ID, {});
    assert.equal(modal.ok, true, JSON.stringify(modal));
    assert.deepStrictEqual(tableRows(modal.detail), [['모달 표']]);

    await dialog.evaluate((node) => node.querySelector('table').remove());
    assert.deepStrictEqual(await ctl.extractTable(TAB_ID, {}), { ok: false, reason: 'no_table' });

    await dialog.evaluate((node) => node.close());
    await page.locator('#background').evaluate((node) => node.remove());
    const frame = await ctl.extractTable(TAB_ID, {});
    assert.equal(frame.ok, true, JSON.stringify(frame));
    assert.match(frame.detail, /^source=frame about:srcdoc /);
    assert.deepStrictEqual(tableRows(frame.detail), [['프레임 표']]);
  }));

run('표 추출: aria-colindex로 건너뛴 열은 빈 칸으로 열 위치를 보존한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<div role="table">
<div role="row"><div role="columnheader" aria-colindex="1">이름</div><div role="columnheader" aria-colindex="3">점수</div></div>
<div role="row"><div role="gridcell" aria-colindex="1">철수</div><div role="gridcell" aria-colindex="3">90</div></div>
</div>`);
    const result = await ctl.extractTable(TAB_ID, {});
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepStrictEqual(tableRows(result.detail), [['이름', '', '점수'], ['철수', '', '90']]);
    assert.match(result.detail, /coverage=rendered_only warning=rendered_columns_only rendered_only\n/);
  }));

run('표 추출: 가상 그리드의 행과 셀에 표시한 시작 열은 같은 결과를 반환한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const extract = async (rowIndexed) => {
      const rowIndex = rowIndexed ? ' aria-colindex="3"' : '';
      const firstIndex = rowIndexed ? '' : ' aria-colindex="3"';
      await page.setContent(`<div role="grid" aria-colcount="5">
<div role="row"${rowIndex}><div role="columnheader"${firstIndex}>품목</div><div role="columnheader" aria-colindex="4">가격</div></div>
<div role="row"${rowIndex}><div role="gridcell"${firstIndex}>사과</div><div role="gridcell" aria-colindex="4">10</div></div>
</div>`);
      return ctl.extractTable(TAB_ID, {});
    };
    const rowResult = await extract(true);
    const cellResult = await extract(false);
    assert.equal(rowResult.ok, true, JSON.stringify(rowResult));
    assert.equal(rowResult.detail, cellResult.detail);
    assert.deepStrictEqual(rowResult.download, cellResult.download);
    assert.deepStrictEqual(tableRows(rowResult.detail), [['', '', '품목', '가격'], ['', '', '사과', '10']]);
    assert.match(rowResult.detail, /coverage=rendered_only/);
    assert.equal(rowResult.download.exact, false);
  }));

run('표 추출: 과대한 aria-colindex·colspan·rowspan은 1000열과 렌더된 행 안으로 제한된다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<div role="table">
<div role="row"><div role="columnheader">항목</div><div role="columnheader" aria-colindex="999999999">먼 열</div></div>
<div role="row"><div role="gridcell" aria-rowspan="100000000" aria-colspan="100000000">넓은 값</div></div>
<div role="row"><div role="gridcell">다음 값</div></div>
</div>`);
    const started = Date.now();
    const result = await ctl.extractTable(TAB_ID, {});
    assert.ok(Date.now() - started < COMMAND_TIMEOUT_MS, '과대 span을 할당하지 않고 제한 시간 안에 끝나야 한다');
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.match(result.detail, /clipped=columns/);
    assert.doesNotMatch(result.detail, /clipped=cells/);
    const rows = tableRows(result.detail);
    assert.ok(rows.length <= 2, `렌더된 행 수를 넘지 않아야 한다: ${rows.length}`);
    for (const row of rows) assert.ok(row.length <= 1000, `한 행은 1000열을 넘지 않아야 한다: ${row.length}`);
  }));

run('표 추출: 출력 셀 상한 뒤의 행도 커서로 이어 읽고 rendered_only로 부르지 않는다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    ctl.commandTimeoutMs = 20000;
    await page.evaluate(() => {
      const table = document.createElement('table');
      const head = document.createElement('tr');
      for (let c = 0; c < 1000; c += 1) {
        const th = document.createElement('th');
        th.textContent = 'h';
        head.appendChild(th);
      }
      table.appendChild(head);
      for (let r = 0; r < 201; r += 1) {
        const tr = document.createElement('tr');
        for (let c = 0; c < 1000; c += 1) {
          const td = document.createElement('td');
          td.textContent = c === 0 ? String(r) : 'x';
          tr.appendChild(td);
        }
        table.appendChild(tr);
      }
      document.body.replaceChildren(table);
    });
    const first = await ctl.extractTable(TAB_ID, { maxRows: 1, maxLength: 20000 });
    assert.equal(first.ok, true, JSON.stringify(first));
    const header = first.detail.split('\n')[0];
    assert.match(header, /rows=1-1 of 201/);
    assert.doesNotMatch(header, /rendered_only/);
    assert.doesNotMatch(header, /clipped=cells/);
    const cursor = /cursor=(\d+)\.([0-9a-f]{8})/.exec(header);
    assert.ok(cursor, first.detail);
    const second = await ctl.extractTable(TAB_ID, { cursor: `${cursor[1]}.${cursor[2]}`, maxRows: 1, maxLength: 20000 });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.match(second.detail, /rows=2-2 of 201/);
    assert.doesNotMatch(second.detail, /^stale:/);
    const later = await ctl.extractTable(TAB_ID, { cursor: `200.${cursor[2]}`, maxRows: 1, maxLength: 20000 });
    assert.equal(later.ok, true, JSON.stringify(later));
    assert.match(later.detail, /rows=201-201 of 201/);
    assert.doesNotMatch(later.detail, /rendered_only/);
    assert.ok(later.detail.includes('\n200\t'), later.detail.split('\n')[1]);
    assert.ok(endsTable(later.detail), later.detail);
    assert.match((await ctl.extractTable(TAB_ID, { cursor: `999.${cursor[2]}` })).detail, /^stale:/);
  }));

run('table paging skips innerText reads but invalidates after a CSSOM-only change outside the page', () =>
  withController('/quiet', async ({ page }) => {
    await page.setContent(`<style>.updated { display: none }</style>
<table><tr><th>Order</th></tr>
<tr><td><span class="original">First</span><span class="updated">Changed</span></td></tr>
<tr><td>Second</td></tr><tr><td>Third</td></tr></table>`);
    await page.evaluate(() => {
      window.cellTextReads = 0;
      const getter = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'innerText').get;
      for (const cell of document.querySelectorAll('td, th')) {
        Object.defineProperty(cell, 'innerText', {
          get() {
            window.cellTextReads++;
            return getter.call(this);
          },
        });
      }
    });
    const read = (start) => page.evaluate(buildExtractTableScript(null, { start, maxRows: 1 }));
    const initial = await read(0);
    assert.deepEqual(initial.table.rows, [['First']]);
    assert.ok(await page.evaluate(() => window.cellTextReads > 0));
    await page.evaluate(() => { window.cellTextReads = 0; });

    const next = await read(1);
    assert.deepEqual(next.table.rows, [['Second']]);
    assert.equal(next.paging.digest, initial.paging.digest);
    assert.equal(await page.evaluate(() => window.cellTextReads), 0);

    await page.evaluate(() => {
      const sheet = document.styleSheets[0];
      sheet.deleteRule(0);
      sheet.insertRule('.original { display: none }', 0);
    });
    const changed = await read(1);
    assert.notEqual(changed.paging.digest, initial.paging.digest);
    assert.deepEqual(changed.table.rows, [['Second']]);
    assert.deepEqual((await read(0)).table.rows, [['Changed']]);
  }));

run('표 추출: 머리글이 없는 바깥 표는 건너뛰고 안쪽 표를 고른다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<table><tr><td><table><tr><th>안쪽</th></tr><tr><td>안쪽값</td></tr></table></td></tr></table>');
    const result = await ctl.extractTable(TAB_ID, {});
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepStrictEqual(tableRows(result.detail), [['안쪽'], ['안쪽값']]);
  }));

run('표 추출: 머리글이 있는 바깥 표는 중첩 표가 있어도 먼저 고른다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<table><tr><th>바깥</th></tr><tr><td><table><tr><th>안쪽</th></tr><tr><td>안쪽값</td></tr></table></td></tr></table>');
    const result = await ctl.extractTable(TAB_ID, {});
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(tableRows(result.detail)[0][0], '바깥');
    assert.match(result.detail, /안쪽값/);
  }));

run('표 추출: rowspan=0은 같은 행 그룹의 남은 행까지 확장하고 다음 그룹은 밀지 않는다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<table>
        <thead><tr><th>이름</th><th>값</th></tr></thead>
        <tbody><tr><td rowspan="0">묶음</td><td>1</td></tr><tr><td>2</td></tr></tbody>
        <tbody><tr><td>다른</td><td>3</td></tr></tbody>
      </table>`);
    const result = await ctl.extractTable(TAB_ID, {});
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepStrictEqual(tableRows(result.detail), [['이름', '값'], ['묶음', '1'], ['묶음', '2'], ['다른', '3']]);
  }));

run('표 추출: aria-rowcount 가상 그리드는 렌더된 행만 가져왔다고 알리고 끝을 주장하지 않는다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<div role="grid" aria-label="주문" aria-rowcount="250">
<div role="row" aria-rowindex="1"><div role="columnheader" aria-colindex="1">번호</div><div role="columnheader" aria-colindex="2">품목</div></div>
<div role="row" aria-rowindex="101"><div role="gridcell" aria-colindex="1">101</div><div role="gridcell" aria-colindex="2">항목 101</div></div>
<div role="row" aria-rowindex="102"><div role="gridcell" aria-colindex="1">102</div><div role="gridcell" aria-colindex="2">항목 102</div></div>
</div>`);
    const result = await ctl.extractTable(TAB_ID, {});
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepStrictEqual(tableRows(result.detail), [['번호', '품목'], ['101', '항목 101'], ['102', '항목 102']]);
    const header = result.detail.split('\n')[0];
    assert.ok(/ rendered_only(\s|$)/.test(header), '렌더된 행만 있으면 표 끝이라고 표시하지 않는다');
    assert.match(header, /coverage=rendered_only/);
    assert.match(header, /warning=rendered_rows_only/);
    assert.match(header, /declared_rows=250/);
    assert.match(header, /rowindex=101-102/);
  }));

run('표 추출 JSON: 렌더된 행만 있는 가상 그리드도 둘째 줄부터 유효한 JSON 본문을 준다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<div role="grid" aria-label="주문" aria-rowcount="250">
<div role="row" aria-rowindex="1"><div role="columnheader" aria-colindex="1">번호</div><div role="columnheader" aria-colindex="2">품목</div></div>
<div role="row" aria-rowindex="101"><div role="gridcell" aria-colindex="1">101</div><div role="gridcell" aria-colindex="2">항목 101</div></div>
<div role="row" aria-rowindex="102"><div role="gridcell" aria-colindex="1">102</div><div role="gridcell" aria-colindex="2">항목 102</div></div>
</div>`);
    const result = await ctl.extractTable(TAB_ID, { format: 'json' });
    assert.equal(result.ok, true, JSON.stringify(result));
    const [header, ...body] = result.detail.split('\n');
    assert.match(header, /coverage=rendered_only/);
    assert.match(header, /warning=rendered_rows_only/);
    const parsed = JSON.parse(body.join('\n'));
    assert.deepStrictEqual(parsed.headers, ['번호', '품목']);
    assert.deepStrictEqual(parsed.rows, [['101', '항목 101'], ['102', '항목 102']]);
  }));

run('표 추출 페이지: 내용은 같고 aria-rowindex만 바뀌면 이전 커서는 stale로 거부된다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const grid = (base) => `<div role="grid" aria-label="주문" aria-rowcount="250">
<div role="row" aria-rowindex="1"><div role="columnheader" aria-colindex="1">번호</div><div role="columnheader" aria-colindex="2">품목</div></div>
<div role="row" aria-rowindex="${base}"><div role="gridcell" aria-colindex="1">101</div><div role="gridcell" aria-colindex="2">항목 101</div></div>
<div role="row" aria-rowindex="${base + 1}"><div role="gridcell" aria-colindex="1">102</div><div role="gridcell" aria-colindex="2">항목 102</div></div>
<div role="row" aria-rowindex="${base + 2}"><div role="gridcell" aria-colindex="1">103</div><div role="gridcell" aria-colindex="2">항목 103</div></div>
</div>`;
    await page.setContent(grid(101));
    const first = await ctl.extractTable(TAB_ID, { maxRows: 1 });
    assert.equal(first.ok, true, JSON.stringify(first));
    const cursor = /cursor=(\S+)/.exec(first.detail.split('\n')[0])?.[1];
    assert.ok(cursor, first.detail);
    await page.setContent(grid(201));
    const second = await ctl.extractTable(TAB_ID, { cursor, maxRows: 1 });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.match(second.detail, /^stale:/, second.detail);
  }));

run('표 추출: 건너뛴 큰 열 번호의 셀 내용은 결과에 새어 나오지 않는다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<div role="table">
<div role="row"><div role="columnheader">항목</div><div role="columnheader" aria-colindex="1001">누출 머리</div></div>
<div role="row"><div role="gridcell">사과</div><div role="gridcell" aria-colindex="1001">누출 값</div></div>
</div>`);
    const result = await ctl.extractTable(TAB_ID, {});
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.doesNotMatch(result.detail, /누출/, result.detail);
    assert.match(result.detail.split('\n')[0], /clipped=columns/);
    assert.doesNotMatch(result.detail, /clipped=cells/);
    assert.deepStrictEqual(tableRows(result.detail), [['항목'], ['사과']]);
  }));

run('표 추출: aria-rowcount가 없는 일반 그리드는 끝까지 추출한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<div role="grid"><div role="row"><div role="columnheader">번호</div></div><div role="row"><div role="gridcell">1</div></div></div>');
    const result = await ctl.extractTable(TAB_ID, {});
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepStrictEqual(tableRows(result.detail), [['번호'], ['1']]);
    assert.ok(endsTable(result.detail), result.detail);
  }));

run('표 추출 ref: 그 요소를 포함한 표만 고르고 표 밖 ref와 없는 ref는 사유를 알린다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<main>
<table><tr><th>앞 머리</th></tr><tr><td>앞 표 값</td></tr></table>
<table><tr><th>둘째 머리</th><th>기준</th></tr><tr><td tabindex="0" id="target">뒤 표 값</td><td>2</td></tr></table>
<button id="outside">표 밖 버튼</button>
</main>`);
    await ctl.takeSnapshot(TAB_ID, { vision: false });
    const targetRef = Number(await page.locator('#target').getAttribute('data-agy-ref'));
    const outsideRef = Number(await page.locator('#outside').getAttribute('data-agy-ref'));
    assert.ok(targetRef > 0 && outsideRef > 0, 'both elements receive refs');
    const result = await ctl.extractTable(TAB_ID, { ref: targetRef });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepStrictEqual(tableRows(result.detail), [['둘째 머리', '기준'], ['뒤 표 값', '2']]);
    assert.deepStrictEqual(await ctl.extractTable(TAB_ID, { ref: outsideRef }), { ok: false, reason: 'no_table' });
    assert.deepStrictEqual(await ctl.extractTable(TAB_ID, { ref: 999999 }), { ok: false, reason: 'not_found' });
  }));

run('표 추출 컨트롤러: 잘못된 format, 표 없음, 없는 ref, 잘못된 cursor는 각각의 사유를 반환한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    assert.deepStrictEqual(await ctl.extractTable(TAB_ID, { format: 'xml' }), { ok: false, reason: 'bad_format' });
    await page.setContent('<main><p>표가 없는 본문</p></main>');
    assert.deepStrictEqual(await ctl.extractTable(TAB_ID, {}), { ok: false, reason: 'no_table' });
    await page.setContent('<main><table><tr><th>머리</th></tr><tr><td>값</td></tr></table></main>');
    assert.deepStrictEqual(await ctl.extractTable(TAB_ID, { ref: 999999 }), { ok: false, reason: 'not_found' });
    assert.deepStrictEqual(await ctl.extractTable(TAB_ID, { cursor: 'bogus' }), { ok: false, reason: 'invalid_cursor' });
    assert.match((await ctl.extractTable(TAB_ID, { cursor: '5.00000000' })).detail, /^stale:/);
  }));

run('표 추출: 숨김·presentation 행은 DOM 순서를 밀어도 부분 렌더링이 아니다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<div role="grid" aria-rowcount="4">
<div role="row" style="display:none"><div role="gridcell">숨김</div></div>
<div role="row" aria-rowindex="1"><div role="columnheader">이름</div></div>
<div role="row" aria-rowindex="2"><div role="gridcell">사과</div></div>
<div role="row" aria-rowindex="3"><div role="gridcell">배</div></div>
</div>`);
    const excluded = await ctl.extractTable(TAB_ID, {});
    assert.equal(excluded.ok, true, JSON.stringify(excluded));
    assert.deepStrictEqual(tableRows(excluded.detail), [['이름'], ['사과'], ['배']]);
    assert.ok(endsTable(excluded.detail), excluded.detail);
    assert.doesNotMatch(excluded.detail, /rendered_only/);

    await page.setContent(`<div role="grid" aria-rowcount="4">
<div role="row" style="display:none" aria-rowindex="1"><div role="gridcell">숨김</div></div>
<div role="row" aria-rowindex="2"><div role="columnheader">이름</div></div>
<div role="row" aria-rowindex="3"><div role="gridcell">사과</div></div>
<div role="row" aria-rowindex="4"><div role="gridcell">배</div></div>
</div>`);
    const counted = await ctl.extractTable(TAB_ID, {});
    assert.equal(counted.ok, true, JSON.stringify(counted));
    assert.deepStrictEqual(tableRows(counted.detail), [['이름'], ['사과'], ['배']]);
    assert.ok(endsTable(counted.detail), counted.detail);
    assert.doesNotMatch(counted.detail, /rendered_only/);

    await page.setContent(`<table aria-rowcount="4">
<tr role="presentation"><td>레이아웃</td></tr>
<tr aria-rowindex="1"><th>이름</th></tr>
<tr aria-rowindex="2"><td>사과</td></tr>
<tr aria-rowindex="3"><td>배</td></tr>
</table>`);
    const presentation = await ctl.extractTable(TAB_ID, {});
    assert.equal(presentation.ok, true, JSON.stringify(presentation));
    assert.deepStrictEqual(tableRows(presentation.detail), [['이름'], ['사과'], ['배']]);
    assert.ok(endsTable(presentation.detail), presentation.detail);
    assert.doesNotMatch(presentation.detail, /rendered_only/);

    await page.setContent(`<div role="grid" aria-rowcount="3">
<div role="row" style="display:none"><div role="gridcell">숨김</div></div>
<div role="row" aria-rowindex="1"><div role="columnheader">이름</div></div>
<div role="row" aria-rowindex="50"><div role="gridcell">창</div></div>
</div>`);
    const gap = await ctl.extractTable(TAB_ID, {});
    assert.equal(gap.ok, true, JSON.stringify(gap));
    assert.match(gap.detail, /coverage=rendered_only/);
    assert.doesNotMatch(gap.detail.split('\n')[0], / end$/);
  }));

run('표 추출: 머리글의 아이콘 글리프는 제거하고 머리글만 있는 표는 첫 행 이후를 데이터로 읽는다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<table><tr><th>\uE000이름</th></tr><tr><th>둘</th></tr><tr><th>셋</th></tr></table>');
    const result = await ctl.extractTable(TAB_ID, {});
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.doesNotMatch(result.detail, /[\uE000-\uF8FF]/);
    assert.deepStrictEqual(tableRows(result.detail), [['이름'], ['둘'], ['셋']]);
  }));

run('표 추출 shadow: open shadow root 안의 보이는 표만 고르고 숨긴 shadow 표는 건너뛴다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<div id="hidden-host" style="display:none"></div><div id="visible-host"></div>');
    await page.evaluate(() => {
      document.getElementById('hidden-host').attachShadow({ mode: 'open' }).innerHTML = '<table><tr><th>숨김</th></tr><tr><td>값</td></tr></table>';
      document.getElementById('visible-host').attachShadow({ mode: 'open' }).innerHTML = '<table><tr><th>Item</th><th>Qty</th></tr><tr><td>ShadowBolt</td><td>3</td></tr></table>';
    });
    const result = await ctl.extractTable(TAB_ID, {});
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok(result.detail.startsWith('source=page '), result.detail);
    assert.deepStrictEqual(tableRows(result.detail), [['Item', 'Qty'], ['ShadowBolt', '3']]);
    assert.ok(endsTable(result.detail), result.detail);
  }));

run('표 추출 iframe: 같은 출처 http iframe, srcdoc iframe, 교차 출처 iframe의 표를 추출한다', () =>
  withController('/table-iframe-host', async ({ page, ctl }) => {
    const httpResult = await ctl.extractTable(TAB_ID, {});
    assert.equal(httpResult.ok, true, JSON.stringify(httpResult));
    assert.ok(httpResult.detail.startsWith(`source=frame ${base}/table-frame `), httpResult.detail);
    assert.deepStrictEqual(tableRows(httpResult.detail), [['Name', 'Role'], ['Ada Lovelace', 'Engineer']]);
    assert.ok(endsTable(httpResult.detail), httpResult.detail);

    await page.setContent('<main><p>SRCDOC-PHRASE</p></main><iframe srcdoc="<table><tr><th>Item</th><th>Count</th></tr><tr><td>Widget</td><td>42</td></tr></table>" style="width:420px;height:220px"></iframe>');
    const srcdocResult = await ctl.extractTable(TAB_ID, {});
    assert.equal(srcdocResult.ok, true, JSON.stringify(srcdocResult));
    assert.ok(srcdocResult.detail.startsWith('source=frame about:srcdoc '), srcdocResult.detail);
    assert.deepStrictEqual(tableRows(srcdocResult.detail), [['Item', 'Count'], ['Widget', '42']]);
    assert.ok(endsTable(srcdocResult.detail), srcdocResult.detail);
  }));

run('표 추출 cross-origin iframe: 교차 출처 iframe 세션에서 표를 추출한다', () =>
  withController('/table-cross-host', async ({ ctl }) => {
    const result = await ctl.extractTable(TAB_ID, {});
    assert.equal(result.ok, true, JSON.stringify(result));
    const crossBase = new URL(base);
    crossBase.hostname = 'localhost';
    assert.ok(result.detail.startsWith(`source=frame ${crossBase.origin}/table-frame `), result.detail);
    assert.deepStrictEqual(tableRows(result.detail), [['Name', 'Role'], ['Ada Lovelace', 'Engineer']]);
    assert.ok(endsTable(result.detail), result.detail);
  }));

run('표 추출 모달 iframe: 열린 modal이 있으면 배경 iframe의 표를 반환하지 않는다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<iframe srcdoc="<table><tr><th>FrameHead</th></tr><tr><td>FrameCell</td></tr></table>" style="width:420px;height:220px"></iframe><dialog id="modal"><p>Modal content</p><button>OK</button></dialog>');
    await page.evaluate(() => document.getElementById('modal').showModal());
    const result = await ctl.extractTable(TAB_ID, {});
    assert.deepStrictEqual(result, { ok: false, reason: 'no_table' });
  }));

run('표 추출 모달 내부 iframe: 열린 modal(role=dialog aria-modal) 안의 같은 출처 iframe 표를 추출한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(
      '<table><tr><th>Outside</th></tr><tr><td>Background</td></tr></table>'
      + '<div role="dialog" aria-modal="true" style="position:fixed;inset:0;background:rgba(0,0,0,0.4)">'
      + '<iframe srcdoc="<table><tr><th>ModalCol</th><th>Value</th></tr><tr><td>InnerRow</td><td>99</td></tr></table>" style="width:420px;height:220px"></iframe>'
      + '</div>',
    );
    const result = await ctl.extractTable(TAB_ID, {});
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok(result.detail.startsWith('source=frame about:srcdoc '), result.detail);
    assert.deepStrictEqual(tableRows(result.detail), [['ModalCol', 'Value'], ['InnerRow', '99']]);
    assert.ok(endsTable(result.detail), result.detail);
  }));

run('업로드: multiple이 아닌 input에 여러 파일은 거절하고 accept에 맞지 않는 파일은 설정하지 않는다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<input id="single" type="file"><input id="multi" type="file" multiple><input id="pdf" type="file" accept=".pdf">');
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const visibleFile = snapshot.interactiveElements.find((el) => el.id === 'single');
    assert.ok(!visibleFile.hidden);
    assert.doesNotMatch(formatObservationLine(visibleFile), /\(hidden\)/);
    const refOf = (id) => snapshot.interactiveElements.find((el) => el.id === id).ref;
    const first = path.resolve('test/test-comment-policy.js');
    const second = path.resolve('test/test-chromium-integration.js');
    const filesOf = (id) => page.evaluate((target) => document.getElementById(target).files.length, id);

    const rejectedMultiple = await ctl.upload(TAB_ID, { ref: refOf('single'), files: [first, second] });
    assert.deepStrictEqual(rejectedMultiple, { ok: false, reason: 'multiple_not_allowed' });
    assert.equal(await filesOf('single'), 0);

    const single = await ctl.upload(TAB_ID, { ref: refOf('single'), path: first });
    assert.equal(single.ok, true, JSON.stringify(single));
    assert.deepStrictEqual(single.target, { id: 'single', name: '', ref: String(refOf('single')) });
    assert.equal(await filesOf('single'), 1);

    const multi = await ctl.upload(TAB_ID, { ref: refOf('multi'), files: [first, second] });
    assert.equal(multi.ok, true, JSON.stringify(multi));
    assert.deepStrictEqual(multi.target, { id: 'multi', name: '', ref: String(refOf('multi')) });
    assert.equal(await filesOf('multi'), 2);

    const rejectedType = await ctl.upload(TAB_ID, { ref: refOf('pdf'), path: first });
    assert.deepStrictEqual(rejectedType, { ok: false, reason: 'file_type_not_accepted' });
    assert.equal(await filesOf('pdf'), 0);
  }));

run('업로드: 숨겨진 file input을 snapshot ref로 직접 지정한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<div style="position:absolute;top:-4000px">${Array.from({ length: 20 }, (_, index) => `<button>위 ${index}</button>`).join('')}</div>
        <div><button type="button">Attach</button>
        <input id="hidden-upload" name="attachment" type="file" style="display:none"></div>
        <script>window.uploadChanges = 0; document.querySelector('#hidden-upload').addEventListener('change', () => window.uploadChanges++);</script>`);
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const input = snapshot.interactiveElements.find((el) => el.id === 'hidden-upload');
    assert.ok(input?.ref);
    assert.equal(input.hidden, true);
    assert.equal(input.direction, '');
    assert.equal(input.inViewport, true);
    const hiddenLine = formatObservationLine(input);
    assert.match(hiddenLine, /file-input \(hidden\)/);
    assert.doesNotMatch(hiddenLine, /\(above\)/);
    const rows = formatObservationLines(snapshot.interactiveElements);
    for (let index = 0; index < 20; index += 1) {
      assert.ok(rows.includes(`button "위 ${index}" (above)`), rows);
    }
    assert.match(snapshot.overflowNote, /20 interactive elements are above the fold/);
    assert.doesNotMatch(snapshot.overflowNote, /21 interactive elements are above/);
    const uploaded = await ctl.upload(TAB_ID, { ref: input.ref, path: path.resolve('test/test-comment-policy.js') });
    assert.equal(uploaded.ok, true, JSON.stringify(uploaded));
    assert.deepStrictEqual(uploaded.target, { id: 'hidden-upload', name: 'attachment', ref: String(input.ref) });
    assert.deepStrictEqual(await page.evaluate(() => ({
      count: document.querySelector('input').files.length, changes: window.uploadChanges,
    })), { count: 1, changes: 1 });
  }));

run('업로드: 연결되지 않은 버튼은 같은 form의 다른 input을 선택하지 않는다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`<form>
        <input id="cover" type="file">
        <button type="button" data-agy-ref="2" onclick="document.getElementById('resume').click()">Attach resume</button>
      </form><input id="resume" name="resume" type="file" data-agy-ref="3">
      <script>
        window.changes = { cover: 0, resume: 0 };
        for (const id of ['cover', 'resume']) document.getElementById(id).addEventListener('change', () => window.changes[id]++);
      </script>`);
    const file = path.resolve('test/test-comment-policy.js');
    assert.deepStrictEqual(await ctl.upload(TAB_ID, { ref: 2, path: file }), { ok: false, reason: 'drop_not_dispatched' });
    assert.deepStrictEqual(await page.evaluate(() => window.changes), { cover: 0, resume: 0 });
    const direct = await ctl.upload(TAB_ID, { ref: 3, path: file });
    assert.equal(direct.ok, true, JSON.stringify(direct));
    assert.deepStrictEqual(direct.target, { id: 'resume', name: 'resume', ref: '3' });
    assert.deepStrictEqual(await page.evaluate(() => window.changes), { cover: 0, resume: 1 });
    await page.$eval('button', (button) => button.setAttribute('aria-controls', 'cover'));
    const linked = await ctl.upload(TAB_ID, { ref: 2, path: file });
    assert.equal(linked.ok, true, JSON.stringify(linked));
    assert.equal(linked.target.id, 'cover');
    assert.deepStrictEqual(await page.evaluate(() => window.changes), { cover: 1, resume: 1 });
  }));

run('업로드: file input이 없는 드롭 영역에 drag/drop으로 파일을 전달하고, drop 처리가 없으면 drop_not_dispatched·drop_unverified를 반환한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-drop-upload-'));
    const first = path.join(dir, 'hello.txt');
    const second = path.join(dir, 'second.txt');
    try {
      fs.writeFileSync(first, 'drop-one');
      fs.writeFileSync(second, 'drop-two');
      await page.setContent(`
        <input id="hid" type="file" hidden accept=".txt,.pdf" data-agy-ref="51">
        <div id="dropzone" data-agy-ref="52" style="width:120px;height:60px">drop here</div>
        <div id="plain" data-agy-ref="53" style="width:120px;height:60px">no drop</div>
        <div id="locked-drop" aria-disabled="true" data-agy-ref="54" style="width:120px;height:60px">disabled</div>
        <div id="dragover-only" data-agy-ref="55" style="width:120px;height:60px">dragover only</div>
        <div id="highlight-no-cancel" data-agy-ref="57" style="width:120px;height:60px">highlight no cancel</div>
        <button id="global-btn" type="button" data-agy-ref="56">button</button>
        <script>
          window.events = [];
          window.dropped = [];
          const hid = document.getElementById('hid');
          hid.addEventListener('change', () => window.events.push('hid:' + hid.files.length));
          const zone = document.getElementById('dropzone');
          zone.addEventListener('dragenter', (e) => window.events.push('dragenter:' + e.dataTransfer.types.includes('Files')));
          zone.addEventListener('dragover', (e) => {
            e.preventDefault();
            window.events.push('dragover:' + e.dataTransfer.items.length);
          });
          zone.addEventListener('drop', async (e) => {
            e.preventDefault();
            const list = Array.from(e.dataTransfer.files || []);
            window.dropped = await Promise.all(list.map(async (f) => ({ name: f.name, text: await f.text() })));
            window.events.push('drop:' + list.length);
          });
          document.getElementById('dragover-only').addEventListener('dragover', (e) => {
            e.preventDefault();
          });
          window.highlightEvents = [];
          const highlightNoCancel = document.getElementById('highlight-no-cancel');
          highlightNoCancel.addEventListener('dragenter', () => {
            highlightNoCancel.classList.add('drag-over');
            window.highlightEvents.push('dragenter');
          });
          highlightNoCancel.addEventListener('dragleave', () => {
            highlightNoCancel.classList.remove('drag-over');
            window.highlightEvents.push('dragleave');
          });
        </script>`);
      const uploaded = await ctl.upload(TAB_ID, { ref: 52, files: [first, second] });
      assert.equal(uploaded.ok, true, JSON.stringify(uploaded));
      assert.match(uploaded.detail, /drop handler read 2 file\(s\); acceptance not verified/);
      assert.deepStrictEqual(uploaded.target, { id: 'dropzone', name: '', ref: '52' });
      assert.equal(uploaded.read_by, 'target');
      assert.deepStrictEqual(
        await page.evaluate(() => ({
          events: window.events,
          dropped: window.dropped,
          hidCount: document.getElementById('hid').files.length,
          inputCount: document.querySelectorAll('input[type="file"]').length,
        })),
        {
          events: ['dragenter:true', 'dragover:2', 'drop:2'],
          dropped: [
            { name: 'hello.txt', text: 'drop-one' },
            { name: 'second.txt', text: 'drop-two' },
          ],
          hidCount: 0,
          inputCount: 1,
        },
      );

      const rejected = await ctl.upload(TAB_ID, { ref: 53, path: first });
      assert.deepStrictEqual(rejected, { ok: false, reason: 'drop_not_dispatched' });
      assert.equal(await page.evaluate(() => document.querySelectorAll('input[type="file"]').length), 1);

      const dragoverOnlyRes = await ctl.upload(TAB_ID, { ref: 55, path: first });
      assert.deepStrictEqual(dragoverOnlyRes, { ok: false, reason: 'drop_unverified' });

      const highlightNoCancelRes = await ctl.upload(TAB_ID, { ref: 57, path: first });
      assert.deepStrictEqual(highlightNoCancelRes, { ok: false, reason: 'drop_not_dispatched' });
      assert.deepStrictEqual(
        await page.evaluate(() => ({
          hasClass: document.getElementById('highlight-no-cancel').classList.contains('drag-over'),
          events: window.highlightEvents,
        })),
        { hasClass: false, events: ['dragenter', 'dragleave'] },
      );

      const disabledRes = await ctl.upload(TAB_ID, { ref: 54, path: first });
      assert.deepStrictEqual(disabledRes, { ok: false, reason: 'disabled' });

      const hiddenRes = await ctl.upload(TAB_ID, { ref: 51, path: first });
      assert.equal(hiddenRes.ok, true, JSON.stringify(hiddenRes));
      assert.equal(await page.evaluate(() => document.getElementById('hid').files.length), 1);

      await page.evaluate(() => {
        document.addEventListener('dragover', (e) => e.preventDefault());
        document.addEventListener('drop', (e) => e.preventDefault());
      });
      const globalBtnRes = await ctl.upload(TAB_ID, { ref: 56, path: first });
      assert.deepStrictEqual(globalBtnRes, { ok: false, reason: 'drop_unverified' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

run('업로드: 드롭 대상이 다른 요소에 가려지면 covered, 보이지 않으면 not_visible을 반환하고 drag 이벤트를 보내지 않는다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-drop-occlusion-'));
    const first = path.join(dir, 'hello.txt');
    try {
      fs.writeFileSync(first, 'drop-one');
      await page.setContent(`
        <div id="covered-zone" data-agy-ref="71" style="width:120px;height:60px">covered</div>
        <div id="hidden-zone" data-agy-ref="72" style="width:120px;height:60px;visibility:hidden">hidden</div>
        <div id="modal" style="position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.5)"></div>
        <script>
          window.events = [];
          for (const id of ['covered-zone', 'hidden-zone']) {
            const zone = document.getElementById(id);
            for (const type of ['dragenter', 'dragover', 'drop']) {
              zone.addEventListener(type, () => window.events.push(id + ':' + type));
            }
          }
        </script>`);
      assert.deepStrictEqual(await ctl.upload(TAB_ID, { ref: 71, path: first }), { ok: false, reason: 'covered' });
      assert.deepStrictEqual(await ctl.upload(TAB_ID, { ref: 72, path: first }), { ok: false, reason: 'not_visible' });
      assert.deepStrictEqual(
        await page.evaluate(() => ({ events: window.events, scrollY: window.scrollY })),
        { events: [], scrollY: 0 },
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

run('업로드: 드롭 대상이 일부만 가려지면 가려지지 않은 지점에 drop하고, 화면 밖 대상은 스크롤한 뒤 drop한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-drop-partial-'));
    const first = path.join(dir, 'hello.txt');
    try {
      fs.writeFileSync(first, 'drop-one');
      await page.setContent(`
        <div style="position:relative;width:200px;height:100px">
          <div id="partial-zone" data-agy-ref="73" style="position:absolute;inset:0">partial</div>
          <div id="partial-cover" style="position:absolute;left:40px;top:10px;width:80px;height:50px;background:#000;z-index:1"></div>
        </div>
        <div style="height:1500px"></div>
        <div id="far-zone" data-agy-ref="74" style="width:120px;height:60px">far</div>
        <script>
          window.events = [];
          window.dropPoints = {};
          for (const id of ['partial-zone', 'far-zone']) {
            const zone = document.getElementById(id);
            zone.addEventListener('dragover', (e) => e.preventDefault());
            zone.addEventListener('drop', (e) => {
              e.preventDefault();
              const list = Array.from(e.dataTransfer.files || []);
              window.dropPoints[id] = { x: e.clientX, y: e.clientY };
              window.events.push(id + ':drop:' + list.length);
            });
          }
        </script>`);
      const partial = await ctl.upload(TAB_ID, { ref: 73, path: first });
      assert.equal(partial.ok, true, JSON.stringify(partial));
      assert.equal(partial.read_by, 'target');
      assert.deepStrictEqual(
        await page.evaluate(() => {
          const r = document.getElementById('partial-cover').getBoundingClientRect();
          const p = window.dropPoints['partial-zone'];
          return { coveredByCover: p.x >= r.left && p.x < r.right && p.y >= r.top && p.y < r.bottom };
        }),
        { coveredByCover: false },
      );

      const far = await ctl.upload(TAB_ID, { ref: 74, path: first });
      assert.equal(far.ok, true, JSON.stringify(far));
      assert.deepStrictEqual(
        await page.evaluate(() => ({ scrolled: window.scrollY > 0, events: window.events })),
        { scrolled: true, events: ['partial-zone:drop:1', 'far-zone:drop:1'] },
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

run('업로드: 세로 스크롤 상자 안의 드롭 영역은 상자를 스크롤한 뒤 drag 이벤트를 한 번씩 보내고 drop한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-drop-scroll-box-'));
    const first = path.join(dir, 'hello.txt');
    try {
      fs.writeFileSync(first, 'drop-one');
      await page.setContent(`
        <div id="box" style="height:200px;overflow:auto">
          <div style="height:600px"></div>
          <div id="zone" data-agy-ref="75" style="width:200px;height:100px">zone</div>
        </div>
        <script>
          window.events = [];
          const zone = document.getElementById('zone');
          for (const type of ['dragenter', 'dragover', 'drop']) {
            zone.addEventListener(type, (e) => {
              window.events.push(type);
              if (type === 'dragover' || type === 'drop') e.preventDefault();
              if (type === 'drop') window.dropFiles = Array.from(e.dataTransfer.files).length;
            });
          }
        </script>`);
      const result = await ctl.upload(TAB_ID, { ref: 75, path: first });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.read_by, 'target');
      assert.deepStrictEqual(
        await page.evaluate(() => ({
          events: window.events,
          dropFiles: window.dropFiles,
          boxScrolled: document.getElementById('box').scrollTop > 0,
        })),
        { events: ['dragenter', 'dragover', 'drop'], dropFiles: 1, boxScrolled: true },
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

run('업로드: 높이 0 래퍼는 보이는 자식 영역에 drop하고, 보이는 자식이 없으면 not_visible을 반환한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-drop-zero-wrap-'));
    const first = path.join(dir, 'hello.txt');
    try {
      fs.writeFileSync(first, 'drop-one');
      await page.setContent(`
        <div id="wrap" data-agy-ref="76" style="width:200px;height:0">
          <div id="stripe" style="position:absolute;left:20px;top:40px;width:160px;height:80px;background:#eee"></div>
        </div>
        <div id="empty" data-agy-ref="77" style="width:120px;height:0"></div>
        <script>
          window.events = [];
          const wrap = document.getElementById('wrap');
          for (const type of ['dragenter', 'dragover', 'drop']) {
            wrap.addEventListener(type, (e) => {
              window.events.push(type);
              if (type === 'dragover' || type === 'drop') e.preventDefault();
              if (type === 'drop') {
                window.dropFiles = Array.from(e.dataTransfer.files).length;
                window.dropAt = { x: e.clientX, y: e.clientY };
              }
            });
          }
        </script>`);
      const dropped = await ctl.upload(TAB_ID, { ref: 76, path: first });
      assert.equal(dropped.ok, true, JSON.stringify(dropped));
      assert.equal(dropped.read_by, 'target');
      assert.deepStrictEqual(
        await page.evaluate(() => {
          const r = document.getElementById('stripe').getBoundingClientRect();
          const p = window.dropAt;
          return {
            events: window.events,
            dropFiles: window.dropFiles,
            insideStripe: p.x >= r.left && p.x < r.right && p.y >= r.top && p.y < r.bottom,
          };
        }),
        { events: ['dragenter', 'dragover', 'drop'], dropFiles: 1, insideStripe: true },
      );
      assert.deepStrictEqual(await ctl.upload(TAB_ID, { ref: 77, path: first }), { ok: false, reason: 'not_visible' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

run('업로드: 드롭 시 document change 리스너로 파일이 새지 않고 getData 전용 정렬 드롭은 drop_unverified를 반환한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-drop-guard-'));
    const first = path.join(dir, 'sample.txt');
    try {
      fs.writeFileSync(first, 'guard-test');
      await page.setContent(`
        <div id="accept-zone" data-agy-ref="61" style="width:120px;height:60px">accept</div>
        <div id="reject-zone" data-agy-ref="62" style="width:120px;height:60px">reject</div>
        <div id="sortable-zone" data-agy-ref="63" style="width:120px;height:60px">sortable</div>
        <div id="items-zone" data-agy-ref="64" style="width:120px;height:60px">items</div>
        <script>
          window.docChanges = [];
          window.acceptedFiles = [];
          window.sortableDrops = 0;
          window.itemsFileNames = [];
          document.addEventListener('change', (e) => {
            window.docChanges.push({
              tag: e.target && e.target.tagName,
              count: e.target && e.target.files ? e.target.files.length : 0,
            });
          });
          const acceptZone = document.getElementById('accept-zone');
          acceptZone.addEventListener('dragover', (e) => e.preventDefault());
          acceptZone.addEventListener('drop', (e) => {
            e.preventDefault();
            window.acceptedFiles = Array.from(e.dataTransfer.files || []).map((f) => f.name);
          });
          const sortableZone = document.getElementById('sortable-zone');
          sortableZone.addEventListener('dragover', (e) => e.preventDefault());
          sortableZone.addEventListener('drop', (e) => {
            e.preventDefault();
            e.dataTransfer.getData('text/plain');
            void e.dataTransfer.items.length;
            window.sortableDrops += 1;
          });
          const itemsZone = document.getElementById('items-zone');
          itemsZone.addEventListener('dragover', (e) => e.preventDefault());
          itemsZone.addEventListener('drop', (e) => {
            e.preventDefault();
            const file = e.dataTransfer.items[0] && e.dataTransfer.items[0].getAsFile();
            if (file) window.itemsFileNames.push(file.name);
          });
        </script>`);

      const rejected = await ctl.upload(TAB_ID, { ref: 62, path: first });
      assert.deepStrictEqual(rejected, { ok: false, reason: 'drop_not_dispatched' });
      assert.deepStrictEqual(await page.evaluate(() => window.docChanges), []);

      const sortableRes = await ctl.upload(TAB_ID, { ref: 63, path: first });
      assert.deepStrictEqual(sortableRes, { ok: false, reason: 'drop_unverified' });
      assert.equal(await page.evaluate(() => window.sortableDrops), 1);
      assert.deepStrictEqual(await page.evaluate(() => window.docChanges), []);

      const accepted = await ctl.upload(TAB_ID, { ref: 61, path: first });
      assert.equal(accepted.ok, true, JSON.stringify(accepted));
      assert.deepStrictEqual(await page.evaluate(() => window.acceptedFiles), ['sample.txt']);
      assert.deepStrictEqual(await page.evaluate(() => window.docChanges), []);

      const itemsAccepted = await ctl.upload(TAB_ID, { ref: 64, path: first });
      assert.equal(itemsAccepted.ok, true, JSON.stringify(itemsAccepted));
      assert.deepStrictEqual(await page.evaluate(() => window.itemsFileNames), ['sample.txt']);
      assert.deepStrictEqual(await page.evaluate(() => window.docChanges), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

run('업로드: document 수준 drop 리스너만 파일을 읽으면 read_by를 document로 표시하고, 대상 리스너가 읽으면 target으로 표시한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-drop-document-'));
    const first = path.join(dir, 'doc-listener.txt');
    try {
      fs.writeFileSync(first, 'document-read');
      await page.setContent(`
        <div id="doc-zone" data-agy-ref="71" style="width:120px;height:60px">document listener zone</div>
        <div id="target-zone" data-agy-ref="72" style="width:120px;height:60px">target listener zone</div>
        <script>
          window.documentReads = [];
          window.targetReads = [];
          document.addEventListener('dragover', (e) => e.preventDefault());
          document.addEventListener('drop', (e) => {
            e.preventDefault();
            window.documentReads.push(Array.from(e.dataTransfer.files || []).map((f) => f.name));
          });
          const targetZone = document.getElementById('target-zone');
          targetZone.addEventListener('dragover', (e) => e.preventDefault());
          targetZone.addEventListener('drop', (e) => {
            e.preventDefault();
            e.stopPropagation();
            window.targetReads.push(Array.from(e.dataTransfer.files || []).map((f) => f.name));
          });
        </script>`);

      const documentRes = await ctl.upload(TAB_ID, { ref: 71, path: first });
      assert.equal(documentRes.ok, true, JSON.stringify(documentRes));
      assert.equal(documentRes.acceptance_verified, false);
      assert.equal(documentRes.read_by, 'document');
      assert.match(documentRes.detail, /document-level drop listener read 1 file\(s\)/);
      assert.deepStrictEqual(documentRes.target, { id: 'doc-zone', name: '', ref: '71' });

      const targetRes = await ctl.upload(TAB_ID, { ref: 72, path: first });
      assert.equal(targetRes.ok, true, JSON.stringify(targetRes));
      assert.equal(targetRes.read_by, 'target');
      assert.match(targetRes.detail, /drop handler read 1 file\(s\); acceptance not verified/);
      assert.deepStrictEqual(
        await page.evaluate(() => ({ documentReads: window.documentReads, targetReads: window.targetReads })),
        { documentReads: [['doc-listener.txt']], targetReads: [['doc-listener.txt']] },
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

run('업로드: 다중 점 확장자를 허용하고 change에서 열린 대화상자를 보고한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-upload-'));
    const archive = path.join(dir, 'backup.TAR.GZ');
    try {
      fs.writeFileSync(archive, 'archive fixture');
      await page.setContent('<input id="archive" type="file" accept=".tar.gz"><input id="dialog" type="file" accept=".tar.gz" onchange="alert(\'upload complete\')">');
      const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
      const refOf = (id) => snapshot.interactiveElements.find((el) => el.id === id).ref;
      const uploaded = await ctl.upload(TAB_ID, { ref: refOf('archive'), path: archive });
      assert.equal(uploaded.ok, true, JSON.stringify(uploaded));
      assert.deepStrictEqual(uploaded.target, { id: 'archive', name: '', ref: String(refOf('archive')) });
      assert.equal(await page.$eval('#archive', (input) => input.files[0].name), 'backup.TAR.GZ');

      const interrupted = await ctl.upload(TAB_ID, { ref: refOf('dialog'), path: archive });
      assert.equal(interrupted.ok, true, JSON.stringify(interrupted));
      assert.equal(interrupted.dialog, true, JSON.stringify(interrupted));
      assert.match(interrupted.detail, /upload complete/);
      await ctl.acknowledgeDialog(TAB_ID, true);
      assert.equal(await page.$eval('#dialog', (input) => input.files[0].name), 'backup.TAR.GZ');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

run('업로드: webkitdirectory 입력에 폴더를 올리면 첨부된 파일 수와 목록을 기준으로 성공을 보고한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-webkitdir-'));
    const folder = path.join(rootDir, 'docdir');
    const emptyFolder = path.join(rootDir, 'emptydir');
    try {
      fs.mkdirSync(folder);
      fs.mkdirSync(emptyFolder);
      fs.writeFileSync(path.join(folder, 'first.txt'), 'one');
      fs.writeFileSync(path.join(folder, 'second.txt'), 'two');
      await page.setContent('<input id="dir" type="file" webkitdirectory accept=".txt"><input id="empty" type="file" webkitdirectory>');
      await page.$eval('#dir', (input) => {
        window.folderEvents = [];
        for (const type of ['input', 'change']) {
          input.addEventListener(type, () => window.folderEvents.push([type, input.files.length]));
        }
      });
      const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
      const refOf = (id) => snapshot.interactiveElements.find((el) => el.id === id).ref;

      const blocked = await ctl.upload(TAB_ID, {
        ref: refOf('dir'),
        path: folder,
        allowedContext: `Upload ${path.join(rootDir, 'otherdir')}`,
      });
      assert.deepStrictEqual(blocked, { ok: false, reason: 'path_not_allowed' });

      const uploaded = await ctl.upload(TAB_ID, {
        ref: refOf('dir'),
        path: folder,
        allowedContext: `Upload ${folder}`,
      });
      assert.equal(uploaded.ok, true, JSON.stringify(uploaded));
      assert.deepStrictEqual(uploaded.target, { id: 'dir', name: '', ref: String(refOf('dir')) });
      const attached = await page.$eval('#dir', (input) => Array.from(input.files, (f) => f.webkitRelativePath).sort());
      assert.deepStrictEqual(attached, ['docdir/first.txt', 'docdir/second.txt']);
      assert.deepStrictEqual(await page.evaluate(() => window.folderEvents), [['input', 2], ['change', 2]]);

      const empty = await ctl.upload(TAB_ID, {
        ref: refOf('empty'),
        path: emptyFolder,
        allowedContext: `Upload ${emptyFolder}`,
      });
      assert.deepStrictEqual(empty, { ok: false, reason: 'upload_not_applied' });
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  }));

run('업로드: webkitdirectory 입력도 허용되지 않은 파일 형식과 빈 폴더가 섞인 다중 업로드를 거절한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-webkitdir-reject-'));
    const mixedFolder = path.join(rootDir, 'mixeddir');
    const filledFolder = path.join(rootDir, 'filleddir');
    const emptyFolder = path.join(rootDir, 'emptydir');
    try {
      fs.mkdirSync(mixedFolder);
      fs.mkdirSync(filledFolder);
      fs.mkdirSync(emptyFolder);
      fs.writeFileSync(path.join(mixedFolder, 'note.txt'), 'ok');
      fs.writeFileSync(path.join(mixedFolder, 'payload.bin'), 'bad');
      fs.writeFileSync(path.join(filledFolder, 'only.txt'), 'ok');
      await page.setContent('<input id="accept-dir" type="file" webkitdirectory accept=".txt"><input id="multi-dir" type="file" webkitdirectory multiple>');
      await page.evaluate(() => {
        window.directoryEvents = [];
        for (const type of ['input', 'change']) {
          document.addEventListener(type, (event) => {
            if (event.target.matches('input[webkitdirectory]')) {
              window.directoryEvents.push([type, event.target.id, event.target.files.length]);
            }
          }, true);
        }
      });
      const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
      const refOf = (id) => snapshot.interactiveElements.find((el) => el.id === id).ref;

      const rejectedAccept = await ctl.upload(TAB_ID, {
        ref: refOf('accept-dir'),
        path: mixedFolder,
        allowedContext: `Upload ${mixedFolder}`,
      });
      assert.deepStrictEqual(rejectedAccept, { ok: false, reason: 'file_type_not_accepted' });
      assert.equal(await page.$eval('#accept-dir', (input) => input.files.length), 0);

      const rejectedPartial = await ctl.upload(TAB_ID, {
        ref: refOf('multi-dir'),
        files: [filledFolder, emptyFolder],
        allowedContext: `Upload ${filledFolder} and ${emptyFolder}`,
      });
      assert.deepStrictEqual(rejectedPartial, { ok: false, reason: 'upload_not_applied' });
      assert.equal(await page.$eval('#multi-dir', (input) => input.files.length), 0);
      assert.deepStrictEqual(await page.evaluate(() => window.directoryEvents), []);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  }));

run('업로드: accept=".txt" webkitdirectory 입력에 OS 메타 파일이 섞인 폴더를 올리면 입력을 건드리지 않고 거절한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-webkitdir-meta-'));
    const metaFolder = path.join(rootDir, 'metadir');
    try {
      fs.mkdirSync(metaFolder);
      fs.writeFileSync(path.join(metaFolder, 'note.txt'), 'ok');
      fs.writeFileSync(path.join(metaFolder, '.DS_Store'), 'meta');
      fs.writeFileSync(path.join(metaFolder, 'desktop.ini'), 'meta');
      fs.writeFileSync(path.join(metaFolder, 'Thumbs.db'), 'meta');
      await page.setContent('<input id="accept-meta-dir" type="file" webkitdirectory accept=".txt">');
      const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
      const ref = snapshot.interactiveElements.find((el) => el.id === 'accept-meta-dir').ref;

      const rejected = await ctl.upload(TAB_ID, {
        ref,
        path: metaFolder,
        allowedContext: `Upload ${metaFolder}`,
      });
      assert.deepStrictEqual(rejected, { ok: false, reason: 'file_type_not_accepted' });
      assert.equal(await page.$eval('#accept-meta-dir', (input) => input.files.length), 0);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  }));

run('업로드: accept=".txt" webkitdirectory 입력은 대량 파일 열거 후 OS 메타 파일이 섞인 폴더를 거절한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-webkitdir-large-'));
    const largeFolder = path.join(rootDir, 'largedir');
    try {
      fs.mkdirSync(largeFolder);
      for (let i = 0; i < 300; i += 1) {
        fs.writeFileSync(path.join(largeFolder, `note-${i}.txt`), 'ok');
      }
      fs.writeFileSync(path.join(largeFolder, '.DS_Store'), 'meta');
      await page.setContent('<input id="accept-large-dir" type="file" webkitdirectory accept=".txt">');
      const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
      const ref = snapshot.interactiveElements.find((el) => el.id === 'accept-large-dir').ref;

      const rejected = await ctl.upload(TAB_ID, {
        ref,
        path: largeFolder,
        allowedContext: `Upload ${largeFolder}`,
      });
      assert.deepStrictEqual(rejected, { ok: false, reason: 'file_type_not_accepted' });
      assert.equal(await page.$eval('#accept-large-dir', (input) => input.files.length), 0);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  }));

run('업로드: webkitdirectory 열거가 대기 시간을 넘기면 실패 후 늦게 끝난 열거가 입력을 다시 채우지 않는다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-webkitdir-late-'));
    const largeFolder = path.join(rootDir, 'latedir');
    try {
      for (let d = 0; d < 40; d += 1) {
        const sub = path.join(largeFolder, `sub-${d}`);
        fs.mkdirSync(sub, { recursive: true });
        for (let i = 0; i < 100; i += 1) fs.writeFileSync(path.join(sub, `file-${i}.txt`), 'x');
      }
      await page.setContent('<input id="late-dir" type="file" webkitdirectory>');
      await page.evaluate(() => {
        window.__lateChangeCounts = [];
        for (const type of ['input', 'change']) {
          window.addEventListener(type, (event) => {
            if (event.target.id === 'late-dir') window.__lateChangeCounts.push(event.target.files.length);
          }, true);
        }
      });
      const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
      const ref = snapshot.interactiveElements.find((el) => el.id === 'late-dir').ref;
      ctl.uploadDirectoryWaitMs = 0;

      const uploaded = await ctl.upload(TAB_ID, { ref, path: largeFolder, allowedContext: `Upload ${largeFolder}` });
      assert.deepStrictEqual(uploaded, { ok: false, reason: 'upload_not_applied' });

      assert.deepStrictEqual(await page.evaluate(() => window.__lateChangeCounts), []);
      assert.equal(await page.$eval('#late-dir', (input) => input.files.length), 0);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  }), { serial: true });

run('업로드: 존재하지 않는 파일이나 디렉터리를 일반 file input에 올리면 file_not_found를 반환하고 입력을 비운다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-upload-missing-'));
    const existing = path.join(dir, 'existing.txt');
    const empty = path.join(dir, 'empty.txt');
    const missing = path.join(dir, 'missing.txt');
    const subDir = path.join(dir, 'subdir');
    try {
      fs.writeFileSync(existing, 'hello');
      fs.writeFileSync(empty, '');
      fs.mkdirSync(subDir);
      await page.setContent('<input id="single" type="file"><input id="multi" type="file" multiple>');
      const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
      const refOf = (id) => snapshot.interactiveElements.find((el) => el.id === id).ref;
      const filesLen = (id) => page.evaluate((target) => document.getElementById(target).files.length, id);

      const missingRes = await ctl.upload(TAB_ID, { ref: refOf('single'), path: missing });
      assert.deepStrictEqual(missingRes, { ok: false, reason: 'file_not_found' });
      assert.equal(await filesLen('single'), 0);

      const emptyRes = await ctl.upload(TAB_ID, { ref: refOf('single'), path: empty });
      assert.equal(emptyRes.ok, true, JSON.stringify(emptyRes));
      assert.equal(await filesLen('single'), 1);

      const existingRes = await ctl.upload(TAB_ID, { ref: refOf('single'), path: existing });
      assert.equal(existingRes.ok, true, JSON.stringify(existingRes));
      assert.equal(await filesLen('single'), 1);

      const overwriteMissing = await ctl.upload(TAB_ID, { ref: refOf('single'), path: missing });
      assert.deepStrictEqual(overwriteMissing, { ok: false, reason: 'file_not_found' });
      assert.equal(await filesLen('single'), 0);

      const dirRes = await ctl.upload(TAB_ID, { ref: refOf('single'), path: subDir });
      assert.deepStrictEqual(dirRes, { ok: false, reason: 'file_not_found' });
      assert.equal(await filesLen('single'), 0);

      const partialMissing = await ctl.upload(TAB_ID, { ref: refOf('multi'), files: [existing, missing] });
      assert.deepStrictEqual(partialMissing, { ok: false, reason: 'file_not_found' });
      assert.equal(await filesLen('multi'), 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

run('capturePanelShot: 1920×1080·DPR 2 화면을 크기 상한 안에서 캡처한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await ctl.sendCommand({ tabId: TAB_ID }, 'Emulation.setDeviceMetricsOverride', {
      width: 1920,
      height: 1080,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await page.setContent('<body style="margin:0"><canvas width="1920" height="1080" style="display:block"></canvas></body>');
    await page.$eval('canvas', (canvas) => {
      const ctx = canvas.getContext('2d');
      const image = ctx.createImageData(canvas.width, canvas.height);
      let seed = 1;
      for (let i = 0; i < image.data.length; i += 4) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        image.data[i] = image.data[i + 1] = image.data[i + 2] = seed >>> 24;
        image.data[i + 3] = 255;
      }
      ctx.putImageData(image, 0, 0);
    });

    const shot = await ctl.capturePanelShot(TAB_ID);
    assert.ok(shot.length > 0 && shot.length <= 250000, `Panel JPEG length: ${shot.length}`);
    const size = jpegPixelSize(bytesFromBase64(shot));
    assert.deepStrictEqual(size, { width: 1024, height: 576 });
  }));

run('captureModelShot: DPR 2 화면에서도 출력 이미지의 긴 변이 1024px 상한을 넘지 않는다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent('<body style="margin:0;height:3000px"><h1>Scrollable</h1></body>');
    await page.evaluate(() => window.scrollTo(0, 2000));

    await ctl.sendCommand({ tabId: TAB_ID }, 'Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 800,
      deviceScaleFactor: 2,
      mobile: false,
    });
    const wideShot = await ctl.captureModelShot(TAB_ID);
    const wideSize = jpegPixelSize(bytesFromBase64(wideShot));
    assert.deepStrictEqual(wideSize, { width: 1024, height: 640 });
    assert.ok(Math.max(wideSize.width, wideSize.height) <= MODEL_SCREEN_MAX_SIDE);

    await ctl.sendCommand({ tabId: TAB_ID }, 'Emulation.setDeviceMetricsOverride', {
      width: 800,
      height: 600,
      deviceScaleFactor: 2,
      mobile: false,
    });
    const mediumShot = await ctl.captureModelShot(TAB_ID);
    const mediumSize = jpegPixelSize(bytesFromBase64(mediumShot));
    assert.deepStrictEqual(mediumSize, { width: 1024, height: 768 });
    assert.ok(Math.max(mediumSize.width, mediumSize.height) <= MODEL_SCREEN_MAX_SIDE);
  }));

run('이미지맵(<img usemap> + <area href>) 링크를 수집해 관찰과 클릭에 반영한다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
      <img width="80" height="40" usemap="#m" alt="map" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7">
      <map name="m">
        <area id="area1" shape="rect" coords="0,0,40,40" href="/home" alt="Home area">
        <area id="area-hidden" hidden shape="rect" coords="40,0,80,40" href="/secret" alt="Hidden area">
      </map>
      <button id="shown-hidden" hidden style="display:block">Still shown</button>
      <script>
        window.__clickedArea = null;
        document.getElementById('area1').addEventListener('click', (event) => {
          event.preventDefault();
          window.__clickedArea = event.currentTarget.id;
        });
      </script>
    `);
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const area = snapshot.interactiveElements.find((el) => el.id === 'area1');
    assert.ok(area, JSON.stringify(snapshot.interactiveElements));
    assert.equal(area.role, 'link');
    assert.equal(area.ariaLabel, 'Home area');
    assert.equal(area.href, '/home');
    const rows = formatObservationLines(snapshot.interactiveElements);
    assert.ok(rows.includes(`[${area.ref}] link "Home area"`), rows);
    assert.equal(snapshot.interactiveElements.some((el) => el.id === 'area-hidden'), false);
    const shown = snapshot.interactiveElements.find((el) => el.id === 'shown-hidden');
    assert.ok(shown, JSON.stringify(snapshot.interactiveElements.map((el) => el.id)));
    assert.equal(shown.role, 'button');
    assert.equal(shown.text, 'Still shown');
    const clicked = await ctl.click(TAB_ID, { ref: area.ref });
    assert.equal(clicked.ok, true, JSON.stringify(clicked));
    assert.equal(await page.evaluate(() => window.__clickedArea), 'area1');
  }));

for (const [trigger, fullyCovered] of [['focus', false], ['pointerenter', false], ['pointerenter', true]]) {
  run(`ref 클릭: ${trigger} 뒤 ${fullyCovered ? '완전히 가려지면 누르지 않는다' : '중심이 가려지면 다른 지점을 누른다'}`, () =>
    withController('/quiet', async ({ page, ctl }) => {
      await page.setContent(`
        <button id="target" style="position:fixed;left:20px;top:20px;width:200px;height:100px">Target</button>
        <button id="menu" hidden style="position:fixed;${fullyCovered ? 'inset:0' : 'left:95px;top:45px;width:50px;height:50px'}">Menu</button>
        <script>
          const target = document.getElementById('target');
          const menu = document.getElementById('menu');
          target.addEventListener('${trigger}', () => { menu.hidden = false; }, { once: true });
          window.pressed = [];
          document.addEventListener('mousedown', (event) => window.pressed.push(event.target.id));
        </script>
      `);
      const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
      const ref = snapshot.interactiveElements.find((el) => el.id === 'target').ref;
      const result = await ctl.click(TAB_ID, { ref });
      assert.equal(result.ok, !fullyCovered, JSON.stringify(result));
      if (fullyCovered) assert.equal(result.reason, 'covered');
      assert.deepEqual(await page.evaluate(() => window.pressed), fullyCovered ? [] : ['target']);
    }));
}

run('ref 클릭: 연결된 라벨의 중심에 별도 링크가 있어도 체크박스를 누른다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
      <input id="target" type="checkbox" style="position:absolute;left:10px;top:10px;opacity:0;pointer-events:none">
      <label for="target" style="display:grid;place-items:center;width:240px;height:100px">
        <a href="/home"><span>Separate link</span></a>
      </label>
      <script>
        window.clicked = [];
        document.addEventListener('click', (event) => {
          if (event.target.closest('a')) {
            event.preventDefault();
            window.clicked.push('link');
          } else if (event.target.id === 'target') {
            window.clicked.push('target');
          }
        });
      </script>
    `);
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const ref = snapshot.interactiveElements.find((el) => el.id === 'target').ref;
    const result = await ctl.click(TAB_ID, { ref });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(await page.evaluate(() => window.clicked), ['target']);
  }));

run('ref 클릭: 오목한 이미지맵 영역의 중심 대신 실제 영역을 누른다', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
      <img width="100" height="100" usemap="#m" alt="map" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7">
      <map name="m">
        <area id="target" shape="poly" coords="0,0,100,0,100,30,30,30,30,100,0,100" href="/home" alt="Target">
        <area id="other" shape="default" href="/secret" alt="Other">
      </map>
      <script>
        window.clicked = [];
        document.addEventListener('click', (event) => {
          event.preventDefault();
          window.clicked.push(event.target.id);
        });
      </script>
    `);
    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const ref = snapshot.interactiveElements.find((el) => el.id === 'target').ref;
    const result = await ctl.click(TAB_ID, { ref });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(await page.evaluate(() => window.clicked), ['target']);
  }));

run('contentDocument로 내용을 쓴 about:blank iframe은 wait visible·find·read에 포함되고 wait hidden은 시간 초과한다', () =>
  withController('/about-blank-frame', async ({ ctl }) => {
    const visible = await ctl.waitFor(TAB_ID, { text: 'BLANK-FRAME-PHRASE', timeoutMs: 1000 });
    assert.equal(visible.ok, true, JSON.stringify(visible));
    assert.equal(visible.detail, 'visible');

    const hidden = await ctl.waitFor(TAB_ID, { text: 'BLANK-FRAME-PHRASE', state: 'hidden', timeoutMs: 300 });
    assert.equal(hidden.ok, false, JSON.stringify(hidden));
    assert.equal(hidden.reason, 'timeout');

    const found = await ctl.find(TAB_ID, { query: 'BLANK-FRAME-PHRASE' });
    assert.equal(found.ok, true, JSON.stringify(found));

    const foundCell = await ctl.find(TAB_ID, { query: 'BlankCell' });
    assert.equal(foundCell.ok, true, JSON.stringify(foundCell));

    const read = await ctl.readText(TAB_ID, {});
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.ok(read.detail.includes('BLANK-FRAME-PHRASE'), read.detail);
    assert.ok(read.detail.includes('BlankCell'), read.detail);
    assert.ok(!read.detail.includes('읽지 못한 프레임'), read.detail);
  }), { serial: true });

run('빈 about:blank iframe 8개 뒤에 있는 srcdoc iframe도 예산에 밀리지 않고 read·find·wait 대상이 된다', () =>
  withController('/about-blank-budget', async ({ ctl }) => {
    const visible = await ctl.waitFor(TAB_ID, { text: 'SRCDOC-AFTER-BLANKS', timeoutMs: 1000 });
    assert.equal(visible.ok, true, JSON.stringify(visible));
    assert.equal(visible.detail, 'visible');

    const hidden = await ctl.waitFor(TAB_ID, { text: 'SRCDOC-AFTER-BLANKS', state: 'hidden', timeoutMs: 300 });
    assert.equal(hidden.ok, false, JSON.stringify(hidden));
    assert.equal(hidden.reason, 'timeout');

    const found = await ctl.find(TAB_ID, { query: 'SRCDOC-AFTER-BLANKS' });
    assert.equal(found.ok, true, JSON.stringify(found));

    const read = await ctl.readText(TAB_ID, {});
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.ok(read.detail.includes('SRCDOC-AFTER-BLANKS'), read.detail);
    assert.ok(read.detail.includes('BudgetCell'), read.detail);
    assert.ok(!read.detail.includes('읽지 못한 프레임'), read.detail);
  }), { serial: true });

run('about:blank iframe이 상한을 넘겨도 상한 밖 빈 프레임은 평가하지 않고 상한 안의 작성된 blank 프레임은 읽는다', () =>
  withController('/about-blank-cap', async ({ ctl }) => {
    const origSendCommand = ctl.sendCommand.bind(ctl);
    let isolatedWorldCalls = 0;
    ctl.sendCommand = (target, method, params, timeoutMs, commandOptions) => {
      if (method === 'Page.createIsolatedWorld') isolatedWorldCalls += 1;
      return origSendCommand(target, method, params, timeoutMs, commandOptions);
    };
    const read = await ctl.readText(TAB_ID, {});
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.ok(read.detail.includes('BLANK-CAP-WRITTEN'), read.detail);
    assert.ok(!read.detail.includes('읽지 못한 프레임'), read.detail);
    assert.ok(isolatedWorldCalls <= MAX_FRAME_PROBES, `expected blank cap to limit isolated world calls, got ${isolatedWorldCalls}`);
  }));

run('srcdoc 5개와 빈 about:blank 4개 페이지에서 없는 문구로 wait hidden이 성공하고 read에 읽지 못한 프레임 안내가 붙지 않는다', () =>
  withController('/srcdoc-and-blank-frames', async ({ ctl }) => {
    const hidden = await ctl.waitFor(TAB_ID, { text: 'NON_EXISTENT_PHRASE', state: 'hidden', timeoutMs: 3000 });
    assert.equal(hidden.ok, true, JSON.stringify(hidden));
    assert.equal(hidden.detail, 'hidden');

    const read = await ctl.readText(TAB_ID, {});
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.ok(!read.detail.includes('읽지 못한 프레임'), read.detail);
  }));

run('실제 자식 프레임 상한을 넘긴 프레임에 텍스트가 있을 때 wait hidden은 성공과 함께 읽지 못한 프레임을 보고하고, 모든 프레임을 읽으면 보고하지 않는다', () =>
  withController('/real-frame-cap-hidden', async ({ ctl }) => {
    const hidden = await ctl.waitFor(TAB_ID, { text: 'FRAME-ONLY-PHRASE', state: 'hidden', timeoutMs: 3000 });
    assert.equal(hidden.ok, true, JSON.stringify(hidden));
    assert.equal(hidden.unreadFrames?.length, 1, JSON.stringify(hidden));
    assert.ok(hidden.unreadFrames[0].endsWith('/table-frame'), JSON.stringify(hidden));
    assert.ok(hidden.detail.startsWith('hidden (읽은 프레임 기준)\n[읽지 못한 프레임: '), hidden.detail);
    assert.ok(hidden.detail.includes('/table-frame'), hidden.detail);
  }));

run('모든 자식 프레임을 읽은 상태에서 없는 문구로 wait hidden이 성공하면 unreadFrames를 보고하지 않는다', () =>
  withController('/table-iframe-host', async ({ ctl }) => {
    const hidden = await ctl.waitFor(TAB_ID, { text: 'NON_EXISTENT_PHRASE', state: 'hidden', timeoutMs: 3000 });
    assert.deepEqual(hidden, { ok: true, detail: 'hidden' });
  }));

run('빈 about:blank iframe 10개 페이지에서 없는 문구로 wait hidden이 성공하고 read에 읽지 못한 프레임 안내가 붙지 않는다', () =>
  withController('/many-blank-frames', async ({ ctl }) => {
    const hidden = await ctl.waitFor(TAB_ID, { text: 'NON_EXISTENT_PHRASE', state: 'hidden', timeoutMs: 3000 });
    assert.equal(hidden.ok, true, JSON.stringify(hidden));
    assert.equal(hidden.detail, 'hidden');

    const read = await ctl.readText(TAB_ID, {});
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.ok(!read.detail.includes('읽지 못한 프레임'), read.detail);
  }));

run('빈 about:blank iframe 10개 뒤에 있는 작성된 about:blank iframe도 상한을 소모하지 않아 read·find·wait 대상이 된다', () =>
  withController('/empty-blanks-before-written', async ({ ctl }) => {
    const visible = await ctl.waitFor(TAB_ID, { text: 'LATE-BLANK-PHRASE', timeoutMs: 1000 });
    assert.equal(visible.ok, true, JSON.stringify(visible));
    assert.equal(visible.detail, 'visible');

    const hidden = await ctl.waitFor(TAB_ID, { text: 'LATE-BLANK-PHRASE', state: 'hidden', timeoutMs: 300 });
    assert.equal(hidden.ok, false, JSON.stringify(hidden));
    assert.equal(hidden.reason, 'timeout');

    const found = await ctl.find(TAB_ID, { query: 'LATE-BLANK-PHRASE' });
    assert.equal(found.ok, true, JSON.stringify(found));

    const foundCell = await ctl.find(TAB_ID, { query: 'LateBlankCell' });
    assert.equal(foundCell.ok, true, JSON.stringify(foundCell));

    const read = await ctl.readText(TAB_ID, {});
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.ok(read.detail.includes('LATE-BLANK-PHRASE'), read.detail);
    assert.ok(read.detail.includes('LateBlankCell'), read.detail);
    assert.ok(!read.detail.includes('읽지 못한 프레임'), read.detail);
  }), { serial: true });

run('내용이 있는 about:blank iframe이 상한(8)을 넘기면 건너뛴 프레임을 읽지 못한 프레임 안내와 wait hidden unreadFrames로 보고한다', () =>
  withController('/non-empty-blank-cap', async ({ ctl }) => {
    const read = await ctl.readText(TAB_ID, {});
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.ok(read.detail.includes('NON-EMPTY-BLANK-0'), read.detail);
    assert.ok(read.detail.includes('[읽지 못한 프레임: about:blank #9, about:blank #10]'), read.detail);

    const hidden = await ctl.waitFor(TAB_ID, { text: 'NON-EMPTY-BLANK-9', state: 'hidden', timeoutMs: 300 });
    assert.equal(hidden.ok, true, JSON.stringify(hidden));
    assert.equal(hidden.unreadFrames?.length, 2, JSON.stringify(hidden));
    assert.deepEqual(hidden.unreadFrames, ['about:blank #9', 'about:blank #10']);
    assert.ok(hidden.detail.startsWith('hidden (읽은 프레임 기준)\n[읽지 못한 프레임: about:blank #9, about:blank #10]'), hidden.detail);
  }), { serial: true });

run('상한(8)을 넘긴 비어 있지 않은 about:blank iframe 뒤에 빈 about:blank가 이어져도 빈 프레임은 읽지 못한 프레임으로 보고하지 않는다', () =>
  withController('/non-empty-blank-cap-with-trailing-empty', async ({ ctl }) => {
    const read = await ctl.readText(TAB_ID, {});
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.ok(read.detail.includes('NON-EMPTY-BLANK-0'), read.detail);
    assert.ok(read.detail.includes('[읽지 못한 프레임: about:blank #9]'), read.detail);

    const hidden = await ctl.waitFor(TAB_ID, { text: 'NON-EMPTY-BLANK-8', state: 'hidden', timeoutMs: 300 });
    assert.equal(hidden.ok, true, JSON.stringify(hidden));
    assert.deepEqual(hidden.unreadFrames, ['about:blank #9']);
    assert.equal(hidden.detail, 'hidden (읽은 프레임 기준)\n[읽지 못한 프레임: about:blank #9]');
  }), { serial: true });

run('DOM 순서와 Page.getFrameTree 순서가 달라도 각 about:blank 프레임을 자기 컨텍스트에서 판별해 내용을 읽는다', () =>
  withController('/about-blank-order-mismatch', async ({ ctl }) => {
    const visible = await ctl.waitFor(TAB_ID, { text: 'ORDER-REPRO-CONTENT', timeoutMs: 1000 });
    assert.equal(visible.ok, true, JSON.stringify(visible));
    assert.equal(visible.detail, 'visible');

    const found = await ctl.find(TAB_ID, { query: 'ORDER-REPRO-CONTENT' });
    assert.equal(found.ok, true, JSON.stringify(found));

    const read = await ctl.readText(TAB_ID, {});
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.ok(read.detail.includes('Main host'), read.detail);
    assert.ok(read.detail.includes('ORDER-REPRO-CONTENT'), read.detail);
    assert.ok(read.detail.includes('OrderCell'), read.detail);
    assert.ok(!read.detail.includes('읽지 못한 프레임'), read.detail);
  }));

run('페이지 관찰(takeSnapshot)은 확인 상한을 넘긴 about:blank 프레임을 overflowNote에 알리고 상한 안의 빈·비빈 about:blank는 알리지 않는다', async () => {
  await withController('/blank-probe-cap', async ({ ctl }) => {
    const overCap = await ctl.takeSnapshot(TAB_ID);
    assert.ok(overCap.overflowNote.includes('[about:blank 프레임 3개 확인 못 함]'), overCap.overflowNote);
  });
  await withController('/non-empty-blank-cap', async ({ ctl }) => {
    const underCap = await ctl.takeSnapshot(TAB_ID);
    assert.ok(!underCap.overflowNote.includes('about:blank 프레임'), underCap.overflowNote);
    assert.ok(!underCap.overflowNote.includes('읽지 못한 프레임'), underCap.overflowNote);
  });
});

run('contentDocument로 쓴 about:blank iframe 내용은 스냅샷에 한 번만 들어가고 카드 번호는 가려진다', async () => {
  await withController('/about-blank-frame', async ({ ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    assert.equal(snapshot.visibleText.split('BLANK-FRAME-PHRASE').length - 1, 1, snapshot.visibleText);
    assert.ok(snapshot.visibleText.includes('BlankCell'), snapshot.visibleText);
  });
  await withController('/about-blank-frame-secret', async ({ ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    assert.ok(snapshot.visibleText.includes('BLANK-SECRET-PHRASE'), snapshot.visibleText);
    assert.ok(!snapshot.visibleText.includes('4111 1111 1111 1111'), snapshot.visibleText);
  });
});

run('open shadow root 안의 srcdoc과 about:blank iframe 내용도 스냅샷과 read에 한 번씩 들어간다', () =>
  withController('/shadow-root-frames', async ({ ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    assert.equal(snapshot.visibleText.split('SHADOW-SRCDOC-PHRASE').length - 1, 1, snapshot.visibleText);
    assert.equal(snapshot.visibleText.split('SHADOW-BLANK-PHRASE').length - 1, 1, snapshot.visibleText);
    assert.ok(!snapshot.visibleText.includes('[탐색 상한으로 일부 프레임을 확인하지 못했습니다]'), snapshot.visibleText);

    const read = await ctl.readText(TAB_ID, {});
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.equal(read.detail.split('SHADOW-SRCDOC-PHRASE').length - 1, 1, read.detail);
    assert.equal(read.detail.split('SHADOW-BLANK-PHRASE').length - 1, 1, read.detail);
  }));

run('스냅샷은 상한(8)을 넘긴 about:blank iframe을 visibleText에 읽지 못한 프레임 안내로 알리고 빈 frame은 알리지 않는다', async () => {
  await withController('/non-empty-blank-cap', async ({ ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    assert.ok(snapshot.visibleText.includes('NON-EMPTY-BLANK-7'), snapshot.visibleText);
    assert.ok(!snapshot.visibleText.includes('NON-EMPTY-BLANK-8'), snapshot.visibleText);
    assert.ok(snapshot.visibleText.includes('[읽지 못한 프레임: about:blank #9, about:blank #10]'), snapshot.visibleText);
  });
  await withController('/non-empty-blank-cap-with-trailing-empty', async ({ ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    assert.ok(snapshot.visibleText.includes('[읽지 못한 프레임: about:blank #9]'), snapshot.visibleText);
    assert.ok(!snapshot.visibleText.includes('about:blank #10'), snapshot.visibleText);
  });
});

run('about:blank iframe은 전체 탐색 상한 안의 읽지 못한 프레임과 탐색 중단을 visibleText에 알린다', () =>
  withController('/non-empty-blank-probe-cap', async ({ ctl }) => {
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    assert.ok(snapshot.visibleText.includes('[읽지 못한 프레임: about:blank #9, about:blank #10, about:blank #11, about:blank #12, about:blank #13 외 27개]'), snapshot.visibleText);
    assert.ok(snapshot.visibleText.includes('[탐색 상한으로 일부 프레임을 확인하지 못했습니다]'), snapshot.visibleText);
  }));

run('전체 탐색 상한을 넘는 srcdoc iframe은 읽지 못한 프레임과 탐색 중단을 따로 알린다', () =>
  withController('/srcdoc-frames-over-cap', async ({ ctl }) => {
    const notice = '[읽지 못한 프레임: about:srcdoc, about:srcdoc, about:srcdoc, about:srcdoc, about:srcdoc 외 27개]';
    const snapshot = await ctl.takeSnapshot(TAB_ID);
    assert.ok(snapshot.visibleText.includes('SRC-7'), snapshot.visibleText);
    assert.ok(!snapshot.visibleText.includes('SRC-8'), snapshot.visibleText);
    assert.ok(snapshot.visibleText.includes(notice), snapshot.visibleText);
    assert.ok(snapshot.visibleText.includes('[탐색 상한으로 일부 프레임을 확인하지 못했습니다]'), snapshot.visibleText);

    const read = await ctl.readText(TAB_ID, {});
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.ok(read.detail.includes('about:srcdoc 외 28개]'), read.detail);
  }));

run('Page.crash 이후 evaluate는 응답 시간 초과를 기다리지 않고 탭 렌더러 충돌로 즉시 실패한다', () =>
  withController('/quiet', async ({ ctl, session }) => {
    const crashed = new Promise((resolve) => {
      session.once('Inspector.targetCrashed', resolve);
    });
    session.send('Page.crash').catch(() => {});
    await crashed;

    const startedAt = Date.now();
    await assert.rejects(
      ctl.evaluate({ tabId: TAB_ID }, 'location.href'),
      (err) => {
        assert.match(err.message, /탭 렌더러 충돌/);
        assert.doesNotMatch(err.message, /응답 시간 초과/);
        return true;
      },
    );
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < COMMAND_TIMEOUT_MS, `Expected immediate failure, took ${elapsedMs}ms`);
  }));

run('Page.crash 이후 내비게이션으로 복구되면 evaluate가 다시 성공한다', () =>
  withController('/quiet', async ({ ctl, session }) => {
    const crashed = new Promise((resolve) => {
      session.once('Inspector.targetCrashed', resolve);
    });
    session.send('Page.crash').catch(() => {});
    await crashed;

    await assert.rejects(
      ctl.evaluate({ tabId: TAB_ID }, 'location.href'),
      (err) => {
        assert.match(err.message, /탭 렌더러 충돌/);
        assert.doesNotMatch(err.message, /응답 시간 초과/);
        return true;
      },
    );

    const loaded = new Promise((resolve) => {
      session.once('Page.loadEventFired', resolve);
    });
    await session.send('Page.navigate', { url: `${base}/quiet` });
    await loaded;

    assert.equal(await ctl.evaluate({ tabId: TAB_ID }, 'document.body.textContent.trim()'), 'quiet');
  }));

run('select 요소의 read { ref }는 value 대신 선택된 옵션의 보이는 글과 다른 value를 반환한다 (#828)', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
      <select id="country" aria-label="Country">
        <option value="us">United States</option>
        <option value="kr" selected>Korea, Republic of</option>
      </select>
      <select id="same" aria-label="Color">
        <option value="Red" selected>Red</option>
      </select>
      <select id="multi" aria-label="Countries" multiple>
        <option value="kr" selected>Korea, Republic of</option>
        <option value="jp" selected>Japan</option>
        <option value="us">United States</option>
      </select>
      <select id="empty" aria-label="Empty" multiple>
        <option value="a">Alpha</option>
      </select>
    `);

    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refById = (id) => snapshot.interactiveElements.find((el) => el.id === id)?.ref;

    const countryRead = await ctl.readText(TAB_ID, { ref: refById('country') });
    assert.equal(countryRead.ok, true, JSON.stringify(countryRead));
    assert.ok(countryRead.detail.endsWith('\nKorea, Republic of (value=kr)'), countryRead.detail);

    const sameRead = await ctl.readText(TAB_ID, { ref: refById('same') });
    assert.equal(sameRead.ok, true, JSON.stringify(sameRead));
    assert.ok(sameRead.detail.endsWith('\nRed'), sameRead.detail);

    const multiRead = await ctl.readText(TAB_ID, { ref: refById('multi') });
    assert.equal(multiRead.ok, true, JSON.stringify(multiRead));
    assert.ok(multiRead.detail.endsWith('\nKorea, Republic of (value=kr), Japan (value=jp)'), multiRead.detail);

    const emptyRead = await ctl.readText(TAB_ID, { ref: refById('empty') });
    assert.equal(emptyRead.ok, true, JSON.stringify(emptyRead));
    assert.ok(emptyRead.detail.endsWith('\n'), emptyRead.detail);
  }));

run('select 요소의 read { ref }는 (value=...) 안의 민감 키워드와 긴 숫자열을 마스킹하고 일반 값은 유지한다 (#1070)', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
      <select id="bank" aria-label="Bank">
        <option value="계좌번호: 110-123-456789" selected>Bank</option>
      </select>
      <select id="visa" aria-label="Card">
        <option value="1234567890123456" selected>Visa</option>
      </select>
      <select id="qty" aria-label="Quantity">
        <option value="2" selected>Two</option>
      </select>
    `);

    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refById = (id) => snapshot.interactiveElements.find((el) => el.id === id)?.ref;

    const bankRead = await ctl.readText(TAB_ID, { ref: refById('bank') });
    assert.equal(bankRead.ok, true, JSON.stringify(bankRead));
    assert.ok(bankRead.detail.endsWith('\nBank (value=(filled, 20 chars))'), bankRead.detail);

    const visaRead = await ctl.readText(TAB_ID, { ref: refById('visa') });
    assert.equal(visaRead.ok, true, JSON.stringify(visaRead));
    assert.ok(visaRead.detail.endsWith('\nVisa (value=(filled, 16 chars))'), visaRead.detail);

    const qtyRead = await ctl.readText(TAB_ID, { ref: refById('qty') });
    assert.equal(qtyRead.ok, true, JSON.stringify(qtyRead));
    assert.ok(qtyRead.detail.endsWith('\nTwo (value=2)'), qtyRead.detail);
  }));

run('select 요소의 read { ref }는 label과 value가 같은 10자리 이상 숫자 옵션도 마스킹하고 일반 라벨은 유지한다 (#1115)', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
      <select id="same-card" aria-label="Card">
        <option value="4111111111111111" selected>4111111111111111</option>
      </select>
      <select id="same-short" aria-label="Color">
        <option value="Red" selected>Red</option>
      </select>
    `);

    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refById = (id) => snapshot.interactiveElements.find((el) => el.id === id)?.ref;

    const cardRead = await ctl.readText(TAB_ID, { ref: refById('same-card') });
    assert.equal(cardRead.ok, true, JSON.stringify(cardRead));
    assert.ok(cardRead.detail.endsWith('\n(filled, 16 chars)'), cardRead.detail);

    const shortRead = await ctl.readText(TAB_ID, { ref: refById('same-short') });
    assert.equal(shortRead.ok, true, JSON.stringify(shortRead));
    assert.ok(shortRead.detail.endsWith('\nRed'), shortRead.detail);
  }));

run('select 요소의 read { ref }는 날짜·시간 옵션 값과 라벨을 그대로 표시하고 공백·하이픈 카드번호는 계속 마스킹한다 (#1116)', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
      <select id="slot-labeled" aria-label="Slot">
        <option value="2026-11-19 10:00" selected>10:00</option>
      </select>
      <select id="slot-empty" aria-label="EmptySlot">
        <option value="2026-11-19 10:00" selected></option>
      </select>
      <select id="slot-iso" aria-label="IsoSlot">
        <option value="2026-11-19T10:00:00+09:00" selected>2026-11-19T10:00:00+09:00</option>
      </select>
      <select id="card-spaced" aria-label="SpacedCard">
        <option value="4111 1111 1111 1111" selected>Card</option>
      </select>
      <select id="card-dashed" aria-label="DashedCard">
        <option value="4111-1111-1111-1111" selected>4111-1111-1111-1111</option>
      </select>
      <select id="card-with-date" aria-label="CardWithDate">
        <option value="41111111 2026-11-19 1111" selected>41111111 2026-11-19 1111</option>
      </select>
      <select id="card-with-time" aria-label="CardWithTime">
        <option value="411111 10:00 111111" selected>411111 10:00 111111</option>
      </select>
    `);

    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refById = (id) => snapshot.interactiveElements.find((el) => el.id === id)?.ref;

    const labeledRead = await ctl.readText(TAB_ID, { ref: refById('slot-labeled') });
    assert.equal(labeledRead.ok, true, JSON.stringify(labeledRead));
    assert.ok(labeledRead.detail.endsWith('\n10:00 (value=2026-11-19 10:00)'), labeledRead.detail);

    const emptyRead = await ctl.readText(TAB_ID, { ref: refById('slot-empty') });
    assert.equal(emptyRead.ok, true, JSON.stringify(emptyRead));
    assert.ok(emptyRead.detail.endsWith('\n2026-11-19 10:00'), emptyRead.detail);

    const isoRead = await ctl.readText(TAB_ID, { ref: refById('slot-iso') });
    assert.equal(isoRead.ok, true, JSON.stringify(isoRead));
    assert.ok(isoRead.detail.endsWith('\n2026-11-19T10:00:00+09:00'), isoRead.detail);

    const spacedCardRead = await ctl.readText(TAB_ID, { ref: refById('card-spaced') });
    assert.equal(spacedCardRead.ok, true, JSON.stringify(spacedCardRead));
    assert.ok(spacedCardRead.detail.endsWith('\nCard (value=(filled, 19 chars))'), spacedCardRead.detail);

    const dashedCardRead = await ctl.readText(TAB_ID, { ref: refById('card-dashed') });
    assert.equal(dashedCardRead.ok, true, JSON.stringify(dashedCardRead));
    assert.ok(dashedCardRead.detail.endsWith('\n(filled, 19 chars)'), dashedCardRead.detail);

    const cardWithDateRead = await ctl.readText(TAB_ID, { ref: refById('card-with-date') });
    assert.equal(cardWithDateRead.ok, true, JSON.stringify(cardWithDateRead));
    assert.ok(cardWithDateRead.detail.endsWith('\n(filled, 24 chars)'), cardWithDateRead.detail);

    const cardWithTimeRead = await ctl.readText(TAB_ID, { ref: refById('card-with-time') });
    assert.equal(cardWithTimeRead.ok, true, JSON.stringify(cardWithTimeRead));
    assert.ok(cardWithTimeRead.detail.endsWith('\n(filled, 19 chars)'), cardWithTimeRead.detail);
  }));

run('일반 select의 snapshot options와 selectedValue도 10자리 이상 숫자를 마스킹하고 날짜·시간과 일반 옵션은 유지한다 (#1124)', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
      <select id="mixed" aria-label="Choice">
        <option value="4111111111111111" selected>4111111111111111</option>
        <option value="2026-11-19 10:00">2026-11-19 10:00</option>
        <option value="normal">Normal</option>
      </select>
      <select id="empty-label" aria-label="Slot">
        <option value="4111-1111-1111-1111" selected></option>
        <option value="2026-11-19 10:00"></option>
      </select>
    `);

    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const mixed = snapshot.interactiveElements.find((el) => el.id === 'mixed');
    assert.ok(mixed, JSON.stringify(snapshot.interactiveElements));
    assert.equal(mixed.value, '(filled, 16 chars)');
    assert.deepEqual(mixed.options, ['(filled, 16 chars)', '2026-11-19 10:00', 'Normal']);

    const emptyLabel = snapshot.interactiveElements.find((el) => el.id === 'empty-label');
    assert.ok(emptyLabel, JSON.stringify(snapshot.interactiveElements));
    assert.equal(emptyLabel.value, '(filled, 19 chars)');
    assert.deepEqual(emptyLabel.options, ['(filled, 19 chars)', '2026-11-19 10:00']);

    const formatted = formatObservationLines(snapshot.interactiveElements);
    assert.ok(!formatted.includes('4111111111111111'), formatted);
    assert.ok(!formatted.includes('4111-1111-1111-1111'), formatted);
    assert.ok(formatted.includes('2026-11-19 10:00'), formatted);
    assert.ok(formatted.includes('Normal'), formatted);
  }));

run('select 요소의 read { ref }와 snapshot은 NBSP·탭·en dash·전각 숫자 카드번호를 마스킹하고 날짜·시간과 짧은 라벨은 유지한다 (#1131)', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
      <select id="card-nbsp" aria-label="NbspCard">
        <option value="4111\u00A01111\u00A01111\u00A01111" selected>4111\u00A01111\u00A01111\u00A01111</option>
      </select>
      <select id="card-tab" aria-label="TabCard">
        <option value="4111\t1111\t1111\t1111" selected></option>
      </select>
      <select id="card-endash" aria-label="EnDashCard">
        <option value="4111\u20131111\u20131111\u20131111" selected>4111\u20131111\u20131111\u20131111</option>
      </select>
      <select id="card-fullwidth" aria-label="FullwidthCard">
        <option value="\uFF14\uFF11\uFF11\uFF11\uFF0D\uFF11\uFF11\uFF11\uFF11\uFF0D\uFF11\uFF11\uFF11\uFF11\uFF0D\uFF11\uFF11\uFF11\uFF11" selected>\uFF14\uFF11\uFF11\uFF11\uFF0D\uFF11\uFF11\uFF11\uFF11\uFF0D\uFF11\uFF11\uFF11\uFF11\uFF0D\uFF11\uFF11\uFF11\uFF11</option>
      </select>
      <select id="slot-unicode" aria-label="UnicodeSlot">
        <option value="\uFF12\uFF10\uFF12\uFF16\u2013\uFF11\uFF11\u2013\uFF11\uFF19\u00A010:00" selected>\uFF12\uFF10\uFF12\uFF16\u2013\uFF11\uFF11\u2013\uFF11\uFF19\u00A010:00</option>
      </select>
      <select id="short-unicode" aria-label="ShortUnicode">
        <option value="\uFF11\uFF12\uFF13\u00A0\uFF14\uFF15\uFF16" selected>\uFF11\uFF12\uFF13\u00A0\uFF14\uFF15\uFF16</option>
      </select>
      <select id="snap-unicode" aria-label="SnapUnicode">
        <option value="4111\u00A01111\u00A01111\u00A01111" selected>4111\u00A01111\u00A01111\u00A01111</option>
        <option value="4111\u20131111\u20131111\u20131111">4111\u20131111\u20131111\u20131111</option>
        <option value="\uFF14\uFF11\uFF11\uFF11\uFF0D\uFF11\uFF11\uFF11\uFF11\uFF0D\uFF11\uFF11\uFF11\uFF11\uFF0D\uFF11\uFF11\uFF11\uFF11">\uFF14\uFF11\uFF11\uFF11\uFF0D\uFF11\uFF11\uFF11\uFF11\uFF0D\uFF11\uFF11\uFF11\uFF11\uFF0D\uFF11\uFF11\uFF11\uFF11</option>
        <option value="\uFF12\uFF10\uFF12\uFF16\u2013\uFF11\uFF11\u2013\uFF11\uFF19\u00A010:00">\uFF12\uFF10\uFF12\uFF16\u2013\uFF11\uFF11\u2013\uFF11\uFF19\u00A010:00</option>
        <option value="\uFF11\uFF12\uFF13\u00A0\uFF14\uFF15\uFF16">\uFF11\uFF12\uFF13\u00A0\uFF14\uFF15\uFF16</option>
      </select>
    `);

    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refById = (id) => snapshot.interactiveElements.find((el) => el.id === id)?.ref;

    for (const id of ['card-nbsp', 'card-tab', 'card-endash', 'card-fullwidth']) {
      const readRes = await ctl.readText(TAB_ID, { ref: refById(id) });
      assert.equal(readRes.ok, true, JSON.stringify(readRes));
      assert.ok(readRes.detail.endsWith('\n(filled, 19 chars)'), `${id}: ${readRes.detail}`);
    }

    const slotRead = await ctl.readText(TAB_ID, { ref: refById('slot-unicode') });
    assert.equal(slotRead.ok, true, JSON.stringify(slotRead));
    assert.ok(slotRead.detail.endsWith('\n\uFF12\uFF10\uFF12\uFF16\u2013\uFF11\uFF11\u2013\uFF11\uFF19\u00A010:00'), slotRead.detail);

    const shortRead = await ctl.readText(TAB_ID, { ref: refById('short-unicode') });
    assert.equal(shortRead.ok, true, JSON.stringify(shortRead));
    assert.ok(shortRead.detail.endsWith('\n\uFF11\uFF12\uFF13\u00A0\uFF14\uFF15\uFF16'), shortRead.detail);

    const cardTabSnap = snapshot.interactiveElements.find((el) => el.id === 'card-tab');
    assert.ok(cardTabSnap, JSON.stringify(snapshot.interactiveElements));
    assert.equal(cardTabSnap.value, '(filled, 19 chars)');
    assert.deepEqual(cardTabSnap.options, ['(filled, 19 chars)']);

    const snapUnicode = snapshot.interactiveElements.find((el) => el.id === 'snap-unicode');
    assert.ok(snapUnicode, JSON.stringify(snapshot.interactiveElements));
    assert.equal(snapUnicode.value, '(filled, 19 chars)');
    assert.deepEqual(snapUnicode.options, [
      '(filled, 19 chars)',
      '(filled, 19 chars)',
      '(filled, 19 chars)',
      '\uFF12\uFF10\uFF12\uFF16\u2013\uFF11\uFF11\u2013\uFF11\uFF19\u00A010:00',
      '\uFF11\uFF12\uFF13\u00A0\uFF14\uFF15\uFF16',
    ]);

    const formatted = formatObservationLines(snapshot.interactiveElements);
    assert.ok(!formatted.includes('4111\u00A01111\u00A01111\u00A01111'), formatted);
    assert.ok(!formatted.includes('4111\t1111\t1111\t1111'), formatted);
    assert.ok(!formatted.includes('4111\u20131111\u20131111\u20131111'), formatted);
    assert.ok(!formatted.includes('\uFF14\uFF11\uFF11\uFF11\uFF0D\uFF11\uFF11\uFF11\uFF11\uFF0D\uFF11\uFF11\uFF11\uFF11\uFF0D\uFF11\uFF11\uFF11\uFF11'), formatted);
    assert.ok(formatted.includes('\uFF12\uFF10\uFF12\uFF16\u2013\uFF11\uFF11\u2013\uFF11\uFF19\u00A010:00'), formatted);
    assert.ok(formatted.includes('\uFF11\uFF12\uFF13\u00A0\uFF14\uFF15\uFF16'), formatted);
  }));

run('select 요소의 read { ref }와 snapshot은 연속·혼합 구분자와 보이지 않는 문자 우회 카드번호를 마스킹하고 공백 두 칸 날짜·시간은 유지한다 (#1131)', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
      <select id="card-double-hyphen" aria-label="DoubleHyphenCard">
        <option value="4111--1111--1111--1111" selected>4111--1111--1111--1111</option>
      </select>
      <select id="card-double-space" aria-label="DoubleSpaceCard">
        <option value="4111  1111  1111  1111" selected></option>
      </select>
      <select id="card-nbsp-hyphen" aria-label="NbspHyphenCard">
        <option value="4111\u00A0-\u00A01111\u00A0-\u00A01111\u00A0-\u00A01111" selected>4111\u00A0-\u00A01111\u00A0-\u00A01111\u00A0-\u00A01111</option>
      </select>
      <select id="card-zwsp" aria-label="ZwspCard">
        <option value="4111\u200B1111\u200B1111\u200B1111" selected>4111\u200B1111\u200B1111\u200B1111</option>
      </select>
      <select id="card-invisible-mix" aria-label="InvisibleMixCard">
        <option value="4111\u00AD1111\u200C1111\u200D\u2060\uFEFF1111" selected>4111\u00AD1111\u200C1111\u200D\u2060\uFEFF1111</option>
      </select>
      <select id="slot-double-space" aria-label="DoubleSpaceSlot">
        <option value="2026-11-19  10:00" selected></option>
      </select>
      <select id="snap-repro" aria-label="SnapRepro">
        <option value="4111--1111--1111--1111" selected>4111--1111--1111--1111</option>
        <option value="4111  1111  1111  1111"></option>
        <option value="4111\u00A0-\u00A01111\u00A0-\u00A01111\u00A0-\u00A01111">4111\u00A0-\u00A01111\u00A0-\u00A01111\u00A0-\u00A01111</option>
        <option value="4111\u200B1111\u200B1111\u200B1111">4111\u200B1111\u200B1111\u200B1111</option>
        <option value="4111\u00AD1111\u200C1111\u200D\u2060\uFEFF1111">4111\u00AD1111\u200C1111\u200D\u2060\uFEFF1111</option>
        <option value="2026-11-19  10:00"></option>
      </select>
    `);

    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refById = (id) => snapshot.interactiveElements.find((el) => el.id === id)?.ref;

    const expectedReadLengths = [
      ['card-double-hyphen', 22],
      ['card-double-space', 22],
      ['card-nbsp-hyphen', 25],
      ['card-zwsp', 19],
      ['card-invisible-mix', 21],
    ];
    for (const [id, len] of expectedReadLengths) {
      const readRes = await ctl.readText(TAB_ID, { ref: refById(id) });
      assert.equal(readRes.ok, true, JSON.stringify(readRes));
      assert.ok(readRes.detail.endsWith(`\n(filled, ${len} chars)`), `${id}: ${readRes.detail}`);
    }

    const slotRead = await ctl.readText(TAB_ID, { ref: refById('slot-double-space') });
    assert.equal(slotRead.ok, true, JSON.stringify(slotRead));
    assert.ok(slotRead.detail.endsWith('\n2026-11-19  10:00'), slotRead.detail);

    const snapRepro = snapshot.interactiveElements.find((el) => el.id === 'snap-repro');
    assert.ok(snapRepro, JSON.stringify(snapshot.interactiveElements));
    assert.equal(snapRepro.value, '(filled, 22 chars)');
    assert.deepEqual(snapRepro.options, [
      '(filled, 22 chars)',
      '(filled, 22 chars)',
      '(filled, 25 chars)',
      '(filled, 19 chars)',
      '(filled, 21 chars)',
      '2026-11-19  10:00',
    ]);

    const formatted = formatObservationLines(snapshot.interactiveElements);
    assert.ok(!formatted.includes('4111--1111--1111--1111'), formatted);
    assert.ok(!formatted.includes('4111  1111  1111  1111'), formatted);
    assert.ok(!formatted.includes('4111\u00A0-\u00A01111\u00A0-\u00A01111\u00A0-\u00A01111'), formatted);
    assert.ok(!formatted.includes('4111\u200B1111\u200B1111\u200B1111'), formatted);
    assert.ok(!formatted.includes('4111\u00AD1111\u200C1111\u200D\u2060\uFEFF1111'), formatted);
    assert.ok(formatted.includes('2026-11-19  10:00'), formatted);
  }));

run('select 요소의 read { ref }와 snapshot은 전각 쉼표·마침표·슬래시 구분 및 아라비아-인도 숫자 카드번호를 마스킹하고 날짜·시간과 짧은 라벨은 유지한다 (#1136)', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const fwComma = '4111\uFF0C1111\uFF0C1111\uFF0C1111';
    const fwPeriod = '4111\uFF0E1111\uFF0E1111\uFF0E1111';
    const fwSlash = '4111\uFF0F1111\uFF0F1111\uFF0F1111';
    const arabicIndic = '\u0664\u0661\u0661\u0661-\u0661\u0661\u0661\u0661-\u0661\u0661\u0661\u0661-\u0661\u0661\u0661\u0661';
    const extArabicIndic = '\u06F4\u06F1\u06F1\u06F1 \u06F1\u06F1\u06F1\u06F1 \u06F1\u06F1\u06F1\u06F1 \u06F1\u06F1\u06F1\u06F1';
    const slashDate = '2026/11/19';
    const dotDate = '2026.11.19';
    const fwSlashDateTime = '2026\uFF0F11\uFF0F19 10:00';
    const shortFw = '123\uFF0C456';
    const shortArabic = '\u0661\u0662\u0663-\u0664\u0665\u0666';

    await page.setContent(`
      <select id="card-fw-comma" aria-label="FwCommaCard">
        <option value="${fwComma}" selected>${fwComma}</option>
      </select>
      <select id="card-fw-period" aria-label="FwPeriodCard">
        <option value="${fwPeriod}" selected>${fwPeriod}</option>
      </select>
      <select id="card-fw-slash" aria-label="FwSlashCard">
        <option value="${fwSlash}" selected>${fwSlash}</option>
      </select>
      <select id="card-arabic-indic" aria-label="ArabicIndicCard">
        <option value="${arabicIndic}" selected>${arabicIndic}</option>
      </select>
      <select id="card-ext-arabic" aria-label="ExtArabicCard">
        <option value="${extArabicIndic}" selected>${extArabicIndic}</option>
      </select>
      <select id="slot-slash" aria-label="SlashSlot">
        <option value="${slashDate}" selected>${slashDate}</option>
      </select>
      <select id="slot-dot" aria-label="DotSlot">
        <option value="${dotDate}" selected>${dotDate}</option>
      </select>
      <select id="slot-fw-slash" aria-label="FwSlashSlot">
        <option value="${fwSlashDateTime}" selected>${fwSlashDateTime}</option>
      </select>
      <select id="short-fw" aria-label="ShortFw">
        <option value="${shortFw}" selected>${shortFw}</option>
      </select>
      <select id="short-arabic" aria-label="ShortArabic">
        <option value="${shortArabic}" selected>${shortArabic}</option>
      </select>
      <select id="snap-nfkc" aria-label="SnapNfkc">
        <option value="${fwComma}" selected>${fwComma}</option>
        <option value="${fwPeriod}">${fwPeriod}</option>
        <option value="${fwSlash}">${fwSlash}</option>
        <option value="${arabicIndic}">${arabicIndic}</option>
        <option value="${extArabicIndic}">${extArabicIndic}</option>
        <option value="${slashDate}">${slashDate}</option>
        <option value="${shortFw}">${shortFw}</option>
      </select>
      <select id="snap-nfkc-extra" aria-label="SnapNfkcExtra">
        <option value="${dotDate}" selected>${dotDate}</option>
        <option value="${fwSlashDateTime}">${fwSlashDateTime}</option>
        <option value="${shortArabic}">${shortArabic}</option>
      </select>
    `);

    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refById = (id) => snapshot.interactiveElements.find((el) => el.id === id)?.ref;

    for (const id of ['card-fw-comma', 'card-fw-period', 'card-fw-slash', 'card-arabic-indic', 'card-ext-arabic']) {
      const readRes = await ctl.readText(TAB_ID, { ref: refById(id) });
      assert.equal(readRes.ok, true, JSON.stringify(readRes));
      assert.ok(readRes.detail.endsWith('\n(filled, 19 chars)'), `${id}: ${readRes.detail}`);
    }

    for (const [id, expected] of [
      ['slot-slash', slashDate],
      ['slot-dot', dotDate],
      ['slot-fw-slash', fwSlashDateTime],
      ['short-fw', shortFw],
      ['short-arabic', shortArabic],
    ]) {
      const readRes = await ctl.readText(TAB_ID, { ref: refById(id) });
      assert.equal(readRes.ok, true, JSON.stringify(readRes));
      assert.ok(readRes.detail.endsWith(`\n${expected}`), `${id}: ${readRes.detail}`);
    }

    const snapNfkc = snapshot.interactiveElements.find((el) => el.id === 'snap-nfkc');
    assert.ok(snapNfkc, JSON.stringify(snapshot.interactiveElements));
    assert.equal(snapNfkc.value, '(filled, 19 chars)');
    assert.deepEqual(snapNfkc.options, [
      '(filled, 19 chars)',
      '(filled, 19 chars)',
      '(filled, 19 chars)',
      '(filled, 19 chars)',
      '(filled, 19 chars)',
      slashDate,
      shortFw,
    ]);

    const snapNfkcExtra = snapshot.interactiveElements.find((el) => el.id === 'snap-nfkc-extra');
    assert.ok(snapNfkcExtra, JSON.stringify(snapshot.interactiveElements));
    assert.equal(snapNfkcExtra.value, dotDate);
    assert.deepEqual(snapNfkcExtra.options, [
      dotDate,
      fwSlashDateTime,
      shortArabic,
    ]);

    const formatted = formatObservationLines(snapshot.interactiveElements);
    for (const masked of [fwComma, fwPeriod, fwSlash, arabicIndic, extArabicIndic]) {
      assert.ok(!formatted.includes(masked), formatted);
    }
    for (const visible of [slashDate, dotDate, fwSlashDateTime, shortFw, shortArabic]) {
      assert.ok(formatted.includes(visible), formatted);
    }
  }));

run('select 요소의 read { ref }와 snapshot은 LRM·U+2063·U+202E·결합기호·VS16으로 나뉜 카드번호도 마스킹한다 (#1136)', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const lrmCard = '4111\u200E1111\u200E1111\u200E1111';
    const invSepCard = '4111\u20631111\u20631111\u20631111';
    const bidiCard = '4111\u202E1111\u202E1111\u202E1111';
    const combiningCard = '4111\u03001111\u03001111\u03001111';
    const vs16Card = '4111\uFE0F1111\uFE0F1111\uFE0F1111';

    await page.setContent(`
      <select id="card-lrm" aria-label="LrmCard">
        <option value="${lrmCard}" selected>${lrmCard}</option>
      </select>
      <select id="card-inv-sep" aria-label="InvSepCard">
        <option value="${invSepCard}" selected>${invSepCard}</option>
      </select>
      <select id="card-bidi" aria-label="BidiCard">
        <option value="${bidiCard}" selected>${bidiCard}</option>
      </select>
      <select id="card-combining" aria-label="CombiningCard">
        <option value="${combiningCard}" selected>${combiningCard}</option>
      </select>
      <select id="card-vs16" aria-label="Vs16Card">
        <option value="${vs16Card}" selected>${vs16Card}</option>
      </select>
      <select id="snap-invisible" aria-label="SnapInvisible">
        <option value="${lrmCard}" selected>${lrmCard}</option>
        <option value="${invSepCard}">${invSepCard}</option>
        <option value="${bidiCard}">${bidiCard}</option>
        <option value="${combiningCard}">${combiningCard}</option>
        <option value="${vs16Card}">${vs16Card}</option>
      </select>
    `);

    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refById = (id) => snapshot.interactiveElements.find((el) => el.id === id)?.ref;

    for (const id of ['card-lrm', 'card-inv-sep', 'card-bidi', 'card-combining', 'card-vs16']) {
      const readRes = await ctl.readText(TAB_ID, { ref: refById(id) });
      assert.equal(readRes.ok, true, JSON.stringify(readRes));
      assert.ok(readRes.detail.endsWith('\n(filled, 19 chars)'), `${id}: ${readRes.detail}`);
    }

    const snapInvisible = snapshot.interactiveElements.find((el) => el.id === 'snap-invisible');
    assert.ok(snapInvisible, JSON.stringify(snapshot.interactiveElements));
    assert.equal(snapInvisible.value, '(filled, 19 chars)');
    assert.deepEqual(snapInvisible.options, [
      '(filled, 19 chars)',
      '(filled, 19 chars)',
      '(filled, 19 chars)',
      '(filled, 19 chars)',
      '(filled, 19 chars)',
    ]);

    const formatted = formatObservationLines(snapshot.interactiveElements);
    for (const masked of [lrmCard, invSepCard, bidiCard, combiningCard, vs16Card]) {
      assert.ok(!formatted.includes(masked), formatted);
    }
  }));

run('select 요소의 read { ref }와 snapshot은 PUA·Hangul filler·Braille blank·U+FFFC·특수기호·이모지로 나뉜 카드번호를 마스킹하고 날짜·시간·문자 사이 짧은 숫자는 유지한다 (#1141)', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const puaCard = '4111\uE0001111\uE0001111\uE0001111';
    const hangulFillerCard = '4111\u31641111\u31641111\u31641111';
    const choseongFillerCard = '4111\u115F1111\u115F1111\u115F1111';
    const brailleBlankCard = '4111\u28001111\u28001111\u28001111';
    const objReplCard = '4111\uFFFC1111\uFFFC1111\uFFFC1111';
    const mixedPunctCard = '4111*1111~1111^1111';
    const emojiCard = '4111\u{1F4B3}1111\u{1F4B3}1111\u{1F4B3}1111';
    const dateTime = '2026-11-19 10:00';
    const slashDate = '2026/11/19';
    const timeOnly = '10:00:30';
    const shortLabel = '123-456';
    const letterSeparated = 'Item 12 of 34';

    await page.setContent(`
      <select id="card-pua" aria-label="PuaCard">
        <option value="${puaCard}" selected>${puaCard}</option>
      </select>
      <select id="card-hangul-filler" aria-label="HangulFillerCard">
        <option value="${hangulFillerCard}" selected>${hangulFillerCard}</option>
      </select>
      <select id="card-choseong-filler" aria-label="ChoseongFillerCard">
        <option value="${choseongFillerCard}" selected>${choseongFillerCard}</option>
      </select>
      <select id="card-braille" aria-label="BrailleCard">
        <option value="${brailleBlankCard}" selected>${brailleBlankCard}</option>
      </select>
      <select id="card-obj-repl" aria-label="ObjReplCard">
        <option value="${objReplCard}" selected>${objReplCard}</option>
      </select>
      <select id="card-mixed-punct" aria-label="MixedPunctCard">
        <option value="${mixedPunctCard}" selected>${mixedPunctCard}</option>
      </select>
      <select id="card-emoji" aria-label="EmojiCard">
        <option value="${emojiCard}" selected>${emojiCard}</option>
      </select>
      <select id="slot-datetime" aria-label="DateTimeSlot">
        <option value="${dateTime}" selected>${dateTime}</option>
      </select>
      <select id="slot-slash-date" aria-label="SlashDateSlot">
        <option value="${slashDate}" selected>${slashDate}</option>
      </select>
      <select id="slot-time" aria-label="TimeSlot">
        <option value="${timeOnly}" selected>${timeOnly}</option>
      </select>
      <select id="short-label" aria-label="ShortLabel">
        <option value="${shortLabel}" selected>${shortLabel}</option>
      </select>
      <select id="letter-separated" aria-label="LetterSeparated">
        <option value="${letterSeparated}" selected>${letterSeparated}</option>
      </select>
      <select id="snap-general" aria-label="SnapGeneral">
        <option value="${puaCard}" selected>${puaCard}</option>
        <option value="${hangulFillerCard}">${hangulFillerCard}</option>
        <option value="${choseongFillerCard}">${choseongFillerCard}</option>
        <option value="${brailleBlankCard}">${brailleBlankCard}</option>
        <option value="${objReplCard}">${objReplCard}</option>
        <option value="${mixedPunctCard}">${mixedPunctCard}</option>
        <option value="${emojiCard}">${emojiCard}</option>
        <option value="${dateTime}">${dateTime}</option>
      </select>
      <select id="snap-general-visible" aria-label="SnapGeneralVisible">
        <option value="${slashDate}" selected>${slashDate}</option>
        <option value="${timeOnly}">${timeOnly}</option>
        <option value="${shortLabel}">${shortLabel}</option>
        <option value="${letterSeparated}">${letterSeparated}</option>
      </select>
    `);

    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refById = (id) => snapshot.interactiveElements.find((el) => el.id === id)?.ref;

    for (const [id, len] of [
      ['card-pua', 19],
      ['card-hangul-filler', 19],
      ['card-choseong-filler', 19],
      ['card-braille', 19],
      ['card-obj-repl', 19],
      ['card-mixed-punct', 19],
      ['card-emoji', 22],
    ]) {
      const readRes = await ctl.readText(TAB_ID, { ref: refById(id) });
      assert.equal(readRes.ok, true, JSON.stringify(readRes));
      assert.ok(readRes.detail.endsWith(`\n(filled, ${len} chars)`), `${id}: ${readRes.detail}`);
    }

    for (const [id, expected] of [
      ['slot-datetime', dateTime],
      ['slot-slash-date', slashDate],
      ['slot-time', timeOnly],
      ['short-label', shortLabel],
      ['letter-separated', letterSeparated],
    ]) {
      const readRes = await ctl.readText(TAB_ID, { ref: refById(id) });
      assert.equal(readRes.ok, true, JSON.stringify(readRes));
      assert.ok(readRes.detail.endsWith(`\n${expected}`), `${id}: ${readRes.detail}`);
    }

    const snapGeneral = snapshot.interactiveElements.find((el) => el.id === 'snap-general');
    assert.ok(snapGeneral, JSON.stringify(snapshot.interactiveElements));
    assert.equal(snapGeneral.value, '(filled, 16 chars)');
    assert.deepEqual(snapGeneral.options, [
      '(filled, 16 chars)',
      '(filled, 19 chars)',
      '(filled, 19 chars)',
      '(filled, 19 chars)',
      '(filled, 19 chars)',
      '(filled, 19 chars)',
      '(filled, 22 chars)',
      dateTime,
    ]);

    const snapVisible = snapshot.interactiveElements.find((el) => el.id === 'snap-general-visible');
    assert.ok(snapVisible, JSON.stringify(snapshot.interactiveElements));
    assert.equal(snapVisible.value, slashDate);
    assert.deepEqual(snapVisible.options, [
      slashDate,
      timeOnly,
      shortLabel,
      letterSeparated,
    ]);

    const formatted = formatObservationLines(snapshot.interactiveElements);
    for (const masked of [puaCard, hangulFillerCard, choseongFillerCard, brailleBlankCard, objReplCard, mixedPunctCard, emojiCard]) {
      assert.ok(!formatted.includes(masked), formatted);
    }
    for (const visible of [dateTime, slashDate, timeOnly, shortLabel, letterSeparated]) {
      assert.ok(formatted.includes(visible), formatted);
    }
  }));

run('select 요소의 read { ref }와 snapshot은 날짜·시간 범위와 시간대 표기는 유지하고 여분 숫자·카드번호·가격 범위·전화번호는 마스킹한다 (#1132)', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const visibleValues = [
      ['range-hm', '2026-11-19 10:00 ~ 11:00'],
      ['dt-kst', '2026/11/19 10:00:00 KST'],
      ['dt-iana', '2026-11-19 10:00 (Asia/Seoul)'],
      ['dt-offset', '2026-11-19 10:00 +09:00'],
      ['date-dash', '2026-11-19 - 2026-11-22'],
      ['date-dot-dash', '2026.11.19 - 2026.11.20'],
      ['date-dot-tilde', '2026.11.19 ~ 2026.11.25'],
      ['date-at-time', '11/19/2026 @ 10:00'],
      ['time-paren-date', '10:00 ~ 12:00 (2026-11-19)'],
    ];
    const maskedValues = [
      ['leak-date', '41111111 2026-11-19 1111'],
      ['leak-time', '411111 10:00 111111'],
      ['card-dash', '4111-1111-1111-1111'],
      ['price-range', '10000 ~ 20000'],
      ['phone-seoul', '(02) 1234-5678'],
      ['date-dash-digits', '2026-11-19-1234'],
      ['tz-without-time', '2026-11-19 +0900'],
    ];

    const singleSelects = [...visibleValues, ...maskedValues]
      .map(([id, val]) => `<select id="${id}" aria-label="${id}"><option value="${val}" selected>${val}</option></select>`)
      .join('\n');
    const buildOptions = (items) => items
      .map(([, val], idx) => `<option value="${val}"${idx === 0 ? ' selected' : ''}>${val}</option>`)
      .join('\n');
    const visibleFirst = visibleValues.slice(0, 8);
    const visibleRest = visibleValues.slice(8);

    await page.setContent(`
      ${singleSelects}
      <select id="snap-visible" aria-label="SnapVisible">${buildOptions(visibleFirst)}</select>
      <select id="snap-visible-2" aria-label="SnapVisible2">${buildOptions(visibleRest)}</select>
      <select id="snap-masked" aria-label="SnapMasked">${buildOptions(maskedValues)}</select>
    `);

    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refById = (id) => snapshot.interactiveElements.find((el) => el.id === id)?.ref;

    for (const [id, val] of visibleValues) {
      const readRes = await ctl.readText(TAB_ID, { ref: refById(id) });
      assert.equal(readRes.ok, true, JSON.stringify(readRes));
      assert.ok(readRes.detail.endsWith(`\n${val}`), `${id}: ${readRes.detail}`);
    }

    for (const [id, val] of maskedValues) {
      const readRes = await ctl.readText(TAB_ID, { ref: refById(id) });
      assert.equal(readRes.ok, true, JSON.stringify(readRes));
      assert.ok(readRes.detail.endsWith(`\n(filled, ${val.length} chars)`), `${id}: ${readRes.detail}`);
    }

    const snapVisible = snapshot.interactiveElements.find((el) => el.id === 'snap-visible');
    assert.ok(snapVisible, JSON.stringify(snapshot.interactiveElements));
    assert.equal(snapVisible.value, visibleFirst[0][1]);
    assert.deepEqual(snapVisible.options, visibleFirst.map(([, val]) => val));

    const snapVisible2 = snapshot.interactiveElements.find((el) => el.id === 'snap-visible-2');
    assert.ok(snapVisible2, JSON.stringify(snapshot.interactiveElements));
    assert.equal(snapVisible2.value, visibleRest[0][1]);
    assert.deepEqual(snapVisible2.options, visibleRest.map(([, val]) => val));

    const snapMasked = snapshot.interactiveElements.find((el) => el.id === 'snap-masked');
    assert.ok(snapMasked, JSON.stringify(snapshot.interactiveElements));
    assert.equal(snapMasked.value, `(filled, ${maskedValues[0][1].length} chars)`);
    assert.deepEqual(
      snapMasked.options,
      maskedValues.map(([, val]) => `(filled, ${val.length} chars)`),
    );

    const formatted = formatObservationLines(snapshot.interactiveElements);
    for (const [, val] of visibleValues) {
      assert.ok(formatted.includes(val), formatted);
    }
    for (const [, val] of maskedValues) {
      assert.ok(!formatted.includes(val), formatted);
    }
  }));

run('scroll { ref }가 슬롯된 라이트 DOM 요소에서 shadow 안의 스크롤러를 움직이고 창은 유지한다 (#825)', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
      <body style="margin:0;height:4000px">
        <div id="host">
          <button id="slotted-btn" type="button">슬롯 버튼</button>
        </div>
        <script>
          const host = document.getElementById('host');
          const shadow = host.attachShadow({ mode: 'open' });
          shadow.innerHTML = '<div id="shadow-scroller" style="height:180px;overflow:auto"><slot></slot><div style="height:1200px">채움</div></div>';
        </script>
      </body>
    `);

    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const btn = snapshot.interactiveElements.find((el) => el.id === 'slotted-btn');
    assert.ok(btn, JSON.stringify(snapshot.interactiveElements));

    const scrolled = await ctl.scroll(TAB_ID, { ref: btn.ref, direction: 'down', amount: 500 });
    assert.deepEqual(scrolled, { ok: true, target: 'ref', moved: true });

    const shadowScrollTop = await page.evaluate(() =>
      document.getElementById('host').shadowRoot.getElementById('shadow-scroller').scrollTop);
    assert.ok(shadowScrollTop > 0, `expected shadow scroller to move, got ${shadowScrollTop}`);
    assert.equal(await page.evaluate(() => window.scrollY), 0);
  }));

run('scroll { ref }가 shadow 안 요소에서 host 바깥 스크롤러를 움직이고 창은 유지한다 (#825)', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
      <body style="margin:0;height:4000px">
        <div style="height:500px">상단 여백</div>
        <div id="outer-scroller" style="height:180px;overflow:auto">
          <div id="host"></div>
          <div style="height:1200px">바깥 채움</div>
        </div>
        <script>
          const host = document.getElementById('host');
          const shadow = host.attachShadow({ mode: 'open' });
          shadow.innerHTML = '<button id="shadow-btn" type="button">Shadow 버튼</button>';
        </script>
      </body>
    `);
    await page.evaluate(() => window.scrollTo(0, 500));

    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const btn = snapshot.interactiveElements.find((el) => el.id === 'shadow-btn');
    assert.ok(btn, JSON.stringify(snapshot.interactiveElements));

    const scrolled = await ctl.scroll(TAB_ID, { ref: btn.ref, direction: 'down', amount: 400 });
    assert.deepEqual(scrolled, { ok: true, target: 'ref', moved: true });

    const outerScrollTop = await page.evaluate(() => document.getElementById('outer-scroller').scrollTop);
    assert.ok(outerScrollTop > 0, `expected outer scroller to move, got ${outerScrollTop}`);
    assert.equal(await page.evaluate(() => window.scrollY), 500);
  }));

run('form_input: change 리스너가 값을 되돌리는 제어 select는 not_applied로 실패하고 원래 값을 유지한다 (#827)', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
      <select id="single" aria-label="Single">
        <option value="a" selected>A</option>
        <option value="b">B</option>
      </select>
      <select id="controlled" aria-label="Controlled">
        <option value="a" selected>A</option>
        <option value="b">B</option>
      </select>
      <select id="multi" aria-label="Multi" multiple>
        <option value="a" selected>A</option>
        <option value="b">B</option>
      </select>
      <script>
        document.getElementById('single').addEventListener('change', (event) => {
          event.target.value = 'a';
        });
        document.getElementById('controlled').addEventListener('change', (event) => {
          const target = event.target;
          requestAnimationFrame(() => { target.value = target.value; });
        });
        document.getElementById('multi').addEventListener('change', (event) => {
          for (const opt of event.target.options) opt.selected = opt.value === 'a';
        });
      </script>
    `);

    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const refById = (id) => snapshot.interactiveElements.find((el) => el.id === id)?.ref;

    const reverted = await ctl.formInput(TAB_ID, { ref: refById('single'), option: 'B' });
    assert.deepEqual(reverted, { ok: false, reason: 'not_applied' });
    assert.equal(await page.locator('#single').inputValue(), 'a');

    const multiReverted = await ctl.formInput(TAB_ID, { ref: refById('multi'), option: ['A', 'B'] });
    assert.deepEqual(multiReverted, { ok: false, reason: 'not_applied' });
    assert.deepEqual(
      await page.evaluate(() => Array.from(document.getElementById('multi').selectedOptions, (o) => o.value)),
      ['a'],
    );

    const applied = await ctl.formInput(TAB_ID, { ref: refById('controlled'), option: 'B' });
    assert.deepEqual(applied, { ok: true, detail: 'value=b' });
    assert.equal(await page.locator('#controlled').inputValue(), 'b');
  }));

run('hover: border와 padding이 있는 같은 출처 iframe에 frameId를 넘겨도 오프셋을 두 번 더하지 않는다 (#824)', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
      <body style="margin:0">
        <iframe id="f" src="/quiet" style="position:absolute;left:160px;top:80px;width:300px;height:180px;border:10px solid #000;padding:8px"></iframe>
      </body>
    `);
    await page.waitForFunction(() => {
      const frame = document.getElementById('f');
      return Boolean(frame?.contentDocument?.body);
    });
    const childFrame = page.frames().find((frame) => frame !== page.mainFrame());
    assert.ok(childFrame, '같은 출처 iframe을 찾지 못했습니다');
    await childFrame.setContent(`
      <body style="margin:0">
        <button id="b" type="button" style="position:absolute;left:40px;top:30px;width:80px;height:36px">Tip</button>
        <script>
          window.__trustedMouseoverTargets = [];
          document.addEventListener('mouseover', (event) => {
            if (event.isTrusted) window.__trustedMouseoverTargets.push(event.target.id || event.target.tagName);
          }, true);
        </script>
      </body>
    `);

    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const tip = snapshot.interactiveElements.find((el) => el.text === 'Tip');
    assert.ok(tip, JSON.stringify(snapshot.interactiveElements));

    const tree = await ctl.sendCommand({ tabId: TAB_ID }, 'Page.getFrameTree', {});
    const frameId = tree.frameTree.childFrames[0]?.frame?.id;
    assert.ok(frameId, '자식 프레임 ID를 얻지 못했습니다');

    const movedPoints = [];
    const originalSendCommand = chrome.debugger.sendCommand;
    chrome.debugger.sendCommand = (target, method, params, callback) => {
      if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseMoved') {
        movedPoints.push({ x: params.x, y: params.y });
      }
      return originalSendCommand(target, method, params, callback);
    };
    try {
      const hovered = await ctl.hover(TAB_ID, { ref: tip.ref, frameId });
      assert.equal(hovered.ok, true, JSON.stringify(hovered));
      assert.equal(hovered.x, 258);
      assert.equal(hovered.y, 146);
    } finally {
      chrome.debugger.sendCommand = originalSendCommand;
    }

    assert.deepEqual(movedPoints, [{ x: 258, y: 146 }]);
    const trustedTargets = await childFrame.evaluate(() => window.__trustedMouseoverTargets);
    assert.ok(trustedTargets.includes('b'), `trusted mouseover가 버튼에 닿지 않았습니다: ${JSON.stringify(trustedTargets)}`);
  }));

run('click·drag: 조상 transform·iframe zoom·iframe transform이 있는 같은 출처 iframe에서도 버튼 click과 ref→toRef drag가 정확히 닿는다 (#823)', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const cases = [
      {
        name: 'ancestor-transform',
        hostHtml: '<body style="margin:0"><div style="position:absolute;left:20px;top:10px;transform:scale(2);transform-origin:0 0"><iframe id="f" src="/quiet" style="width:260px;height:180px;border:4px solid #000;padding:4px"></iframe></div></body>',
      },
      {
        name: 'iframe-zoom',
        hostHtml: '<body style="margin:0"><iframe id="f" src="/quiet" style="position:absolute;left:20px;top:10px;width:260px;height:180px;border:4px solid #000;padding:4px;zoom:2"></iframe></body>',
      },
      {
        name: 'iframe-transform',
        hostHtml: '<body style="margin:0"><iframe id="f" src="/quiet" style="position:absolute;left:20px;top:10px;width:260px;height:180px;border:4px solid #000;padding:4px;transform:scale(2);transform-origin:0 0"></iframe></body>',
      },
    ];

    for (const scenario of cases) {
      await page.setContent(scenario.hostHtml);
      await page.waitForFunction(() => Boolean(document.getElementById('f')?.contentDocument?.body));
      const childFrame = page.frames().find((frame) => frame !== page.mainFrame());
      assert.ok(childFrame, `${scenario.name}: 같은 출처 iframe을 찾지 못했습니다`);
      await childFrame.setContent(`
        <body style="margin:0">
          <button id="b" type="button" style="position:absolute;left:40px;top:20px;width:80px;height:32px" onclick="window.__clicked = true">Hit</button>
          <div id="src" role="button" tabindex="0" draggable="true" style="position:absolute;left:20px;top:90px;width:70px;height:36px">Drag</div>
          <div id="dst" role="button" tabindex="0" style="position:absolute;left:150px;top:90px;width:80px;height:36px">Drop</div>
          <script>
            window.__clicked = false;
            const src = document.getElementById('src');
            const dst = document.getElementById('dst');
            src.addEventListener('dragstart', (event) => {
              event.dataTransfer.setData('text/plain', 'card');
            });
            dst.addEventListener('dragover', (event) => {
              event.preventDefault();
            });
            dst.addEventListener('drop', (event) => {
              event.preventDefault();
              document.body.dataset.dropped = event.dataTransfer.getData('text/plain');
            });
          </script>
        </body>
      `);

      const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
      const hitBtn = snapshot.interactiveElements.find((el) => el.text === 'Hit');
      const dragSrc = snapshot.interactiveElements.find((el) => el.text === 'Drag');
      const dropDst = snapshot.interactiveElements.find((el) => el.text === 'Drop');
      assert.ok(hitBtn && dragSrc && dropDst, `${scenario.name}: ${JSON.stringify(snapshot.interactiveElements)}`);

      const clicked = await ctl.click(TAB_ID, { ref: hitBtn.ref });
      assert.equal(clicked.ok, true, `${scenario.name} click: ${JSON.stringify(clicked)}`);
      assert.equal(await childFrame.evaluate(() => window.__clicked), true, `${scenario.name}: onclick이 발생하지 않았습니다`);

      const dragged = await ctl.drag(TAB_ID, { ref: dragSrc.ref, toRef: dropDst.ref });
      assert.equal(dragged.ok, true, `${scenario.name} drag: ${JSON.stringify(dragged)}`);
      assert.equal(await childFrame.evaluate(() => document.body.dataset.dropped), 'card', `${scenario.name}: drop에 도달하지 않았습니다`);
    }
  }));

run('자식 프레임 읽기가 제한 시간을 넘기면 스냅샷을 캐시하지 않아 다음 관찰에서 다시 읽는다 (#1000)', () =>
  withController('/iframe-cross-host', async ({ page, ctl }) => {
    const frame = page.frames().find((candidate) => candidate !== page.mainFrame());
    const readDomSnapshot = ctl.readDomSnapshot.bind(ctl);
    let childReadCalls = 0;
    let delayedRead = null;
    ctl.readDomSnapshot = async (scope, options, known) => {
      if (options?.refBases) {
        childReadCalls += 1;
        if (childReadCalls === 1) {
          delayedRead = (async () => {
            await timersPromises.setTimeout(FRAME_READ_TIMEOUT_MS + 300);
            return readDomSnapshot(scope, options, known);
          })();
          return delayedRead;
        }
      }
      return readDomSnapshot(scope, options, known);
    };
    try {
      const first = await ctl.takeSnapshot(TAB_ID);
      assert.equal(childReadCalls, 1);
      assert.ok(first.unreadFrames?.includes(frame.url()), JSON.stringify(first.unreadFrames));
      assert.ok(!first.interactiveElements.some((el) => el.text === '결제'));
      assert.equal(ctl.cachedSnapshot, null);
      assert.equal(ctl.cachedFingerprint, '');

      const second = await ctl.takeSnapshot(TAB_ID);
      assert.equal(childReadCalls, 2);
      assert.ok(!second.unreadFrames?.length, JSON.stringify(second.unreadFrames));
      assert.ok(second.interactiveElements.some((el) => el.text === '결제'));
      assert.ok(ctl.cachedSnapshot);
      assert.ok(ctl.cachedFingerprint);

      const third = await ctl.takeSnapshot(TAB_ID);
      assert.equal(childReadCalls, 2);
      assert.ok(third.interactiveElements.some((el) => el.text === '결제'));
    } finally {
      await delayedRead?.catch(() => {});
      ctl.readDomSnapshot = readDomSnapshot;
    }
  }),
);

run('최상위 뷰포트 밖으로 일부 나간 같은 출처 iframe 안 버튼 ref 클릭은 뷰포트 안 지점을 클릭하거나 out_of_view 등 실패를 반환한다 (#1061)', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const setupFrame = async (hostHtml, childHtml) => {
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.setContent(hostHtml);
      await page.waitForFunction(() => {
        const frame = document.getElementById('f');
        return frame?.contentDocument?.readyState === 'complete' &&
          frame.contentWindow?.location?.pathname === '/quiet' &&
          Boolean(frame.contentDocument.body);
      });
      const childFrame = page.frames().find((frame) => frame !== page.mainFrame());
      assert.ok(childFrame, '같은 출처 iframe을 찾지 못했습니다');
      await childFrame.setContent(childHtml);
      await childFrame.waitForFunction(() => Boolean(document.querySelector('button')));
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      return childFrame;
    };

    const fixedTopFrame = await setupFrame(
      '<body style="margin:0"><iframe id="f" src="/quiet" style="position:fixed;left:20px;top:-80px;width:420px;height:220px;border:0"></iframe></body>',
      `<body style="margin:0">
        <button id="straddle" type="button" style="position:absolute;left:20px;top:40px;width:160px;height:60px" onclick="window.__straddleClicked = (window.__straddleClicked || 0) + 1">StraddleTop</button>
        <button id="above" type="button" style="position:absolute;left:200px;top:10px;width:160px;height:50px" onclick="window.__aboveClicked = (window.__aboveClicked || 0) + 1">AboveTop</button>
      </body>`,
    );

    let snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const straddleTop = snapshot.interactiveElements.find((el) => el.text === 'StraddleTop');
    const aboveTop = snapshot.interactiveElements.find((el) => el.text === 'AboveTop');
    assert.ok(straddleTop && aboveTop, JSON.stringify(snapshot.interactiveElements));

    const straddleNoScroll = await ctl.withSession(TAB_ID, (target) =>
      ctl.resolveRefPoint(target, { ref: straddleTop.ref, scroll: false, rejectDisabled: true }),
    );
    assert.equal(straddleNoScroll.ok, false, JSON.stringify(straddleNoScroll));
    assert.equal(straddleNoScroll.reason, 'out_of_view', JSON.stringify(straddleNoScroll));

    const straddleClick = await ctl.click(TAB_ID, { ref: straddleTop.ref });
    assert.equal(straddleClick.ok, true, JSON.stringify(straddleClick));
    assert.equal(await fixedTopFrame.evaluate(() => window.__straddleClicked), 1);

    const aboveNoScroll = await ctl.withSession(TAB_ID, (target) =>
      ctl.resolveRefPoint(target, { ref: aboveTop.ref, scroll: false, rejectDisabled: true }),
    );
    assert.equal(aboveNoScroll.ok, false, JSON.stringify(aboveNoScroll));
    assert.equal(aboveNoScroll.reason, 'out_of_view', JSON.stringify(aboveNoScroll));

    const aboveClick = await ctl.click(TAB_ID, { ref: aboveTop.ref });
    assert.equal(aboveClick.ok, false, JSON.stringify(aboveClick));
    assert.equal(aboveClick.reason, 'out_of_view', JSON.stringify(aboveClick));
    assert.equal(await fixedTopFrame.evaluate(() => window.__aboveClicked || 0), 0);

    const fixedLeftFrame = await setupFrame(
      '<body style="margin:0"><iframe id="f" src="/quiet" style="position:fixed;left:-80px;top:120px;width:220px;height:200px;border:0"></iframe></body>',
      `<body style="margin:0">
        <button id="straddle-left" type="button" style="position:absolute;left:40px;top:20px;width:60px;height:50px" onclick="window.__leftClicked = (window.__leftClicked || 0) + 1">StraddleLeft</button>
      </body>`,
    );

    snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const straddleLeft = snapshot.interactiveElements.find((el) => el.text === 'StraddleLeft');
    assert.ok(straddleLeft, JSON.stringify(snapshot.interactiveElements));

    const leftNoScroll = await ctl.withSession(TAB_ID, (target) =>
      ctl.resolveRefPoint(target, { ref: straddleLeft.ref, scroll: false, rejectDisabled: true }),
    );
    assert.equal(leftNoScroll.ok, false, JSON.stringify(leftNoScroll));
    assert.equal(leftNoScroll.reason, 'out_of_view', JSON.stringify(leftNoScroll));

    const leftClick = await ctl.click(TAB_ID, { ref: straddleLeft.ref });
    assert.equal(leftClick.ok, true, JSON.stringify(leftClick));
    assert.equal(await fixedLeftFrame.evaluate(() => window.__leftClicked), 1);

    const scrolledFrame = await setupFrame(
      '<body style="margin:0;height:2000px"><iframe id="f" src="/quiet" style="position:absolute;left:20px;top:300px;width:420px;height:220px;border:0"></iframe></body>',
      `<body style="margin:0">
        <button id="scrolled-straddle" type="button" style="position:absolute;left:20px;top:40px;width:160px;height:60px" onclick="window.__scrolledClicked = (window.__scrolledClicked || 0) + 1">ScrolledStraddle</button>
      </body>`,
    );
    await page.evaluate(() => window.scrollTo(0, 380));

    snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const scrolledStraddle = snapshot.interactiveElements.find((el) => el.text === 'ScrolledStraddle');
    assert.ok(scrolledStraddle, JSON.stringify(snapshot.interactiveElements));

    const scrolledNoScroll = await ctl.withSession(TAB_ID, (target) =>
      ctl.resolveRefPoint(target, { ref: scrolledStraddle.ref, scroll: false, rejectDisabled: true }),
    );
    assert.equal(scrolledNoScroll.ok, false, JSON.stringify(scrolledNoScroll));
    assert.equal(scrolledNoScroll.reason, 'out_of_view', JSON.stringify(scrolledNoScroll));

    const scrolledClick = await ctl.click(TAB_ID, { ref: scrolledStraddle.ref });
    assert.equal(scrolledClick.ok, true, JSON.stringify(scrolledClick));
    assert.equal(await scrolledFrame.evaluate(() => window.__scrolledClicked), 1);
  }),
);

run('click_at: 1600x900 뷰포트에서 모델 스크린샷(scale 0.64) 이후 이미지 픽셀 (922, 38)로 버튼 onclick을 실행한다 (#833)', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.setContent(`
      <body style="margin:0">
        <button id="target-btn" type="button" style="position:absolute;left:1380px;top:40px;width:120px;height:40px" onclick="window.__btnClicks = (window.__btnClicks || 0) + 1">Target</button>
      </body>
    `);

    const cssClick = await ctl.clickAt(TAB_ID, { x: 1440, y: 60 });
    assert.equal(cssClick.ok, true, JSON.stringify(cssClick));
    assert.equal(cssClick.requestedX, 1440);
    assert.equal(cssClick.requestedY, 60);
    assert.equal(cssClick.cssX, 1440);
    assert.equal(cssClick.cssY, 60);
    assert.equal(cssClick.detail, undefined);
    assert.equal(await page.evaluate(() => window.__btnClicks || 0), 1);

    const shot = await ctl.captureModelShot(TAB_ID);
    const shotSize = jpegPixelSize(bytesFromBase64(shot));
    assert.deepStrictEqual(shotSize, { width: 1024, height: 576 });
    const info = ctl.getModelShotInfo(TAB_ID);
    assert.equal(info.scale, 0.64);
    assert.equal(info.viewportWidth, 1600);
    assert.equal(info.viewportHeight, 900);

    const imageClick = await ctl.clickAt(TAB_ID, { x: 922, y: 38 });
    assert.equal(imageClick.ok, true, JSON.stringify(imageClick));
    assert.equal(imageClick.requestedX, 922);
    assert.equal(imageClick.requestedY, 38);
    assert.equal(imageClick.cssX, 1441);
    assert.equal(imageClick.cssY, 59);
    assert.equal(imageClick.detail, 'image (922, 38) -> css (1441, 59)');
    assert.equal(await page.evaluate(() => window.__btnClicks || 0), 2);

    const origSendCommand = ctl.sendCommand.bind(ctl);
    ctl.sendCommand = async (target, method, params, timeoutMs) => {
      if (method === 'Page.captureScreenshot') throw new Error('simulated capture failure');
      return origSendCommand(target, method, params, timeoutMs);
    };
    const failedShot = await ctl.captureModelShot(TAB_ID);
    ctl.sendCommand = origSendCommand;
    assert.equal(failedShot, '');
    assert.equal(ctl.getModelShotInfo(TAB_ID), null);

    const postFailCssClick = await ctl.clickAt(TAB_ID, { x: 1440, y: 60 });
    assert.equal(postFailCssClick.ok, true, JSON.stringify(postFailCssClick));
    assert.equal(postFailCssClick.cssX, 1440);
    assert.equal(postFailCssClick.cssY, 60);
    assert.equal(postFailCssClick.detail, undefined);
    assert.equal(await page.evaluate(() => window.__btnClicks || 0), 3);
  }),
);

run('click_at: DPR 2 컨텍스트(1600x900)에서 모델 스크린샷이 1024x576으로 저장되고 이미지 픽셀 클릭으로 onclick을 실행한다 (#833)', () =>
  withController('/quiet', async ({ page, ctl }) => {
    assert.equal(await page.evaluate(() => window.devicePixelRatio), 2);
    await page.setContent(`
      <body style="margin:0">
        <button id="target-btn" type="button" style="position:absolute;left:1380px;top:40px;width:120px;height:40px" onclick="window.__btnClicks = (window.__btnClicks || 0) + 1">Target</button>
      </body>
    `);

    const shot = await ctl.captureModelShot(TAB_ID);
    const shotSize = jpegPixelSize(bytesFromBase64(shot));
    assert.deepStrictEqual(shotSize, { width: 1024, height: 576 });
    const info = ctl.getModelShotInfo(TAB_ID);
    assert.deepStrictEqual(info, {
      scale: 0.64,
      imageWidth: 1024,
      imageHeight: 576,
      viewportWidth: 1600,
      viewportHeight: 900,
    });

    const imageClick = await ctl.clickAt(TAB_ID, { x: 922, y: 38 });
    assert.equal(imageClick.ok, true, JSON.stringify(imageClick));
    assert.equal(imageClick.requestedX, 922);
    assert.equal(imageClick.requestedY, 38);
    assert.equal(imageClick.cssX, 1441);
    assert.equal(imageClick.cssY, 59);
    assert.equal(imageClick.detail, 'image (922, 38) -> css (1441, 59)');
    assert.equal(await page.evaluate(() => window.__btnClicks || 0), 1);
  }, { viewport: { width: 1600, height: 900 }, deviceScaleFactor: 2 }),
);

run('읽지 못한 교차 출처 iframe의 overflowNote와 페이지 지문에 쿼리·조각(access_token)을 남기지 않는다 (#973)', () =>
  withController('/quiet', async ({ page, ctl }) => {
    const port = new URL(base).port;
    const crossOriginOrigin = `http://localhost:${port}`;
    await page.setContent(`
      <html><body>
        <h1>Main</h1>
        <iframe id="secret-frame" src="${crossOriginOrigin}/quiet?access_token=SECRET123#frag" style="width:320px;height:200px"></iframe>
      </body></html>
    `);
    await page.waitForFunction(() => Boolean(document.getElementById('secret-frame')));
    const deadline = Date.now() + 5000;
    while (page.frames().length < 2 && Date.now() < deadline) {
      await timersPromises.setTimeout(50);
    }

    const readDomSnapshot = ctl.readDomSnapshot.bind(ctl);
    ctl.readDomSnapshot = async (scope, options, known) => {
      if (options?.refBases) {
        await timersPromises.setTimeout(FRAME_READ_TIMEOUT_MS + 300);
      }
      return readDomSnapshot(scope, options, known);
    };
    try {
      const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
      const expectedFrameUrl = `${crossOriginOrigin}/quiet`;
      assert.deepEqual(snapshot.unreadFrames, [expectedFrameUrl]);
      assert.ok(snapshot.overflowNote.includes(expectedFrameUrl), snapshot.overflowNote);
      assert.ok(!snapshot.overflowNote.includes('access_token'), snapshot.overflowNote);
      assert.ok(!snapshot.overflowNote.includes('SECRET123'), snapshot.overflowNote);
      assert.ok(!snapshot.overflowNote.includes('#frag'), snapshot.overflowNote);
      assert.ok(!JSON.stringify(snapshot.crossOriginFrames || []).includes('SECRET123'));

      const identity = pageIdentities({
        url: snapshot.url,
        interactiveElements: snapshot.interactiveElements,
        snapshotText: snapshot.visibleText,
        overflowNote: snapshot.overflowNote,
      });
      assert.ok(identity.elements.includes(expectedFrameUrl), identity.elements);
      assert.ok(!identity.elements.includes('access_token'), identity.elements);
      assert.ok(!identity.elements.includes('SECRET123'), identity.elements);
      assert.ok(!identity.elements.includes('#frag'), identity.elements);
    } finally {
      ctl.readDomSnapshot = readDomSnapshot;
    }
  }),
);

run('snapshot: transform: scale(0.5)·zoom·중첩 스케일 iframe 안 요소의 inViewport와 direction이 배율을 반영한다 (#1077)', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setViewportSize({ width: 800, height: 600 });

    const singleScenarios = [
      {
        name: 'transform-half',
        hostHtml: '<body style="margin:0"><iframe id="f" src="/quiet" style="position:absolute;left:0;top:0;width:600px;height:1400px;border:0;transform:scale(0.5);transform-origin:0 0"></iframe></body>',
        expectInsideViewport: true,
        expectBelowDirection: 'below',
      },
      {
        name: 'zoom-half',
        hostHtml: '<body style="margin:0"><iframe id="f" src="/quiet" style="position:absolute;left:0;top:0;width:600px;height:1400px;border:0;zoom:0.5"></iframe></body>',
        expectInsideViewport: true,
        expectBelowDirection: 'below',
      },
    ];

    for (const scenario of singleScenarios) {
      await page.setContent(scenario.hostHtml);
      await page.waitForFunction(() => Boolean(document.getElementById('f')?.contentDocument?.body));
      const childFrame = page.frames().find((frame) => frame !== page.mainFrame());
      assert.ok(childFrame, `${scenario.name}: 같은 출처 iframe을 찾지 못했습니다`);
      await childFrame.setContent(`
        <body style="margin:0">
          <button id="inside" type="button" style="position:absolute;left:40px;top:800px;width:120px;height:40px">InsideScaled</button>
          <button id="below" type="button" style="position:absolute;left:40px;top:1300px;width:120px;height:40px">BelowScaled</button>
        </body>
      `);

      const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
      const insideBtn = snapshot.interactiveElements.find((el) => el.text === 'InsideScaled');
      const belowBtn = snapshot.interactiveElements.find((el) => el.text === 'BelowScaled');
      assert.ok(insideBtn && belowBtn, `${scenario.name}: ${JSON.stringify(snapshot.interactiveElements)}`);
      assert.equal(insideBtn.inViewport, scenario.expectInsideViewport, `${scenario.name} inside: ${JSON.stringify(insideBtn)}`);
      assert.equal(insideBtn.direction, '', `${scenario.name} inside direction: ${JSON.stringify(insideBtn)}`);
      assert.equal(belowBtn.inViewport, false, `${scenario.name} below: ${JSON.stringify(belowBtn)}`);
      assert.equal(belowBtn.direction, scenario.expectBelowDirection, `${scenario.name} below direction: ${JSON.stringify(belowBtn)}`);
    }

    await page.setContent(
      '<body style="margin:0"><iframe id="f" src="/quiet" style="position:absolute;left:0;top:0;width:400px;height:400px;border:0;transform:scale(2);transform-origin:0 0"></iframe></body>',
    );
    await page.waitForFunction(() => Boolean(document.getElementById('f')?.contentDocument?.body));
    const enlargedFrame = page.frames().find((frame) => frame !== page.mainFrame());
    await enlargedFrame.setContent(`
      <body style="margin:0">
        <button id="outside" type="button" style="position:absolute;left:40px;top:320px;width:100px;height:40px">OutsideZoomed</button>
      </body>
    `);
    const enlargedSnapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const outsideBtn = enlargedSnapshot.interactiveElements.find((el) => el.text === 'OutsideZoomed');
    assert.ok(outsideBtn, JSON.stringify(enlargedSnapshot.interactiveElements));
    assert.equal(outsideBtn.inViewport, false, JSON.stringify(outsideBtn));
    assert.equal(outsideBtn.direction, 'below', JSON.stringify(outsideBtn));

    await page.setContent(
      '<body style="margin:0"><iframe id="outer" src="/quiet" style="position:absolute;left:0;top:0;width:1000px;height:1800px;border:0;transform:scale(0.5);transform-origin:0 0"></iframe></body>',
    );
    await page.waitForFunction(() => Boolean(document.getElementById('outer')?.contentDocument?.body));
    const outerFrame = page.frames().find((frame) => frame !== page.mainFrame());
    await outerFrame.setContent(
      '<body style="margin:0"><iframe id="inner" src="/quiet" style="position:absolute;left:40px;top:400px;width:800px;height:1200px;border:0;transform:scale(0.5);transform-origin:0 0"></iframe></body>',
    );
    await outerFrame.waitForFunction(() => Boolean(document.getElementById('inner')?.contentDocument?.body));
    const innerFrame = outerFrame.childFrames()[0];
    assert.ok(innerFrame, '중첩 iframe을 찾지 못했습니다');
    await innerFrame.setContent(`
      <body style="margin:0">
        <button id="nested" type="button" style="position:absolute;left:40px;top:800px;width:160px;height:80px">NestedScaled</button>
      </body>
    `);
    const nestedSnapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const nestedBtn = nestedSnapshot.interactiveElements.find((el) => el.text === 'NestedScaled');
    assert.ok(nestedBtn, JSON.stringify(nestedSnapshot.interactiveElements));
    assert.equal(nestedBtn.inViewport, true, JSON.stringify(nestedBtn));
    assert.equal(nestedBtn.direction, '', JSON.stringify(nestedBtn));
  }),
);

run('scroll { ref }가 바닥에 닿은 안쪽 스크롤러를 건너뛰고 바깥 스크롤러를 움직인다 (#1073)', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
      <body style="margin:0;height:4000px">
        <div style="height:500px">상단 여백</div>
        <div id="outer-scroller" style="height:220px;overflow:auto">
          <div id="inner-scroller" style="height:120px;overflow:auto">
            <div style="height:500px">위쪽 채움</div>
            <button id="inner-btn" type="button">안쪽 버튼</button>
          </div>
          <div style="height:1200px">바깥 채움</div>
        </div>
        <script>
          document.getElementById('inner-scroller').scrollTop = 10000;
        </script>
      </body>
    `);
    await page.evaluate(() => window.scrollTo(0, 500));

    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const btn = snapshot.interactiveElements.find((el) => el.id === 'inner-btn');
    assert.ok(btn, JSON.stringify(snapshot.interactiveElements));

    const scrolled = await ctl.scroll(TAB_ID, { ref: btn.ref, direction: 'down', amount: 300 });
    assert.deepEqual(scrolled, { ok: true, target: 'ref', moved: true });

    const outerScrollTop = await page.evaluate(() => document.getElementById('outer-scroller').scrollTop);
    assert.ok(outerScrollTop > 0, `expected outer scroller to move, got ${outerScrollTop}`);
    assert.equal(await page.evaluate(() => window.scrollY), 500);
  }),
);

run('scroll { ref }가 열린 aria-modal 대화상자 안에서 끝에 닿은 스크롤러를 넘겨 뒤쪽 페이지를 스크롤하지 않는다 (#1073)', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
      <body style="margin:0;height:4000px">
        <div style="height:2500px">뒤쪽 페이지</div>
        <div role="dialog" aria-modal="true" style="position:absolute;top:520px;left:40px;width:300px;background:#fff;padding:16px;z-index:10">
          <div id="modal-scroller" style="height:120px;overflow:auto">
            <div style="height:500px">대화상자 위쪽</div>
            <button id="modal-btn" type="button">대화상자 버튼</button>
          </div>
        </div>
        <script>
          document.getElementById('modal-scroller').scrollTop = 10000;
        </script>
      </body>
    `);
    await page.evaluate(() => window.scrollTo(0, 500));

    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const btn = snapshot.interactiveElements.find((el) => el.id === 'modal-btn');
    assert.ok(btn, JSON.stringify(snapshot.interactiveElements));

    const scrolled = await ctl.scroll(TAB_ID, { ref: btn.ref, direction: 'down', amount: 300 });
    assert.deepEqual(scrolled, { ok: true, target: 'ref', moved: false });
    assert.equal(await page.evaluate(() => window.scrollY), 500);
  }),
);

run('scroll { ref }가 끝에 닿지 않은 안쪽 스크롤러는 그대로 안쪽을 움직인다 (#1073)', () =>
  withController('/quiet', async ({ page, ctl }) => {
    await page.setContent(`
      <body style="margin:0;height:4000px">
        <div style="height:500px">상단 여백</div>
        <div id="outer-scroller" style="height:220px;overflow:auto">
          <div id="inner-scroller" style="height:120px;overflow:auto">
            <button id="inner-btn" type="button">안쪽 버튼</button>
            <div style="height:600px">아래쪽 채움</div>
          </div>
          <div style="height:1200px">바깥 채움</div>
        </div>
      </body>
    `);
    await page.evaluate(() => window.scrollTo(0, 500));

    const snapshot = await ctl.takeSnapshot(TAB_ID, { vision: false });
    const btn = snapshot.interactiveElements.find((el) => el.id === 'inner-btn');
    assert.ok(btn, JSON.stringify(snapshot.interactiveElements));

    const scrolled = await ctl.scroll(TAB_ID, { ref: btn.ref, direction: 'down', amount: 200 });
    assert.deepEqual(scrolled, { ok: true, target: 'ref', moved: true });

    const innerScrollTop = await page.evaluate(() => document.getElementById('inner-scroller').scrollTop);
    const outerScrollTop = await page.evaluate(() => document.getElementById('outer-scroller').scrollTop);
    assert.ok(innerScrollTop > 0, `expected inner scroller to move, got ${innerScrollTop}`);
    assert.equal(outerScrollTop, 0);
    assert.equal(await page.evaluate(() => window.scrollY), 500);
  }),
);

if (parallelTests.length) {
  describe('chromium integration', { concurrency: INTEGRATION_CONCURRENCY }, () => {
    for (const { name, scenario } of parallelTests) test(name, scenario);
  });
}

if (serialTests.length) {
  describe('chromium integration (serial)', { concurrency: 1 }, () => {
    for (const { name, scenario } of serialTests) test(name, scenario);
  });
}
