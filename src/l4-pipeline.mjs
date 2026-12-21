/**
 * Unified L4 render pipeline (REQ-W3-011 / REQ-W3-012, ADR-W3-014).
 *
 * Every card surface — the eight built-in templates, the declarative external
 * template path, and raw `blocks[]` callers — flows through the same stages:
 *
 *   1. validate + deterministic block-surface composition (profile allowlist,
 *      schema cap) through `ui-composer` (optional adapter seam for async)
 *   2. guarded render (markdown normalize/fold, budget degrade/measure) via
 *      `renderBlocksToElementsGuarded`
 *   3. Card 2.0 envelope assembly with the caller's header/config
 *
 * All limits come from the injected capability profile (FEISHU_CARD_V2_PROFILE
 * by default); this module never hard-codes a profile limit. Any stage
 * exception yields a valid Card 2.0 fallback markdown element plus an
 * `L4_PIPELINE_FALLBACK` stage warning and never throws out of render/compile.
 */

import { renderBlocksToElementsGuarded } from './blocks.mjs';
import { FEISHU_CARD_V2_PROFILE } from './im-capability.mjs';
import {
  COMPOSER_DEFAULT_TIMEOUT_MS,
  composeBlockSurface,
  composeBlockSurfaceSync,
} from './ui-composer.mjs';

export const L4_PIPELINE_FALLBACK_CODE = 'L4_PIPELINE_FALLBACK';

export const L4_FALLBACK_ELEMENT = Object.freeze({
  tag: 'markdown',
  content: '⚠️ 卡片渲染已降级，请查看原始请求内容。',
});

/**
 * Frozen warning key whitelist shared by pipeline, built-in templates, and
 * external-template diagnostics. Feed-dedup warning envelopes keep their own
 * separate frozen keys and are not passed through this filter.
 */
export const L4_WARNING_WHITELIST = Object.freeze([
  'code',
  'message',
  'suggestion',
  'reason',
  'adapter',
  'bytes_over',
  'elements_over',
  'bytes',
  'chars',
  'kind',
  'count',
  'field',
  'why',
  'hint',
  'stage',
  'limit',
  'cell_path',
]);

