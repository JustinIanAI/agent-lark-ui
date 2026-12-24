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

import { resolveTableProfile } from './im-capability.mjs';
import { isPlainObject } from './internal/utils.mjs';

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
  if (!isPlainObject(card, { allowNullPrototype: false })) return 0;
  const elements = card.body && Array.isArray(card.body.elements) ? card.body.elements : [];
  let count = elements.length;
  for (const element of elements) {
    count += countNestedElements(element);
  }
  return count;
}

function countNestedElements(element) {
  if (!isPlainObject(element, { allowNullPrototype: false })) return 0;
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
  return isPlainObject(element, { allowNullPrototype: false }) && element.tag === 'markdown';
}

function isAppendixCollapsible(element, preserveCollapsibles = null) {
  if (
    !isPlainObject(element, { allowNullPrototype: false }) ||
    element.tag !== 'collapsible_panel' ||
    element.expanded === true ||
    elementContainsInteractiveControl(element)
  ) {
    return false;
  }
  // R2 P2-6: primary panels (UX-005 normalizer output) are preserved.
  if (preserveCollapsibles?.has(element)) return false;
  if (element.__primaryPanel === true) return false;
  return true;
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
  if (!isPlainObject(element, { allowNullPrototype: false })) return false;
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
    isPlainObject(element, { allowNullPrototype: false }) &&
    element.tag === 'table' &&
    Array.isArray(element.columns) &&
    Array.isArray(element.rows)
  );
}

function renderedCellText(value) {
  if (Array.isArray(value)) {
    return value.map((pill) => String(pill?.text ?? '')).join(' / ');
  }
  if (value && typeof value === 'object' && typeof value.text === 'string') {
    return value.text;
  }
  if (value === undefined || value === null) return '';
  return String(value);
}

/**
 * Rung 1: fold trailing appendix collapsible panels (last-first, passive
 * content only) into one "附录已折叠" note. R2 P2-6: panels listed in
 * `preserveCollapsibles` are primary content (produced by the UX-005
 * normalizer) and are NEVER folded away — rung 4 shrinks their inner
 * markdown instead.
 *
 * @param {object[]} elements
 * @param {Set<object>} [preserveCollapsibles]
 * @returns {object[]}
 */
