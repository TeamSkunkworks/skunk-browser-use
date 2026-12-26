import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown, parseMarkdown, safeHref } from '../extension/ui/markdown.js';
import { setLocale } from '../extension/shared/i18n.js';

const VOID_TAGS = new Set(['br', 'hr']);

function escapeText(value) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

class FakeNode {
  constructor(tag) {
    this.tag = tag;
    this.attrs = [];
    this.children = [];
  }
  setAttribute(name, value) {
    this.attrs.push([name, String(value)]);
  }
  appendChild(child) {
    this.children.push(child);
    return child;
  }
  get outerHTML() {
    const inner = this.children.map((c) => c.outerHTML).join('');
    if (!this.tag) return inner;
    const attrs = this.attrs.map(([n, v]) => ` ${n}="${escapeText(v).replace(/"/g, '&quot;')}"`).join('');
    return VOID_TAGS.has(this.tag) ? `<${this.tag}${attrs}>` : `<${this.tag}${attrs}>${inner}</${this.tag}>`;
  }
}

const fakeDocument = {
  createElement: (tag) => new FakeNode(tag),
  createDocumentFragment: () => new FakeNode(null),
  createTextNode: (value) => ({ outerHTML: escapeText(value), text: value }),
};

function html(src) {
  return renderMarkdown(src, fakeDocument).outerHTML;
}

function collectTags(node, out = []) {
  if (node.tag) out.push(node.tag);
  for (const child of node.children || []) collectTags(child, out);
  return out;
}

function testInlineFormatting() {
  console.log('\n[TEST] markdown inline formatting...');
  assert.strictEqual(html('**굵게** 그리고 *기울임*'), '<p><strong>굵게</strong> 그리고 <em>기울임</em></p>');
  assert.strictEqual(html('`npm test` 실행'), '<p><code>npm test</code> 실행</p>');
  assert.strictEqual(html('```code```'), '<p><code>code</code></p>');
  assert.strictEqual(html('~~취소~~'), '<p><del>취소</del></p>');
  assert.strictEqual(html('***둘 다***'), '<p><strong><em>둘 다</em></strong></p>');
  assert.strictEqual(html('snake_case_name 과 2 * 3 * 4'), '<p>snake_case_name 과 2 * 3 * 4</p>');
  assert.strictEqual(html('\\*리터럴\\*'), '<p>*리터럴*</p>');
  assert.strictEqual(html('`**코드 안**`'), '<p><code>**코드 안**</code></p>');
  assert.strictEqual(html('첫 줄\n둘째 줄'), '<p>첫 줄<br>둘째 줄</p>');
  console.log('  OK bold/italic/code/del/escapes/line breaks render correctly');
}

function testEntities() {
  const text = (src) => {
    const collect = (node) => node.text ?? node.children.map(collect).join('');
    return collect(renderMarkdown(src, fakeDocument));
  };
  assert.strictEqual(text('A &amp; B'), 'A & B');
  assert.strictEqual(text('R&amp;D'), 'R&D');
  assert.strictEqual(text('&lt;b&gt;x&lt;/b&gt;'), '<b>x</b>');
  assert.deepStrictEqual(collectTags(renderMarkdown('&lt;b&gt;', fakeDocument)), ['p']);
  assert.strictEqual(text('&quot;&apos;&#39;&nbsp;&#x1F600;&#128512;'), '"\'\'\u00a0😀😀');
  assert.strictEqual(text('&NotEqualTilde;&CounterClockwiseContourIntegral;'), '\u2242\u0338∳');
  assert.strictEqual(text('&#0; &#xD800; &#1114112;'), '� � �');
  assert.strictEqual(text('&bogus; &amp &#12345678; &#x1234567;'), '&bogus; &amp &#12345678; &#x1234567;');
  assert.strictEqual(text('\\&amp; &amp;lt; &#42;not emphasis&#42;'), '&amp; &lt; *not emphasis*');
  assert.strictEqual(text('**A &amp; B** [R&amp;D](https://example.com)'), 'A & B R&D');
  assert.strictEqual(text('`&amp;`'), '&amp;');
  assert.ok(html('```\n&amp;\n```').includes('<pre><code>&amp;amp;</code></pre>'));
  console.log('  OK named and numeric entities decode without reparsing markup');
}

