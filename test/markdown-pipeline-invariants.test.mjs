import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { FEISHU_CARD_V2_PROFILE } from '../src/im-capability.mjs';
import { MALFORMED_TABLE_REASONS as ROOT_MALFORMED_TABLE_REASONS } from '../src/index.mjs';
import { MALFORMED_TABLE_REASONS, normalizeMarkdownForCard, splitTableRow } from '../src/markdown-normalize.mjs';
import { buildPureReplyPayloads } from '../src/reply/card-builder.mjs';
import { parseMarkdownSegments } from '../src/reply/markdown.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

test('MALFORMED_TABLE reason registry matches the documented protocol contract', () => {
  const docs = fs.readFileSync(path.join(REPO_ROOT, 'docs/protocol.md'), 'utf8');
  for (const reason of Object.values(MALFORMED_TABLE_REASONS)) {
    assert.equal(docs.includes(`\`${reason}\``), true, `docs/protocol.md must document ${reason}`);
  }
  assert.equal(docs.includes('`missing_delimiter`'), false);

  const missingDelimiter = normalizeMarkdownForCard('| A | B |\n| 1 | 2 |', {
    profile: FEISHU_CARD_V2_PROFILE,
  });
  assert.equal(missingDelimiter.warnings[0].reason, MALFORMED_TABLE_REASONS.missingDelimiterRow);
});

test('card reply pipeline keeps escaped pipes and <br> table cells inside one native table', () => {
  const text = [
    '# Deploy summary',
    '',
    '| Item | Notes |',
    '| --- | --- |',
    '| a \\| b | line1<br>line2 |',
    '| c | plain |',
  ].join('\n');
  const payloads = buildPureReplyPayloads({ text, format: 'card' });
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].msg_type, 'interactive');

  const card = JSON.parse(payloads[0].content);
  assert.equal(card.header.title.content, 'Deploy summary');
  const table = card.body.elements.find((element) => element.tag === 'table');
  assert.ok(table, `expected a native table element, got ${JSON.stringify(card.body.elements)}`);
  assert.deepEqual(table.rows, [
    { col_0: 'a | b', col_1: 'line1 line2' },
    { col_0: 'c', col_1: 'plain' },
  ]);

  const gfm = payloads.warnings.find((warning) => warning.code === 'GFM_NORMALIZED');
  assert.ok(gfm, `expected GFM_NORMALIZED warning, got ${JSON.stringify(payloads.warnings)}`);
  assert.equal(gfm.count, 1);
  assert.equal(
    payloads.warnings.some((warning) => warning.code === 'MALFORMED_TABLE'),
    false,
  );
  assert.equal(JSON.stringify(card).includes('<br'), false);
});

test('card reply pipeline reports malformed table shapes without mutating raw markdown', () => {
  const missingDelimiterText = ['# Report', '', '| A | B |', '| x \\| y | 2 | 3 |'].join('\n');
  const missingPayloads = buildPureReplyPayloads({ text: missingDelimiterText, format: 'card' });
  const missingWarning = missingPayloads.warnings.find(
    (warning) => warning.code === 'MALFORMED_TABLE' && warning.reason === 'missing_delimiter_row',
  );
  assert.ok(missingWarning, JSON.stringify(missingPayloads.warnings));
  const missingCard = JSON.parse(missingPayloads[0].content);
  const missingMarkdown = missingCard.body.elements
    .filter((element) => element.tag === 'markdown')
    .map((element) => element.content)
    .join('\n');
  assert.equal(missingMarkdown.includes('| x \\| y | 2 | 3 |'), true);

  const mismatchedRowText = ['| A | B |', '| --- | --- |', '| x \\| y | 2 | 3 |'].join('\n');
  const rowPayloads = buildPureReplyPayloads({ text: mismatchedRowText, format: 'card', title: 'Row count' });
  const rowWarning = rowPayloads.warnings.find(
    (warning) => warning.code === 'MALFORMED_TABLE' && warning.reason === undefined,
  );
  assert.ok(rowWarning, JSON.stringify(rowPayloads.warnings));
  const rowCard = JSON.parse(rowPayloads[0].content);
  const table = rowCard.body.elements.find((element) => element.tag === 'table');
  assert.ok(table);
  assert.equal(table.rows[0].col_0, 'x | y');
  assert.equal(table.rows[0].col_1, '2 | 3');
});