function isPlainObject(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function fallbackElement() {
  return { tag: L4_FALLBACK_ELEMENT.tag, content: L4_FALLBACK_ELEMENT.content };
}

function defaultCardConfig() {
  return { width_mode: 'fill', update_multi: true };
}

/**
 * Filter one warning object down to the frozen key whitelist, omitting
 * undefined values (the payload sanitizer rejects undefined). Returns null
 * when nothing survives.
 *
 * @param {unknown} warning
 * @returns {object|null}
 */
export function sanitizeL4Warning(warning) {
  if (!isPlainObject(warning)) return null;
  const filtered = {};
  for (const key of L4_WARNING_WHITELIST) {
    if (
      Object.prototype.hasOwnProperty.call(warning, key) &&
      warning[key] !== undefined
    ) {
      filtered[key] = warning[key];
    }
  }
  return Object.keys(filtered).length > 0 ? filtered : null;
}

/**
 * Sanitize a warnings array against the frozen key whitelist.
 *
 * @param {unknown} warnings
 * @returns {object[]}
 */
export function sanitizeL4Warnings(warnings) {
  if (!Array.isArray(warnings)) return [];
  const output = [];
  for (const warning of warnings) {
    const filtered = sanitizeL4Warning(warning);
    if (filtered !== null) output.push(filtered);
  }
  return output;
}

function classifyGuardedError(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  const message = typeof error?.message === 'string' ? error.message : '';
  if (code === 'INVALID_BLOCKS' || error?.name === 'BlocksValidationError') {
    return 'validate';
  }
  if (code === 'INVALID_LAYOUT_HINT' || error?.name === 'ComposerError') {
    return 'compose';
  }
  if (/budget/i.test(code) || /budget/i.test(message)) return 'budget';
  return 'render';
}

/**
 * Synchronous deterministic L4 render: validate/compose → guarded render/fold
 * → budget → elements. Never throws: any stage failure returns the fallback
 * markdown element with an `L4_PIPELINE_FALLBACK` stage warning.
 *
 * @param {unknown} blocks
 * @param {{profile?: object, warnings?: object[], folded?: object[], header?: object|null, config?: object|null, applyBudgetGuard?: boolean}} [options]
 * @returns {{elements: object[], warnings: object[]}}
 */
export function renderL4Blocks(
  blocks,
  {
    profile = FEISHU_CARD_V2_PROFILE,
    warnings = [],
    folded = [],
    header = null,
    config = null,
    applyBudgetGuard = true,
  } = {},
) {
  const activeProfile = profile === undefined ? FEISHU_CARD_V2_PROFILE : profile;
  const warningSink = Array.isArray(warnings) ? warnings : [];
  let composed;
  try {
    composed = composeBlockSurfaceSync(blocks, { profile: activeProfile }).blocks;
  } catch (error) {
    const stage = error?.code === 'INVALID_BLOCKS' ? 'validate' : 'compose';
    warningSink.push({ code: L4_PIPELINE_FALLBACK_CODE, stage });
    return { elements: [fallbackElement()], warnings: warningSink };
  }
  try {
    const rendered = renderBlocksToElementsGuarded(composed, {
      profile: activeProfile,
      warnings: warningSink,
      folded,
      header,
      config,
      applyBudgetGuard,
    });
    return { elements: rendered.elements, warnings: warningSink };
  } catch (error) {
    const stage = classifyGuardedError(error);
    warningSink.push({ code: L4_PIPELINE_FALLBACK_CODE, stage });
    return { elements: [fallbackElement()], warnings: warningSink };
  }
}

function buildCardEnvelope(header, config, elements) {
  const card = { schema: '2.0' };
  if (header !== null && header !== undefined) card.header = header;
  card.config = config;
  card.body = { elements };
  return card;
}

/**
 * Async L4 pipeline with the composer adapter seam: compose through
 * `composeBlockSurface` (timeout race, validation, deterministic fallback),
 * then run the guarded render/fold/budget stages and assemble a Card 2.0.
 * Never throws; any stage failure returns a valid fallback Card 2.0 with
 * `source: 'fallback'` and an `L4_PIPELINE_FALLBACK` stage warning.
 *
 * @param {unknown} blocks
 * @param {{profile?: object, layoutHint?: string, adapter?: object|string|null, timeoutMs?: number|null, header?: object|null, config?: object|null, warnings?: object[], folded?: object[], applyBudgetGuard?: boolean}} [options]
 * @returns {Promise<{ok: true, blocks: object[], elements: object[], warnings: object[], card: object, source: 'core'|'adapter'|'fallback'}>}
 */
export async function runL4Pipeline(
  blocks,
  {
    profile = FEISHU_CARD_V2_PROFILE,
    layoutHint = 'detailed',
    adapter = null,
    timeoutMs = undefined,
    header = null,
    config = null,
    warnings = [],
    folded = [],
    applyBudgetGuard = true,
  } = {},
) {
  const activeProfile = profile === undefined ? FEISHU_CARD_V2_PROFILE : profile;
  const warningSink = Array.isArray(warnings) ? warnings : [];
  const cardConfig = isPlainObject(config) ? config : defaultCardConfig();
  const fallbackResult = (stage) => {
    warningSink.push({ code: L4_PIPELINE_FALLBACK_CODE, stage });
    const elements = [fallbackElement()];
    return {
      ok: true,
      blocks: [],
      elements,
      warnings: warningSink,
      card: buildCardEnvelope(header, cardConfig, elements),
      source: 'fallback',
    };
  };

  let composedResult;
  try {
    composedResult = await composeBlockSurface(blocks, {
      profile: activeProfile,
      layoutHint,
      adapter,
      timeoutMs:
        timeoutMs === undefined ? COMPOSER_DEFAULT_TIMEOUT_MS : timeoutMs,
    });
  } catch (error) {
    return fallbackResult(classifyGuardedError(error));
  }
  if (Array.isArray(composedResult.warnings) && composedResult.warnings.length > 0) {
    warningSink.push(...composedResult.warnings);
  }
  const composedBlocks = composedResult.blocks;
  const source = composedResult.source === 'adapter' ? 'adapter' : 'core';

  let elements;
  try {
    const rendered = renderBlocksToElementsGuarded(composedBlocks, {
      profile: activeProfile,
      warnings: warningSink,
      folded,
      header,
      config: cardConfig,
      applyBudgetGuard,
    });
    elements = rendered.elements;
  } catch (error) {
    return fallbackResult(classifyGuardedError(error));
  }

  return {
    ok: true,
    blocks: composedBlocks,
    elements,
    warnings: warningSink,
    card: buildCardEnvelope(header, cardConfig, elements),
    source,
  };
}

/**
 * Convenience raw-block surface: defaults config to
 * `{ width_mode: 'fill', update_multi: true }`, runs `runL4Pipeline`, and
 * returns `{ ok: true, schema: '2.0', elements, warnings, card, blocks, source }`.
 * No template request validation; blocks are still validated by the pipeline.
 *
 * @param {unknown} blocks
 * @param {object} [options]
 * @returns {Promise<{ok: true, schema: '2.0', elements: object[], warnings: object[], card: object, blocks: object[], source: 'core'|'adapter'|'fallback'}>}
 */
export async function renderRawL4Surface(blocks, options = {}) {
  const { config = null, ...rest } = options ?? {};
  const resolvedConfig = isPlainObject(config) ? config : defaultCardConfig();
  const result = await runL4Pipeline(blocks, { ...rest, config: resolvedConfig });
  return {
    ok: true,
    schema: '2.0',
    elements: result.elements,
    warnings: result.warnings,
    card: result.card,
    blocks: result.blocks,
    source: result.source,
  };
}