function testLinks() {
  console.log('\n[TEST] markdown links open safely in new tab...');
  const attrs = 'target="_blank" rel="noopener noreferrer"';
  assert.strictEqual(html('[문서](https://example.com/a?b=1)'), `<p><a href="https://example.com/a?b=1" ${attrs}>문서</a></p>`);
  assert.strictEqual(html('참고: https://example.com/x.'), `<p>참고: <a href="https://example.com/x" ${attrs}>https://example.com/x</a>.</p>`);
  assert.strictEqual(html('(https://example.com/a)'), `<p>(<a href="https://example.com/a" ${attrs}>https://example.com/a</a>)</p>`);
  assert.strictEqual(html('<https://example.com>'), `<p><a href="https://example.com/" ${attrs}>https://example.com</a></p>`);
  assert.strictEqual(html('[**굵은 링크**](https://a.com)'), `<p><a href="https://a.com/" ${attrs}><strong>굵은 링크</strong></a></p>`);
  assert.strictEqual(html('![이미지](https://a.com/x.png)'), `<p><a href="https://a.com/x.png" ${attrs}>이미지</a></p>`);
  assert.strictEqual(html('&lt;https://example.com&gt;'), `<p>&lt;<a href="https://example.com/" ${attrs}>https://example.com</a>&gt;</p>`);
  assert.strictEqual(html('https://example.com&#62;.'), `<p><a href="https://example.com/" ${attrs}>https://example.com</a>&gt;.</p>`);
  assert.strictEqual(html('[x](https://a.com/?a=1&amp;b=2)'), `<p><a href="https://a.com/?a=1&amp;b=2" ${attrs}>x</a></p>`);
  assert.strictEqual(html('www.example.com/?a=1&amp;b=2'), `<p><a href="https://www.example.com/?a=1&amp;b=2" ${attrs}>www.example.com/?a=1&amp;b=2</a></p>`);
  assert.strictEqual(html('![A &amp; B](https://a.com/x.png)'), `<p><a href="https://a.com/x.png" ${attrs}>A &amp; B</a></p>`);
  assert.strictEqual(html('![\\&amp; &amp;lt;](https://a.com/x.png)'), `<p><a href="https://a.com/x.png" ${attrs}>&amp;amp; &amp;lt;</a></p>`);
  assert.strictEqual(html('<https://a.com/?a=1&amp;b=2>'), `<p><a href="https://a.com/?a=1&amp;amp;b=2" ${attrs}>https://a.com/?a=1&amp;amp;b=2</a></p>`);
  assert.strictEqual(html('[label](<https://example.com/path> "title")'), `<p><a href="https://example.com/path" ${attrs}>label</a></p>`);
  assert.strictEqual(html('[각주] 없음'), '<p>[각주] 없음</p>');
  console.log('  OK links, bare URLs, autolinks and images render as safe anchors');
}

function testSanitization() {
  console.log('\n[TEST] markdown rendering blocks script injection...');
  assert.strictEqual(safeHref('javascript:alert(1)'), null);
  assert.strictEqual(safeHref(' JaVaScRiPt:alert(1)'), null);
  assert.strictEqual(safeHref('java\tscript:alert(1)'), null);
  assert.strictEqual(safeHref('data:text/html,<script>alert(1)</script>'), null);
  assert.strictEqual(safeHref('vbscript:msgbox'), null);
  assert.strictEqual(safeHref('/relative/path'), null);
  assert.strictEqual(safeHref('chrome-extension://abc/page.html'), null);
  assert.strictEqual(safeHref('mailto:a@b.com'), 'mailto:a@b.com');

  assert.strictEqual(html('[클릭](javascript:alert(1))'), '<p>[클릭](javascript:alert(1))</p>');
  assert.strictEqual(html('[클릭](javascript&#58;alert(1))'), '<p>[클릭](javascript&amp;#58;alert(1))</p>');
  assert.strictEqual(html('[클릭](java&#x09;script&#58;alert(1))'), '<p>[클릭](java&amp;#x09;script&amp;#58;alert(1))</p>');
  assert.strictEqual(html('![x](data:image/svg+xml,<svg onload=alert(1)>)'), '<p>![x](data:image/svg+xml,&lt;svg onload=alert(1)&gt;)</p>');
  assert.strictEqual(html('<script>alert(1)</script>'), '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>');
  assert.strictEqual(html('<img src=x onerror=alert(1)>'), '<p>&lt;img src=x onerror=alert(1)&gt;</p>');
  assert.strictEqual(
    html('[x](https://a.com/"onmouseover="alert(1))'),
    '<p><a href="https://a.com/%22onmouseover=%22alert(1)" target="_blank" rel="noopener noreferrer">x</a></p>'
  );

  const hostile = [
    '<iframe src="javascript:alert(1)"></iframe>',
    '```html\n<script>alert(1)</script>\n```',
    '> <svg/onload=alert(1)>',
    '| a | <b onclick=x> |\n|---|---|\n| <style>*{}</style> | 1 |',
    '- [x](javascript:void(0))\n- <a href="javascript:1">y</a>',
  ].join('\n\n');
  const fragment = renderMarkdown(hostile, fakeDocument);
  const allowed = new Set(['p', 'br', 'blockquote', 'div', 'span', 'button', 'pre', 'code', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'ul', 'li']);
  for (const tag of collectTags(fragment)) assert.ok(allowed.has(tag), `unexpected element <${tag}>`);
  assert.ok(!/<(script|iframe|svg|img|style)\b/i.test(fragment.outerHTML));
  console.log('  OK raw HTML stays text, unsafe URLs never become anchors');
}

