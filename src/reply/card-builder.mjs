/**
 * Pure Card 2.0 reply payload construction and byte-budget chunking.
 *
 * Pure `card-rendering` module: zero filesystem I/O, zero `.env` reads, zero
 * `src/config.mjs` or `src/cli-helpers.mjs` imports.
 */

import { UsageError } from '../internal/errors.mjs';
import { REPLY_FOLD_MIN_BYTES, normalizeMarkdownForCard, substituteFoldedMarkdown } from '../markdown-normalize.mjs';
import { renderTableElements } from '../table-card.mjs';
import { ReplyError } from './errors.mjs';
import {
  MAX_MESSAGE_CHARS,
  MAX_REPLY_TITLE_LENGTH,
  buildTextContent,
  chunkText,
  isClosingFence,
  matchOpeningFence,
  normalizeHeaderOptionsWithWarnings,
  parseMarkdownSegments,
  resolveCardHeader,
  truncateTitleUtf16Safe,
  tryParseTable,
} from './markdown.mjs';

// R2 P1-1: placeholders are rewritten to a unique indexed form per chunk so
// two equal-length oversized blocks never collide across chunk boundaries.
const FOLDED_PLACEHOLDER_GLOBAL_RE = /<!-- folded: (\d+) chars -->/g;

export const CARD_PAYLOAD_BYTE_LIMIT = 28672;
export { REPLY_FOLD_MIN_BYTES };

function formatCardChunkTitle(baseTitle, index, total) {
  if (baseTitle === undefined) return undefined;
  if (total <= 1) return baseTitle;
  const suffix = ` (${index + 1}/${total})`;
  const maxBase = MAX_REPLY_TITLE_LENGTH - suffix.length;
  return `${truncateTitleUtf16Safe(baseTitle, maxBase)}${suffix}`;
}

function budgetMeasureTitle(baseTitle) {
  if (baseTitle === undefined) return undefined;
  const reserve = ' (9999/9999)';
  const maxBase = MAX_REPLY_TITLE_LENGTH - reserve.length;
  return `${truncateTitleUtf16Safe(baseTitle, maxBase)}${reserve}`;
}

function splitCardUnits(text, placeholderSet) {
  const lines = String(text).split('\n');
  const units = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    const key = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (placeholderSet.has(key)) {
      units.push({ text: line, kind: 'placeholder' });
      index += 1;
      continue;
    }
    const opened = matchOpeningFence(line);
    if (opened) {
      let cursor = index + 1;
      while (cursor < lines.length && !isClosingFence(lines[cursor], opened)) {
        cursor += 1;
      }
      const end = cursor < lines.length ? cursor + 1 : lines.length;
      units.push({ text: lines.slice(index, end).join('\n'), kind: 'atomic' });
      index = end;
      continue;
    }
    const table = tryParseTable(lines, index);
    if (table) {
      units.push({
        text: lines.slice(index, table.nextIndex).join('\n'),
        kind: 'atomic',
      });
      index = table.nextIndex;
      continue;
    }
    units.push({ text: line, kind: 'line' });
    index += 1;
  }
  return units;
}

/**
 * Build a Feishu Card 2.0 (`schema: "2.0"`) payload string.
 *
 * @param {string} markdown
 * @param {{title?: string, headerTemplate?: string, header_template?: string, intent?: string, noHeader?: boolean, folded?: Array<{placeholder: string, content: string, chars: number}>}} [options]
 * @returns {string} JSON string
 */
export function buildCardContent(markdown, options) {
  return buildCardContentWithMeta(markdown, options).content;
}

/**
 * Like `buildCardContent`, but returns `{ content, warnings }` where
 * `content` is byte-identical to the string `buildCardContent` returns and
 * `warnings` carries header-resolution diagnostics such as
 * `INTENT_OVERRIDES_HEADER_TEMPLATE`.
 *
 * @param {string} markdown
 * @param {{title?: string, headerTemplate?: string, header_template?: string, intent?: string, noHeader?: boolean, folded?: Array<{placeholder: string, content: string, chars: number}>}} [options]
 * @returns {{content: string, warnings: object[]}}
 */
