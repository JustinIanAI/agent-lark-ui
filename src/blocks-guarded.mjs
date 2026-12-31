/**
 * Guarded Card 2.0 element orchestration: markdown normalization, folded panel
 * substitution, and card-budget degradation.
 *
 * Separated from pure block rendering in `src/blocks.mjs` so block validation
 * and element emission stay decoupled from budget enforcement.
 */

import { degradeCardBudget, measureCardBudget } from './card-budget.mjs';
import { FEISHU_CARD_V2_PROFILE } from './im-capability.mjs';
import { isPlainObject } from './internal/utils.mjs';
import { foldedEntriesToPanelElements, normalizeMarkdownForCard } from './markdown-normalize.mjs';

/**
 * R3 P1-3: a safe default header/config envelope reserved for callers that
 * add a real header AFTER the guarded render (external-template.mjs). It is
 * deliberately non-trivial (~150–250 bytes) so the degrade ladder reserves
 * the same envelope bytes a real header would cost.
 */
function defaultHeaderEnvelope() {
  return {
    title: {
      tag: 'plain_text',
      content: 'Template card',
    },
    template: 'blue',
  };
}

/**
 * Normalize one markdown content leaf, collecting fold entries into
 * `foldedSink`. R2 P2-5: descends into nested passive markdown inside
 * collapsible_panel.elements and column_set columns.
 *
 * @param {object} element a card element (markdown or container)
 * @param {object} profile
 * @param {object[]} warnings
 * @param {object[]} foldedSink
 * @returns {object} element with normalized markdown
 */
function normalizeMarkdownElement(element, profile, warnings, foldedSink) {
  if (element === null || typeof element !== 'object') return element;
  if (element.tag === 'markdown') {
    const normalized = normalizeMarkdownForCard(element.content, {
      profile,
      warnings,
      folded: foldedSink,
    });
    return { tag: 'markdown', content: normalized.text };
  }
  if (Array.isArray(element.elements) && element.tag === 'collapsible_panel') {
    return {
      ...element,
      elements: element.elements.map((child) => normalizeMarkdownElement(child, profile, warnings, foldedSink)),
    };
  }
  if (Array.isArray(element.columns)) {
    return {
      ...element,
      columns: element.columns.map((column) =>
        Array.isArray(column?.elements)
          ? {
              ...column,
              elements: column.elements.map((child) => normalizeMarkdownElement(child, profile, warnings, foldedSink)),
            }
          : column,
      ),
    };
  }
  return element;
}

/**
 * Substitute folded placeholders inside one markdown element's lines
 * (R2 P1-1: exact placeholder match, not a cursor).
 *
 * @param {object} element markdown element
 * @param {Array<{placeholder: string, content: string, chars: number}>} folded
 * @returns {object[]} card elements (markdown + panels)
 */
function substituteFoldedInMarkdown(element, folded) {
  const panels = foldedEntriesToPanelElements(folded);
  const panelByPlaceholder = new Map(folded.map((entry, index) => [entry.placeholder, panels[index]]));
  const lines = element.content.split('\n');
  const output = [];
  for (const line of lines) {
    const key = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (panelByPlaceholder.has(key)) {
      output.push(panelByPlaceholder.get(key));
    } else {
      output.push(line);
    }
  }
  const content = [];
  let currentLines = [];
  for (const item of output) {
    if (item && typeof item === 'object' && item.tag === 'collapsible_panel') {
      if (currentLines.length > 0) {
        content.push({ tag: 'markdown', content: currentLines.join('\n') });
        currentLines = [];
      }
      content.push(item);
    } else {
      currentLines.push(item);
    }
  }
  if (currentLines.length > 0) {
    content.push({ tag: 'markdown', content: currentLines.join('\n') });
  }
  return content;
}

/**
 * Substitute folded placeholders inside a container element's nested
 * markdown children (collapsible_panel.elements, column_set columns).
 * Returns the element unchanged when nothing matches.
 *
 * @param {object} element a card element (container or leaf)
 * @param {Array<{placeholder: string, content: string, chars: number}>} folded
 * @returns {object} element with nested placeholders substituted
 */
function substituteFoldedNested(element, folded) {
  if (element === null || typeof element !== 'object' || folded.length === 0) {
    return element;
  }
  const substituteInArray = (items) =>
    items.flatMap((item) => {
      if (item === null || typeof item !== 'object') return [item];
      if (item.tag === 'markdown') return substituteFoldedInMarkdown(item, folded);
      return [substituteFoldedNested(item, folded)];
    });
  if (Array.isArray(element.elements)) {
    return { ...element, elements: substituteInArray(element.elements) };
  }
  if (Array.isArray(element.columns)) {
    return {
      ...element,
      columns: element.columns.map((column) =>
        Array.isArray(column?.elements) ? { ...column, elements: substituteInArray(column.elements) } : column,
      ),
    };
  }
  return element;
}

