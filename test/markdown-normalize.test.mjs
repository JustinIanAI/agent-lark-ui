import { test } from 'node:test';
import assert from 'node:assert/strict';

import { FEISHU_CARD_V2_PROFILE } from '../src/im-capability.mjs';
import {
  REPLY_FOLD_MIN_BYTES,
  foldLongReplyBlocks,
  foldedEntriesToPanelElements,
  hasUnescapedPipe,
  isHorizontalRule,
  normalizeMarkdownForCard,
  parseDelimiterRow,
  splitTableRow,
  substituteFoldedMarkdown,
} from '../src/markdown-normalize.mjs';

function codes(warnings) {
  return warnings.map((w) => w.code);
}

test('BACKTICKED_URL unwraps backticked http(s) URLs and warns', () => {
  const sink = [];
  const { text, warnings } = normalizeMarkdownForCard('See `https://example.com/a` for details.', {
    profile: FEISHU_CARD_V2_PROFILE,
    warnings: sink,
  });
  assert.equal(text, 'See https://example.com/a for details.');
  assert.deepEqual(codes(warnings), ['BACKTICKED_URL']);
  assert.equal(warnings[0].code, 'BACKTICKED_URL');
  assert.equal(typeof warnings[0].message, 'string');
  assert.equal(typeof warnings[0].suggestion, 'string');
  assert.equal(warnings[0].count, 1);
  assert.deepEqual(sink, warnings);

  const http = normalizeMarkdownForCard('x `http://example.com/b` y');
  assert.equal(http.text, 'x http://example.com/b y');
  assert.deepEqual(codes(http.warnings), ['BACKTICKED_URL']);

  const nonUrl = normalizeMarkdownForCard('keep `not-a-url` verbatim');
  assert.equal(nonUrl.text, 'keep `not-a-url` verbatim');
  assert.deepEqual(codes(nonUrl.warnings), []);
});

test('MALFORMED_TABLE pads short rows and merges surplus cells', () => {
  const { text, warnings } = normalizeMarkdownForCard('| a | b |\n| - | - |\n| 1 |', {
    profile: FEISHU_CARD_V2_PROFILE,
  });
  assert.equal(text, '| a | b |\n| - | - |\n| 1 |  |');
  assert.deepEqual(codes(warnings), ['MALFORMED_TABLE']);

  const merged = normalizeMarkdownForCard('| a | b |\n| - | - |\n| 1 | 2 | 3 |');
  assert.equal(merged.text, '| a | b |\n| - | - |\n| 1 | 2 | 3 |');
  assert.deepEqual(codes(merged.warnings), ['MALFORMED_TABLE']);
  assert.equal(merged.warnings[0].count, 1);
});

test('WIDE_TABLE_DEGRADED keeps wide tables as Markdown and warns', () => {
  const cols = 51;
  const header = Array.from({ length: cols }, (_, i) => `c${i}`).join(' | ');
  const row = Array.from({ length: cols }, (_, i) => String(i)).join(' | ');
  const { warnings } = normalizeMarkdownForCard(
    `| ${header} |\n| ${Array.from({ length: cols }, () => '-').join(' | ')} |\n| ${row} |`,
    { profile: FEISHU_CARD_V2_PROFILE },
  );
  assert.deepEqual(codes(warnings), ['WIDE_TABLE_DEGRADED']);
  assert.equal(warnings[0].count, 1);

  // 7 columns stay well within the UX-009 profile hard limit (50) and do not warn.
  const narrowHeader = Array.from({ length: 7 }, (_, i) => `c${i}`).join(' | ');
  const narrowRow = Array.from({ length: 7 }, (_, i) => String(i)).join(' | ');
  const narrow = normalizeMarkdownForCard(
    `| ${narrowHeader} |\n| ${Array.from({ length: 7 }, () => '-').join(' | ')} |\n| ${narrowRow} |`,
    { profile: FEISHU_CARD_V2_PROFILE },
  );
  assert.deepEqual(codes(narrow.warnings), []);
});

