import assert from 'node:assert/strict';
import { test } from 'node:test';
import { serializeAnswerTables } from '../extension/shared/answer-tables.js';
import { renderMarkdown } from '../extension/ui/markdown.js';

const cell = (innerText) => ({ innerText });
const serialize = (rows, delimiter) => serializeAnswerTables({
  querySelectorAll: (selector) => selector === 'table'
    ? [{ parentElement: { closest: () => null }, rows: rows.map((row) => ({ cells: row.map(cell) })) }]
    : [],
}, delimiter);

function createMiniDocument() {
  class El {
    constructor(tag) {
      this.tag = tag;
      this.children = [];
      this.parentElement = null;
    }
    setAttribute() {}
    appendChild(child) {
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    closest(tag) {
      let cur = this;
      while (cur) {
        if (cur.tag === tag) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(tag) {
      const out = [];
      for (const child of this.children) {
        if (child.tag === tag) out.push(child);
        if (child.querySelectorAll) out.push(...child.querySelectorAll(tag));
      }
      return out;
    }
    get rows() {
      return this.querySelectorAll('tr');
    }
    get cells() {
      return this.children.filter((c) => c.tag === 'th' || c.tag === 'td');
    }
    get innerText() {
      return this.children.map((c) => (c.text !== undefined ? c.text : c.innerText)).join('');
    }
  }
  return {
    createElement: (tag) => new El(tag),
    createDocumentFragment: () => new El(null),
    createTextNode: (value) => ({ text: value }),
  };
}

test('답변 표 CSV는 숫자 셀에 접두사를 붙이지 않고 수식 셀만 작은따옴표로 막는다', () => {
  assert.equal(
    serialize([
      ['항목', '값'],
      ['-1', '-1'],
      ['+1', '+1'],
      ['-0.5', '-0.5'],
      ['1-2', '1-2'],
      ['=1+1', '=1+1'],
      ['-3%', '-3%'],
      ['사과', '사과'],
    ], ','),
    '항목,값\r\n-1,-1\r\n+1,+1\r\n-0.5,-0.5\r\n1-2,1-2\r\n\'=1+1,\'=1+1\r\n-3%,-3%\r\n사과,사과',
  );
});

test('답변 표 TSV도 숫자 셀과 수식 셀을 같은 규칙으로 처리한다', () => {
  assert.equal(
    serialize([['-1', '+1', '-0.5', '-3%', '1-2']], '\t'),
    '-1\t+1\t-0.5\t-3%\t1-2',
  );
  assert.equal(
    serialize([['=1+1', '@SUM(A1)', '+SUM(A1)', '-SUM(A1)', '-']], '\t'),
    '\'=1+1\t\'@SUM(A1)\t\'+SUM(A1)\t\'-SUM(A1)\t\'-',
  );
});

test('답변 표 CSV는 구분자와 따옴표가 있는 셀을 CSV 규칙대로 감싸고 접두사를 유지한다', () => {
  assert.equal(
    serialize([['-1,000', '+SUM(1,2)', 'say "hi"']], ','),
    '"-1,000","\'+SUM(1,2)","say ""hi"""',
  );
});

test('앞 열에 짝 없는 백틱이 있어도 렌더링된 표의 TSV와 CSV에서 뒤 열이 제자리에 나온다', () => {
  const md = [
    '| `항목 | 설명 |',
    '| --- | --- |',
    '| `미완성 | 다음 값 |',
    '| `a | b` | 정상 |',
  ].join('\n');
  const root = renderMarkdown(md, createMiniDocument());
  assert.equal(
    serializeAnswerTables(root, '\t'),
    '`항목\t설명\r\n`미완성\t다음 값\r\na | b\t정상',
  );
  assert.equal(
    serializeAnswerTables(root, ','),
    '`항목,설명\r\n`미완성,다음 값\r\na | b,정상',
  );
});
