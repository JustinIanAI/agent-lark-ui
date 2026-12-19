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
    element.expanded !== true &&
    !elementContainsInteractiveControl(element)
  );
}

/**
 * Recursively check whether an element subtree contains any interactive
 * decision control (button, form, input, select_static).  Rung 1 must NEVER
 * fold or drop a subtree that carries one — the button-preservation
 * invariant is absolute.
 *
 * @param {unknown} element
 * @returns {boolean}
 */
function elementContainsInteractiveControl(element) {
  if (!isPlainObject(element)) return false;
  if (
    element.tag === 'button' ||
    element.tag === 'form' ||
    element.tag === 'input' ||
    element.tag === 'select_static'
  ) {
    return true;
  }
  if (Array.isArray(element.elements)) {
    for (const child of element.elements) {
      if (elementContainsInteractiveControl(child)) return true;
    }
  }
  if (Array.isArray(element.columns)) {
    for (const column of element.columns) {
      if (Array.isArray(column.elements)) {
        for (const child of column.elements) {
          if (elementContainsInteractiveControl(child)) return true;
        }
      }
    }
  }
  return false;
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
 * Measure the visual width of a table cell (CJK chars count as 2 units).
 * Uses the same measureVisualWidth from hitl-card.mjs.
 */
function measureCellVisualWidth(value) {
  // Inline implementation to avoid circular imports; matches hitl-card
  // measureVisualWidth: ASCII = 1, CJK/fullwidth = 2, emoji = 2.
  let width = 0;
  for (const char of String(value)) {
    const code = char.codePointAt(0);
    if (
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x1f300 && code <= 0x1f9ff)
    ) {
      width += 2;
    } else {
      width += 1;
    }
  }
  return width;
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
    const overCellWidth = element.rows.some((row) =>
      element.columns.some((column) => {
        const cell = row[column.name];
        return cell != null && measureCellVisualWidth(cell) > profile.native_table_max_cell_visual_width;
      }),
    );
    if (!overColumns && !overRows && !overCellWidth) return element;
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
 * Rung 4: shrink ALL passive markdown elements proportionally until the
 * whole card fits the byte budget. Iterates: measure remaining budget, shrink
 * each passive markdown element proportionally, re-measure, repeat until fit
 * or no further shrinkage possible.
 *
 * @param {object[]} elements
 * @param {object} profile
 * @returns {object[]}
 */
function shrinkPassiveMarkdownElements(elements, profile) {
  const targetBytes = profile.card_byte_limit;
  const passiveElements = elements.filter(isPassiveMarkdown);
  if (passiveElements.length === 0) return elements;

  // Iteratively shrink: compute remaining budget after non-markdown overhead,
  // then shrink each passive element proportionally until the card fits.
  const working = elements.map((element) => ({ ...element }));
  for (let iteration = 0; iteration < 10; iteration += 1) {
    const measured = measureCardBudget({ body: { elements: working } }, profile);
    if (!measured.over_budget) return working;

    // Compute non-markdown bytes to know how much budget is left for markdown
    const nonMarkdown = working.filter((el) => !isPassiveMarkdown(el));
    const nonMarkdownBytes = Buffer.byteLength(
      JSON.stringify({ body: { elements: nonMarkdown } }),
      'utf8',
    );
    const markdownBudget = Math.max(
      100,
      targetBytes - nonMarkdownBytes - 50, // 50 for JSON wrapper overhead
    );

    // Proportionally shrink each passive markdown element
    const totalMarkdownChars = passiveElements.reduce(
      (sum, el) => sum + el.content.length,
      0,
    );
    if (totalMarkdownChars === 0) break;

    let changed = false;
    for (let i = 0; i < working.length; i += 1) {
      if (!isPassiveMarkdown(working[i])) continue;
      const element = working[i];
      const proportion = element.content.length / totalMarkdownChars;
      const charBudget = Math.max(50, Math.floor(markdownBudget * proportion));
      const shrunk = shrinkPassiveMarkdown(element.content, charBudget);
      if (shrunk !== element.content) {
        working[i] = { ...element, content: shrunk };
        changed = true;
      }
    }
    if (!changed) break;
  }
  return working;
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

  // Only record a rung when it actually mutates the card
  const tryRung = (name, transform) => {
    const before = JSON.stringify(working.body.elements);
    const next = transform(working.body.elements);
    working.body.elements = next;
    if (JSON.stringify(working.body.elements) !== before) {
      appliedRungs.push(name);
    }
  };

  if (measureWorking().over_budget) {
    tryRung('fold_appendix_collapsibles', foldTrailingAppendixPanels);
  }
  if (measureWorking().over_budget) {
    tryRung('degrade_oversized_tables', (elements) =>
      degradeOversizedTables(elements, profile),
    );
  }
  if (measureWorking().over_budget) {
    tryRung('strip_code_fences', stripCodeFences);
  }
  if (measureWorking().over_budget) {
    tryRung('shrink_passive_markdown', (elements) =>
      shrinkPassiveMarkdownElements(elements, profile),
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
