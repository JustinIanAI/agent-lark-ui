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
export const REPLY_UNSTRUCTURED_WARN_CHARS = 1800;
export const FULLWIDTH_PIPE_PSEUDO_TABLE_CODE = 'FULLWIDTH_PIPE_PSEUDO_TABLE';
export const MALFORMED_TABLE_REASONS = Object.freeze({
  missingDelimiterRow: 'missing_delimiter_row',
  delimiterColumnMismatch: 'delimiter_column_mismatch',
  missingDataRows: 'missing_data_rows',
});

const PSEUDO_TABLE_SEPARATORS = new Set(['｜', '│']);
const HEADING_LINE_RE = /^(#{1,6})\s+/;
const APPENDIX_HEADING_RE = /^#{1,6}\s+(附录|appendix)(?:\b|(?=\s|$))/i;
const LIST_ITEM_LINE_RE = /^\s*(?:[-*+]|\d+\.)\s+/;
const BLOCKQUOTE_LINE_RE = /^\s*>/;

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
  LONG_UNSTRUCTURED_MARKDOWN:
    'Break long prose blocks (>1800 chars) with blank lines, headings (##/###), bullet lists, or tables for readability.',
  FULLWIDTH_PIPE_PSEUDO_TABLE:
    'Replace hand-built fullwidth vertical bars with a standard GFM pipe table (ASCII "|" header, delimiter, and data rows; keep it narrow, ideally 3 columns or fewer) or a grouped bullet list.',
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
 * Replace inline code spans with spaces so pipe detection only sees prose.
 * Unpaired trailing backticks are preserved as ordinary text.
 *
 * @param {string} line
 * @returns {string}
 */
function maskInlineCodeSpans(line) {
  let output = '';
  let index = 0;
  while (index < line.length) {
    if (line[index] !== '`') {
      output += line[index];
      index += 1;
      continue;
    }
    let ticks = 0;
    while (index + ticks < line.length && line[index + ticks] === '`') ticks += 1;
    const close = line.indexOf('`'.repeat(ticks), index + ticks);
    if (close === -1) {
      output += line.slice(index);
      break;
    }
    output += ' '.repeat(close + ticks - index);
    index = close + ticks;
  }
  return output;
}

function isFullwidthPipePseudoTableLine(line) {
  const trimmed = line.trim();
  if (trimmed === '') return false;
  if (isHorizontalRule(trimmed) || FOLDED_PLACEHOLDER_RE.test(trimmed)) return false;
  const masked = maskInlineCodeSpans(line);
  // ASCII pipe rows belong to GFM table parsing / MALFORMED_TABLE warnings.
  if (hasUnescapedPipe(masked)) return false;
  let separators = 0;
  const cells = [];
  let current = '';
  for (const char of masked) {
    if (PSEUDO_TABLE_SEPARATORS.has(char)) {
      separators += 1;
      cells.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  cells.push(current.trim());
  if (separators < 2) return false;
  return cells.filter((cell) => cell !== '').length >= 3;
}

function findFullwidthPipePseudoTableLines(markdown) {
  const lines = String(markdown ?? '').split('\n');
  let fence = null;
  let count = 0;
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
    if (isFullwidthPipePseudoTableLine(line)) count += 1;
  }
  return count;
}

/**
 * Detect single-line pseudo-tables built with fullwidth `｜` (U+FF5C) or
 * box-drawing `│` (U+2502) separators outside fences and inline code. A line
 * qualifies only with >= 2 separators and >= 3 non-empty cells, and lines that
 * already use ASCII pipes are left to GFM table validation. Never mutates.
 *
 * @param {unknown} markdown
 * @param {{ field?: string, suggestion?: string }} [options]
 * @returns {{ code: string, message: string, suggestion: string, count: number, field?: string } | null}
 */
export function detectFullwidthPipePseudoTables(markdown, { field = undefined, suggestion = undefined } = {}) {
  const count = findFullwidthPipePseudoTableLines(markdown);
  if (count === 0) return null;
  return {
    code: FULLWIDTH_PIPE_PSEUDO_TABLE_CODE,
    ...(field !== undefined ? { field } : {}),
    message: `Detected ${count} line(s) using 2+ fullwidth or box-drawing vertical bars as pseudo-table separators; content left untouched.`,
    suggestion: suggestion ?? WARNING_SUGGESTIONS.FULLWIDTH_PIPE_PSEUDO_TABLE,
    count,
  };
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

function countUnescapedPipes(line) {
  let count = 0;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '\\') {
      index += 1;
      continue;
    }
    if (char === '|') count += 1;
  }
  return count;
}

function endsWithUnescapedPipe(trimmed) {
  if (!trimmed.endsWith('|')) return false;
  let backslashes = 0;
  for (let index = trimmed.length - 2; index >= 0 && trimmed[index] === '\\'; index -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 0;
}

function isCandidateTableHeader(line) {
  const trimmed = line.trim();
  if (trimmed === '' || isHorizontalRule(trimmed) || FOLDED_PLACEHOLDER_RE.test(trimmed)) {
    return false;
  }
  const pipeCount = countUnescapedPipes(trimmed);
  if (pipeCount === 0) return false;
  return trimmed.startsWith('|') || endsWithUnescapedPipe(trimmed) || pipeCount >= 2;
}

function isTableBodyRow(line) {
  const trimmed = line.trim();
  if (trimmed === '') return false;
  if (!hasUnescapedPipe(line)) return false;
  if (isHorizontalRule(trimmed)) return false;
  if (FOLDED_PLACEHOLDER_RE.test(trimmed)) return false;
  if (matchOpeningFence(line)) return false;
  return true;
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
 * Bounded, deduped warnings sink: one entry per `(code, reason)` pair with a
 * capped count, so distinct reasons under the same code are preserved while a
 * pathological Markdown input can never bloat the payload.
 */
class WarningsSink {
  constructor(sink) {
    this.sink = Array.isArray(sink) ? sink : [];
    /** @type {Map<string, { code: string, reason?: string, message: string, suggestion: string, count: number }>} */
    this.entries = new Map();
  }

  /**
   * @param {string} code
   * @param {string} message
   * @param {{ reason?: string, suggestion?: string, count?: number }} [options]
   */
  add(code, message, { reason = undefined, suggestion = undefined, count = 1 } = {}) {
    const increment = Number.isInteger(count) && count > 0 ? count : 1;
    const key = reason !== undefined ? `${code}\0${reason}` : code;
    const existing = this.entries.get(key);
    if (!existing) {
      const entry = {
        code,
        ...(reason !== undefined ? { reason } : {}),
        message,
        suggestion: suggestion ?? WARNING_SUGGESTIONS[code] ?? 'Adjust the Markdown construct.',
        count: Math.min(increment, MAX_WARNINGS_PER_CODE),
      };
      this.entries.set(key, entry);
      this.sink.push(entry);
    } else {
      existing.count = Math.min(existing.count + increment, MAX_WARNINGS_PER_CODE);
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

/**
 * Return line indexes that belong to a valid pipe table (header, delimiter,
 * and data rows) inside an outside-fence chunk. Mirrors the table recognition
 * used by the renderer so `<br>` normalization keeps table rows intact.
 *
 * @param {string[]} lines
 * @returns {Set<number>}
 */
function collectPipeTableLineIndexes(lines) {
  const indexes = new Set();
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    const trimmed = line.trim();
    if (trimmed === '' || isHorizontalRule(trimmed) || FOLDED_PLACEHOLDER_RE.test(trimmed) || !hasUnescapedPipe(line)) {
      index += 1;
      continue;
    }
    const headerCells = splitTableRow(line);
    if (headerCells.length === 0) {
      index += 1;
      continue;
    }
    const next = lines[index + 1];
    const alignments = next !== undefined ? parseDelimiterRow(next, headerCells.length) : null;
    if (!alignments) {
      index += 1;
      continue;
    }
    let cursor = index + 2;
    const bodyIndexes = [];
    while (cursor < lines.length && isTableBodyRow(lines[cursor])) {
      bodyIndexes.push(cursor);
      cursor += 1;
    }
    // Mirror the renderer's tryParseTable: a header + delimiter row without
    // at least one data row is not a rendered table, so its <br> tags must
    // keep the outside-table newline treatment.
    if (bodyIndexes.length > 0) {
      indexes.add(index);
      indexes.add(index + 1);
      for (const bodyIndex of bodyIndexes) indexes.add(bodyIndex);
    }
    index = cursor;
  }
  return indexes;
}

function normalizeGfm(text, sink) {
  return mapOutsideFences(text, (chunk) => {
    const lines = chunk.split('\n');
    const tableRowIndexes = collectPipeTableLineIndexes(lines);
    let output = lines
      .map((line, index) => {
        const inTableRow = tableRowIndexes.has(index);
        return line.replace(BR_TAG_RE, () => {
          if (inTableRow) {
            sink.add('GFM_NORMALIZED', 'Converted <br> tag in a table cell to a space');
            return ' ';
          }
          sink.add('GFM_NORMALIZED', 'Converted <br> tag to a newline');
          return '\n';
        });
      })
      .join('\n');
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
    const trimmed = line.trim();
    if (trimmed === '' || isHorizontalRule(trimmed) || FOLDED_PLACEHOLDER_RE.test(trimmed)) continue;
    if (!hasUnescapedPipe(line)) continue;
    const headerCells = splitTableRow(line);
    if (headerCells.length === 0) continue;

    const next = lines[index + 1];
    const alignments = next !== undefined ? parseDelimiterRow(next, headerCells.length) : null;
    if (alignments) {
      let cursor = index + 2;
      while (cursor < lines.length && isTableBodyRow(lines[cursor])) {
        cursor += 1;
      }
      const dataRowCount = cursor - (index + 2);
      if (dataRowCount === 0) {
        if (isCandidateTableHeader(line)) {
          sink.add(
            'MALFORMED_TABLE',
            `Pipe table has a ${headerCells.length}-column header and delimiter row but no data rows`,
            {
              reason: MALFORMED_TABLE_REASONS.missingDataRows,
              suggestion: 'Add at least one data row after the delimiter row, or render the content as plain text.',
            },
          );
        }
        index += 1;
        continue;
      }

      if (headerCells.length > maxColumns) {
        sink.add(
          'WIDE_TABLE_DEGRADED',
          `Pipe table has ${headerCells.length} columns (over the profile limit ${maxColumns})`,
        );
      }

      for (let rowIndex = index + 2; rowIndex < cursor; rowIndex += 1) {
        const cells = splitTableRow(lines[rowIndex]);
        if (cells.length !== headerCells.length) {
          // Non-mutating contract: never pad, merge, or rewrite cells, so
          // `\|` escapes and cell boundaries are never destroyed by a repair
          // rewrite; the renderer owns display-time row normalization. Table
          // cell `<br>` normalization still applies above.
          sink.add(
            'MALFORMED_TABLE',
            `Pipe table row has ${cells.length} cells, header has ${headerCells.length}; left untouched`,
          );
        }
      }
      index = cursor - 1;
      continue;
    }

    if (!isCandidateTableHeader(line) || parseDelimiterRow(line) !== null || next === undefined) {
      continue;
    }

    const mismatchedDelimiter = parseDelimiterRow(next);
    if (mismatchedDelimiter !== null) {
      sink.add(
        'MALFORMED_TABLE',
        `Pipe table delimiter row has ${mismatchedDelimiter.length} columns, header has ${headerCells.length}`,
        {
          reason: MALFORMED_TABLE_REASONS.delimiterColumnMismatch,
          suggestion: 'Match the pipe-table delimiter row column count to the header row.',
        },
      );
      let cursor = index + 2;
      while (cursor < lines.length && isTableBodyRow(lines[cursor])) {
        cursor += 1;
      }
      index = cursor - 1;
      continue;
    }

    if (isTableBodyRow(next)) {
      sink.add('MALFORMED_TABLE', `Pipe table header (${headerCells.length} columns) is missing a delimiter row`, {
        reason: MALFORMED_TABLE_REASONS.missingDelimiterRow,
        suggestion: 'Add a GFM delimiter row (for example, | --- | --- |) beneath the header row.',
      });
      let cursor = index + 2;
      while (cursor < lines.length && isTableBodyRow(lines[cursor])) {
        cursor += 1;
      }
      index = cursor - 1;
    }
  }
  return lines.join('\n');
}

function warnFullwidthPipePseudoTables(text, sink) {
  const count = findFullwidthPipePseudoTableLines(text);
  if (count === 0) return;
  sink.add(
    FULLWIDTH_PIPE_PSEUDO_TABLE_CODE,
    `Detected ${count} line(s) using 2+ fullwidth or box-drawing vertical bars as pseudo-table separators; content left untouched.`,
    { count },
  );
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

/**
 * Split text into content blocks and blank-line gaps without splitting through
 * fenced code blocks, preserving every byte of the original separators.
 *
 * @param {string} text
 * @returns {Array<{ kind: 'content' | 'gap', lines: string[] }>}
 */
function splitOutsideFenceBlocks(text) {
  const lines = text.split('\n');
  /** @type {Array<{ kind: 'content' | 'gap', lines: string[] }>} */
  const segments = [];
  let fence = null;
  let current = [];
  const flushContent = () => {
    if (current.length > 0) {
      segments.push({ kind: 'content', lines: current });
      current = [];
    }
  };
  for (const line of lines) {
    if (fence) {
      current.push(line);
      if (isClosingFence(line, fence)) fence = null;
      continue;
    }
    const opened = matchOpeningFence(line);
    if (opened) {
      current.push(line);
      fence = opened;
      continue;
    }
    if (line.trim() === '') {
      flushContent();
      const last = segments[segments.length - 1];
      if (last && last.kind === 'gap') {
        last.lines.push(line);
      } else {
        segments.push({ kind: 'gap', lines: [line] });
      }
      continue;
    }
    current.push(line);
  }
  flushContent();
  return segments;
}

function foldOversizedBlocks(text, profile, sink, folded) {
  const limit = profile.max_block_markdown;
  if (text.length <= limit) return text;
  const segments = splitOutsideFenceBlocks(text);
  const outputLines = [];
  for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex += 1) {
    const segment = segments[segmentIndex];
    if (segment.kind === 'gap') {
      outputLines.push(...segment.lines);
      continue;
    }
    const rawBlock = segment.lines.join('\n');
    // In CRLF input the line-ending `\r` of the last content line remains on
    // that line because lines split on `\n`; keep it on the replacement
    // placeholder line instead of folding it into the panel content.
    const carriesTrailingCr = rawBlock.endsWith('\r') && segmentIndex + 1 < segments.length;
    const block = carriesTrailingCr ? rawBlock.slice(0, -1) : rawBlock;
    if (block.length <= limit) {
      outputLines.push(...segment.lines);
      continue;
    }
    // P1-1: never fold content around an already folded placeholder — doing
    // so would bury the literal placeholder comment inside the new panel
    // and orphan the original folded entry. Literal placeholder text inside a
    // fenced code block is ordinary code content and must not block folding.
    if (containsFoldedPlaceholder(segment.lines)) {
      outputLines.push(...segment.lines);
      continue;
    }
    const placeholder = `<!-- folded: ${block.length} chars -->`;
    folded.push({
      placeholder,
      content: block,
      chars: block.length,
    });
    sink.add('OVERSIZED_BLOCK_FOLDED', `Folded a ${block.length}-character Markdown block`);
    outputLines.push(carriesTrailingCr ? `${placeholder}\r` : placeholder);
  }
  return outputLines.join('\n');
}

/**
 * Emit non-blocking `LONG_UNSTRUCTURED_MARKDOWN` warnings for contiguous
 * outside-fence plain-prose blocks exceeding `warnChars` characters without
 * structural breaks (blank lines, headings, lists, tables, blockquotes, HRs,
 * fenced code blocks, or folded placeholders). Never mutates `text`.
 *
 * @param {string} text
 * @param {WarningsSink} sink
 * @param {{ warnChars?: number }} [options]
 */
function warnUnstructuredLongBlocks(text, sink, { warnChars = REPLY_UNSTRUCTURED_WARN_CHARS } = {}) {
  const limit = Number.isInteger(warnChars) && warnChars > 0 ? warnChars : REPLY_UNSTRUCTURED_WARN_CHARS;
  const lines = String(text ?? '').split('\n');
  let fence = null;
  let prose = [];

  const flush = () => {
    if (prose.length === 0) return;
    const block = prose.join('\n');
    prose = [];
    if (block.length > limit) {
      sink.add(
        'LONG_UNSTRUCTURED_MARKDOWN',
        `Unstructured prose block is ${block.length} characters (over the ${limit}-character readability threshold); kept content untouched.`,
      );
    }
  };

  for (const line of lines) {
    if (fence) {
      if (isClosingFence(line, fence)) fence = null;
      continue;
    }
    const opened = matchOpeningFence(line);
    if (opened) {
      flush();
      fence = opened;
      continue;
    }
    const trimmed = line.trim();
    if (
      trimmed === '' ||
      FOLDED_PLACEHOLDER_RE.test(trimmed) ||
      isHorizontalRule(trimmed) ||
      HEADING_LINE_RE.test(trimmed) ||
      LIST_ITEM_LINE_RE.test(line) ||
      BLOCKQUOTE_LINE_RE.test(line) ||
      hasUnescapedPipe(line)
    ) {
      flush();
      continue;
    }
    prose.push(line);
  }
  flush();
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
    warnFullwidthPipePseudoTables(text, sink);
    text = foldLongReplyBlocks(text, {
      warnings: sink.sink,
      folded,
    }).text;
    text = foldOversizedBlocks(text, activeProfile, sink, folded);
    warnUnstructuredLongBlocks(text, sink);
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
    const key = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (panelByPlaceholder.has(key)) {
      if (currentLines.length > 0) {
        elements.push({ tag: 'markdown', content: currentLines.join('\n') });
        currentLines = [];
      }
      elements.push(panelByPlaceholder.get(key));
    } else {
      currentLines.push(line);
    }
  }
  if (currentLines.length > 0) {
    elements.push({ tag: 'markdown', content: currentLines.join('\n') });
  }
  return elements;
}