/**
 * Apply markdown normalization, folded panel substitution, and card-budget
 * degradation to rendered Card 2.0 elements.
 *
 * @param {object[]} elements rendered Card 2.0 elements
 * @param {{profile?: object, applyBudgetGuard?: boolean, warnings?: object[], folded?: object[], header?: object|null, config?: object|null}} [options]
 * @returns {{elements: object[], warnings: object[]}}
 */
export function applyGuardedCardPipeline(elements, options = {}) {
  const {
    profile = FEISHU_CARD_V2_PROFILE,
    applyBudgetGuard = true,
    warnings = [],
    folded = [],
    header = null,
    config = null,
  } = options;

  // When the caller pre-normalized block markdown and collected folded[]
  // (e.g. external-template.mjs), use those entries directly — do NOT
  // re-normalize (which would create duplicate folds).
  const preFolded = Array.isArray(folded) && folded.length > 0 ? folded : null;

  // Build card wrapper (budget guard measures the real card shape). R3 P1-3:
  // when the caller supplies the real header/config (external-template does),
  // guard against that envelope; otherwise reserve a safe default header/config
  // envelope so a caller-added header never silently overflows the budget.
  const card = {
    schema: '2.0',
    config: isPlainObject(config, { allowNullPrototype: false })
      ? structuredClone(config)
      : { width_mode: 'fill', update_multi: true },
    header: isPlainObject(header, { allowNullPrototype: false }) ? structuredClone(header) : defaultHeaderEnvelope(),
    body: { elements },
  };

  // Normalize + fold oversized markdown blocks (only when not pre-folded).
  // R2 P2-5: descends into nested passive markdown inside collapsible_panel
  // and column_set columns.
  let normalizedFolded = [];
  let newElements = elements;
  if (!preFolded) {
    normalizedFolded = [];
    newElements = elements.map((element) => normalizeMarkdownElement(element, profile, warnings, normalizedFolded));
  } else {
    normalizedFolded = preFolded;
  }

  // Substitute folded placeholders with collapsible_panel elements
  // (exact placeholder match — never a sequential cursor). R2 P2-5: the
  // substitution descends into nested containers (collapsible_panel.elements,
  // column_set columns) so pre-folded content nested inside a block is also
  // substituted, not left as a literal placeholder.
  const finalElements = [];
  for (const element of newElements) {
    if (element.tag === 'markdown' && normalizedFolded.length > 0) {
      finalElements.push(...substituteFoldedInMarkdown(element, normalizedFolded));
    } else {
      finalElements.push(substituteFoldedNested(element, normalizedFolded));
    }
  }

  card.body.elements = finalElements;

  // Run budget guard. R2 P2-6: panels produced by the normalizer are the
  // primary content, not an appendix — never fold them into "附录已折叠".
  // Rung 4 shrinks their inner markdown instead (they stay in place).
  const primaryPanels = finalElements.filter((el) => el.tag === 'collapsible_panel');
  if (applyBudgetGuard) {
    if (primaryPanels.length > 0) {
      // Lift normalizer panels out of rung 1's fold candidates only; rung 4
      // still measures and shrinks the full card including them.
      const candidate = {
        ...card,
        body: {
          elements: finalElements.map((el) => (el.tag === 'collapsible_panel' ? { ...el, __primaryPanel: true } : el)),
        },
      };
      const degraded = degradeCardBudget(candidate, profile);
      card.body.elements = degraded.card.body.elements.map((el) => {
        if (el && typeof el === 'object' && el.__primaryPanel) {
          const { __primaryPanel, ...panel } = el;
          return panel;
        }
        return el;
      });
      for (const w of degraded.warnings) warnings.push(w);
    } else {
      const degraded = degradeCardBudget(card, profile);
      card.body.elements = degraded.card.body.elements;
      for (const w of degraded.warnings) warnings.push(w);
    }
    // R3 P2-1: exactly ONE CARD_BUDGET_UNFIT — degradeCardBudget already
    // emits it when its own re-measure says unfittable; only backfill when
    // the degrade ladder stayed silent (e.g. interactive-only overflow).
    const measure = measureCardBudget(card, profile);
    const alreadyUnfit = warnings.some((w) => w.code === 'CARD_BUDGET_UNFIT');
    if (measure.over_budget && !alreadyUnfit) {
      warnings.push({
        code: 'CARD_BUDGET_UNFIT',
        message: `card still exceeds the profile budget (${measure.byte_length} bytes / ${measure.element_count} elements)`,
        suggestion:
          'Reduce passive card content (appendices, tables, code blocks) — interactive decision controls cannot be folded.',
        bytes_over: measure.bytes_over,
        elements_over: measure.elements_over,
      });
    }
  }

  // Frozen 02 3.2 return shape: { elements, warnings } — no invented keys.
  return { elements: card.body.elements, warnings };
}