function testBlocks() {
  console.log('\n[TEST] markdown block structures...');
  assert.strictEqual(html('# 제목\n## 부제목'), '<h1>제목</h1><h2>부제목</h2>');
  assert.strictEqual(html('#해시태그'), '<p>#해시태그</p>');
  assert.strictEqual(html('- 하나\n- **둘**'), '<ul><li>하나</li><li><strong>둘</strong></li></ul>');
  assert.strictEqual(html('1. 첫째\n2. 둘째'), '<ol><li>첫째</li><li>둘째</li></ol>');
  assert.strictEqual(html('3. 셋째\n4. 넷째'), '<ol start="3"><li>셋째</li><li>넷째</li></ol>');
  assert.strictEqual(html('- 부모\n  - 자식\n- 형제'), '<ul><li>부모<ul><li>자식</li></ul></li><li>형제</li></ul>');
  assert.strictEqual(html('1. 단계\n  - 세부'), '<ol><li>단계<ul><li>세부</li></ul></li></ol>');
  assert.strictEqual(html('- 하나\n\n- 둘'), '<ul><li><p>하나</p></li><li><p>둘</p></li></ul>');
  assert.strictEqual(html('요약:\n- 항목'), '<p>요약:</p><ul><li>항목</li></ul>');
  assert.strictEqual(html('> 인용\n> 계속'), '<blockquote><p>인용<br>계속</p></blockquote>');
  assert.strictEqual(html('위\n\n---\n\n아래'), '<p>위</p><hr><p>아래</p>');
  assert.strictEqual(html('문단 하나\n\n문단 둘'), '<p>문단 하나</p><p>문단 둘</p>');

  assert.strictEqual(
    html('```js\nconst a = 1 < 2;\n\n**not bold**\n```'),
    '<div class="md-codeblock"><div class="md-codeblock-head"><span class="md-codeblock-lang">js</span>' +
      '<button type="button" class="md-copy" aria-label="코드 복사" title="코드 복사" data-i18n-aria-label="markdown.copyCode" data-i18n-title="markdown.copyCode"></button></div>' +
      '<pre><code class="language-js">const a = 1 &lt; 2;\n\n**not bold**</code></pre></div>'
  );
  setLocale('en');
  try {
    assert.match(html('```\ncode\n```'), /class="md-copy" aria-label="Copy code" title="Copy code"/);
  } finally {
    setLocale('ko');
  }
  assert.ok(html('```"><x\ncode\n```').includes('<span class="md-codeblock-lang">code</span><button'));
  assert.ok(html('```\n미종료 코드').includes('<pre><code>미종료 코드</code></pre>'));
  assert.ok(html('- 설치\n  ```bash\n  npm i\n  ```').startsWith('<ul><li>설치<div class="md-codeblock">'));

  assert.strictEqual(
    html('| 이름 | 값 |\n|:---|---:|\n| `a` | 1 |\n| b \\| c |'),
    '<div class="md-table-wrap"><table><thead><tr><th scope="col" style="text-align: left">이름</th><th scope="col" style="text-align: right">값</th></tr></thead>' +
      '<tbody><tr><td style="text-align: left"><code>a</code></td><td style="text-align: right">1</td></tr>' +
      '<tr><td style="text-align: left">b | c</td><td style="text-align: right"></td></tr></tbody></table></div>'
  );
  console.log('  OK headings, lists, quotes, rules, code blocks and tables render correctly');
}

