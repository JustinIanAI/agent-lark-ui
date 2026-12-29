/**
 * Pure Markdown parsing, heading promotion, table segmentation, text chunking,
 * and Card 2.0 header resolution for outbound replies.
 *
 * Pure `card-rendering` module: zero filesystem I/O, zero `.env` reads, zero
 * `src/config.mjs` or `src/cli-helpers.mjs` imports.
 */

import { OFFICIAL_CARD_HEADER_COLORS, headerTemplateForIntent } from '../im-capability.mjs';
import { UsageError } from '../internal/errors.mjs';
import { isClosingFence, matchOpeningFence } from '../internal/markdown-fence.mjs';
import { hasUnescapedPipe, isHorizontalRule, parseDelimiterRow, splitTableRow } from '../markdown-normalize.mjs';

/**
 * Conservative per-message character cap. Feishu's content limit is about
 * 30 KB; CJK characters can take 3 bytes each, so 8000 characters stays under
 * the limit with room for JSON escaping and card markup.
 */
export const MAX_MESSAGE_CHARS = 8000;
export const MAX_REPLY_TITLE_LENGTH = 200;
export const REPLY_HEADER_TEMPLATES = OFFICIAL_CARD_HEADER_COLORS;
export const DEFAULT_HEADER_TEMPLATE = 'blue';
export const FALLBACK_CARD_TITLE = '通知';

const MAX_FALLBACK_TITLE_UNITS = 40;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const TITLE_CONTROL_RE = /[\u0000-\u001f\u007f]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const CELL_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const MAX_TABLE_DISPLAY_NAME_LENGTH = 200;
const MAX_TABLE_CELL_LENGTH = 10_000;

/**
 * Single-line ATX heading: 1-3 leading `#` followed by non-empty text.
 * `####+` deep headings are not promoted (they stay body Markdown).
 * Per CommonMark, a trailing `#` sequence is a closing sequence ONLY when
 * preceded by whitespace — `# C#` keeps its content hash, `# Title ###`
 * strips the closing ` ###`.
 */
const ATX_HEADING_RE = /^( {0,3})(#{1,3})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;

const COMMONMARK_ESCAPABLE = new Set('!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~'.split(''));
const WORD_EDGE_RE = /[\p{L}\p{N}_]/u;

const IMPLICIT_TITLE_FALLBACK_WARNING = {
  code: 'IMPLICIT_TITLE_FALLBACK',
  message:
    'Card 2.0 reply had no --title and no leading Markdown heading; derived a fallback header title so delivery was not blocked.',
  suggestion:
    'Pass --title "<title>" --template <color> (or start the Markdown with a #/## heading) to control the card header explicitly.',
};

function buildTitleHeadingMismatchWarning(explicitTitle, headingTitle) {
  return {
    code: 'TITLE_HEADING_MISMATCH',
    message: `Explicit --title "${explicitTitle}" does not match leading Markdown heading "${headingTitle}"; kept the body heading untouched.`,
    suggestion:
      'Align --title with the leading heading, omit --title to promote the heading, or use a lower-level heading (##/###) in the body.',
  };
}

function buildMultipleH1HeadingsWarning({ sourceH1Count, hasHeader }) {
  const message =
    sourceH1Count >= 2
      ? `Markdown contains ${sourceH1Count} top-level (#) headings outside fenced code blocks; kept body headings untouched.`
      : 'Card 2.0 reply has a card header while a top-level (#) heading remains in the body; kept the body heading untouched.';
  return {
    code: 'MULTIPLE_H1_HEADINGS',
    message,
    suggestion: hasHeader
      ? 'Use a single leading # heading (or --title) for the card header and demote body section headings to ## or ###.'
      : 'Keep at most one top-level # heading and use ## or ### for subsections.',
  };
}

/**
 * Scan outside-fence ATX headings (levels 1-3) in `markdown`, ignoring lines
 * inside CommonMark fenced code blocks (` ``` ` or `~~~`).
 *
 * @param {string} markdown
 * @returns {Array<{ level: number, text: string, lineIndex: number }>}
 */
function scanOutsideFenceAtxHeadings(markdown) {
  const source = String(markdown ?? '').replace(/\r\n?/g, '\n');
  const lines = source.split('\n');
  const headings = [];
  let fence = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (fence) {
      if (isClosingFence(line, fence)) fence = null;
      continue;
    }
    const opened = matchOpeningFence(line);
    if (opened) {
      fence = opened;
      continue;
    }
    const match = ATX_HEADING_RE.exec(line);
    if (!match) continue;
    const text = stripInlineMarkdown(match[3]).trim();
    if (text === '') continue;
    headings.push({ level: match[2].length, text, lineIndex: i });
  }

  return headings;
}