function foldTrailingAppendixPanels(elements, preserveCollapsibles = null) {
  const folded = [];
  let index = elements.length - 1;
  while (index >= 0 && isAppendixCollapsible(elements[index], preserveCollapsibles)) {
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
 * Rung 2: degrade native tables that exceed the active profile's UX-009
 * `table.hard_limits` (`max_columns`, `max_rows`, `max_tables_per_card`, and
 * cell code fences when `disallow_code_fence`) to a single Markdown
 * pipe-table rendering. Cell visual width and line count are NOT triggers:
 * UX-009 keeps medium/long text in native tables. Legal native tables are
 * never rewritten here — rung 4 shrinks passive Markdown instead.
 *
 * @param {object[]} elements
 * @param {object} profile
 * @returns {object[]}
 */
function degradeOversizedTables(elements, profile) {
  const tableProfile = resolveTableProfile(profile);
  const limits = tableProfile.hard_limits;
  let tableIndex = 0;
  return elements.map((element) => {
    if (!isNativeTable(element)) return element;
    const currentIndex = tableIndex;
    tableIndex += 1;
    const overColumns = element.columns.length > limits.max_columns;
    const overRows = element.rows.length > limits.max_rows;
    const overTableCount = currentIndex + 1 > limits.max_tables_per_card;
    const hasCodeFence =
      limits.disallow_code_fence === true &&
      element.rows.some((row) =>
        element.columns.some((column) => {
          const cell = row[column.name];
          if (cell === undefined || cell === null) return false;
          return renderedCellText(cell).includes('```');
        }),
      );
    if (!overColumns && !overRows && !overTableCount && !hasCodeFence) {
      return element;
    }
    const lines = [
      element.columns
        .map((column) => String(column.display_name ?? column.name ?? ''))
        .join(' | '),
      '---',
    ];
    for (const row of element.rows) {
      lines.push(
        element.columns
          .map((column) => renderedCellText(row[column.name]))
          .join(' | '),
      );
    }
    return { tag: 'markdown', content: lines.join('\n') };
  });
}

/**
 * Rung 3: strip code-fence wrapper lines from Markdown content, keeping the
 * fenced body text inline. R2 P2-5: descends into nested passive markdown
 * inside collapsible_panel.elements and column_set columns.
 *
 * @param {object[]} elements
 * @returns {object[]}
 */
function stripCodeFencesElement(element) {
  if (!isPlainObject(element, { allowNullPrototype: false })) return element;
  if (isPassiveMarkdown(element)) {
    const lines = element.content.split('\n');
    const kept = [];
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (/^\s*(```|~~~)/.test(line)) continue;
      kept.push(line);
    }
    return { ...element, content: kept.join('\n') };
  }
  // Descend into collapsible_panel.elements and column_set columns
  if (Array.isArray(element.elements)) {
    return {
      ...element,
      elements: element.elements.map(stripCodeFencesElement),
    };
  }
  if (Array.isArray(element.columns)) {
    return {
      ...element,
      columns: element.columns.map((column) =>
        Array.isArray(column?.elements)
          ? { ...column, elements: column.elements.map(stripCodeFencesElement) }
          : column,
      ),
    };
  }
  return element;
}

function stripCodeFences(elements) {
  return elements.map(stripCodeFencesElement);
}

/**
 * Rung 4: shrink ALL passive markdown elements proportionally until the
 * whole card fits the byte budget. Iterates: measure remaining budget, shrink
 * each passive markdown element proportionally, re-measure, repeat until fit
 * or no further shrinkage possible.
 *
 * R2 P1-3: the measurement uses the ACTUAL card — schema/config/header bytes
 * and wrapper overhead are part of the budget, so a headered card never
 * passes on a body-only measurement and silently overflows.
 *
 * @param {object} card the working card (mutated in place)
 * @param {object} profile
 * @returns {object} the same card with passive markdown shrunk
 */
/**
 * Collect every passive markdown element in the card, INCLUDING nested ones
 * inside collapsible_panel.elements and column_set columns (R2 P2-5).
 *
 * @param {object} card
 * @returns {Array<{card: object, path: string, element: object}>}
 */
function collectPassiveMarkdown(card) {
  const found = [];
  const visitElements = (elements, cardRef, pathPrefix) => {
    if (!Array.isArray(elements)) return;
    for (let i = 0; i < elements.length; i += 1) {
      const element = elements[i];
      if (!isPlainObject(element, { allowNullPrototype: false })) continue;
      if (isPassiveMarkdown(element)) {
        found.push({ card: cardRef, path: `${pathPrefix}[${i}]`, element });
        continue;
      }
      if (Array.isArray(element.elements) && element.tag === 'collapsible_panel') {
        visitElements(element.elements, cardRef, `${pathPrefix}[${i}].elements`);
      }
      if (Array.isArray(element.columns)) {
        for (let c = 0; c < element.columns.length; c += 1) {
          const column = element.columns[c];
          if (Array.isArray(column?.elements)) {
            visitElements(column.elements, cardRef, `${pathPrefix}[${i}].columns[${c}].elements`);
          }
        }
      }
    }
  };
  visitElements(card.body?.elements ?? [], card, 'body.elements');
  return found;
}

/**
 * Apply a content transform to every passive markdown element in the card,
 * including nested ones (R2 P2-5). Returns a new card.
 *
 * @param {object} card
 * @param {(content: string) => string} transform
 * @returns {object}
 */
function shrinkPassiveMarkdownElements(card, profile) {
  const targetBytes = profile.card_byte_limit;
  const passive = collectPassiveMarkdown(card);
  if (passive.length === 0) return card;

  const working = deepClone(card);
  for (let iteration = 0; iteration < 10; iteration += 1) {
    const measured = measureCardBudget(working, profile);
    if (!measured.over_budget) return working;

    // Overhead = the card with every passive markdown content emptied —
    // schema/config/header/element wrapper bytes stay, markdown leaves.
    const overheadCard = deepClone(working);
    for (const { element } of collectPassiveMarkdown(overheadCard)) {
      element.content = '';
    }
    const overheadBytes = Buffer.byteLength(JSON.stringify(overheadCard), 'utf8');
    const markdownBudget = Math.max(100, targetBytes - overheadBytes);

    // Proportionally shrink each passive markdown element (top-level and nested)
    const totalMarkdownChars = passive.reduce((sum, entry) => sum + entry.element.content.length, 0);
    if (totalMarkdownChars === 0) break;

    let changed = false;
    for (const { path, element } of collectPassiveMarkdown(working)) {
      const proportion = element.content.length / totalMarkdownChars;
      const charBudget = Math.max(50, Math.floor(markdownBudget * proportion));
      const shrunk = shrinkPassiveMarkdown(element.content, charBudget);
      if (shrunk !== element.content) {
        setElementByPath(working, path, { ...element, content: shrunk });
        changed = true;
      }
    }
    if (!changed) break;
  }
  return working;
}

/**
 * Write a replacement element at a `body.elements[i].elements[j]`-style path
 * produced by collectPassiveMarkdown (R2 P2-5).
 *
 * @param {object} card
 * @param {string} path
 * @param {object} replacement
 */
function setElementByPath(card, path, replacement) {
  const parts = path.replace(/^body\.elements/, '').split(/\.|\[(\d+)\]/).filter(Boolean);
  let cursor = card.body.elements;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    const idx = Number.isInteger(Number(part)) ? Number(part) : undefined;
    cursor = idx !== undefined ? cursor[idx] : cursor[part];
  }
  const lastPart = parts[parts.length - 1];
  const lastIdx = Number.isInteger(Number(lastPart)) ? Number(lastPart) : undefined;
  if (lastIdx !== undefined) cursor[lastIdx] = replacement;
  else cursor[lastPart] = replacement;
}

/**
 * Apply the budget-aware degradation ladder, stopping at the first rung whose
 * output satisfies `fitsCardBudget`.
 *
 * @param {unknown} card rendered Card 2.0
 * @param {object} profile capability profile
 * @param {{preserveCollapsibles?: Set<object>}} [options] primary panels that
 *   rung 1 must never fold (R2 P2-6)
 * @returns {{card: object, applied_rungs: string[], warnings: object[]}}
 */
export function degradeCardBudget(card, profile, options = {}) {
  const { preserveCollapsibles = null } = options;
  let working = deepClone(card);
  const appliedRungs = [];
  const warnings = [];
  if (!isPlainObject(working, { allowNullPrototype: false }) || !Array.isArray(working.body?.elements)) {
    return { card: working, applied_rungs: appliedRungs, warnings };
  }

  const measureWorking = () =>
    measureCardBudget(working, profile);

  // Only record a rung when it actually mutates the card. Rung transforms
  // receive the whole working card so rung 4 can measure the real header/
  // config overhead (R2 P1-3).
  const tryRung = (name, transform) => {
    const before = JSON.stringify(working);
    const next = transform(working);
    working = next;
    if (JSON.stringify(working) !== before) {
      appliedRungs.push(name);
    }
  };

  if (measureWorking().over_budget) {
    tryRung('fold_appendix_collapsibles', (card) => ({
      ...card,
      body: {
        elements: foldTrailingAppendixPanels(
          card.body.elements,
          preserveCollapsibles,
        ),
      },
    }));
  }
  if (measureWorking().over_budget) {
    tryRung('degrade_oversized_tables', (card) => ({
      ...card,
      body: { elements: degradeOversizedTables(card.body.elements, profile) },
    }));
  }
  if (measureWorking().over_budget) {
    tryRung('strip_code_fences', (card) => ({
      ...card,
      body: { elements: stripCodeFences(card.body.elements) },
    }));
  }
  if (measureWorking().over_budget) {
    tryRung('shrink_passive_markdown', (card) =>
      shrinkPassiveMarkdownElements(card, profile),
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
