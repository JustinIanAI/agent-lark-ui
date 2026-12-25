/**
 * Deterministic UI Composer + ComposerAdapter extension seam for
 * `agent-lark-ui` (v0.9.0 Slice 2, ADR-CU-007 / ADR-CU-008).
 *
 * The core is a pure rule-based function of `(input, profile, layoutHint)`:
 * zero LLM calls, zero network, zero Math.random, zero wall-clock reads —
 * output is reproducible and composes in well under 5 ms. A pluggable
 * ComposerAdapter may override block composition per IM/tenant; it is
 * validated against the safe-blocks IR and the profile allowlist, raced
 * against a hard-capped timeout guard, and replaced losslessly by the
 * deterministic core output on ANY explicit-adapter failure. An absent
 * adapter is the normal path and emits ZERO warnings.
 */

import { MAX_BLOCKS, MAX_BLOCK_MARKDOWN, validateBlocks } from './blocks.mjs';
import { FEISHU_CARD_V2_PROFILE } from './im-capability.mjs';

export const MIN_CHUNK_LIMIT = 16;
export const LAYOUT_HINTS = Object.freeze(['compact', 'executive', 'detailed']);
export const COMPOSER_ADAPTER_MAX_NAME_LENGTH = 64;
export const COMPOSER_DEFAULT_TIMEOUT_MS = 250;
export const COMPOSER_MAX_TIMEOUT_MS = 10_000;

/**
 * Fail-closed error for an invalid layoutHint (closed enum).
 */
export class ComposerError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'ComposerError';
    this.code = code;
  }
}

/**
 * Programmatic adapter registry: hosts registerComposerAdapter once at
 * startup and pass adapters by reference (or by registered name) into
 * composeDecisionSurface. MCP carries only the NAME; the function never
 * crosses a process boundary.
 */
const adapterRegistry = new Map();

/**
 * Register a ComposerAdapter programmatically. Duplicate names fail closed.
 *
 * @param {{name: string, compose: Function}} adapter
 * @returns {{name: string}} the registered descriptor
 * @throws {ComposerError} DUPLICATE_COMPOSER_ADAPTER / INVALID_COMPOSER_ADAPTER
 */
export function registerComposerAdapter(adapter) {
  if (
    !adapter ||
    typeof adapter !== 'object' ||
    typeof adapter.name !== 'string' ||
    adapter.name.trim() === '' ||
    adapter.name.length > COMPOSER_ADAPTER_MAX_NAME_LENGTH ||
    typeof adapter.compose !== 'function'
  ) {
    throw new ComposerError(
      'INVALID_COMPOSER_ADAPTER',
      'adapter must be { name: string (<= 64 chars), compose(input, profile) }',
    );
  }
  if (adapterRegistry.has(adapter.name)) {
    throw new ComposerError('DUPLICATE_COMPOSER_ADAPTER', `composer adapter "${adapter.name}" is already registered`);
  }
  adapterRegistry.set(adapter.name, adapter);
  return { name: adapter.name };
}

/**
 * Look up a programmatically registered adapter by name (MCP wire carries
 * the NAME only — JSON-RPC cannot carry JS functions). Returns null when the
 * name is not registered.
 *
 * @param {unknown} name
 * @returns {object|null}
 */
export function getRegisteredComposerAdapter(name) {
  if (typeof name !== 'string' || name.length === 0) return null;
  return adapterRegistry.get(name) ?? null;
}

/**
 * Return the single adapter registered at host startup (the CLI host
 * process resolves its own registered adapter by reference — there is no
 * argv name on the wire). Returns null when nothing is registered, which is
 * the normal path: the deterministic core runs with zero warnings.
 *
 * @returns {object|null}
 */
export function getHostRegisteredComposerAdapter() {
  if (adapterRegistry.size === 0) return null;
  // A host registers at most one adapter at startup; with a registry of
  // several the FIRST registration wins deterministically (no wall-clock,
  // no random — the registry preserves insertion order).
  return adapterRegistry.values().next().value ?? null;
}

/**
 * Resolve an adapter supplied by reference or by registered name.
 *
 * @param {unknown} adapter
 * @returns {object|null} the adapter object or null when absent
 */
function resolveAdapter(adapter) {
  if (adapter === null || adapter === undefined) return null;
  if (typeof adapter === 'string') {
    return adapterRegistry.get(adapter) ?? null;
  }
  return adapter;
}