function testTableCellBackticks() {
  console.log('\n[TEST] Table cells keep escaped backticks and multi-backtick code spans intact...');
  const BT = '`';
  const BS = '\\';
  const escapedHeader = `| Code (${BS}${BT}) | Meaning |\n| --- | --- |\n| x | y |`;
  const headerBlocks = parseMarkdown(escapedHeader);
  assert.deepStrictEqual(headerBlocks.map((block) => block.type), ['table']);
  assert.deepStrictEqual(headerBlocks[0].header, [`Code (${BS}${BT})`, 'Meaning']);
  assert.deepStrictEqual(headerBlocks[0].rows, [['x', 'y']]);
  assert.ok(html(escapedHeader).includes('Code (`)'), 'An escaped backtick in a header cell renders as a literal backtick');

  const escapedCell = parseMarkdown(`| A | B | C |\n| --- | --- | --- |\n| ${BS}${BT} | 2 | 3 |`);
  assert.deepStrictEqual(escapedCell[0].rows, [[`${BS}${BT}`, '2', '3']]);

  const multiTick = `| Command | Description |\n| --- | --- |\n| ${BT}${BT}foo | bar${BT}${BT} | Test |`;
  assert.deepStrictEqual(parseMarkdown(multiTick)[0].rows, [[`${BT}${BT}foo | bar${BT}${BT}`, 'Test']]);
  assert.ok(html(multiTick).includes('<code>foo | bar</code>'), 'A double-backtick code span keeps its pipe');

  const unmatchedBody = `| A | B | C |\n| --- | --- | --- |\n| ${BT}x | y | z |`;
  assert.deepStrictEqual(parseMarkdown(unmatchedBody)[0].rows, [[`${BT}x`, 'y', 'z']]);
  assert.ok(html(unmatchedBody).includes(`<td>${BT}x</td><td>y</td><td>z</td>`));

  const unmatchedHeader = `| ${BT}A | B |\n| --- | --- |\n| 1 | 2 |`;
  const unmatchedHeaderBlocks = parseMarkdown(unmatchedHeader);
  assert.deepStrictEqual(unmatchedHeaderBlocks.map((block) => block.type), ['table']);
  assert.deepStrictEqual(unmatchedHeaderBlocks[0].header, [`${BT}A`, 'B']);
  assert.deepStrictEqual(unmatchedHeaderBlocks[0].rows, [['1', '2']]);
  assert.ok(html(unmatchedHeader).includes(`<th scope="col">${BT}A</th><th scope="col">B</th>`));

  const unmatchedMultiAndMixed = `| A | B |\n| --- | --- |\n| ${BT}${BT}x | ${BT}y |`;
  assert.deepStrictEqual(parseMarkdown(unmatchedMultiAndMixed)[0].rows, [[`${BT}${BT}x`, `${BT}y`]]);
  assert.ok(html(unmatchedMultiAndMixed).includes(`<td>${BT}${BT}x</td><td>${BT}y</td>`));

  const unmatchedFollowedByEscaped = `| A | B | C |\n| --- | --- | --- |\n| ${BT}x | y ${BS}${BT} | z |`;
  assert.deepStrictEqual(parseMarkdown(unmatchedFollowedByEscaped)[0].rows, [[`${BT}x`, `y ${BS}${BT}`, 'z']]);
  assert.ok(html(unmatchedFollowedByEscaped).includes(`<td>${BT}x</td><td>y ${BT}</td><td>z</td>`));
  console.log('  OK escaped backticks, matched code spans, and unmatched backticks in table cells behave properly');
}

function testUnclosedDelimiters() {
  console.log('\n[TEST] unclosed delimiters do not hide later ones...');
  const attrs = 'target="_blank" rel="noopener noreferrer"';
  assert.strictEqual(html('*a *b* c *d'), '<p><em>a *b</em> c *d</p>');
  assert.strictEqual(html('**굵게 *기울임** 끝*'), '<p><strong>굵게 *기울임</strong> 끝*</p>');
  assert.strictEqual(html('~~a~~b~~ c'), '<p><del>a</del>b~~ c</p>');
  assert.strictEqual(html('[x *y](https://a.com) z*'), `<p><a href="https://a.com/" ${attrs}>x *y</a> z*</p>`);
  assert.strictEqual(html('[ [a](https://b.com)'), `<p>[ <a href="https://b.com/" ${attrs}>a</a></p>`);
  assert.strictEqual(html('[a]( b [c](https://d.com) e'), `<p>[a]( b <a href="https://d.com/" ${attrs}>c</a> e</p>`);
  assert.strictEqual(
    html('[label](<https://example.com/path) [next](https://example.com/next)'),
    `<p>[label](&lt;<a href="https://example.com/path" ${attrs}>https://example.com/path</a>) <a href="https://example.com/next" ${attrs}>next</a></p>`
  );
  assert.strictEqual(
    html('[a](https://b.com/`) [c](https://d.com)'),
    `<p><a href="https://b.com/%60" ${attrs}>a</a> <a href="https://d.com/" ${attrs}>c</a></p>`
  );
  console.log('  OK unmatched openers fall back to text without hiding later delimiters or links');
}

