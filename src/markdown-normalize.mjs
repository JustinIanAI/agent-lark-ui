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

import { FEISHU_CARD_V2_PROFILE, resolveTableProfile } from './im-capability.mjs';
import { isClosingFence, matchOpeningFence } from './internal/markdown-fence.mjs';
import { isHttpUrl } from './internal/utils.mjs';

export const FOLDED_PLACEHOLDER_RE = /^<!-- folded: (\d+) chars -->$/;
export const REPLY_FOLD_MIN_BYTES = 2048;

const HEADING_LINE_RE = /^(#{1,6})\s+/;
const APPENDIX_HEADING_RE = /^#{1,6}\s+(附录|appendix)(?:\b|(?=\s|$))/i;

const MAX_WARNINGS_PER_CODE = 100;

const BACKTICKED_SPAN_RE = /`([^`\n]+)`/g;
const IMG_TAG_RE = /<img\b[^>]*>/gi;
const BR_TAG_RE = /<br\s*\/?>/gi;
const TASK_DONE_RE = /^- \[x\] /gm;
const TASK_TODO_RE = /^- \[ \] /gm;

const WARNING_SUGGESTIONS = Object.freeze({
  BACKTICKED_URL: 'Remove the backticks around bare URLs so Feishu autolinks them.',
  MALFORMED_TABLE: 'Align every pipe-table row with the header column count.',
  WIDE_TABLE_DEGRADED: 'Keep wide tables as Markdown; Feishu native tables cap columns.',
  EXTERNAL_IMAGE_UNSUPPORTED: 'Use Card 2.0 img_key elements; external image URLs cannot render.',
  GFM_NORMALIZED: 'GFM task-list markers and <br> tags were normalized for Feishu.',
  OVERSIZED_BLOCK_FOLDED: 'Oversized Markdown block folded into a collapsible panel.',
});

const DELIMITER_CELL_RE = /^(:?)(-+)(:?)$/;

export function hasUnescapedPipe(line) {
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

/**
 * Split one Markdown table row into trimmed cells, honoring `\|` escapes and
 * optional leading/trailing pipes. Linear scan; no regex backtracking.
 */
export function splitTableRow(line) {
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
  return cells.length > 0 && cells.every((cell) => DELIMITER_CELL_RE.test(cell));
}

export function parseDelimiterRow(line, expectedColumns) {
  if (!hasUnescapedPipe(line)) return null;
  const cells = splitTableRow(line);
  if (cells.length === 0 || (expectedColumns !== undefined && cells.length !== expectedColumns)) {
    return null;
  }
  const alignments = [];
  for (const cell of cells) {
    const match = DELIMITER_CELL_RE.exec(cell);
    if (!match) return null;
    const [, leading, , trailing] = match;
    if (leading && trailing) alignments.push('center');
    else if (trailing) alignments.push('right');
    else alignments.push('left');
  }
  return alignments;
}

export function isHorizontalRule(line) {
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

/**
 * Apply `transform` only to contiguous text segments outside CommonMark
 * fenced code blocks (` ``` ` and `~~~`), keeping fenced blocks verbatim.
 *
 * @param {string} text
 * @param {(chunk: string) => string} transform
 * @returns {string}
 */
function mapOutsideFences(text, transform) {
  const lines = text.split('\n');
  const output = [];
  let buffer = [];
  let fence = null;

  const flushBuffer = () => {
    if (buffer.length > 0) {
      output.push(transform(buffer.join('\n')));
      buffer = [];
    }
  };

  for (const line of lines) {
    if (fence) {
      output.push(line);
      if (isClosingFence(line, fence)) fence = null;
      continue;
    }
    const opened = matchOpeningFence(line);
    if (opened) {
      flushBuffer();
      fence = opened;
      output.push(line);
      continue;
    }
    buffer.push(line);
  }
  flushBuffer();
  return output.join('\n');
}

function normalizeBacktickedUrls(text, sink) {
  return mapOutsideFences(text, (chunk) =>
    chunk.replace(BACKTICKED_SPAN_RE, (match, inner) => {
      if (!isHttpUrl(inner)) return match;
      sink.add('BACKTICKED_URL', `Unwrapped backticked URL "${inner}"`);
      return inner;
    }),
  );
}

function normalizeExternalImages(text, sink) {
  return mapOutsideFences(text, (chunk) =>
    chunk.replace(IMG_TAG_RE, (match) => {
      sink.add('EXTERNAL_IMAGE_UNSUPPORTED', `Dropped external image tag "${match.slice(0, 64)}"`);
      return '';
    }),
  );
}