export function buildCardContentWithMeta(markdown, options) {
  const { title, headerTemplate, warnings } = normalizeHeaderOptionsWithWarnings(options);
  const noHeader = options === null || options === undefined ? false : options.noHeader === true;
  const folded = options && Array.isArray(options.folded) ? options.folded : [];
  const source = String(markdown ?? '');
  const segments = parseMarkdownSegments(source);
  const elements = [];
  let tableIndex = 0;
  for (const segment of segments) {
    if (segment.type !== 'markdown') {
      if (segment.type === 'hr') {
        elements.push({ tag: 'hr' });
      } else if (segment.type === 'table') {
        elements.push(...renderTableElements(segment.spec, { table_index: tableIndex }));
        tableIndex += 1;
      }
      continue;
    }
    elements.push(...substituteFoldedMarkdown(segment.content, folded));
  }
  if (elements.length === 0) {
    elements.push({ tag: 'markdown', content: source === '' ? ' ' : source });
  }

  const card = {
    schema: '2.0',
    config: { width_mode: 'fill', update_multi: true },
  };
  if (title !== undefined && !noHeader) {
    card.header = {
      template: headerTemplate,
      title: { tag: 'plain_text', content: title },
    };
  }
  card.body = { elements };
  return { content: JSON.stringify(card), warnings };
}

function chunkCardMarkdown(markdown, { maxChars, title, headerTemplate, noHeader, folded }) {
  if (maxChars !== undefined && (!Number.isInteger(maxChars) || maxChars < 1)) {
    throw new RangeError('maxChars must be a positive integer.');
  }
  const normalized = String(markdown ?? '')
    .replace(/\r\n?/g, '\n')
    .trim();
  if (normalized === '') return [];

  const foldedEntries = Array.isArray(folded) ? folded : [];
  const effectiveNoHeader = noHeader === true || title === undefined;

  if (maxChars === undefined || Array.from(normalized).length <= maxChars) {
    const singleContent = buildCardContent(normalized, {
      title,
      headerTemplate,
      noHeader: effectiveNoHeader,
      folded: foldedEntries,
    });
    if (Buffer.byteLength(singleContent, 'utf8') <= CARD_PAYLOAD_BYTE_LIMIT) {
      return [
        {
          chunk: normalized,
          content: singleContent,
          measuredTitle: title,
        },
      ];
    }
  }

  const placeholderSet = new Set(foldedEntries.map((entry) => entry.placeholder));
  const measureOptions = {
    title: budgetMeasureTitle(title),
    headerTemplate,
    noHeader: effectiveNoHeader,
    folded: foldedEntries,
  };
  const measureFit = (candidate) => {
    if (maxChars !== undefined && Array.from(candidate).length > maxChars) {
      return null;
    }
    const cardJson = buildCardContent(candidate, measureOptions);
    return Buffer.byteLength(cardJson, 'utf8') <= CARD_PAYLOAD_BYTE_LIMIT ? cardJson : null;
  };

  const units = splitCardUnits(normalized, placeholderSet);
  const chunks = [];
  let unitIndex = 0;
  const pending = [];
  const remainingCount = () => pending.length + (units.length - unitIndex);
  const peekUnit = (offset) => {
    if (offset < pending.length) {
      return pending[pending.length - 1 - offset];
    }
    return units[unitIndex + (offset - pending.length)];
  };
  const consumeUnits = (count) => {
    const fromPending = Math.min(count, pending.length);
    if (fromPending > 0) {
      pending.length -= fromPending;
    }
    unitIndex += count - fromPending;
  };
  const joinUnits = (count) => {
    if (count === 1) return peekUnit(0).text;
    const parts = new Array(count);
    for (let i = 0; i < count; i += 1) {
      parts[i] = peekUnit(i).text;
    }
    return parts.join('\n');
  };

  while (remainingCount() > 0) {
    const first = peekUnit(0);
    const firstContent = measureFit(first.text);
    if (firstContent === null) {
      consumeUnits(1);
      if (first.kind === 'placeholder') {
        chunks.push({
          chunk: first.text,
          content: null,
          measuredTitle: undefined,
        });
        continue;
      }
      if (first.kind === 'atomic') {
        const subLines = first.text.split('\n');
        for (let index = subLines.length - 1; index >= 0; index -= 1) {
          const text = subLines[index];
          const key = text.endsWith('\r') ? text.slice(0, -1) : text;
          pending.push({
            text,
            kind: placeholderSet.has(key) ? 'placeholder' : 'line',
          });
        }
        continue;
      }
      const points = Array.from(first.text);
      let offset = 0;
      while (offset < points.length) {
        let low = 0;
        let high = points.length - offset;
        if (maxChars !== undefined) high = Math.min(high, maxChars);
        let bestContent = null;
        while (low < high) {
          const mid = Math.ceil((low + high) / 2);
          const prefix = points.slice(offset, offset + mid).join('');
          const measured = measureFit(prefix);
          if (measured !== null) {
            low = mid;
            bestContent = measured;
          } else {
            high = mid - 1;
          }
        }
        const take = Math.max(1, low);
        const sliceText = points.slice(offset, offset + take).join('');
        chunks.push({
          chunk: sliceText,
          content: low >= 1 ? bestContent : null,
          measuredTitle: low >= 1 ? measureOptions.title : undefined,
        });
        offset += take;
      }
      continue;
    }

    const totalRemaining = remainingCount();
    let low = 1;
    let bestText = first.text;
    let bestContent = firstContent;

    if (totalRemaining > 1) {
      let step = 1;
      let high = totalRemaining;
      while (low < totalRemaining) {
        const probe = Math.min(totalRemaining, low + step);
        const candidate = joinUnits(probe);
        const measured = measureFit(candidate);
        if (measured !== null) {
          low = probe;
          bestText = candidate;
          bestContent = measured;
          step *= 2;
        } else {
          high = probe - 1;
          break;
        }
      }
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        const candidate = joinUnits(mid);
        const measured = measureFit(candidate);
        if (measured !== null) {
          low = mid;
          bestText = candidate;
          bestContent = measured;
        } else {
          high = mid - 1;
        }
      }
    }

    consumeUnits(low);
    if (bestText.trim() !== '') {
      const trimmed = bestText.trimEnd();
      chunks.push({
        chunk: trimmed,
        content: trimmed === bestText ? bestContent : null,
        measuredTitle: trimmed === bestText ? measureOptions.title : undefined,
      });
    }
  }

  return chunks;
}