test('EXTERNAL_IMAGE_UNSUPPORTED drops any <img> tag regardless of scheme', () => {
  const cases = [
    '<img src="https://x/y.png" alt="z">',
    '<img src="data:image/png;base64,AAAA">',
    '<img src="img_key">',
    '<img src="/local/p.png">',
  ];
  for (const tag of cases) {
    const { text, warnings } = normalizeMarkdownForCard(`before ${tag} after`, { profile: FEISHU_CARD_V2_PROFILE });
    assert.equal(text.includes('<img'), false, `tag survived: ${tag}`);
    assert.equal(text.includes('img_key') && tag.includes('img_key'), false);
    assert.deepEqual(codes(warnings), ['EXTERNAL_IMAGE_UNSUPPORTED']);
  }
});

test('GFM_NORMALIZED converts <br> and task-list markers', () => {
  const { text, warnings } = normalizeMarkdownForCard('a<br>b<br/>c\n- [x] done\n- [ ] todo\n- plain item', {
    profile: FEISHU_CARD_V2_PROFILE,
  });
  assert.equal(text, 'a\nb\nc\n- ✅ done\n- ⬜ todo\n- plain item');
  assert.deepEqual(codes(warnings), ['GFM_NORMALIZED']);
  assert.equal(warnings[0].count, 4);
});

test('OVERSIZED_BLOCK_FOLDED folds blocks over max_block_markdown', () => {
  const huge = 'x'.repeat(FEISHU_CARD_V2_PROFILE.max_block_markdown + 10);
  const { text, folded, warnings } = normalizeMarkdownForCard(`intro\n\n${huge}\n\noutro`, {
    profile: FEISHU_CARD_V2_PROFILE,
  });
  assert.deepEqual(codes(warnings), ['OVERSIZED_BLOCK_FOLDED']);
  assert.equal(folded.length, 1);
  assert.equal(folded[0].placeholder, `<!-- folded: ${huge.length} chars -->`);
  assert.equal(folded[0].content, huge);
  assert.equal(folded[0].chars, huge.length);
  assert.equal(text.includes(huge), false);
  assert.equal(text.includes(folded[0].placeholder), true);
});

test('foldedEntriesToPanelElements builds one collapsed panel per entry', () => {
  const { folded } = normalizeMarkdownForCard('x'.repeat(FEISHU_CARD_V2_PROFILE.max_block_markdown + 5), {
    profile: FEISHU_CARD_V2_PROFILE,
  });
  const panels = foldedEntriesToPanelElements(folded);
  assert.equal(panels.length, 1);
  assert.equal(panels[0].tag, 'collapsible_panel');
  assert.equal(panels[0].expanded, false);
  assert.equal(panels[0].header.title.content.includes(String(folded[0].chars)), true);
  assert.deepEqual(panels[0].elements, [{ tag: 'markdown', content: folded[0].content }]);
});

test('substituteFoldedMarkdown handles empty folded entries and non-matching text', () => {
  assert.deepEqual(substituteFoldedMarkdown('plain text\nline 2', []), [
    { tag: 'markdown', content: 'plain text\nline 2' },
  ]);
  assert.deepEqual(substituteFoldedMarkdown('', []), [{ tag: 'markdown', content: '' }]);
  const folded = [{ placeholder: '<!-- folded: 10 chars -->', content: '0123456789', chars: 10 }];
  assert.deepEqual(substituteFoldedMarkdown('no placeholder here', folded), [
    { tag: 'markdown', content: 'no placeholder here' },
  ]);
});

