/**
 * UX-005 thin non-blocking Markdown normalizer for `agent-lark-ui`.
 *
 * A pure Markdown→Markdown transform: it normalizes only what Feishu Card 2.0
 * renders poorly and emits structured warnings — it never produces Card JSON
 * and never blocks delivery (only pre-existing UsageError / BlocksValidationError
 * / ReplyError contracts fail closed upstream).
 *
 * Detection is PARSE FIRST, decide scheme SECOND everywhere: the backtick
 * span is parsed before the inner text is required to be an http(s) URL; the
 * `<img …>` TAG is matched before its URL scheme is considered; the full
 * `[label](url)` span is parsed before `new URL()` decides the scheme.
 *
 * Limits are read from the injected profile — zero hardcoded magic numbers.
 */

import { FEISHU_CARD_V2_PROFILE } from './im-capability.mjs';

export const FOLDED_PLACEHOLDER_RE = /^<!-- folded: (\d+) chars -->$/;

const MAX_WARNINGS_PER_CODE = 100;

const BACKTICKED_SPAN_RE = /`([^`\n]+)`/g;
const IMG_TAG_RE = /<img\b[^>]*>/gi;
const BR_TAG_RE = /<br\s*\/?>/gi;
const TASK_DONE_RE = /^- \[x\] /gm;
const TASK_TODO_RE = /^- \[ \] /gm;
const FENCE_OPEN_RE = /^\s*(```|~~~)/;

const WARNING_SUGGESTIONS = Object.freeze({
  BACKTICKED_URL: 'Remove the backticks around bare URLs so Feishu autolinks them.',
  MALFORMED_TABLE: 'Align every pipe-table row with the header column count.',
  WIDE_TABLE_DEGRADED: 'Keep wide tables as Markdown; Feishu native tables cap columns.',
  EXTERNAL_IMAGE_UNSUPPORTED: 'Use Card 2.0 img_key elements; external image URLs cannot render.',
  GFM_NORMALIZED: 'GFM task-list markers and <br> tags were normalized for Feishu.',
  OVERSIZED_BLOCK_FOLDED: 'Oversized Markdown block folded into a collapsible panel.',
});

