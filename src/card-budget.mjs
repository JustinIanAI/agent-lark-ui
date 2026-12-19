/**
 * Budget-aware button-preservation guard for rendered Card 2.0 cards.
 *
 * A pure post-render measure-and-degrade pass: it measures a RENDERED card
 * against the injected profile's `card_byte_limit` (UTF-8 JSON byte length) and
 * `element_limit` (recursive body element count through
 * `collapsible_panel.elements`, `form.elements` and
 * `column_set.columns[].elements` — the real Card 2.0 shape), then applies the
 * locked degradation ladder, stopping at the first rung whose output fits.
 *
 * Hard invariant: at EVERY rung the interactive decision surface (buttons,
 * forms, inputs, selects, and every `value` / `behaviors[].value` callback
 * payload) is untouched — only passive content moves.
 *
 * Pure functions only: the input card is cloned before mutation.
 */

const ELLIPSIS = '…';
const APPENDIX_FOLD_NOTE = '附录已折叠';

function isPlainObject(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function deepClone(value) {
  return structuredClone(value);
}

/**
 * Count body elements recursively. `column_set.columns[].elements` is the real
 * Card 2.0 shape that `buttonRow`/`buildRowSplitElements` emit, so the count
 * includes the decision buttons inside every column_set.
 *
 * @param {unknown} card
 * @returns {number}
 */
export function countCardElements(card) {
  if (!isPlainObject(card)) return 0;
  const elements = card.body && Array.isArray(card.body.elements) ? card.body.elements : [];
  let count = elements.length;
  for (const element of elements) {
    count += countNestedElements(element);
  }
  return count;
}

function countNestedElements(element) {
  if (!isPlainObject(element)) return 0;
  let count = 0;
  if (Array.isArray(element.elements)) {
    count += element.elements.length;
    for (const child of element.elements) count += countNestedElements(child);
  }
  if (Array.isArray(element.columns)) {
    for (const column of element.columns) {
      if (Array.isArray(column.elements)) {
        count += column.elements.length;
        for (const child of column.elements) count += countNestedElements(child);
      }
    }
  }
  return count;
}

/**
 * Measure a rendered card against the injected profile.
 *
 * @param {unknown} card rendered Card 2.0
 * @param {object} profile capability profile
 * @returns {{byte_length: number, element_count: number, over_budget: boolean, bytes_over: number, elements_over: number}}
 */
export function measureCardBudget(card, profile) {
  const byteLength = Buffer.byteLength(JSON.stringify(card ?? null), 'utf8');
  const elementCount = countCardElements(card);
  const bytesOver = Math.max(0, byteLength - profile.card_byte_limit);
  const elementsOver = Math.max(0, elementCount - profile.element_limit);
  return {
    byte_length: byteLength,
    element_count: elementCount,
    over_budget: byteLength > profile.card_byte_limit || elementCount > profile.element_limit,
    bytes_over: bytesOver,
    elements_over: elementsOver,
  };
}

/**
 * True iff the rendered card fits the profile's byte AND element budget.
 *
 * @param {unknown} card rendered Card 2.0
 * @param {object} profile capability profile
 * @returns {boolean}
 */
export function fitsCardBudget(card, profile) {
  const measured = measureCardBudget(card, profile);
  return (
    measured.byte_length <= profile.card_byte_limit &&
    measured.element_count <= profile.element_limit
  );
}

/**
 * Pair-aware slice: if the cut boundary lands on a high surrogate without its
 * low partner, back off one code point so no unpaired UTF-16 surrogate is
 * ever produced.
 *
 * @param {string} text
 * @param {number} end exclusive end index
 * @returns {string}
 */
function safeSlice(text, end) {
  if (end >= text.length) return text;
  const previous = text.charCodeAt(end - 1);
  if (previous >= 0xd800 && previous <= 0xdbff) {
    return text.slice(0, end - 1);
  }
  return text.slice(0, end);
}

/**
 * Shrink passive markdown to a target byte length with a trailing ellipsis.
 * Never touches decision controls (the caller only passes passive elements).
 *
 * @param {string} content
 * @param {number} targetBytes UTF-8 byte budget for the whole card
 * @returns {string}
 */
function shrinkPassiveMarkdown(content, targetBytes) {
  let end = content.length;
  while (end > 1) {
    const candidate = safeSlice(content, end) + ELLIPSIS;
    if (Buffer.byteLength(JSON.stringify({ c: candidate }), 'utf8') <= targetBytes) {
      return candidate;
    }
    end = Math.max(1, Math.floor(end / 2));
  }
  return ELLIPSIS;
}

function isPassiveMarkdown(element) {
  return isPlainObject(element) && element.tag === 'markdown';
}

function isAppendixCollapsible(element) {
  return (
    isPlainObject(element) &&
    element.tag === 'collapsible_panel' &&
    element.expanded !== true
  );
}

function isNativeTable(element) {
  return (
    isPlainObject(element) &&
    element.tag === 'table' &&
    Array.isArray(element.columns) &&
    Array.isArray(element.rows)
  );
}

/**
 * Rung 1: fold trailing appendix collapsible panels (last-first, passive
 * content only) into one "附录已折叠" note.
 *
 * @param {object[]} elements
 * @returns {object[]}
 */
function foldTrailingAppendixPanels(elements) {
  const folded = [];
  let index = elements.length - 1;
  while (index >= 0 && isAppendixCollapsible(elements[index])) {
    folded.unshift(elements[index]);
    index -= 1;
  }
  if (folded.length === 0) return elements;
  const kept = elements.slice(0, index + 1);
  const note = {
    tag: 'markdown',
    content: APPENDIX_FOLD_NOTE,
  };
  kept.push(note);
  return kept;
}

/**
 * Rung 2: degrade native tables that exceed the profile's column/row limits
 * (or cell visual width) to a single Markdown pipe-table rendering.
 *
 * @param {object[]} elements
 * @param {object} profile
 * @returns {object[]}
 */
function degradeOversizedTables(elements, profile) {
  return elements.map((element) => {
    if (!isNativeTable(element)) return element;
    const overColumns = element.columns.length > profile.native_table_max_columns;
    const overRows = element.rows.length > profile.native_table_max_rows;
    if (!overColumns && !overRows) return element;
    const lines = [
      element.columns
        .map((column) => String(column.display_name ?? column.name ?? ''))
        .join(' | '),
      '---',
    ];
    for (const row of element.rows) {
      lines.push(
        element.columns
          .map((column) => {
            const cell = row[column.name];
            return cell === undefined || cell === null ? '' : String(cell);
          })
          .join(' | '),
      );
    }
    return { tag: 'markdown', content: lines.join('\n') };
  });
}

/**
 * Rung 3: strip code-fence wrapper lines from Markdown content, keeping the
 * fenced body text inline.
 *
 * @param {object[]} elements
 * @returns {object[]}
 */
function stripCodeFences(elements) {
  return elements.map((element) => {
    if (!isPassiveMarkdown(element)) return element;
    const lines = element.content.split('\n');
    const kept = [];
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (/^\s*(```|~~~)/.test(line)) continue;
      kept.push(line);
    }
    return { ...element, content: kept.join('\n') };
  });
}

/**
 * Rung 4: shrink passive body markdown text with a trailing ellipsis.
 *
 * @param {object[]} elements
 * @param {number} targetBytes
 * @returns {object[]}
 */
function shrinkPassiveMarkdownElements(elements, targetBytes) {
  return elements.map((element) => {
    if (!isPassiveMarkdown(element)) return element;
    return { ...element, content: shrinkPassiveMarkdown(element.content, targetBytes) };
  });
}

/**
 * Apply the budget-aware degradation ladder, stopping at the first rung whose
 * output satisfies `fitsCardBudget`.
 *
 * @param {unknown} card rendered Card 2.0
 * @param {object} profile capability profile
 * @returns {{card: object, applied_rungs: string[], warnings: object[]}}
 */
export function degradeCardBudget(card, profile) {
  const working = deepClone(card);
  const appliedRungs = [];
  const warnings = [];
  if (!isPlainObject(working) || !Array.isArray(working.body?.elements)) {
    return { card: working, applied_rungs: appliedRungs, warnings };
  }

  const measureWorking = () =>
    measureCardBudget(working, profile);

  const rungPass = (name, transform) => {
    const next = transform(working.body.elements);
    working.body.elements = next;
    appliedRungs.push(name);
  };

  if (measureWorking().over_budget) {
    rungPass('fold_appendix_collapsibles', foldTrailingAppendixPanels);
  }
  if (measureWorking().over_budget) {
    rungPass('degrade_oversized_tables', (elements) =>
      degradeOversizedTables(elements, profile),
    );
  }
  if (measureWorking().over_budget) {
    rungPass('strip_code_fences', stripCodeFences);
  }
  if (measureWorking().over_budget) {
    const targetBytes = profile.card_byte_limit;
    rungPass('shrink_passive_markdown', (elements) =>
      shrinkPassiveMarkdownElements(elements, targetBytes),
    );
  }

  const finalMeasure = measureWorking();
  if (finalMeasure.over_budget) {
    warnings.push({
      code: 'CARD_BUDGET_UNFIT',
      message: `card still exceeds the profile budget after degradation (${finalMeasure.byte_length} bytes / ${finalMeasure.element_count} elements)`,
      suggestion: 'Reduce passive card content (appendices, tables, code blocks) — interactive decision controls cannot be folded.',
      bytes_over: finalMeasure.bytes_over,
      elements_over: finalMeasure.elements_over,
    });
  }

  return { card: working, applied_rungs: appliedRungs, warnings };
}