function normalizeGfm(text, sink) {
  return mapOutsideFences(text, (chunk) => {
    let output = chunk.replace(BR_TAG_RE, () => {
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
  });
}

function normalizeTables(text, profile, sink) {
  const lines = text.split('\n');
  const maxColumns = resolveTableProfile(profile).hard_limits.max_columns;
  let fence = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (fence) {
      if (isClosingFence(line, fence)) fence = null;
      continue;
    }
    const opened = matchOpeningFence(line);
    if (opened) {
      fence = opened;
      continue;
    }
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
      if (row.trim() === '' || !hasUnescapedPipe(row) || isHorizontalRule(row) || matchOpeningFence(row)) break;
      const cells = splitTableRow(row);
      if (cells.length !== headerCells.length) {
        sink.add('MALFORMED_TABLE', `Pipe table row has ${cells.length} cells, header has ${headerCells.length}`);
        const repaired = cells.slice(0, headerCells.length);
        while (repaired.length < headerCells.length) repaired.push('');
        if (cells.length > headerCells.length) {
          repaired[headerCells.length - 1] = cells.slice(headerCells.length - 1).join(' | ');
        }
        lines[cursor] = `| ${repaired.join(' | ')} |`;
      }
      cursor += 1;
    }
    index = cursor - 1;
  }
  return lines.join('\n');
}

/**
 * Long-reply pre-fold pass (UX-007): fold fenced code blocks and appendix
 * sections over `REPLY_FOLD_MIN_BYTES` UTF-8 bytes into existing folded[]
 * entries (which downstream renders as collapsed collapsible_panel elements).
 * Best-effort and non-throwing: malformed Markdown passes through unchanged.
 *
 * @param {unknown} markdown
 * @param {{minBytes?: number, warnings?: object[], folded?: object[]}} [options]
 * @returns {{text: string, folded: object[], warnings: object[]}}
 */
export function foldLongReplyBlocks(
  markdown,
  { minBytes = REPLY_FOLD_MIN_BYTES, warnings = undefined, folded = undefined } = {},
) {
  const source = String(markdown ?? '');
  const warningList = Array.isArray(warnings) ? warnings : [];
  const foldedList = Array.isArray(folded) ? folded : [];
  const limit = Number.isInteger(minBytes) && minBytes > 0 ? minBytes : REPLY_FOLD_MIN_BYTES;
  try {
    const lines = source.split('\n');
    const afterCode = [];
    let index = 0;
    while (index < lines.length) {
      const line = lines[index];
      const opened = matchOpeningFence(line);
      if (opened) {
        let cursor = index + 1;
        while (cursor < lines.length && !isClosingFence(lines[cursor], opened)) {
          cursor += 1;
        }
        const end = cursor < lines.length ? cursor + 1 : lines.length;
        const block = lines.slice(index, end).join('\n');
        const bytes = Buffer.byteLength(block, 'utf8');
        if (bytes > limit) {
          const chars = block.length;
          const placeholder = `<!-- folded: ${chars} chars -->`;
          foldedList.push({ placeholder, content: block, chars, bytes, kind: 'code' });
          warningList.push({
            code: 'LONG_REPLY_BLOCK_FOLDED',
            bytes,
            chars,
            kind: 'code',
            message: `Folded long code block (${bytes} bytes)`,
          });
          afterCode.push(placeholder);
        } else {
          afterCode.push(...lines.slice(index, end));
        }
        index = end;
        continue;
      }
      afterCode.push(line);
      index += 1;
    }

    const output = [];
    index = 0;
    while (index < afterCode.length) {
      const line = afterCode[index];
      const opened = matchOpeningFence(line);
      if (opened) {
        let cursor = index + 1;
        while (cursor < afterCode.length && !isClosingFence(afterCode[cursor], opened)) {
          cursor += 1;
        }
        const end = cursor < afterCode.length ? cursor + 1 : afterCode.length;
        output.push(...afterCode.slice(index, end));
        index = end;
        continue;
      }
      if (APPENDIX_HEADING_RE.test(line)) {
        const heading = HEADING_LINE_RE.exec(line);
        const level = heading ? heading[1].length : 1;
        let end = index + 1;
        while (end < afterCode.length) {
          const candidate = afterCode[end];
          const nestedFence = matchOpeningFence(candidate);
          if (nestedFence) {
            let cursor = end + 1;
            while (cursor < afterCode.length && !isClosingFence(afterCode[cursor], nestedFence)) {
              cursor += 1;
            }
            end = cursor < afterCode.length ? cursor + 1 : afterCode.length;
            continue;
          }
          const nextHeading = HEADING_LINE_RE.exec(candidate);
          if (nextHeading && nextHeading[1].length <= level) break;
          end += 1;
        }
        let contentEnd = end;
        while (contentEnd > index + 1 && afterCode[contentEnd - 1].trim() === '') {
          contentEnd -= 1;
        }
        const sectionLines = afterCode.slice(index, contentEnd);
        const section = sectionLines.join('\n');
        const bytes = Buffer.byteLength(section, 'utf8');
        // P1-1: code blocks fold first. If this appendix contains one of those
        // placeholders, folding the appendix would nest a literal placeholder
        // inside the appendix panel and lose the code block; keep the
        // appendix inline instead ("never fold content inside an already
        // folded placeholder").
        if (bytes > limit && containsFoldedPlaceholder(sectionLines)) {
          output.push(line);
          index += 1;
          continue;
        }
        if (bytes > limit) {
          const chars = section.length;
          const placeholder = `<!-- folded: ${chars} chars -->`;
          foldedList.push({
            placeholder,
            content: section,
            chars,
            bytes,
            kind: 'appendix',
          });
          warningList.push({
            code: 'LONG_REPLY_BLOCK_FOLDED',
            bytes,
            chars,
            kind: 'appendix',
            message: `Folded long appendix section (${bytes} bytes)`,
          });
          output.push(placeholder);
          output.push(...afterCode.slice(contentEnd, end));
          index = end;
          continue;
        }
      }
      output.push(line);
      index += 1;
    }
    return { text: output.join('\n'), folded: foldedList, warnings: warningList };
  } catch {
    return { text: source, folded: foldedList, warnings: warningList };
  }
}