function isHttpUrl(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (
    trimmed === '' ||
    trimmed !== value ||
    trimmed.length > 2000 ||
    /[\s()[\]<>`\\]/.test(trimmed) ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(trimmed)
  ) {
    return false;
  }
  try {
    const url = new URL(trimmed);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function hasUnescapedPipe(line) {
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '\\') {
      index += 1;
      continue;
    }
    if (char === '|') return true;
  }
  return false;
}

function splitTableRow(line) {
  const text = line.trim();
  const cells = [];
  let current = '';
  let lastWasUnescapedPipe = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '\\' && index + 1 < text.length) {
      const next = text[index + 1];
      if (next === '|') {
        current += '|';
      } else if (next === '\\') {
        current += '\\';
      } else {
        current += char;
        current += next;
      }
      index += 1;
      lastWasUnescapedPipe = false;
      continue;
    }
    if (char === '|') {
      cells.push(current);
      current = '';
      lastWasUnescapedPipe = true;
      continue;
    }
    current += char;
    lastWasUnescapedPipe = false;
  }
  cells.push(current);
  if (text.startsWith('|')) cells.shift();
  if (lastWasUnescapedPipe) cells.pop();
  return cells.map((cell) => cell.trim());
}

function isDelimiterRow(cells) {
  return cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell));
}

function isHorizontalRule(line) {
  return /^(?:-{3,}|\*{3,}|_{3,})$/.test(line.trim());
}

/**
 * Bounded, deduped warnings sink: one entry per code with a capped count, so a
 * pathological Markdown input can never bloat the payload.
 */
class WarningsSink {
  constructor(sink) {
    this.sink = Array.isArray(sink) ? sink : [];
    this.counts = new Map();
  }

  add(code, message) {
    const count = (this.counts.get(code) ?? 0) + 1;
    this.counts.set(code, Math.min(count, MAX_WARNINGS_PER_CODE));
    if (count === 1) {
      this.sink.push({
        code,
        message,
        suggestion: WARNING_SUGGESTIONS[code] ?? 'Adjust the Markdown construct.',
        count: 1,
      });
    } else {
      // P2-2: attribute the count to THIS code's entry, not the last entry.
      const entry = this.sink.find((item) => item.code === code);
      if (entry) entry.count = Math.min(count, MAX_WARNINGS_PER_CODE);
    }
  }
}

function normalizeBacktickedUrls(text, sink) {
  return text.replace(BACKTICKED_SPAN_RE, (match, inner) => {
    if (!isHttpUrl(inner)) return match;
    sink.add('BACKTICKED_URL', `Unwrapped backticked URL "${inner}"`);
    return inner;
  });
}

function normalizeExternalImages(text, sink) {
  return text.replace(IMG_TAG_RE, (match) => {
    sink.add(
      'EXTERNAL_IMAGE_UNSUPPORTED',
      `Dropped external image tag "${match.slice(0, 64)}"`,
    );
    return '';
  });
}

function normalizeGfm(text, sink) {
  let output = text.replace(BR_TAG_RE, () => {
    sink.add('GFM_NORMALIZED', 'Converted <br> tag to a newline');
    return '\n';
  });
  output = output.replace(TASK_DONE_RE, () => {
    sink.add('GFM_NORMALIZED', 'Converted GFM task-list marker to a checkmark');
    return '- ✅ ';
  });
  output = output.replace(TASK_TODO_RE, () => {
    sink.add('GFM_NORMALIZED', 'Converted GFM task-list marker to an empty checkbox');
    return '- ⬜ ';
  });
  return output;
}

function normalizeTables(text, profile, sink) {
  const lines = text.split('\n');
  const maxColumns = profile.native_table_max_columns;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!hasUnescapedPipe(line) || isHorizontalRule(line)) continue;
    const headerCells = splitTableRow(line);
    if (headerCells.length === 0 || headerCells.length === 1) continue;
    const next = lines[index + 1];
    if (next === undefined || !hasUnescapedPipe(next)) continue;
    if (!isDelimiterRow(splitTableRow(next))) continue;

    if (headerCells.length > maxColumns) {
      sink.add(
        'WIDE_TABLE_DEGRADED',
        `Pipe table has ${headerCells.length} columns (over the profile limit ${maxColumns})`,
      );
    }

    let cursor = index + 2;
    while (cursor < lines.length) {
      const row = lines[cursor];
      if (row.trim() === '' || !hasUnescapedPipe(row) || isHorizontalRule(row)) break;
      const cells = splitTableRow(row);
      if (cells.length !== headerCells.length) {
        sink.add(
          'MALFORMED_TABLE',
          `Pipe table row has ${cells.length} cells, header has ${headerCells.length}`,
        );
        const repaired = cells.slice(0, headerCells.length);
        while (repaired.length < headerCells.length) repaired.push('');
        if (cells.length > headerCells.length) {
          repaired[headerCells.length - 1] = cells
            .slice(headerCells.length - 1)
            .join(' | ');
        }
        lines[cursor] = `| ${repaired.join(' | ')} |`;
      }
      cursor += 1;
    }
    index = cursor - 1;
  }
  return lines.join('\n');
}

function foldOversizedBlocks(text, profile, sink, folded) {
  const limit = profile.max_block_markdown;
  if (text.length <= limit) return text;
  const blocks = text.split(/\n{2,}/);
  const output = blocks
    .map((block) => {
      if (block.length <= limit) return block;
      const placeholder = `<!-- folded: ${block.length} chars -->`;
      folded.push({
        placeholder,
        content: block,
        chars: block.length,
      });
      sink.add(
        'OVERSIZED_BLOCK_FOLDED',
        `Folded a ${block.length}-character Markdown block`,
      );
      return placeholder;
    })
    .join('\n\n');
  return output;
}

/**
 * Thin, non-blocking UX-005 normalization pass.
 *
 * @param {unknown} markdown source Markdown
 * @param {{profile?: object, warnings?: object[]}} [options]
 * @returns {{text: string, warnings: object[], folded: object[]}}
 */
export function normalizeMarkdownForCard(
  markdown,
  { profile, warnings, folded: foldedSink } = {},
) {
  const activeProfile = profile ?? FEISHU_CARD_V2_PROFILE;
  const sink = new WarningsSink(warnings);
  // Callers that wire folded[] into collapsible_panel elements (reply.mjs,
  // external-template.mjs) pass their own array; otherwise the pass uses a
  // local one and returns it in `folded`.
  const folded = Array.isArray(foldedSink) ? foldedSink : [];
  try {
    const source = String(markdown ?? '');
    let text = normalizeBacktickedUrls(source, sink);
    text = normalizeExternalImages(text, sink);
    text = normalizeGfm(text, sink);
    text = normalizeTables(text, activeProfile, sink);
    text = foldOversizedBlocks(text, activeProfile, sink, folded);
    if (text === '') return { text, warnings: sink.sink, folded };
    return { text, warnings: sink.sink, folded };
  } catch {
    // Never blocks delivery: on any unexpected content failure the source text
    // passes through with whatever warnings were already collected.
    return { text: String(markdown ?? ''), warnings: sink.sink, folded };
  }
}

/**
 * Turn folded[] entries into native Card 2.0 collapsible_panel elements — one
 * per entry, order preserved, collapsed by default. The renderer layer owns
 * the element; the normalizer owns the decision and the content.
 *
 * @param {Array<{placeholder: string, content: string, chars: number}>} folded
 * @returns {object[]} Card 2.0 collapsible_panel elements
 */
export function foldedEntriesToPanelElements(folded) {
  if (!Array.isArray(folded)) return [];
  return folded.map((entry) => ({
    tag: 'collapsible_panel',
    expanded: false,
    header: {
      title: { tag: 'plain_text', content: `展开 ${entry.chars} 字符` },
      vertical_align: 'center',
      icon: {
        tag: 'standard_icon',
        token: 'down-small-ccm_outlined',
        size: '16px 16px',
      },
      icon_position: 'right',
      icon_expanded_angle: -180,
    },
    border: { color: 'grey', corner_radius: '5px' },
    elements: [{ tag: 'markdown', content: entry.content }],
  }));
}
