import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { renderTableElements, resolveMarkdownCell } from '../src/table-card.mjs';
import { FEISHU_CARD_V2_PROFILE, createImCapabilityProfile } from '../src/im-capability.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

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

// ── Codex Round 1 regression tests (moved from the frozen-scope test file) ──

test('P1-3: one-arg renderTableElements rejects javascript: in markdown cell', () => {
  const els = renderTableElements({
    columns: [{ name: 'c', display_name: 'C', data_type: 'markdown' }],
    rows: [{ c: '[点我](javascript:alert(1))' }],
    page_size: 5,
    row_height: 'low',
  });
  const table = els.find((el) => el.tag === 'table');
  assert.ok(table, 'native table expected');
  assert.equal(
    table.rows[0].c.includes('javascript:'),
    false,
    'unsafe scheme never renders',
  );
  assert.equal(table.rows[0].c.includes('点我'), true, 'label preserved');
});

test('P1-3: kv_cards path rejects javascript: and emits warning', () => {
  const warnings = [];
  const els = renderTableElements(
    {
      columns: [{ name: 'link', display_name: '链接', data_type: 'markdown' }],
      rows: [
        { link: '[查看 Review](javascript:alert(1))'.repeat(8) },
      ],
      page_size: 5,
      row_height: 'low',
      mode: 'kv_cards',
    },
    {
      profile: FEISHU_CARD_V2_PROFILE,
      warnings,
    },
  );
  // kv_cards mode produces markdown elements, not a table
  const markdownEls = els.filter((el) => el.tag === 'markdown');
  const joined = markdownEls.map((el) => el.content).join('\n');
  assert.equal(joined.includes('javascript:'), false, 'unsafe scheme never renders');
  assert.equal(joined.includes('查看 Review'), true, 'label preserved');
  assert.ok(
    warnings.some((w) => w.code === 'UNSAFE_CELL_LINK_REJECTED'),
    'warning emitted on kv_cards path',
  );
});

test('P1-3: rejected link label is escaped (no raw markdown/HTML)', () => {
  const warnings = [];
  const els = renderTableElements(
    {
      columns: [{ name: 'c', display_name: 'C', data_type: 'markdown' }],
      rows: [{ c: '[**bold** <b>html</b>](javascript:alert(1))' }],
      page_size: 5,
      row_height: 'low',
    },
    { profile: FEISHU_CARD_V2_PROFILE, warnings },
  );
  // The cell may render as native table or kv_cards depending on width;
  // either way the unsafe URL must be dropped and the label escaped.
  const allContent = els
    .filter((el) => el.tag === 'markdown' || el.tag === 'table')
    .map((el) => JSON.stringify(el))
    .join(' ');
  assert.equal(allContent.includes('javascript:'), false, 'unsafe URL dropped');
  assert.equal(allContent.includes('**bold**'), false, 'no raw markdown bold');
  assert.equal(allContent.includes('<b>html</b>'), false, 'no raw HTML');
  assert.equal(allContent.includes('bold'), true, 'escaped label text preserved');
});

test('P1-7: table-card.mjs reads profile limits not hardcoded constants', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'table-card.mjs'), 'utf8');
  const resolveMatch = src.match(
    /function resolveNormalizedMode\(spec,?\s*profile,?\s*options\s*=\s*\{\}\)\s*\{([\s\S]*?)\n\}/,
  );
  assert.ok(resolveMatch, 'resolveNormalizedMode must accept spec, profile and options');
  const body = resolveMatch[1];
  assert.equal(
    body.includes('NATIVE_TABLE_MAX_COLUMNS'),
    false,
    'resolveNormalizedMode must not use hardcoded NATIVE_TABLE_MAX_COLUMNS',
  );
  assert.equal(
    body.includes('NATIVE_TABLE_MAX_CELL_VISUAL_WIDTH'),
    false,
    'resolveNormalizedMode must not use hardcoded NATIVE_TABLE_MAX_CELL_VISUAL_WIDTH',
  );
  assert.ok(
    body.includes('resolveTableProfile'),
    'must resolve the lower-layer table capability profile',
  );
  assert.ok(
    body.includes('native_table_supported'),
    'must honor profile.table.native_table_supported',
  );
  assert.ok(
    src.includes('hard_limits'),
    'must read hard limits from the capability profile',
  );
  assert.equal(
    body.includes('120'),
    false,
    'resolveNormalizedMode must not hardcode the visual-width threshold',
  );
});

// ── Codex Round 1 P1 regression: embedded link sanitization ──