test('substituteFoldedMarkdown replaces single placeholder and preserves surrounding markdown', () => {
  const folded = [{ placeholder: '<!-- folded: 42 chars -->', content: 'payload', chars: 42 }];
  const standalone = substituteFoldedMarkdown('<!-- folded: 42 chars -->', folded);
  assert.equal(standalone.length, 1);
  assert.equal(standalone[0].tag, 'collapsible_panel');
  assert.deepEqual(standalone[0].elements, [{ tag: 'markdown', content: 'payload' }]);

  const surrounded = substituteFoldedMarkdown('before 1\nbefore 2\n<!-- folded: 42 chars -->\nafter', folded);
  assert.equal(surrounded.length, 3);
  assert.deepEqual(surrounded[0], { tag: 'markdown', content: 'before 1\nbefore 2' });
  assert.equal(surrounded[1].tag, 'collapsible_panel');
  assert.deepEqual(surrounded[1].elements, [{ tag: 'markdown', content: 'payload' }]);
  assert.deepEqual(surrounded[2], { tag: 'markdown', content: 'after' });
});

test('substituteFoldedMarkdown replaces multiple adjacent placeholders without empty markdown gaps', () => {
  const folded = [
    { placeholder: '<!-- folded: 10 chars #0 -->', content: 'first', chars: 10 },
    { placeholder: '<!-- folded: 20 chars #1 -->', content: 'second', chars: 20 },
  ];
  const result = substituteFoldedMarkdown(
    'intro\n<!-- folded: 10 chars #0 -->\n<!-- folded: 20 chars #1 -->\noutro',
    folded,
  );
  assert.equal(result.length, 4);
  assert.deepEqual(result[0], { tag: 'markdown', content: 'intro' });
  assert.equal(result[1].tag, 'collapsible_panel');
  assert.deepEqual(result[1].elements, [{ tag: 'markdown', content: 'first' }]);
  assert.equal(result[2].tag, 'collapsible_panel');
  assert.deepEqual(result[2].elements, [{ tag: 'markdown', content: 'second' }]);
  assert.deepEqual(result[3], { tag: 'markdown', content: 'outro' });
});

test('never blocks: malformed markdown returns text + warnings without throwing', () => {
  const inputs = [
    'unclosed fence ```js',
    'a | b\n- not a table',
    'pipe || alone',
    'crlf\r\nline\r\n',
    'control\u0001char',
    '',
    '   ',
  ];
  for (const input of inputs) {
    const result = normalizeMarkdownForCard(input, {
      profile: FEISHU_CARD_V2_PROFILE,
    });
    assert.equal(typeof result.text, 'string');
    assert.ok(Array.isArray(result.warnings));
    assert.ok(Array.isArray(result.folded));
  }
});

test('warnings are deduped per code with bounded counts', () => {
  const many = Array.from({ length: 50 }, (_, i) => '`https://example.com/' + i + '`').join('\n');
  const { warnings } = normalizeMarkdownForCard(many, {
    profile: FEISHU_CARD_V2_PROFILE,
  });
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, 'BACKTICKED_URL');
  assert.ok(warnings[0].count <= 50);
});

test('empty input yields empty text and zero warnings', () => {
  const result = normalizeMarkdownForCard('', {
    profile: FEISHU_CARD_V2_PROFILE,
  });
  assert.equal(result.text, '');
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.folded, []);
});

// ── Codex Round 1 regression tests (moved from the frozen-scope test file) ──

test('P2-2: interleaved WIDE/MALFORMED counts are attributed correctly', () => {
  const header = Array.from({ length: 51 }, (_, i) => `c${i}`).join(' | ');
  const text = `| ${header} |\n| --- |\n| x |\n\n` + `| ${header} |\n| --- |\n| x |\n`;
  const { warnings } = normalizeMarkdownForCard(text, {
    profile: FEISHU_CARD_V2_PROFILE,
  });
  const wide = warnings.find((w) => w.code === 'WIDE_TABLE_DEGRADED');
  const malformed = warnings.find((w) => w.code === 'MALFORMED_TABLE');
  assert.ok(wide, 'WIDE_TABLE_DEGRADED present');
  assert.ok(malformed, 'MALFORMED_TABLE present');
  assert.equal(wide.count, 2, 'WIDE count = 2 (two wide tables)');
  assert.equal(malformed.count, 2, 'MALFORMED count = 2 (two malformed rows)');
});