function degradeOverBudgetCard({ chunk, title, headerTemplate, folded, warnings }) {
  const baseOptions = {
    title,
    headerTemplate,
    noHeader: title === undefined,
    folded,
  };
  const originalBytes = Buffer.byteLength(buildCardContent(chunk, baseOptions), 'utf8');
  const byPlaceholder = new Map((Array.isArray(folded) ? folded : []).map((entry) => [entry.placeholder, entry]));
  const visible = String(chunk)
    .split('\n')
    .map((line) => {
      const key = line.endsWith('\r') ? line.slice(0, -1) : line;
      return byPlaceholder.has(key) ? byPlaceholder.get(key).content : line;
    })
    .join('\n');
  const plainOptions = {
    title,
    headerTemplate,
    noHeader: title === undefined,
    folded: [],
  };
  const points = Array.from(visible);
  let low = 0;
  let high = points.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = buildCardContent(points.slice(0, mid).join(''), plainOptions);
    if (Buffer.byteLength(candidate, 'utf8') <= CARD_PAYLOAD_BYTE_LIMIT) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  let content = buildCardContent(points.slice(0, low).join(''), plainOptions);
  if (Buffer.byteLength(content, 'utf8') > CARD_PAYLOAD_BYTE_LIMIT) {
    content = JSON.stringify({
      schema: '2.0',
      config: { width_mode: 'fill', update_multi: true },
      body: { elements: [{ tag: 'markdown', content: ' ' }] },
    });
  }
  warnings.push({
    code: 'CARD_PAYLOAD_OVER_BUDGET',
    message: `Card payload exceeded the ${CARD_PAYLOAD_BYTE_LIMIT}-byte limit and was truncated.`,
    bytes: originalBytes,
    limit: CARD_PAYLOAD_BYTE_LIMIT,
  });
  return content;
}

/**
 * Pure reply payload builder accepting an optional pre-resolved `defaultTitle`.
 * Never reads `.env` files or touches the filesystem.
 *
 * @param {Record<string, any>} params
 * @returns {Array<{ msg_type: string; content: string }> & { warnings?: any[] }}
 */
