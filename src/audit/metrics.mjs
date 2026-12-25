/**
 * Pure, zero-dependency decision metrics aggregation.
 */

/**
 * @param {{ events?: any[], outboxStatus?: any, now?: any, corruptLinesSkipped?: number }} [options]
 */
export function computeDecisionMetrics({ events, outboxStatus, corruptLinesSkipped } = {}) {
  const list = Array.isArray(events) ? events : [];
  const counts = {
    sent: 0,
    resolved: 0,
    applied: 0,
    failed: 0,
    expired: 0,
    cancelled: 0,
    invalidated: 0,
    unauthorized_attempts: 0,
  };

  // unauthorized_attempts: TOTAL count of ALL unauthorized_attempt events
  // (never deduped per request, never overwritten by later events).
  let unauthorizedTotal = 0;

  // eligible_resolved_set: unique request_id with decision_resolved OR
  // decision_applied OR decision_failed (set-theoretic formula).
  const eligible = new Set();
  for (const event of list) {
    if (!event || typeof event !== 'object') continue;
    if (event.event === 'decision_resolved') eligible.add(event.request_id);
    if (event.event === 'decision_applied' || event.event === 'decision_failed') {
      eligible.add(event.request_id);
    }
  }

  // counts_by_state: resolved counts unique request_ids with ANY resolved
  // event (set-theoretic: resolved -> applied yields resolved:1, applied:1);
  // applied/failed count unique request_ids whose LATEST event is that state.
  const resolvedSet = new Set();
  for (const event of list) {
    if (!event || typeof event !== 'object') continue;
    if (event.event === 'decision_resolved') resolvedSet.add(event.request_id);
  }
  counts.resolved = resolvedSet.size;

  const latestByRequest = new Map();
  for (const event of list) {
    if (!event || typeof event !== 'object') continue;
    const id = event.request_id;
    if (typeof id !== 'string' || id === '') continue;
    if (!latestByRequest.has(id) || event.event_ts >= latestByRequest.get(id).event_ts) {
      latestByRequest.set(id, event);
    }
  }
  for (const latest of latestByRequest.values()) {
    if (latest.event === 'decision_sent') counts.sent += 1;
    else if (latest.event === 'decision_applied') counts.applied += 1;
    else if (latest.event === 'decision_failed') counts.failed += 1;
    else if (latest.event === 'decision_expired') counts.expired += 1;
    else if (latest.event === 'decision_cancelled') counts.cancelled += 1;
    else if (latest.event === 'decision_invalidated') counts.invalidated += 1;
  }

  for (const event of list) {
    if (!event || typeof event !== 'object') continue;
    if (event.event === 'unauthorized_attempt') unauthorizedTotal += 1;
  }

  const resolvedCount = eligible.size;
  const appliedSet = new Set();
  const failedSet = new Set();
  for (const [id, latest] of latestByRequest.entries()) {
    if (!eligible.has(id)) continue;
    if (latest.event === 'decision_applied') appliedSet.add(id);
    else if (latest.event === 'decision_failed') failedSet.add(id);
  }
  const closed_loop_rate = resolvedCount === 0 ? null : (appliedSet.size + failedSet.size) / resolvedCount;

  // Latency samples: response latency dedupes STRICTLY by request_id
  // (resolved + applied for one request_id = one sample); execution
  // latency dedupes by (request_id, execution_id). Never double-sampled.
  const responseSamples = [];
  const executionSamples = [];
  const responseSeen = new Set();
  const executionSeen = new Set();
  for (const event of list) {
    if (!event || typeof event !== 'object') continue;
    if (typeof event.created_at === 'string' && typeof event.resolved_at === 'string') {
      const created = Date.parse(event.created_at);
      const resolved = Date.parse(event.resolved_at);
      if (Number.isFinite(created) && Number.isFinite(resolved)) {
        const key = `${event.request_id ?? ''}`;
        if (!responseSeen.has(key)) {
          responseSeen.add(key);
          responseSamples.push(resolved - created);
        }
      }
    }
    if (typeof event.resolved_at === 'string' && typeof event.reported_at === 'string') {
      const resolved = Date.parse(event.resolved_at);
      const reported = Date.parse(event.reported_at);
      if (Number.isFinite(resolved) && Number.isFinite(reported)) {
        const key = `${event.request_id ?? ''}|${event.execution_id ?? ''}`;
        if (!executionSeen.has(key)) {
          executionSeen.add(key);
          executionSamples.push(reported - resolved);
        }
      }
    }
  }

  function percentile(samples, p) {
    if (samples.length === 0) return null;
    const sorted = [...samples].sort((a, b) => a - b);
    return sorted[Math.ceil(p * sorted.length) - 1];
  }

  const avgOf = (samples) =>
    samples.length === 0 ? null : samples.reduce((sum, value) => sum + value, 0) / samples.length;

  const outbox = outboxStatus ?? {
    pending: 0,
    in_flight: 0,
    delivered: 0,
    dead_letter: 0,
    compacted: 0,
    corrupt: 0,
    corrupt_lines_skipped: 0,
  };

  return {
    counts_by_state: counts,
    closed_loop_rate,
    response_latency_ms: {
      p50: percentile(responseSamples, 0.5),
      p95: percentile(responseSamples, 0.95),
      avg: avgOf(responseSamples),
      samples: responseSamples.length,
    },
    execution_latency_ms: {
      p50: percentile(executionSamples, 0.5),
      p95: percentile(executionSamples, 0.95),
      avg: avgOf(executionSamples),
      samples: executionSamples.length,
    },
    outbox: {
      pending: outbox.pending ?? 0,
      in_flight: outbox.in_flight ?? 0,
      delivered: outbox.delivered ?? 0,
      dead_letter: outbox.dead_letter ?? 0,
      compacted: outbox.compacted ?? 0,
      corrupt: outbox.corrupt ?? 0,
      backlog: (outbox.pending ?? 0) + (outbox.in_flight ?? 0),
      corrupt_lines_skipped: corruptLinesSkipped ?? outbox.corrupt_lines_skipped ?? 0,
    },
    unauthorized_attempts: unauthorizedTotal,
  };
}