test('foldLongReplyBlocks folds long fenced code blocks over 2048 UTF-8 bytes', () => {
  assert.equal(REPLY_FOLD_MIN_BYTES, 2048);
  const codeBlock = '```js\n' + 'x'.repeat(2100) + '\n```';
  const folded = [];
  const warnings = [];
  const result = foldLongReplyBlocks(`before\n${codeBlock}\nafter`, {
    warnings,
    folded,
  });
  assert.equal(result.text.includes(codeBlock), false);
  assert.equal(result.folded.length, 1);
  assert.equal(result.folded[0].kind, 'code');
  assert.equal(result.folded[0].bytes, Buffer.byteLength(codeBlock, 'utf8'));
  assert.equal(result.folded[0].chars, codeBlock.length);
  assert.equal(result.folded[0].content, codeBlock);
  assert.match(result.folded[0].placeholder, /^<!-- folded: \d+ chars -->$/);
  assert.equal(result.text.includes(result.folded[0].placeholder), true);
  assert.equal(result.text.includes('before'), true);
  assert.equal(result.text.includes('after'), true);
  const warning = warnings.find((w) => w.code === 'LONG_REPLY_BLOCK_FOLDED');
  assert.ok(warning, JSON.stringify(warnings));
  assert.equal(warning.kind, 'code');
  assert.equal(warning.bytes, Buffer.byteLength(codeBlock, 'utf8'));
  assert.equal(warning.chars, codeBlock.length);
});

test('foldLongReplyBlocks leaves small code blocks untouched and folds unclosed long fences', () => {
  const small = '```js\nshort\n```';
  const untouched = foldLongReplyBlocks(small);
  assert.equal(untouched.text, small);
  assert.deepEqual(untouched.folded, []);
  assert.deepEqual(untouched.warnings, []);

  const unclosed = '```\n' + 'y'.repeat(2100);
  const folded = foldLongReplyBlocks(unclosed);
  assert.equal(folded.folded.length, 1);
  assert.equal(folded.folded[0].kind, 'code');
  assert.equal(
    folded.warnings.some((w) => w.code === 'LONG_REPLY_BLOCK_FOLDED'),
    true,
  );
});

test('foldLongReplyBlocks folds long appendix sections until the next same-or-higher heading', () => {
  const section = '## 附录 详细记录\n\n' + '长'.repeat(700);
  const small = '## Appendix\n\nshort';
  const result = foldLongReplyBlocks(`intro\n\n${section}\n\n## 下一步\n\nkeep\n\n${small}`);
  assert.equal(result.folded.length, 1);
  assert.equal(result.folded[0].kind, 'appendix');
  assert.equal(result.folded[0].content, section);
  assert.equal(result.folded[0].bytes > 2048, true);
  const warning = result.warnings.find((w) => w.code === 'LONG_REPLY_BLOCK_FOLDED');
  assert.equal(warning.kind, 'appendix');
  assert.equal(warning.bytes, Buffer.byteLength(section, 'utf8'));
  assert.equal(warning.chars, section.length);
  assert.equal(result.text.includes('## 下一步'), true);
  assert.equal(result.text.includes('keep'), true);
  assert.equal(result.text.includes('## Appendix'), true);
});

test('normalizeMarkdownForCard surfaces LONG_REPLY_BLOCK_FOLDED for long code blocks', () => {
  const codeBlock = '```\n' + 'z'.repeat(2100) + '\n```';
  const result = normalizeMarkdownForCard(`intro\n${codeBlock}`, {
    profile: FEISHU_CARD_V2_PROFILE,
  });
  assert.equal(result.folded.length, 1);
  assert.equal(
    result.warnings.some((w) => w.code === 'LONG_REPLY_BLOCK_FOLDED'),
    true,
  );
  assert.equal(result.text.includes(codeBlock), false);
});