/**
 * Normalize the timeout budget (REQ-CU-009 Round 2 P2-7 lock):
 *   - `null` DISABLES the guard for this invocation (returns null — the
 *     adapter is awaited unbounded).
 *   - `undefined` (absent) is treated as the default 250 ms.
 *   - any other non-positive or non-finite value (0, negative, NaN) falls
 *     back to the default 250 ms — a wedged adapter can never race a
 *     zero/negative budget.
 *   - any value above the 10 000 ms hard cap clamps down to the cap.
 *
 * @param {unknown} timeoutMs
 * @returns {number|null} null = guard disabled
 */
function normalizeTimeoutMs(timeoutMs) {
  if (timeoutMs === null) return null;
  if (timeoutMs === undefined) return COMPOSER_DEFAULT_TIMEOUT_MS;
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs)) {
    return COMPOSER_DEFAULT_TIMEOUT_MS;
  }
  if (timeoutMs <= 0) return COMPOSER_DEFAULT_TIMEOUT_MS;
  return Math.min(timeoutMs, COMPOSER_MAX_TIMEOUT_MS);
}

/**
 * Validate layoutHint against the closed enum.
 *
 * @param {unknown} layoutHint
 * @returns {string} the validated hint
 */
function validateLayoutHint(layoutHint) {
  if (typeof layoutHint !== 'string' || !LAYOUT_HINTS.includes(layoutHint)) {
    throw new ComposerError('INVALID_LAYOUT_HINT', `layout_hint must be one of ${LAYOUT_HINTS.join(' | ')}`);
  }
  return layoutHint;
}

/**
 * Drop blocks outside the profile's `allowed_block_types` allowlist (P1-5).
 * The core rule tables emit a fixed sequence; when a host injects a
 * restricted profile, every emitted block must still be allowlisted
 * (REQ-CU-008 / AC-16). Dropping is the only lossless option — the actions
 * block carries the decision controls and is always preserved.
 *
 * @param {object[]} blocks
 * @param {object} profile
 * @returns {object[]}
 */
function filterBlocksByAllowlist(blocks, profile) {
  const allowed = Array.isArray(profile?.allowed_block_types) ? profile.allowed_block_types : null;
  if (allowed === null) return blocks;
  return blocks.filter((block) => allowed.includes(block.type));
}

function hasMarkdown(block) {
  return typeof block?.markdown === 'string' && block.markdown !== '';
}

/**
 * Cap the emitted block count at MAX_BLOCKS (64). `otherBlocks` is the FULL
 * non-markdown set in input order (early table / metric_row / image included),
 * and `actions` is always preserved. Fail-closed with CAP_OVERFLOW_NON_MARKDOWN
 * when non-markdown blocks alone cannot fit.
 *
 * @param {object[]} blocks
 * @param {number} maxMarkdown
 * @returns {object[]}
 */
export function capBlocksAtSchemaLimit(blocks, maxMarkdown) {
  if (!Array.isArray(blocks) || blocks.length <= MAX_BLOCKS) return blocks;
  const actionsBlock = blocks.find((block) => block.type === 'actions');
  const rest = actionsBlock === undefined ? blocks : blocks.filter((block) => block !== actionsBlock);
  const markdownBlocks = rest.filter((block) => hasMarkdown(block));
  const otherBlocks = rest.filter((block) => !hasMarkdown(block));
  if (otherBlocks.length > MAX_BLOCKS - 2) {
    throw new ComposerError(
      'CAP_OVERFLOW_NON_MARKDOWN',
      `Non-markdown blocks (${otherBlocks.length}) exceed the ${MAX_BLOCKS - 2}-slot budget.`,
    );
  }
  const keepCount = Math.max(0, MAX_BLOCKS - 2 - otherBlocks.length);
  const keep = markdownBlocks.slice(0, keepCount);
  const overflow = markdownBlocks.slice(keepCount);
  const markdownTail = overflow
    .map((block) => (typeof block.markdown === 'string' ? block.markdown : ''))
    .filter((markdown) => markdown.length > 0)
    .join('\n\n')
    .slice(0, maxMarkdown);
  const merged = [...keep, ...otherBlocks];
  if (markdownTail.length > 0) {
    merged.push({
      type: 'collapsible',
      title: '查看更多证据',
      expanded: false,
      markdown: markdownTail,
    });
  }
  if (actionsBlock !== undefined) merged.push(actionsBlock);
  return merged;
}

/**
 * Validate adapter output against the safe-blocks IR AND the profile
 * allowlist. Never merged, never partially applied: any failure rejects the
 * whole output.
 *
 * @param {unknown} blocks
 * @param {object} profile
 * @returns {boolean}
 */
