// The markdown an Ask FinStore answer is drawn from (web/src/aimarkdown.js):
// tables become charts and CSV, block quotes become drafts, and nothing a
// model writes turns into a number it didn't write.

import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAnswer, cellNumber, chartOf, tableCsv, answerText, draftText, inlineRuns } from '../web/src/aimarkdown.js';

const GROCERIES = `I counted grocery stores, Jan 1 to Nov 16.

| Month | USD | CAD |
|---|---|---|
| Jan | $314.27 | $220.79 |
| Feb | $353.36 | $188.80 |
| Mar | $301.94 | $213.87 |
| Nov (to the 16th) | $240.42 | $128.58 |
| **Total** | **$1,209.99** | **$752.04** |

Year to date that comes to **$1,209.99 USD**.`;

test('blocks: prose, a table, lists two deep, and a draft', () => {
  const b = parseAnswer(`${GROCERIES}\n\n- Food\n  - Starbucks\n1. Rent\n\n> Hello,\n>\n> I dispute **$5**.\n\nAfter.`);
  assert.deepEqual(b.map((x) => x.type), ['p', 'table', 'p', 'list', 'draft', 'p']);
  const table = b[1];
  assert.deepEqual(table.header, ['Month', 'USD', 'CAD']);
  assert.equal(table.rows.length, 5);
  assert.deepEqual(b[3].items, [{ text: 'Food', depth: 0 }, { text: 'Starbucks', depth: 1 }, { text: 'Rent', depth: 0 }]);
  assert.equal(draftText(b[4].lines), 'Hello,\n\nI dispute $5.');
});

test('a table needs its rule line; without it the pipes are prose', () => {
  assert.deepEqual(parseAnswer('| a | b |\n| 1 | 2 |').map((x) => x.type), ['p']);
  // Ragged rows are padded or cut to the header.
  const t = parseAnswer('| a | b |\n|--|--|\n| 1 |\n| 1 | 2 | 3 |')[0];
  assert.deepEqual(t.rows, [['1', ''], ['1', '2']]);
});

test('cell numbers: money in any spelling, percentages, negatives; words and dates are not numbers', () => {
  const v = (s) => cellNumber(s)?.v ?? null;
  assert.equal(v('$1,234.56'), 1234.56);
  assert.equal(v('**C$12**'), 12);
  assert.equal(v('CAD 40'), 40);
  assert.equal(v('CA$344.90'), 344.9);
  assert.equal(v('−$5.10'), -5.1);
  assert.equal(v('-$5'), -5);
  assert.equal(v('($5.00)'), -5);
  assert.equal(v('$240.42 (to the 16th)'), 240.42);
  assert.equal(cellNumber('41.1%').pct, true);
  for (const s of ['n/a', '12 charges', 'Jan', '2026-10-25', '10/25', '', '—', '$1.2.3']) assert.equal(v(s), null, s);
});

test('chart: months over time, the total row left out, each column in its own currency', () => {
  const c = chartOf(parseAnswer(GROCERIES)[1]);
  assert.equal(c.time, true);
  assert.deepEqual(c.labels, ['Jan', 'Feb', 'Mar', 'Nov (to the 16th)']);
  assert.deepEqual(c.series.map((s) => [s.name, s.prefix]), [['USD', '$'], ['CAD', 'C$']]);
  assert.deepEqual(c.data[0], { label: 'Jan', USD: 314.27, CAD: 220.79 });
});

test('chart: a ranking is not time; too few rows, or no numbers, is no chart', () => {
  const rank = chartOf(parseAnswer('| Merchant | Spent |\n|-|-|\n| Amazon | $500 |\n| Uber | $300 |\n| Netflix | $18 |')[0]);
  assert.equal(rank.time, false);
  assert.equal(chartOf(parseAnswer('| Merchant | Spent |\n|-|-|\n| Amazon | $500 |\n| Uber | $300 |')[0]), null);
  assert.equal(chartOf(parseAnswer('| Bill | Due |\n|-|-|\n| Rent | Dec 1 |\n| Phone | Nov 18 |\n| Gym | Nov 20 |')[0]), null);
  // Money and percentages don't share an axis: the first kind wins.
  const mixed = chartOf(parseAnswer('| Cat | Spent | Share |\n|-|-|-|\n| A | $5 | 50% |\n| B | $3 | 30% |\n| C | $2 | 20% |')[0]);
  assert.deepEqual(mixed.series.map((s) => s.name), ['Spent']);
});

test('CSV: numbers as numbers, markup gone, and text a spreadsheet would run is defused', () => {
  const csv = tableCsv(parseAnswer('| Merchant | Amount |\n|-|-|\n| **=HYPERLINK("x")** | −$5.10 |\n| Tim, Hortons | C$1,234.50 |')[0]);
  assert.equal(csv, 'Merchant,Amount\r\n"\'=HYPERLINK(""x"")",-5.1\r\n"Tim, Hortons",1234.5');
});

test('copy as text: bullets and tabs, no asterisks', () => {
  assert.equal(answerText('You spent **$5**.\n\n- a\n  - b\n\n| x | y |\n|-|-|\n| 1 | **2** |'), 'You spent $5.\n\n• a\n    • b\n\nx\ty\n1\t2');
  assert.deepEqual(inlineRuns('a **b** c'), [{ bold: false, text: 'a ' }, { bold: true, text: 'b' }, { bold: false, text: ' c' }]);
});

test('chart: a count column is not drawn on the money axis; a dated list opens as a table; a level is a line', () => {
  const top = chartOf(parseAnswer('| Merchant | USD | Charges |\n|-|-|-|\n| Rent | 8,700.00 | 6 |\n| Amazon | 1,496.73 | 17 |\n| Starbucks | 281.12 | 40 |')[0]);
  assert.deepEqual(top.series.map((s) => [s.name, s.kind]), [['USD', 'money']]);
  const list = chartOf(parseAnswer('| Date | C$ |\n|-|-|\n| 2026-10-20 | 21.37 |\n| 2026-10-16 | 28.10 |\n| 2026-09-19 | 46.21 |')[0]);
  assert.equal(list.list, true);
  const nw = chartOf(parseAnswer('| Month end | Net worth (USD) |\n|-|-|\n| Jan 31 | 54,423.92 |\n| Feb 28 | 57,132.88 |\n| Mar 31 | 50,776.41 |')[0]);
  assert.equal(nw.line, true);
  assert.equal(chartOf(parseAnswer(GROCERIES)[1]).line, false);
});