test('P1-1 regression: long appendix containing a long code block never nests folded placeholders', () => {
  const body = '附录正文' + '长'.repeat(800);
  const codeBlock = '```js\n' + 'console.log("keep-me");\n'.repeat(120) + '```';
  assert.equal(Buffer.byteLength(body, 'utf8') > REPLY_FOLD_MIN_BYTES, true);
  assert.equal(Buffer.byteLength(codeBlock, 'utf8') > REPLY_FOLD_MIN_BYTES, true);
  const source = `intro\n\n# Appendix\n\n${body}\n\n${codeBlock}\n\n## Next\n\nkeep`;
  const folded = [];
  const warnings = [];
  const result = foldLongReplyBlocks(source, { folded, warnings });

  for (const entry of result.folded) {
    assert.equal(entry.content.includes('<!-- folded:'), false, `nested folded placeholder in ${entry.kind} entry`);
  }
  const codeEntry = result.folded.find((entry) => entry.kind === 'code');
  assert.ok(codeEntry, JSON.stringify(result.folded.map((entry) => entry.kind)));
  assert.equal(codeEntry.content, codeBlock);
  assert.equal(result.text.includes(body), true);
  assert.equal(result.text.includes('<!-- folded:'), true);
  assert.equal(result.text.includes(codeEntry.placeholder), true);
  assert.equal(
    warnings
      .filter((warning) => warning.code === 'LONG_REPLY_BLOCK_FOLDED')
      .every((warning) => warning.kind === 'code' || warning.kind === 'appendix'),
    true,
  );
});

test('hasUnescapedPipe distinguishes unescaped pipes from escaped pipes', () => {
  assert.equal(hasUnescapedPipe('a | b'), true);
  assert.equal(hasUnescapedPipe('| a |'), true);
  assert.equal(hasUnescapedPipe('a \\| b'), false);
  assert.equal(hasUnescapedPipe('a \\\\| b'), true);
  assert.equal(hasUnescapedPipe('plain text'), false);
});

test('splitTableRow handles escaped pipes, escaped backslashes, and outer pipe trimming', () => {
  assert.deepEqual(splitTableRow('| a | b |'), ['a', 'b']);
  assert.deepEqual(splitTableRow('  a | b  '), ['a', 'b']);
  assert.deepEqual(splitTableRow('| a \\| b | c \\\\ d | e \\n f |'), ['a | b', 'c \\ d', 'e \\n f']);
  assert.deepEqual(splitTableRow('| trailing escaped \\|'), ['trailing escaped |']);
});

test('isHorizontalRule matches standalone dashed, starred, and underscored rules', () => {
  assert.equal(isHorizontalRule('---'), true);
  assert.equal(isHorizontalRule('  ***  '), true);
  assert.equal(isHorizontalRule('_____'), true);
  assert.equal(isHorizontalRule('--'), false);
  assert.equal(isHorizontalRule('- - -'), false);
  assert.equal(isHorizontalRule('| --- |'), false);
});

test('parseDelimiterRow parses alignments and enforces optional expectedColumns', () => {
  assert.deepEqual(parseDelimiterRow('| --- | :--- | :---: | ---: |', 4), ['left', 'left', 'center', 'right']);
  assert.deepEqual(parseDelimiterRow('--- | :---: | ---:'), ['left', 'center', 'right']);
  assert.equal(parseDelimiterRow('| --- | --- |', 3), null);
  assert.equal(parseDelimiterRow('| --- | abc |', 2), null);
  assert.equal(parseDelimiterRow('---', 1), null);
  assert.equal(parseDelimiterRow('| | |', 2), null);
});
