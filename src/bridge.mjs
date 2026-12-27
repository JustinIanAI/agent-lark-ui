/**
 * Inbound WebSocket bridge: Feishu `im.message.receive_v1` -> configured
 * webhook, plus the `card.action.trigger` HITL decision loop on one shared
 * WSClient long connection.
 *
 * Stable public facade re-exporting the focused modules under `src/bridge/`.
 */

export { DEFAULT_MEDIA_DOWNLOAD_CONCURRENCY } from './bridge/enrichment.mjs';
export { dedupeKeysForEvent, normalizeSweepListItem } from './bridge/gating.mjs';
export { createIncomingHandler } from './bridge/handler.mjs';
export { DEFAULT_HITL_MAINTAIN_MS, startBridge } from './bridge/runtime.mjs';
export { createSweepScheduler, runInboundSweep } from './bridge/sweep.mjs';
export { DEFAULT_INBOUND_GC_MS } from './config.mjs';