test('normalizeMarkdownForCard is idempotent across tables, fences, GFM, folding and warnings', () => {
  const longFence = ['```js', 'const x = 1;', 'x'.repeat(2100), '```'].join('\n');
  const corpus = [
    '| A | B |\n| --- | --- |\n| a \\| b | line1<br>line2 |',
    '| A | B |\n| x \\| y | 2 | 3 |',
    '| A | B |\n| 1 | 2 |',
    '| A | B |\n| --- |\n| 1 | 2 |',
    '| A | B |\n| --- | --- |',
    'See `https://example.com/a` and <img src="https://example.com/x.png">\n\n- [x] done\n- [ ] todo\n\na<br>b',
    `intro\n\n${longFence}\n\noutro`,
    'w'.repeat(2200),
    '<!-- folded: 77 chars -->\n| A | B |\n| --- | --- |\n| 1 | 2 |',
  ];
  const mutationCodes = new Set([
    'BACKTICKED_URL',
    'EXTERNAL_IMAGE_UNSUPPORTED',
    'GFM_NORMALIZED',
    'LONG_REPLY_BLOCK_FOLDED',
    'OVERSIZED_BLOCK_FOLDED',
  ]);
  for (const input of corpus) {
    const first = normalizeMarkdownForCard(input, { profile: FEISHU_CARD_V2_PROFILE });
    const second = normalizeMarkdownForCard(first.text, { profile: FEISHU_CARD_V2_PROFILE });
    const third = normalizeMarkdownForCard(second.text, { profile: FEISHU_CARD_V2_PROFILE });
    assert.equal(second.text, first.text, `not idempotent for:\n${input}`);
    assert.equal(third.text, second.text, `not stable after second pass for:\n${input}`);
    assert.equal(second.folded.length, 0, `second pass must not re-fold:\n${first.text}`);
    assert.deepEqual(
      second.warnings.filter((warning) => mutationCodes.has(warning.code)),
      [],
      `second pass must not re-emit mutation warnings for:\n${input}`,
    );
    assert.deepEqual(
      second.warnings,
      third.warnings,
      `warning stream must stabilize after the first pass for:\n${input}`,
    );
  }
});

test('MALFORMED_TABLE_REASONS is re-exported from the package root', () => {
  assert.equal(ROOT_MALFORMED_TABLE_REASONS, MALFORMED_TABLE_REASONS);
  assert.equal(Object.isFrozen(ROOT_MALFORMED_TABLE_REASONS), true);
  assert.deepEqual(Object.values(ROOT_MALFORMED_TABLE_REASONS), [
    'missing_delimiter_row',
    'delimiter_column_mismatch',
    'missing_data_rows',
  ]);
});

test('zero-data pipe-table candidates do not receive table-cell <br> treatment', () => {
  const input = ['| A<br>B | C |', '| --- | --- |'].join('\n');
  const result = normalizeMarkdownForCard(input, { profile: FEISHU_CARD_V2_PROFILE });
  assert.equal(result.text, ['| A', 'B | C |', '| --- | --- |'].join('\n'));
  const gfm = result.warnings.find((warning) => warning.code === 'GFM_NORMALIZED');
  assert.ok(gfm, JSON.stringify(result.warnings));
  assert.match(gfm.message, /newline/);
  assert.equal(gfm.message.includes('table cell'), false);
  assert.equal(
    parseMarkdownSegments(result.text).some((segment) => segment.type === 'table'),
    false,
  );
});

