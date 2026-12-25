import test from 'node:test';
import assert from 'node:assert/strict';

import { MAX_BLOCKS, validateBlocks } from '../src/blocks.mjs';
import { ComposerError, capBlocksAtSchemaLimit } from '../src/ui-composer.mjs';

const ACTIONS = {
  type: 'actions',
  request: {
    request_id: 'req_cap_1',
    source_bot: 'pr-reviewer',
    kind: 'approval',
    title: 'cap test',
    summary: 'cap test summary',
  },
};

function md(i) {
  return { type: 'summary', markdown: `evidence line ${i}` };
}

function image(i) {
  return { type: 'image', img_key: `img_cap_${i}` };
}

test('S1-T8: early non-markdown blocks plus overflow image/table are preserved verbatim', () => {
  const table = {
    type: 'table',
    table: {
      columns: [
        { name: 'check', display_name: 'Check' },
        { name: 'status', display_name: 'Status' },
      ],
      rows: [{ check: 'unit', status: 'pass' }],
    },
  };
  const metric = {
    type: 'metric_row',
    items: [
      { label: 'pass', value: '98%' },
      { label: 'p95', value: '12ms' },
    ],
  };
  const matrix = {
    type: 'review_bug_matrix',
    categories: [{ category: 'logic', p0: 1, p1: 0, p2: 0 }],
  };
  const overflowImage = image(1);
  const overflowTable = {
    type: 'table',
    table: {
      columns: [
        { name: 'file', display_name: 'File' },
        { name: 'delta', display_name: 'Delta' },
      ],
      rows: [{ file: 'a.mjs', delta: '+1' }],
    },
  };

  const blocks = [
    table,
    metric,
    matrix,
    ...Array.from({ length: 70 }, (_, i) => md(i)),
    overflowImage,
    overflowTable,
    ACTIONS,
  ];
  assert.ok(blocks.length > MAX_BLOCKS);

  const capped = capBlocksAtSchemaLimit(blocks, 100);
  assert.ok(capped.length <= MAX_BLOCKS);
  assert.equal(capped[capped.length - 1].type, 'actions');
  assert.equal(capped.includes(table), true);
  assert.equal(capped.includes(metric), true);
  assert.equal(capped.includes(matrix), true);
  assert.equal(capped.includes(overflowImage), true);
  assert.equal(capped.includes(overflowTable), true);
  const validation = validateBlocks(capped);
  assert.equal(validation.ok, true, JSON.stringify(validation.errors));
});

test('S1-T8: non-markdown set over MAX_BLOCKS-2 throws CAP_OVERFLOW_NON_MARKDOWN', () => {
  const blocks = [...Array.from({ length: 64 }, (_, i) => image(i)), ACTIONS];
  assert.throws(
    () => capBlocksAtSchemaLimit(blocks, 100),
    (error) => error instanceof ComposerError && error.code === 'CAP_OVERFLOW_NON_MARKDOWN',
  );
});

test('S1-T8: mixed markdown + non-markdown overflow still totals <= 64', () => {
  const blocks = [image(1), ...Array.from({ length: 80 }, (_, i) => md(i)), ACTIONS];
  const capped = capBlocksAtSchemaLimit(blocks, 100);
  assert.ok(capped.length <= MAX_BLOCKS);
  assert.equal(capped[capped.length - 1].type, 'actions');
  assert.equal(
    capped.some((block) => block.type === 'image'),
    true,
  );
  assert.equal(
    capped.some((block) => block.type === 'collapsible'),
    true,
  );
});

test('S1-T8: pure-markdown overflow still merges into the collapsible tail', () => {
  const blocks = [...Array.from({ length: 70 }, (_, i) => md(i)), ACTIONS];
  const capped = capBlocksAtSchemaLimit(blocks, 80);
  const tail = capped.find((block) => block.type === 'collapsible');
  assert.ok(tail);
  assert.equal(tail.title, '查看更多证据');
  assert.ok(tail.markdown.length <= 80);
  assert.equal(capped[capped.length - 1].type, 'actions');
  assert.ok(capped.length <= MAX_BLOCKS);
});

test('S1-T8: leftover non-markdown is emitted verbatim (no silent drop)', () => {
  const blocks = [
    ...Array.from({ length: 5 }, (_, i) => md(i)),
    ...Array.from({ length: 60 }, (_, i) => image(i)),
    ACTIONS,
  ];
  assert.ok(blocks.length > MAX_BLOCKS);
  const capped = capBlocksAtSchemaLimit(blocks, 100);
  assert.equal(capped.filter((block) => block.type === 'image').length, 60);
  assert.equal(capped[capped.length - 1].type, 'actions');
  assert.ok(capped.length <= MAX_BLOCKS);
  const validation = validateBlocks(capped);
  assert.equal(validation.ok, true, JSON.stringify(validation.errors));
});
