// BLOCK-4 (Codex R1): child process that decides ONE feed-dedup reservation
// and appends the outcome to a shared JSONL file. Used by the cross-key
// burst-cap race test in test/feed-dedup.test.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { createFeedDedup } from '../../src/feed-dedup.mjs';

const [feedPath, dedupKey, runId] = process.argv.slice(2);
const outcomeFile = process.argv[2 + 3] ?? path.join(path.dirname(feedPath), 'outcomes.jsonl');
const guard = createFeedDedup({
  filePath: feedPath,
  burstCapPerWindow: 1,
  now: () => new Date('2026-12-18T00:00:00.000Z').toISOString(),
});
const decision = guard.decide({
  chatId: 'oc_race_chat',
  dedupKey,
  priority: 'normal',
  urgency: 'normal',
  subjectId: null,
  eventType: null,
  at: new Date('2026-12-18T00:00:00.000Z').toISOString(),
});
fs.appendFileSync(
  outcomeFile,
  `${JSON.stringify({ runId, dedupKey, action: decision.action })}\n`,
  'utf8',
);