function adapterOutputIsValid(blocks, profile) {
  if (!Array.isArray(blocks) || blocks.length === 0) return false;
  const validation = validateBlocks(blocks);
  if (!validation.ok) return false;
  const allowed = Array.isArray(profile?.allowed_block_types) ? profile.allowed_block_types : [];
  return blocks.every((block) => allowed.includes(block.type));
}

/**
 * Synchronous deterministic surface composition using an injected core block
 * builder. Validates `layoutHint`, caps blocks at `MAX_BLOCKS`, filters by
 * `profile.allowed_block_types`, and returns zero warnings.
 *
 * @param {object} input template-prepared evidence
 * @param {{profile?: object, layoutHint?: string, buildCoreBlocks: (input: object, layoutHint: string, profile: object) => object[]}} options
 * @returns {{blocks: object[], warnings: object[], source: 'core'}}
 * @throws {ComposerError} INVALID_LAYOUT_HINT / INVALID_CORE_BUILDER
 */
export function composeSurfaceSync(
  input,
  { profile = undefined, layoutHint = 'detailed', buildCoreBlocks } = /** @type {any} */ ({}),
) {
  const hint = validateLayoutHint(layoutHint);
  if (typeof buildCoreBlocks !== 'function') {
    throw new ComposerError('INVALID_CORE_BUILDER', 'buildCoreBlocks must be a function');
  }
  const resolvedProfile = profile === undefined ? FEISHU_CARD_V2_PROFILE : profile;
  return {
    blocks: filterBlocksByAllowlist(
      capBlocksAtSchemaLimit(
        buildCoreBlocks(input, hint, resolvedProfile),
        Math.min(resolvedProfile.max_block_markdown, MAX_BLOCK_MARKDOWN),
      ),
      resolvedProfile,
    ),
    warnings: [],
    source: 'core',
  };
}

/**
 * Synchronous deterministic block-surface composition: validate the closed
 * layoutHint enum and safe-blocks IR, cap at the schema limit, filter by the
 * profile allowlist and report zero warnings. Limits come from `profile`
 * only. Throws ComposerError (INVALID_BLOCKS / INVALID_LAYOUT_HINT) so the
 * L4 pipeline can convert a stage failure into its fallback element.
 *
 * @param {unknown} blocks
 * @param {{profile?: object, layoutHint?: string}} [options]
 * @returns {{blocks: object[], warnings: object[], source: 'core'}}
 */
export function composeBlockSurfaceSync(blocks, { profile = FEISHU_CARD_V2_PROFILE, layoutHint = 'detailed' } = {}) {
  validateLayoutHint(layoutHint);
  if (!Array.isArray(blocks)) {
    throw new ComposerError('INVALID_BLOCKS', 'blocks must be an array of safe semantic blocks');
  }
  const validation = validateBlocks(blocks);
  if (!validation.ok) {
    throw new ComposerError('INVALID_BLOCKS', 'blocks fail safe semantic block validation');
  }
  const resolvedProfile = profile === undefined ? FEISHU_CARD_V2_PROFILE : profile;
  return {
    blocks: filterBlocksByAllowlist(
      capBlocksAtSchemaLimit(blocks, Math.min(resolvedProfile.max_block_markdown, MAX_BLOCK_MARKDOWN)),
      resolvedProfile,
    ),
    warnings: [],
    source: 'core',
  };
}

/**
 * Execute an explicit ComposerAdapter against a clamped timeout budget,
 * validate its output against safe-blocks IR and the profile allowlist, and
 * fall back losslessly to `coreBlocks` with one `COMPOSER_ADAPTER_FALLBACK`
 * warning on any error, timeout, or invalid output.
 *
 * @param {object} resolvedAdapter
 * @param {unknown} adapterInput
 * @param {object[]} coreBlocks
 * @param {object} profile
 * @param {number|null|undefined} timeoutMs
 * @returns {Promise<{blocks: object[], warnings: object[], source: 'core'|'adapter', adapter_name?: string}>}
 */