function containsFoldedPlaceholder(lines) {
  let fence = null;
  for (const line of lines) {
    if (fence) {
      if (isClosingFence(line, fence)) fence = null;
      continue;
    }
    const opened = matchOpeningFence(line);
    if (opened) {
      fence = opened;
      continue;
    }
    if (FOLDED_PLACEHOLDER_RE.test(line.trim())) return true;
  }
  return false;
}

function foldOversizedBlocks(text, profile, sink, folded) {
  const limit = profile.max_block_markdown;
  if (text.length <= limit) return text;
  const blocks = text.split(/\n{2,}/);
  const output = blocks
    .map((block) => {
      if (block.length <= limit) return block;
      // P1-1: never fold content around an already folded placeholder — doing
      // so would bury the literal placeholder comment inside the new panel
      // and orphan the original folded entry.
      if (block.split('\n').some((line) => FOLDED_PLACEHOLDER_RE.test(line.trim()))) {
        return block;
      }
      const placeholder = `<!-- folded: ${block.length} chars -->`;
      folded.push({
        placeholder,
        content: block,
        chars: block.length,
      });
      sink.add('OVERSIZED_BLOCK_FOLDED', `Folded a ${block.length}-character Markdown block`);
      return placeholder;
    })
    .join('\n\n');
  return output;
}

/**
 * Thin, non-blocking UX-005 normalization pass.
 *
 * @param {unknown} markdown source Markdown
 * @param {{profile?: object, warnings?: object[], folded?: object[]}} [options]
 * @returns {{text: string, warnings: object[], folded: object[]}}
 */
export function normalizeMarkdownForCard(
  markdown,
  { profile = undefined, warnings = undefined, folded: foldedSink = undefined } = {},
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
    text = foldLongReplyBlocks(text, {
      warnings: sink.sink,
      folded,
    }).text;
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

/**
 * Split a markdown string on newlines, replace exact folded-placeholder lines
 * with their corresponding `collapsible_panel` elements, and regroup adjacent
 * text lines into `{ tag: 'markdown', content }` elements.
 *
 * When `folded` is empty or no line matches a placeholder, returns a single
 * `{ tag: 'markdown', content: markdown }` element.
 *
 * @param {string} markdown
 * @param {Array<{placeholder: string, content: string, chars: number}> | Map<string, object>} folded
 * @returns {object[]} Card 2.0 elements (`markdown` and `collapsible_panel`)
 */
export function substituteFoldedMarkdown(markdown, folded) {
  /** @type {Map<string, object> | null} */
  let panelByPlaceholder = null;
  if (folded instanceof Map) {
    panelByPlaceholder = folded;
  } else if (Array.isArray(folded) && folded.length > 0) {
    const panels = foldedEntriesToPanelElements(folded);
    panelByPlaceholder = new Map(folded.map((entry, index) => [entry.placeholder, panels[index]]));
  }
  if (!panelByPlaceholder || panelByPlaceholder.size === 0) {
    return [{ tag: 'markdown', content: markdown }];
  }

  const lines = markdown.split('\n');
  const elements = [];
  let currentLines = [];
  for (const line of lines) {
    if (panelByPlaceholder.has(line)) {
      if (currentLines.length > 0) {
        elements.push({ tag: 'markdown', content: currentLines.join('\n') });
        currentLines = [];
      }
      elements.push(panelByPlaceholder.get(line));
    } else {
      currentLines.push(line);
    }
  }
  if (currentLines.length > 0) {
    elements.push({ tag: 'markdown', content: currentLines.join('\n') });
  }
  return elements;
}
