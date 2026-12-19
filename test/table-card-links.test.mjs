import { test } from 'node:test';
import assert from 'node:assert/strict';

import { renderTableElements } from '../src/table-card.mjs';
import { FEISHU_CARD_V2_PROFILE, createImCapabilityProfile } from '../src/im-capability.mjs';

function markdownSpec(cells) {
  return {
    columns: [{ name: 'link', display_name: '链接', data_type: 'markdown' }],
    rows: cells.map((value) => ({ link: value })),
    page_size: 5,
    row_height: 'low',
    mode: 'native_table',
  };
}

function render(cells, options) {
  return renderTableElements(markdownSpec(cells), options);
}

test('a safe [label](https://url) markdown cell renders native lark_md text', () => {
  const warnings = [];
  const elements = render(['[查看 Review](https://github.com/a/b/pull/1)'], {
    profile: FEISHU_CARD_V2_PROFILE,
    warnings,
  });
  const table = elements.find((el) => el.tag === 'table');
  assert.ok(table, 'native table expected');
  const cell = table.rows[0].link;
  assert.equal(typeof cell, 'string');
  assert.equal(cell.includes('[查看 Review](https://github.com/a/b/pull/1)'), true);
  assert.deepEqual(warnings, []);
});

test('javascript: URLs are rejected: label-only render + structured warning', () => {
  const warnings = [];
  const elements = renderTableElements(
    {
      columns: [{ name: 'link', display_name: '链接', data_type: 'markdown' }],
      rows: [{ link: '[点我](javascript:alert(1))' }],
      page_size: 5,
      row_height: 'low',
      mode: 'native_table',
    },
    { profile: FEISHU_CARD_V2_PROFILE, warnings },
  );
  const table = elements.find((el) => el.tag === 'table');
  assert.ok(table);
  const cell = table.rows[0].link;
  assert.equal(cell.includes('javascript:'), false, 'unsafe scheme never renders');
  assert.equal(cell.includes('点我'), true, 'label preserved');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, 'UNSAFE_CELL_LINK_REJECTED');
  assert.equal(typeof warnings[0].message, 'string');
  assert.equal(typeof warnings[0].suggestion, 'string');
  assert.equal(warnings[0].cell_path, '$.rows[0].link');
});

test('data: and vbscript: schemes are likewise rejected', () => {
  for (const url of ['data:text/html,<script>', 'vbscript:msgbox']) {
    const warnings = [];
    const elements = render([`[x](${url})`], {
      profile: FEISHU_CARD_V2_PROFILE,
      warnings,
    });
    assert.equal(
      elements.find((el) => el.tag === 'table').rows[0].link.includes(url),
      false,
    );
    assert.equal(warnings[0].code, 'UNSAFE_CELL_LINK_REJECTED');
  }
});

test('scheme-less //host/path and malformed URLs are rejected', () => {
  const warnings = [];
  const elements = render(['[x](//github.com/a/b)'], {
    profile: FEISHU_CARD_V2_PROFILE,
    warnings,
  });
  assert.equal(
    elements.find((el) => el.tag === 'table').rows[0].link.includes('//github.com'),
    false,
  );
  assert.equal(warnings[0].code, 'UNSAFE_CELL_LINK_REJECTED');
});

test('over-2000-char, control-char, whitespace and backtick URLs are rejected', () => {
  const cases = [
    `[${'x'.repeat(64)}](${'https://example.com/' + 'a'.repeat(2100)})`,
    '[x](https://example.com/a\nb)',
    '[x](https://example.com/a b)',
    '[x](https://example.com/`a`)',
  ];
  for (const cell of cases) {
    const warnings = [];
    const elements = render([cell], {
      profile: FEISHU_CARD_V2_PROFILE,
      warnings,
    });
    const rendered = JSON.stringify(
      elements.find((el) => el.tag === 'table'),
    );
    if (cell.includes('a\nb') || cell.includes('a b')) {
      assert.equal(rendered.includes('https://example.com/a'), false);
    }
    assert.equal(warnings[0]?.code ?? rendered.includes('javascript'), 'UNSAFE_CELL_LINK_REJECTED');
  }
});

test('profile gating: markdown_cell_links_supported false renders plain text', () => {
  const profile = createImCapabilityProfile({
    ...FEISHU_CARD_V2_PROFILE,
    profile_id: 'no-links',
    markdown_cell_links_supported: false,
  });
  const warnings = [];
  const elements = renderTableElements(
    {
      columns: [{ name: 'link', display_name: '链接', data_type: 'markdown' }],
      rows: [{ link: '[x](https://example.com/a)' }],
      page_size: 5,
      row_height: 'low',
      mode: 'native_table',
    },
    { profile, warnings },
  );
  const table = elements.find((el) => el.tag === 'table');
  assert.equal(table.rows[0].link, 'x');
  assert.deepEqual(warnings, []);
});

test('ordinary text cells and options pills are unchanged', () => {
  const spec = {
    columns: [
      { name: 'a', display_name: 'A', data_type: 'text' },
      { name: 'b', display_name: 'B', data_type: 'options' },
    ],
    rows: [{ a: 'plain text', b: { text: '正常', color: 'green' } }],
    page_size: 5,
    row_height: 'low',
  };
  const warnings = [];
  const elements = renderTableElements(spec, {
    profile: FEISHU_CARD_V2_PROFILE,
    warnings,
  });
  const table = elements.find((el) => el.tag === 'table');
  assert.equal(table.rows[0].a, 'plain text');
  assert.deepEqual(table.rows[0].b, [{ text: '正常', color: 'green' }]);
  assert.deepEqual(warnings, []);
});

test('absent options argument keeps today behavior byte-identical', () => {
  const spec = markdownSpec(['[x](https://example.com/a)']);
  const oneArg = renderTableElements(spec);
  const twoArg = renderTableElements(spec, {});
  assert.deepEqual(oneArg, twoArg);
});