test('fixed-seed property test: table cells with escaped pipes and <br> stay aligned across normalize → parse → card', () => {
  let state = 0x1a2b3c4d;
  const nextRand = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (items) => items[Math.floor(nextRand() * items.length)];
  const randInt = (min, max) => min + Math.floor(nextRand() * (max - min + 1));
  const displayCell = (cell) => cell.replace(/<br\s*\/?>/gi, ' ').replace(/\\\|/g, '|');
  const countBr = (text) => (text.match(/<br\s*\/?>/gi) ?? []).length;

  for (let trial = 0; trial < 80; trial += 1) {
    const cols = randInt(1, 4);
    const rowCount = randInt(1, 3);
    const headerCells = Array.from({ length: cols }, (_, i) => `H${i + 1}`);
    const makeCell = (row, col) =>
      pick([`plain-${row}-${col}`, `a \\| b ${row}-${col}`, `l1<br>l2 ${row}-${col}`, `x<br/>y ${row}-${col}`]);
    const bodyCells = Array.from({ length: rowCount }, (_, row) =>
      Array.from({ length: cols }, (_, col) => makeCell(row, col)),
    );
    const delimiter = Array.from({ length: cols }, () => pick(['---', ':---', ':---:', '---:']));
    const tableLines = [
      `| ${headerCells.join(' | ')} |`,
      `| ${delimiter.join(' | ')} |`,
      ...bodyCells.map((cells) => `| ${cells.join(' | ')} |`),
    ];
    const source = tableLines.join('\n');
    const totalBr = countBr(source);

    const normalized = normalizeMarkdownForCard(source, { profile: FEISHU_CARD_V2_PROFILE });
    assert.equal(normalized.text.toLowerCase().includes('<br'), false, `trial ${trial}: <br survived`);
    assert.equal(normalized.text.split('\n').length, tableLines.length, `trial ${trial}: table rows split`);
    assert.deepEqual(
      normalized.warnings.map((warning) => warning.code),
      totalBr > 0 ? ['GFM_NORMALIZED'] : [],
      `trial ${trial}: ${JSON.stringify(normalized.warnings)}`,
    );
    if (totalBr > 0) assert.equal(normalized.warnings[0].count, totalBr);
    assert.equal(
      normalizeMarkdownForCard(normalized.text, { profile: FEISHU_CARD_V2_PROFILE }).text,
      normalized.text,
      `trial ${trial}: normalization not idempotent`,
    );

    const segments = parseMarkdownSegments(normalized.text);
    assert.equal(segments.length, 1, `trial ${trial}: expected one segment`);
    assert.equal(segments[0].type, 'table', `trial ${trial}: expected table segment`);
    assert.equal(segments[0].spec.columns.length, cols);
    assert.equal(segments[0].spec.rows.length, rowCount);
    const expectedRows = bodyCells.map((cells) => {
      const row = {};
      cells.forEach((cell, index) => {
        row[`col_${index}`] = displayCell(cell);
      });
      return row;
    });
    assert.deepEqual(segments[0].spec.rows, expectedRows, `trial ${trial}: parsed rows mismatch`);
    for (const rawRow of tableLines.slice(2)) {
      assert.deepEqual(
        splitTableRow(normalized.text.split('\n')[tableLines.indexOf(rawRow)]).map(displayCell),
        splitTableRow(rawRow).map(displayCell),
        `trial ${trial}: splitTableRow drift`,
      );
    }

    const payloads = buildPureReplyPayloads({
      text: normalized.text,
      format: 'card',
      title: 'Invariant table',
    });
    assert.equal(payloads.length, 1, `trial ${trial}: expected single payload`);
    assert.equal(
      payloads.warnings.some((warning) => warning.code === 'MALFORMED_TABLE'),
      false,
      `trial ${trial}: unexpected MALFORMED_TABLE ${JSON.stringify(payloads.warnings)}`,
    );
    const card = JSON.parse(payloads[0].content);
    const table = card.body.elements.find((element) => element.tag === 'table');
    assert.ok(table, `trial ${trial}: expected native table`);
    assert.deepEqual(table.rows, expectedRows, `trial ${trial}: card table rows mismatch`);
  }
});