test('UX-009 P1: embedded unsafe markdown link inside sentence is rejected with label preserved', () => {
  const warnings = [];
  const elements = render(['点击 [查看 Review](javascript:alert(1)) 了解详情'], {
    profile: FEISHU_CARD_V2_PROFILE,
    warnings,
  });
  const cell = elements.find((el) => el.tag === 'table').rows[0].link;
  assert.equal(cell.includes('javascript:'), false, 'embedded unsafe URL removed');
  assert.equal(cell.includes('点击 '), true, 'prefix text preserved');
  assert.equal(cell.includes(' 了解详情'), true, 'suffix text preserved');
  assert.equal(cell.includes('查看 Review'), true, 'label preserved');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, 'UNSAFE_CELL_LINK_REJECTED');
  assert.equal(warnings[0].cell_path, '$.rows[0].link');
});

test('UX-009 P1: mixed safe and unsafe links in lark_md cell keep safe links and strip unsafe', () => {
  for (const dataType of ['lark_md', 'markdown']) {
    const warnings = [];
    const safeOne = '[安全一](https://example.com/a)';
    const safeTwo = '[安全二](https://example.com/b?x=1&y=2)';
    const elements = renderTableElements(
      {
        columns: [{ name: 'link', display_name: '链接', data_type: dataType }],
        rows: [{
          link: `前 ${safeOne} 中 [坏](javascript:alert(1)) 后 ${safeTwo}`,
        }],
        page_size: 5,
        row_height: 'low',
        mode: 'native_table',
      },
      { profile: FEISHU_CARD_V2_PROFILE, warnings },
    );
    const cell = elements.find((el) => el.tag === 'table').rows[0].link;
    assert.equal(cell.includes(safeOne), true, `${dataType}: safe link 1 preserved verbatim`);
    assert.equal(cell.includes(safeTwo), true, `${dataType}: safe link 2 preserved verbatim`);
    assert.equal(cell.includes('javascript:'), false, `${dataType}: unsafe URL removed`);
    assert.equal(cell.includes('坏'), true, `${dataType}: unsafe label preserved`);
    assert.equal(cell.startsWith('前 '), true);
    assert.equal(cell.endsWith(' 后 [安全二](https://example.com/b?x=1&y=2)'), true);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].code, 'UNSAFE_CELL_LINK_REJECTED');
    assert.equal(warnings[0].cell_path, '$.rows[0].link');
  }
});

test('UX-009 P1: multiple unsafe embedded links each warn and escape labels', () => {
  const warnings = [];
  const elements = render(
    ['A [**一**](javascript:alert(1)) B [二](data:text/html,<b>x</b>) C'],
    { profile: FEISHU_CARD_V2_PROFILE, warnings },
  );
  const cell = elements.find((el) => el.tag === 'table').rows[0].link;
  assert.equal(cell.includes('javascript:'), false);
  assert.equal(cell.includes('data:text/html'), false);
  assert.equal(cell.includes('**一**'), false, 'unsafe label markdown escaped');
  assert.equal(cell.includes('<b>'), false, 'unsafe label html escaped');
  assert.equal(cell.includes('一'), true);
  assert.equal(cell.includes('二'), true);
  assert.equal(warnings.length, 2);
  assert.ok(warnings.every((entry) => entry.code === 'UNSAFE_CELL_LINK_REJECTED'));
});

test('UX-009 P1: markdown_cell_links_supported false strips embedded links too', () => {
  const profile = createImCapabilityProfile({
    ...FEISHU_CARD_V2_PROFILE,
    profile_id: 'no-links',
    markdown_cell_links_supported: false,
  });
  const warnings = [];
  const elements = renderTableElements(
    {
      columns: [{ name: 'link', display_name: '链接', data_type: 'markdown' }],
      rows: [{ link: '看 [文档](https://example.com/a) 即可' }],
      page_size: 5,
      row_height: 'low',
      mode: 'native_table',
    },
    { profile, warnings },
  );
  const cell = elements.find((el) => el.tag === 'table').rows[0].link;
  assert.equal(cell, '看 文档 即可');
  assert.deepEqual(warnings, []);
});

// ── Codex Round 2 P1 regressions: CommonMark nested/escaped link labels ──

test('UX-009 Round2 P1: nested bracket label cannot hide unsafe destination', () => {
  const warnings = [];
  const elements = render(['[foo [bar]](javascript:alert(1))'], {
    profile: FEISHU_CARD_V2_PROFILE,
    warnings,
  });
  const cell = elements.find((el) => el.tag === 'table').rows[0].link;
  assert.equal(cell.includes('javascript:'), false, 'nested-label unsafe URL removed');
  assert.equal(cell.includes('foo'), true);
  assert.equal(cell.includes('bar'), true);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, 'UNSAFE_CELL_LINK_REJECTED');
  assert.equal(warnings[0].cell_path, '$.rows[0].link');
});