function countOutsideFenceH1(markdown) {
  let count = 0;
  for (const heading of scanOutsideFenceAtxHeadings(markdown)) {
    if (heading.level === 1) count += 1;
  }
  return count;
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * Slice a title down to a UTF-16-unit budget without ever emitting an
 * unpaired surrogate (a lone high surrogate before the ` (i/N)` suffix would
 * render as U+FFFD in Feishu). The budget is counted in UTF-16 code units
 * (a surrogate pair counts as 2); a trailing high surrogate is dropped.
 *
 * @param {string} title
 * @param {number} maxUtf16Units
 * @returns {string}
 */
export function truncateTitleUtf16Safe(title, maxUtf16Units) {
  if (title.length <= maxUtf16Units) return title;
  let cut = title.slice(0, maxUtf16Units);
  const lastUnit = cut.charCodeAt(cut.length - 1);
  if (isHighSurrogate(lastUnit)) cut = cut.slice(0, -1);
  return cut;
}

/**
 * Strip common inline Markdown wrappers so a promoted heading becomes
 * visible plain text for Feishu Card 2.0 `plain_text` header content:
 * `**bold**`, `__bold__`, `*italic*`, `_italic_`, `` `code` ``, `~~strike~~`.
 *
 * Zero-sentinel token scanner (no placeholder strings at all): the raw text
 * is lexed left-to-right into typed segments — matching-length backtick
 * code spans (CommonMark: inner leading/trailing space stripped when the
 * content is not all spaces) and full CommonMark ASCII punctuation backslash
 * escapes become opaque `literal` segments; everything else is `text`. A
 * delimiter matcher then runs over an atomic unit array where each literal
 * segment is ONE opaque unit that can never open or close emphasis, so
 * emphasis wrapping literals (`**\`code\`**`) is handled cleanly. `_`/`__`
 * flanking is Unicode-aware (intraword `中文_foo_中文` is never stripped).
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function stripInlineMarkdown(raw) {
  const text = String(raw ?? '');
  const segments = [];
  let i = 0;
  const n = text.length;
  let textBuf = '';

  const pushText = () => {
    if (textBuf !== '') {
      segments.push({ type: 'text', value: textBuf });
      textBuf = '';
    }
  };
  const pushLiteral = (value) => {
    pushText();
    segments.push({ type: 'literal', value });
  };

  while (i < n) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < n && COMMONMARK_ESCAPABLE.has(text[i + 1])) {
      pushLiteral(text[i + 1]);
      i += 2;
      continue;
    }
    if (ch === '`') {
      let run = 0;
      while (i + run < n && text[i + run] === '`') run += 1;
      let j = i + run;
      let close = -1;
      while (j < n) {
        if (text[j] === '`') {
          let k = 0;
          while (j + k < n && text[j + k] === '`') k += 1;
          if (k === run) {
            close = j;
            break;
          }
          j += k;
        } else {
          j += 1;
        }
      }
      if (close === -1) {
        pushLiteral('`'.repeat(run));
        i += run;
        continue;
      }
      let inner = text.slice(i + run, close);
      if (inner.length >= 2 && inner[0] === ' ' && inner[inner.length - 1] === ' ' && inner.trim() !== '') {
        inner = inner.slice(1, -1);
      }
      pushLiteral(inner);
      i = close + run;
      continue;
    }
    textBuf += ch;
    i += 1;
  }
  pushText();

  const units = [];
  for (const segment of segments) {
    if (segment.type === 'literal') {
      units.push({ text: segment.value, literal: true });
    } else {
      for (const ch of segment.value) {
        units.push({ text: ch, literal: false });
      }
    }
  }

  const output = [];
  const isDelimiter = (index, run) => {
    if (index + run > units.length) return false;
    for (let k = 0; k < run; k += 1) {
      const unit = units[index + k];
      if (unit.literal || (unit.text !== '*' && unit.text !== '_' && unit.text !== '~')) {
        return false;
      }
      if (unit.text !== units[index].text) return false;
    }
    return true;
  };

  let u = 0;
  while (u < units.length) {
    const unit = units[u];
    if (unit.literal) {
      output.push(unit.text);
      u += 1;
      continue;
    }
    if (unit.text === '*' || unit.text === '_' || unit.text === '~') {
      const run = isDelimiter(u, 2) ? 2 : 1;
      if (unit.text === '_') {
        const prevWord = u > 0 && !units[u - 1].literal && WORD_EDGE_RE.test(units[u - 1].text);
        if (prevWord) {
          output.push(unit.text);
          u += 1;
          continue;
        }
      }
      let v = u + run;
      let close = -1;
      while (v < units.length) {
        if (!isDelimiter(v, run)) {
          v += 1;
          continue;
        }
        if (units[v].text === '_') {
          const nextWord = v + run < units.length && !units[v + run].literal && WORD_EDGE_RE.test(units[v + run].text);
          if (nextWord) {
            v += 1;
            continue;
          }
        }
        close = v;
        break;
      }
      if (close === -1) {
        output.push(unit.text);
        u += 1;
        continue;
      }
      const content = units
        .slice(u + run, close)
        .map((inner) => inner.text)
        .join('');
      if (content !== '') output.push(content);
      u = close + run;
      continue;
    }
    output.push(unit.text);
    u += 1;
  }

  return output.join('');
}

/** Collapse whitespace and trim a plain-text (already unformatted) value. */
function normalizePlainText(value) {
  return String(value ?? '')
    .trim()
    .replace(/\s+/g, ' ');
}

/**
 * Inspect the first non-empty line of `markdown`.
 *
 * If it is a single-line ATX heading outside any fenced code block, return
 * `{ title, body }` with the heading text promoted into `title` (escapes
 * unescaped and inline Markdown stripped to visible plain text) and the
 * heading line plus any immediately following blank line stripped from the
 * body. Returns `null` when there is no promotable leading heading (including
 * when the first non-empty line opens a fenced code block).
 *
 * @param {unknown} markdown
 * @returns {{ title: string, body: string } | null}
 */
export function extractLeadingCardHeading(markdown) {
  const source = String(markdown ?? '').replace(/\r\n?/g, '\n');
  const lines = source.split('\n');
  let index = 0;
  while (index < lines.length && lines[index].trim() === '') index += 1;
  if (index >= lines.length) return null;

  const first = lines[index];
  const match = ATX_HEADING_RE.exec(first);
  if (!match) return null;
  const title = stripInlineMarkdown(match[3]).trim();
  if (title === '') return null;

  const bodyLines = lines.slice(index + 1);
  if (bodyLines[0]?.trim() === '') bodyLines.shift();
  return { title, body: bodyLines.join('\n') };
}

export { isClosingFence, matchOpeningFence };

function sanitizeTableDisplayName(value, index) {
  const sanitized = value.replace(CELL_CONTROL_RE, ' ').trim();
  if (sanitized === '') return `Column ${index + 1}`;
  return sanitized.slice(0, MAX_TABLE_DISPLAY_NAME_LENGTH);
}

function sanitizeTableCell(value) {
  return value.replace(CELL_CONTROL_RE, ' ').slice(0, MAX_TABLE_CELL_LENGTH);
}

function normalizeTableRow(cells, columnCount) {
  const output = cells.slice(0, columnCount);
  while (output.length < columnCount) output.push('');
  if (cells.length > columnCount) {
    output[columnCount - 1] = cells.slice(columnCount - 1).join(' | ');
  }
  return output.map(sanitizeTableCell);
}

/**
 * @param {string[]} lines
 * @param {number} start
 * @returns {{ spec: { columns: object[], rows: object[] }, nextIndex: number } | null}
 */
export function tryParseTable(lines, start) {
  if (start + 2 >= lines.length) return null;
  const headerLine = lines[start];
  if (!hasUnescapedPipe(headerLine)) return null;
  const headerCells = splitTableRow(headerLine);
  if (headerCells.length === 0) return null;

  const alignments = parseDelimiterRow(lines[start + 1], headerCells.length);
  if (!alignments) return null;

  const rawRows = [];
  let cursor = start + 2;
  while (cursor < lines.length) {
    const line = lines[cursor];
    if (line.trim() === '') break;
    if (!hasUnescapedPipe(line)) break;
    if (isHorizontalRule(line)) break;
    if (matchOpeningFence(line)) break;
    rawRows.push(splitTableRow(line));
    cursor += 1;
  }
  if (rawRows.length === 0) return null;

  const columns = headerCells.map((label, index) => ({
    name: `col_${index}`,
    display_name: sanitizeTableDisplayName(label, index),
    data_type: 'lark_md',
    horizontal_align: alignments[index],
  }));

  const rows = rawRows.map((cells) => {
    const normalized = normalizeTableRow(cells, columns.length);
    const row = {};
    for (let index = 0; index < columns.length; index += 1) {
      row[columns[index].name] = normalized[index];
    }
    return row;
  });

  return {
    spec: { columns, rows },
    nextIndex: cursor,
  };
}

/**
 * Deterministically segment Markdown into Card 2.0 body pieces.
 *
 * Pure, zero I/O. Fenced code blocks (` ``` ` / `~~~`) are kept verbatim and
 * never scanned for rules or tables. Standalone horizontal rules become
 * `{ type: 'hr' }`; valid GitHub-style pipe tables become `{ type: 'table' }`
 * with a normalized `TableSpec`; everything else accumulates into trimmed
 * non-empty `{ type: 'markdown' }` chunks.
 *
 * @param {unknown} markdown
 * @returns {Array<Record<string, any>>}
 */
export function parseMarkdownSegments(markdown) {
  const source = String(markdown ?? '').replace(/\r\n?/g, '\n');
  const lines = source.split('\n');
  /** @type {Array<{type: 'markdown', content: string}|{type: 'hr'}|{type: 'table', spec: object}>} */
  const segments = [];
  let buffer = [];
  let fence = null;

  const flushMarkdown = () => {
    const content = buffer.join('\n').trim();
    if (content !== '') segments.push({ type: 'markdown', content });
    buffer = [];
  };

  let index = 0;
  while (index < lines.length) {
    const line = lines[index];

    if (fence) {
      buffer.push(line);
      if (isClosingFence(line, fence)) fence = null;
      index += 1;
      continue;
    }

    const opened = matchOpeningFence(line);
    if (opened) {
      fence = opened;
      buffer.push(line);
      index += 1;
      continue;
    }

    if (isHorizontalRule(line)) {
      flushMarkdown();
      segments.push({ type: 'hr' });
      index += 1;
      continue;
    }

    const table = tryParseTable(lines, index);
    if (table) {
      flushMarkdown();
      segments.push({ type: 'table', spec: table.spec });
      index = table.nextIndex;
      continue;
    }

    buffer.push(line);
    index += 1;
  }

  flushMarkdown();
  return segments;
}

export function validateReplyTitle(title) {
  if (typeof title !== 'string') {
    throw new RangeError('title must be a string.');
  }
  if (TITLE_CONTROL_RE.test(title)) {
    throw new RangeError('title must not contain control characters.');
  }
  const trimmed = title.trim();
  if (trimmed.length > MAX_REPLY_TITLE_LENGTH) {
    throw new RangeError(`title must be at most ${MAX_REPLY_TITLE_LENGTH} characters.`);
  }
  return trimmed === '' ? undefined : trimmed;
}

export function validateHeaderTemplate(template) {
  if (typeof template !== 'string' || !REPLY_HEADER_TEMPLATES.includes(template)) {
    throw new RangeError(`header_template must be one of ${REPLY_HEADER_TEMPLATES.join(', ')}.`);
  }
  return template;
}

/**
 * Validate card header options fail-closed.
 *
 * @param {{title?: unknown, headerTemplate?: unknown, header_template?: unknown, intent?: unknown}} [options]
 * @returns {{title: string|undefined, headerTemplate: string, warnings: object[]}}
 */
export function normalizeHeaderOptionsWithWarnings(options) {
  if (options === undefined || options === null) {
    return {
      title: undefined,
      headerTemplate: DEFAULT_HEADER_TEMPLATE,
      warnings: [],
    };
  }
  if (typeof options !== 'object' || Array.isArray(options)) {
    throw new RangeError('buildCardContent options must be an object.');
  }
  if (
    options.headerTemplate !== undefined &&
    options.header_template !== undefined &&
    options.headerTemplate !== options.header_template
  ) {
    throw new RangeError('headerTemplate and header_template must match.');
  }
  const rawTemplate = options.headerTemplate !== undefined ? options.headerTemplate : options.header_template;
  const warnings = [];
  let headerTemplate = DEFAULT_HEADER_TEMPLATE;
  if (options.intent !== undefined) {
    const mapped = headerTemplateForIntent(options.intent);
    if (rawTemplate !== undefined) {
      const validatedRaw = validateHeaderTemplate(rawTemplate);
      if (validatedRaw !== mapped) {
        warnings.push({
          code: 'INTENT_OVERRIDES_HEADER_TEMPLATE',
          field: 'header_template',
          message: `Explicit header template "${validatedRaw}" was overridden by intent "${options.intent}" (mapped to "${mapped}").`,
          suggestion: 'Pass only --intent for semantic header color, or align --template with the mapped color.',
        });
      }
    }
    headerTemplate = mapped;
  } else if (rawTemplate !== undefined) {
    headerTemplate = validateHeaderTemplate(rawTemplate);
  }
  let title;
  if (options.title !== undefined) {
    title = validateReplyTitle(options.title);
  }
  return { title, headerTemplate, warnings };
}

function extractFallbackCandidate(markdown) {
  const source = String(markdown ?? '').replace(/\r\n?/g, '\n');
  const lines = source.split('\n');
  let index = 0;
  while (index < lines.length && lines[index].trim() === '') index += 1;

  let candidate = index < lines.length ? lines[index] : '';
  if (matchOpeningFence(candidate)) {
    return '';
  }
  candidate = stripInlineMarkdown(candidate);
  return (
    candidate
      .replace(/^(?:[-*+>])[ \t]+/, '')
      .replace(/^#{1,6}[ \t]+/, '')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
      .trim()
      .replace(/\s+/g, ' ')
  );
}

/**
 * Return true when card header resolution will need an injected `defaultTitle`
 * (no explicit title, not `noHeader`/`strict`, no promotable heading, and the
 * first non-empty line cannot supply a plain-text fallback candidate).
 *
 * @param {string} markdown
 * @param {{ title?: unknown, noHeader?: boolean, strict?: boolean }} [options]
 * @returns {boolean}
 */
export function needsFallbackDefaultTitle(markdown, { title = undefined, noHeader = false, strict = false } = {}) {
  if (title !== undefined || noHeader === true || strict === true) return false;
  if (extractLeadingCardHeading(markdown) !== null) return false;
  return extractFallbackCandidate(markdown) === '';
}

/**
 * Derive a clean fallback Card 2.0 header title from the first non-empty
 * plain-text line of the body (Strategy B never-block fallback):
 * strip inline Markdown, collapse whitespace, strip leading list/quote
 * markers, scrub control chars, UTF-16-safe truncate to <= 40 units with a
 * single `…`. Falls back to an injected `defaultTitle` (if valid) or
 * `FALLBACK_CARD_TITLE` when the first line is inside a fenced code block or
 * yields empty after stripping.
 *
 * Pure function: never reads `.env` files from disk.
 *
 * @param {string} markdown
 * @param {{ defaultTitle?: string }} [options]
 * @returns {string}
 */
export function deriveFallbackCardTitle(markdown, { defaultTitle = undefined } = {}) {
  const candidate = extractFallbackCandidate(markdown);

  if (candidate !== '') {
    if (candidate.length <= MAX_FALLBACK_TITLE_UNITS) return candidate;
    return `${truncateTitleUtf16Safe(candidate, MAX_FALLBACK_TITLE_UNITS - 1)}…`;
  }

  const configured = String(defaultTitle ?? '').trim();
  if (configured !== '') {
    try {
      const validated = validateReplyTitle(configured);
      if (validated !== undefined) return validated;
    } catch {
      // Invalid configured title: fall through to the built-in default.
    }
  }
  return FALLBACK_CARD_TITLE;
}

/**
 * Resolve the Card 2.0 header contract for a card reply text.
 *
 * Pure function: accepts an optional pre-resolved `defaultTitle` instead of
 * reading `.env` files from disk.
 *
 * @param {string} markdown
 * @param {{title?: string, noHeader?: boolean, headerTemplate?: string, intent?: string, strict?: boolean, defaultTitle?: string}} [options]
 * @returns {{text: string, title: string|undefined, headerSource: 'explicit'|'promoted'|'fallback'|'none', warnings: object[]}}
 */
export function resolveCardHeader(
  markdown,
  {
    title = undefined,
    noHeader = undefined,
    headerTemplate = undefined,
    intent = undefined,
    strict = false,
    defaultTitle = undefined,
  } = {},
) {
  const warnings = [];
  if (noHeader === true && strict === true) {
    throw new UsageError('--strict cannot be combined with --no-header.');
  }
  if (noHeader === true && (title !== undefined || headerTemplate !== undefined || intent !== undefined)) {
    throw new UsageError('--no-header cannot be combined with --title, --template, or --intent.');
  }

  const sourceText = String(markdown ?? '');
  const sourceH1Count = countOutsideFenceH1(sourceText);

  let finalText = sourceText;
  /** @type {string | undefined} */
  let resolvedTitle;
  /** @type {'explicit' | 'promoted' | 'fallback' | 'none'} */
  let headerSource = 'none';
  let retainedHeadingOnly = false;

  if (title !== undefined) {
    let normalized;
    try {
      normalized = validateReplyTitle(title);
    } catch (error) {
      throw new UsageError(error.message.replace(/^title\b/, '--title'));
    }
    const explicitTitle = normalized === undefined ? undefined : normalized;
    if (explicitTitle !== undefined) {
      resolvedTitle = explicitTitle;
      headerSource = 'explicit';
      const extracted = extractLeadingCardHeading(sourceText);
      if (extracted) {
        if (normalizePlainText(extracted.title) === normalizePlainText(explicitTitle)) {
          if (extracted.body.trim() !== '') {
            finalText = extracted.body;
          } else {
            retainedHeadingOnly = true;
          }
        } else {
          warnings.push(buildTitleHeadingMismatchWarning(explicitTitle, extracted.title));
        }
      }
    }
  } else if (noHeader === true) {
    headerSource = 'none';
  } else {
    const extracted = extractLeadingCardHeading(sourceText);
    if (extracted) {
      let promotedTitle;
      try {
        promotedTitle = validateReplyTitle(extracted.title);
      } catch (error) {
        throw new UsageError(error.message.replace(/^title\b/, '--title'));
      }
      if (promotedTitle === undefined) {
        throw new UsageError(
          'MISSING_CARD_TITLE: --format card requires a card title. ' +
            'Pass --title, start the Markdown with a #/##/### heading, or pass --no-header explicitly.',
        );
      }
      resolvedTitle = promotedTitle;
      headerSource = 'promoted';
      if (extracted.body.trim() !== '') {
        finalText = extracted.body;
      } else {
        retainedHeadingOnly = true;
      }
    } else {
      if (strict === true) {
        throw new UsageError(
          'MISSING_CARD_TITLE: --format card requires a card title. ' +
            'Pass --title, start the Markdown with a #/##/### heading, or pass --no-header explicitly.',
        );
      }
      resolvedTitle = deriveFallbackCardTitle(sourceText, { defaultTitle });
      headerSource = 'fallback';
      warnings.push({ ...IMPLICIT_TITLE_FALLBACK_WARNING });
    }
  }

  const hasHeader = resolvedTitle !== undefined;
  const bodyH1Count = finalText === sourceText ? sourceH1Count : countOutsideFenceH1(finalText);
  if (sourceH1Count >= 2 || (hasHeader && !retainedHeadingOnly && bodyH1Count >= 1)) {
    warnings.push(buildMultipleH1HeadingsWarning({ sourceH1Count, hasHeader }));
  }

  return { text: finalText, title: resolvedTitle, headerSource, warnings };
}

/**
 * Split text into chunks no longer than `maxChars` code points.
 *
 * Prefers line boundaries; a single overlong line is hard-split without
 * breaking surrogate pairs.
 *
 * @param {string} text
 * @param {number} [maxChars]
 * @returns {string[]}
 */
export function chunkText(text, maxChars = MAX_MESSAGE_CHARS) {
  if (!Number.isInteger(maxChars) || maxChars < 1) {
    throw new RangeError('maxChars must be a positive integer.');
  }

  const normalized = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .trim();
  if (!normalized) return [];

  const chunks = [];
  let current = '';
  const flush = () => {
    if (current.trim() !== '') chunks.push(current.trimEnd());
    current = '';
  };

  for (const line of normalized.split('\n')) {
    let rest = line;
    while (Array.from(rest).length > maxChars) {
      flush();
      const chars = Array.from(rest);
      chunks.push(chars.slice(0, maxChars).join(''));
      rest = chars.slice(maxChars).join('');
    }

    const candidate = current === '' ? rest : `${current}\n${rest}`;
    if (Array.from(candidate).length <= maxChars) {
      current = candidate;
    } else {
      flush();
      current = rest;
    }
  }
  flush();

  return chunks;
}

export function buildTextContent(text) {
  return JSON.stringify({ text });
}