async function runComposerAdapter(resolvedAdapter, adapterInput, coreBlocks, profile, timeoutMs) {
  const adapterName =
    typeof resolvedAdapter === 'string'
      ? resolvedAdapter
      : typeof resolvedAdapter.name === 'string'
        ? resolvedAdapter.name
        : 'adapter';
  let outcome;
  try {
    const result = resolvedAdapter.compose(adapterInput, profile);
    if (result && typeof result.then === 'function') {
      const budget = normalizeTimeoutMs(timeoutMs);
      // timeoutMs === null disables the guard for this invocation: await the
      // adapter unbounded rather than racing it against a budget.
      outcome =
        budget === null
          ? await result.then(
              (value) => ({ status: 'fulfilled', value }),
              (error) => ({ status: 'rejected', error }),
            )
          : await awaitRace(result, budget);
    } else {
      outcome = { status: 'fulfilled', value: result };
    }
  } catch (error) {
    outcome = { status: 'rejected', error };
  }
  if (outcome.status === 'fulfilled' && adapterOutputIsValid(outcome.value, profile)) {
    return {
      blocks: outcome.value,
      warnings: [],
      source: 'adapter',
      adapter_name: adapterName,
    };
  }
  const reason = outcome.status === 'rejected' ? 'error' : outcome.status === 'timeout' ? 'timeout' : 'invalid_output';
  return {
    blocks: coreBlocks,
    warnings: [
      {
        code: 'COMPOSER_ADAPTER_FALLBACK',
        reason,
        adapter: adapterName,
      },
    ],
    source: 'core',
  };
}

/**
 * Async block-surface composition: absent adapter returns deterministic core
 * with zero warnings; explicit adapter is raced and validated via
 * `runComposerAdapter`.
 *
 * @param {unknown} blocks
 * @param {{profile?: object, layoutHint?: string, adapter?: object|string|null, timeoutMs?: number|null}} [options]
 * @returns {Promise<{blocks: object[], warnings: object[], source: 'core'|'adapter', adapter_name?: string}>}
 */
export async function composeBlockSurface(
  blocks,
  {
    profile = FEISHU_CARD_V2_PROFILE,
    layoutHint = 'detailed',
    adapter = null,
    timeoutMs = COMPOSER_DEFAULT_TIMEOUT_MS,
  } = {},
) {
  const hint = validateLayoutHint(layoutHint);
  const resolvedProfile = profile === undefined ? FEISHU_CARD_V2_PROFILE : profile;
  const core = composeBlockSurfaceSync(blocks, {
    profile: resolvedProfile,
    layoutHint: hint,
  }).blocks;
  const resolvedAdapter = resolveAdapter(adapter);
  if (resolvedAdapter === null) {
    return { blocks: core, warnings: [], source: 'core' };
  }
  return runComposerAdapter(resolvedAdapter, blocks, core, resolvedProfile, timeoutMs);
}

/**
 * Async deterministic surface composition with an injected core block builder
 * and optional ComposerAdapter (timeout race + allowlist validation + lossless
 * fallback to deterministic core).
 *
 * @param {object} input template-prepared evidence
 * @param {{
 *   profile?: object,
 *   layoutHint?: string,
 *   adapter?: object|string|null,
 *   timeoutMs?: number|null,
 *   buildCoreBlocks: (input: object, layoutHint: string, profile: object) => object[],
 * }} options
 * @returns {Promise<{blocks: object[], warnings: object[], source: 'core'|'adapter', adapter_name?: string}>}
 * @throws {ComposerError} INVALID_LAYOUT_HINT / INVALID_CORE_BUILDER
 */
export async function composeSurface(
  input,
  {
    profile = FEISHU_CARD_V2_PROFILE,
    layoutHint = 'detailed',
    adapter = null,
    timeoutMs = COMPOSER_DEFAULT_TIMEOUT_MS,
    buildCoreBlocks,
  } = /** @type {any} */ ({}),
) {
  const hint = validateLayoutHint(layoutHint);
  const resolvedProfile = profile === undefined ? FEISHU_CARD_V2_PROFILE : profile;
  const resolvedAdapter = resolveAdapter(adapter);
  if (resolvedAdapter === null) {
    return composeSurfaceSync(input, { profile: resolvedProfile, layoutHint: hint, buildCoreBlocks });
  }
  const core = composeSurfaceSync(input, {
    profile: resolvedProfile,
    layoutHint: hint,
    buildCoreBlocks,
  }).blocks;
  return runComposerAdapter(resolvedAdapter, input, core, resolvedProfile, timeoutMs);
}

/**
 * Race an async adapter result against the (clamped) budget. Resolves to
 * { status: 'fulfilled', value } or { status: 'timeout' }. The adapter's
 * promise is never cancelled (JS cannot) but its result is discarded.
 *
 * @param {Promise<unknown>} promise
 * @param {number} budgetMs
 * @returns {Promise<{ status: string, value?: unknown, error?: unknown }>}
 */
function awaitRace(promise, budgetMs) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ status: 'timeout' });
    }, budgetMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ status: 'fulfilled', value });
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ status: 'rejected', error });
      },
    );
  });
}