function testRobustness() {
  console.log('\n[TEST] markdown parser stays bounded on hostile input...');
  assert.strictEqual(html(''), '');
  assert.strictEqual(html(null), '');
  assert.strictEqual(html('작업 완료'), '<p>작업 완료</p>');
  assert.strictEqual(html('a\r\nb'), '<p>a<br>b</p>');

  const started = Date.now();
  parseMarkdown('>'.repeat(5000) + ' 깊은 인용');
  parseMarkdown('- '.repeat(3000) + 'x');
  html('['.repeat(3000) + '*'.repeat(3000) + '_'.repeat(3000) + '`'.repeat(3000));
  html('**a '.repeat(2000));
  assert.ok(Date.now() - started < 5000, 'pathological input must render quickly');

  const hostile = [
    '*주석 '.repeat(10000),
    '_주석 '.repeat(10000),
    '~~취소 '.repeat(8000),
    '[링크텍스트 '.repeat(5800),
    '[a]( '.repeat(8000),
    '['.repeat(40000),
    ('*a [b](c` _d ~~e ').repeat(2400),
  ];
  for (const src of hostile) {
    const t0 = Date.now();
    html(src);
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1000, `40KB unclosed-delimiter input must render within 1000ms (took ${elapsed}ms)`);
  }
  console.log('  OK deep nesting and unmatched delimiters do not hang or overflow');
}

function testTableEscapedBackslashes() {
  console.log('\n[TEST] Table cells handle escaped backslashes before pipes...');
  const BS = '\\';
  const twoBs = `| a | b |\n| - | - |\n| 1${BS}${BS}| 2 |`;
  assert.deepStrictEqual(parseMarkdown(twoBs)[0].rows, [[`1${BS}${BS}`, '2']]);
  assert.ok(html(twoBs).includes(`<td>1${BS}</td><td>2</td>`));

  const threeBs = `| a | b |\n| - | - |\n| 1${BS}${BS}${BS}| 2 |`;
  assert.deepStrictEqual(parseMarkdown(threeBs)[0].rows, [[`1${BS}${BS}| 2`, '']]);
  assert.ok(html(threeBs).includes(`<td>1${BS}| 2</td><td></td>`));

  const fourBs = `| a | b |\n| - | - |\n| 1${BS}${BS}${BS}${BS}| 2 |`;
  assert.deepStrictEqual(parseMarkdown(fourBs)[0].rows, [[`1${BS}${BS}${BS}${BS}`, '2']]);
  assert.ok(html(fourBs).includes(`<td>1${BS}${BS}</td><td>2</td>`));

  const trailingEven = `| a | b |\n| - | - |\n| 1${BS}${BS}|`;
  assert.deepStrictEqual(parseMarkdown(trailingEven)[0].rows, [[`1${BS}${BS}`, '']]);
  assert.ok(html(trailingEven).includes(`<td>1${BS}</td><td></td>`));

  const trailingOdd = `| a | b |\n| - | - |\n| 1${BS}|`;
  assert.deepStrictEqual(parseMarkdown(trailingOdd)[0].rows, [['1|', '']]);
  assert.ok(html(trailingOdd).includes('<td>1|</td><td></td>'));

  const bsBeforeCode = `| a | b |\n| - | - |\n| 1${BS}${BS}\`code\` | 2 |`;
  assert.deepStrictEqual(parseMarkdown(bsBeforeCode)[0].rows, [[`1${BS}${BS}\`code\``, '2']]);
  assert.ok(html(bsBeforeCode).includes(`<td>1${BS}<code>code</code></td><td>2</td>`));
  console.log('  OK even and odd backslash runs before pipes split and render properly');
}

function testTableDelimiterWhitespace() {
  console.log('\n[TEST] table delimiter check stays linear on long whitespace runs...');
  const started = Date.now();
  html(`a | b\n-${' '.repeat(40000)}x`);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `40k-space delimiter candidate must render within 1000ms (took ${elapsed}ms)`);
  assert.match(html('a | b\n:--- | ---:'), /<table>/);
  console.log('  OK long whitespace delimiter candidates render quickly and real tables still parse');
}

for (const fn of [
  testInlineFormatting,
  testEntities,
  testLinks,
  testSanitization,
  testBlocks,
  testTableCellBackticks,
  testTableEscapedBackslashes,
  testUnclosedDelimiters,
  testRobustness,
  testTableDelimiterWhitespace,
]) {
  test(fn.name, () => fn());
}