test('UX-009 Round2 P1: image-wrapped label does not match inner safe link and miss outer unsafe link', () => {
  const warnings = [];
  const elements = render(
    ['[![alt](https://example.com/i.png)](javascript:alert(1))'],
    { profile: FEISHU_CARD_V2_PROFILE, warnings },
  );
  const cell = elements.find((el) => el.tag === 'table').rows[0].link;
  assert.equal(cell.includes('javascript:'), false, 'outer unsafe URL removed');
  assert.equal(cell.includes('alt'), true, 'image alt label preserved');
  assert.equal(cell.includes('](javascript:'), false, 'no outer unsafe link remains');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, 'UNSAFE_CELL_LINK_REJECTED');
});

test('UX-009 Round2 P1: escaped right bracket in label cannot hide unsafe destination', () => {
  const warnings = [];
  const elements = render(['[a\\]b](javascript:alert(1))'], {
    profile: FEISHU_CARD_V2_PROFILE,
    warnings,
  });
  const cell = elements.find((el) => el.tag === 'table').rows[0].link;
  assert.equal(cell.includes('javascript:'), false);
  assert.equal(cell.includes('a'), true);
  assert.equal(cell.includes('b'), true);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, 'UNSAFE_CELL_LINK_REJECTED');
});

test('UX-009 Round2 P1: escaped parenthesis in destination cannot hide unsafe destination', () => {
  const warnings = [];
  const elements = render(['[x](javascript:alert\\(1)'], {
    profile: FEISHU_CARD_V2_PROFILE,
    warnings,
  });
  const cell = elements.find((el) => el.tag === 'table').rows[0].link;
  assert.equal(cell.includes('javascript:'), false);
  assert.equal(cell.includes('alert'), false);
  assert.equal(cell.includes('x'), true);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, 'UNSAFE_CELL_LINK_REJECTED');
});

test('UX-009 Round2 P1: safe nested-label link stays byte-identical with no warnings', () => {
  const warnings = [];
  const safe = '[foo [bar]](https://example.com)';
  const elements = render([safe], {
    profile: FEISHU_CARD_V2_PROFILE,
    warnings,
  });
  const cell = elements.find((el) => el.tag === 'table').rows[0].link;
  assert.equal(cell, safe);
  assert.deepEqual(warnings, []);
});

test('UX-009 Round2 P1: angle-bracket destinations are validated with the same allowlist', () => {
  const unsafeWarnings = [];
  const unsafe = render(['[x](<javascript:alert(1)>)'], {
    profile: FEISHU_CARD_V2_PROFILE,
    warnings: unsafeWarnings,
  });
  const unsafeCell = unsafe.find((el) => el.tag === 'table').rows[0].link;
  assert.equal(unsafeCell.includes('javascript:'), false);
  assert.equal(unsafeCell.includes('x'), true);
  assert.equal(unsafeWarnings.length, 1);
  assert.equal(unsafeWarnings[0].code, 'UNSAFE_CELL_LINK_REJECTED');

  const safeWarnings = [];
  const safe = '[x](<https://example.com/a>)';
  const safeEls = render([safe], {
    profile: FEISHU_CARD_V2_PROFILE,
    warnings: safeWarnings,
  });
  assert.equal(safeEls.find((el) => el.tag === 'table').rows[0].link, safe);
  assert.deepEqual(safeWarnings, []);
});


// ── Codex Round 3 P2 regressions: code spans, titles, linear bracket scan ──

test('UX-009 Round3 P2: code span wrapping an unsafe link is literal and never rewritten or warned', () => {
  const cellText = '`[x](javascript:alert(1))`';
  const warnings = [];
  const elements = render([cellText], {
    profile: FEISHU_CARD_V2_PROFILE,
    warnings,
  });
  const cell = elements.find((el) => el.tag === 'table').rows[0].link;
  assert.equal(cell, cellText);
  assert.deepEqual(warnings, []);
});

test('UX-009 Round3 P2: code span wrapping a safe link is literal and unchanged', () => {
  const cellText = '`[x](https://example.com/a)`';
  const warnings = [];
  const elements = render([cellText], {
    profile: FEISHU_CARD_V2_PROFILE,
    warnings,
  });
  const cell = elements.find((el) => el.tag === 'table').rows[0].link;
  assert.equal(cell, cellText);
  assert.deepEqual(warnings, []);
});

test('UX-009 Round3 P2: escaped brackets/backticks outside code spans still parse links', () => {
  const warnings = [];
  const elements = render(['\\`[x](javascript:alert(1))\\`'], {
    profile: FEISHU_CARD_V2_PROFILE,
    warnings,
  });
  const cell = elements.find((el) => el.tag === 'table').rows[0].link;
  assert.equal(cell.includes('javascript:'), false);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, 'UNSAFE_CELL_LINK_REJECTED');
});