export function buildPureReplyPayloads({
  text,
  format = 'text',
  title,
  headerTemplate,
  intent,
  noHeader = false,
  strict = false,
  defaultTitle = undefined,
  maxChars = undefined,
}) {
  if (format !== 'text' && format !== 'card') {
    throw new ReplyError('Invalid reply format.');
  }
  if (format === 'text' && (title !== undefined || headerTemplate !== undefined || intent !== undefined)) {
    throw new ReplyError('Reply --title, --template and --intent are only supported with --format card.');
  }
  if (format === 'text' && noHeader) {
    throw new ReplyError('Reply --no-header is only supported with --format card.');
  }
  if (format === 'card' && noHeader && intent !== undefined) {
    throw new UsageError('--no-header cannot be combined with --title, --template, or --intent.');
  }
  if (format === 'text' && strict) {
    throw new UsageError('Reply --strict is only supported with --format card.');
  }
  if (format === 'card' && noHeader && strict) {
    throw new UsageError('--strict cannot be combined with --no-header.');
  }

  let resolvedHeader;
  let effectiveText = text;
  let warnings = [];
  let foldedEntries = [];
  if (format === 'card') {
    try {
      const headerNormalized = normalizeHeaderOptionsWithWarnings({ title, headerTemplate, intent });
      resolvedHeader = { title: headerNormalized.title, headerTemplate: headerNormalized.headerTemplate };
      const headerWarnings = headerNormalized.warnings;
      const resolved = resolveCardHeader(text, {
        title: resolvedHeader.title,
        noHeader,
        headerTemplate,
        intent,
        strict,
        defaultTitle,
      });
      effectiveText = resolved.text;
      warnings = [...resolved.warnings, ...headerWarnings];
      if (resolved.title !== undefined) resolvedHeader = { ...resolvedHeader, title: resolved.title };
    } catch (error) {
      if (error instanceof UsageError || error?.code === 'INVALID_INTENT') throw error;
      throw new ReplyError(error.message, { cause: error });
    }
    const normalized = normalizeMarkdownForCard(effectiveText);
    effectiveText = normalized.text;
    warnings = [...warnings, ...normalized.warnings];
    foldedEntries = normalized.folded;
    const placeholderQueues = new Map();
    foldedEntries.forEach((entry, index) => {
      const list = placeholderQueues.get(entry.placeholder) ?? [];
      list.push(index);
      placeholderQueues.set(entry.placeholder, list);
    });
    effectiveText = effectiveText.replace(FOLDED_PLACEHOLDER_GLOBAL_RE, (match) => {
      const list = placeholderQueues.get(match);
      if (list && list.length > 0) {
        const entryIndex = list.shift();
        return `${foldedEntries[entryIndex].placeholder} #${entryIndex}`;
      }
      return match;
    });
    foldedEntries = foldedEntries.map((entry, index) => ({
      ...entry,
      placeholder: `${entry.placeholder} #${index}`,
    }));
  }

  let chunks;
  if (format === 'text') {
    chunks = chunkText(effectiveText, maxChars === undefined ? MAX_MESSAGE_CHARS : maxChars);
  } else {
    chunks = chunkCardMarkdown(effectiveText, {
      maxChars,
      title: resolvedHeader.title,
      headerTemplate: resolvedHeader.headerTemplate,
      noHeader: resolvedHeader.title === undefined,
      folded: foldedEntries,
    });
  }
  if (chunks.length === 0) throw new ReplyError('Reply text is empty.');

  /** @type {Array<{ msg_type: string; content: string }> & { warnings?: any[] }} */
  const payloads = chunks.map((entry, index) => {
    if (format === 'text') {
      return { msg_type: 'text', content: buildTextContent(entry) };
    }
    const { chunk, content: prebuiltContent, measuredTitle } = entry;
    const chunkTitle = formatCardChunkTitle(resolvedHeader.title, index, chunks.length);
    let content;
    if (prebuiltContent !== null && chunkTitle === measuredTitle) {
      content = prebuiltContent;
    } else {
      const cardOptions = {
        title: chunkTitle,
        headerTemplate: resolvedHeader.headerTemplate,
        noHeader: resolvedHeader.title === undefined,
        folded: foldedEntries,
      };
      content = buildCardContent(chunk, cardOptions);
    }
    if (Buffer.byteLength(content, 'utf8') > CARD_PAYLOAD_BYTE_LIMIT) {
      content = degradeOverBudgetCard({
        chunk,
        title: chunkTitle,
        headerTemplate: resolvedHeader.headerTemplate,
        folded: foldedEntries,
        warnings,
      });
    }
    return {
      msg_type: 'interactive',
      content,
    };
  });
  payloads.warnings = warnings;
  return payloads;
}