test('UX-009 Round3 P2: safe http(s) links with double/single/parenthesized titles stay byte-identical', () => {
  for (const safe of [
    '[docs](https://example.com "title")',
    "[docs](https://example.com 'title')",
    '[docs](https://example.com (title))',
  ]) {
    const warnings = [];
    const elements = render([safe], {
      profile: FEISHU_CARD_V2_PROFILE,
      warnings,
    });
    const cell = elements.find((el) => el.tag === 'table').rows[0].link;
    assert.equal(cell, safe);
    assert.deepEqual(warnings, [], safe);
  }
});

test('UX-009 Round3 P2: unsafe link with a title is still rejected and warned', () => {
  const warnings = [];
  const elements = render(['[x](javascript:alert(1) "t")'], {
    profile: FEISHU_CARD_V2_PROFILE,
    warnings,
  });
  const cell = elements.find((el) => el.tag === 'table').rows[0].link;
  assert.equal(cell.includes('javascript:'), false);
  assert.equal(cell.includes('"t"'), false);
  assert.equal(cell.includes('x'), true);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, 'UNSAFE_CELL_LINK_REJECTED');
});

test('UX-009 Round3 P2: unmatched opening brackets scan in linear time', () => {
  const column = { name: 'link', display_name: '链接', data_type: 'markdown' };
  for (const [size, limitMs] of [[20000, 150], [80000, 500]]) {
    const input = '['.repeat(size);
    const warnings = [];
    const started = performance.now();
    const output = resolveMarkdownCell(input, column, 0, warnings, undefined);
    const elapsed = performance.now() - started;
    assert.equal(output, input, `${size}: unmatched brackets pass through unchanged`);
    assert.deepEqual(warnings, []);
    assert.ok(
      elapsed < limitMs,
      `${size} unmatched '[' took ${elapsed.toFixed(1)}ms (limit ${limitMs}ms)`,
    );
  }
});

// ── Codex Round 4 P1 regressions: code spans inside rejected labels ──

test('UX-009 Round4 P1: rejected outer link with code span label cannot expose inner unsafe link', () => {
  const warnings = [];
  const elements = render(
    ['[see `[x](javascript:bad)` more](javascript:outer)'],
    { profile: FEISHU_CARD_V2_PROFILE, warnings },
  );
  const cell = elements.find((el) => el.tag === 'table').rows[0].link;
  assert.equal(cell, 'see x more');
  assert.equal(cell.includes('javascript:'), false);
  assert.equal(cell.includes('[x]('), false, 'no active inner link remains');
  assert.ok(warnings.length >= 1);
  assert.ok(warnings.every((entry) => entry.code === 'UNSAFE_CELL_LINK_REJECTED'));
});

test('UX-009 Round4 P1: minimal rejected label that only contains a code span link cannot expose it', () => {
  const warnings = [];
  const elements = render(['[`[x](javascript:bad)`](javascript:outer)'], {
    profile: FEISHU_CARD_V2_PROFILE,
    warnings,
  });
  const cell = elements.find((el) => el.tag === 'table').rows[0].link;
  assert.equal(cell, 'x');
  assert.equal(cell.includes('javascript:'), false);
  assert.equal(cell.includes('[x]('), false);
  assert.ok(warnings.some((entry) => entry.code === 'UNSAFE_CELL_LINK_REJECTED'));
});

test('UX-009 Round4 P1: links unsupported profile does not expose code-span link after stripping backticks', () => {
  const profile = createImCapabilityProfile({
    ...FEISHU_CARD_V2_PROFILE,
    profile_id: 'no-links',
    markdown_cell_links_supported: false,
  });
  const warnings = [];
  const elements = render(
    ['[see `[x](javascript:bad)`](https://ok) more'],
    { profile, warnings },
  );
  const cell = elements.find((el) => el.tag === 'table').rows[0].link;
  assert.equal(cell, 'see x more');
  assert.equal(cell.includes('javascript:'), false);
  assert.equal(cell.includes('[x]('), false);
  assert.deepEqual(warnings, []);
});

test('UX-009 Round4 P1: rejected outer link with image-in-code-span cannot expose unsafe image syntax', () => {
  const warnings = [];
  const elements = render(
    ['[a `![i](javascript:bad)` b](javascript:outer)'],
    { profile: FEISHU_CARD_V2_PROFILE, warnings },
  );
  const cell = elements.find((el) => el.tag === 'table').rows[0].link;
  assert.equal(cell, 'a !i b');
  assert.equal(cell.includes('javascript:'), false);
  assert.equal(cell.includes('![i]('), false, 'no active unsafe image syntax remains');
  assert.ok(warnings.some((entry) => entry.code === 'UNSAFE_CELL_LINK_REJECTED'));
});
