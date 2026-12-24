import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LIMITS,
  MAX_OPTIONS,
  REQUEST_FIELDS,
  normalizeDecisionRequest,
} from '../src/hitl-protocol.mjs';
import { createCardActionHandler } from '../src/hitl-callback.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';
import { formatOrcaInboundPayload } from '../src/adapters/orca-inbound.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROTOCOL_DOC_PATH = path.join(REPO_ROOT, 'docs', 'protocol.md');
const PROTOCOL_DOC = fs.readFileSync(PROTOCOL_DOC_PATH, 'utf8');

function extractSection(markdown, headingPrefix, nextHeadingPrefix) {
  const start = markdown.indexOf(headingPrefix);
  assert.notEqual(start, -1, `Missing section heading "${headingPrefix}" in docs/protocol.md`);
  const end = nextHeadingPrefix ? markdown.indexOf(nextHeadingPrefix, start + headingPrefix.length) : -1;
  return end === -1 ? markdown.slice(start) : markdown.slice(start, end);
}

function extractFirstJsonBlockAfter(markdown, marker) {
  const markerIdx = markdown.indexOf(marker);
  assert.notEqual(markerIdx, -1, `Missing marker "${marker}" in docs/protocol.md`);
  const after = markdown.slice(markerIdx + marker.length);
  const match = after.match(/```json\s*\n([\s\S]*?)\n```/);
  assert.ok(match, `Missing JSON code block after "${marker}" in docs/protocol.md`);
  const sanitized = match[1].replace(/\{\s*"\.\.\.[^"]*"\s*\}/g, '{}');
  return JSON.parse(sanitized);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function limitNumberPattern(num) {
  const plain = String(num);
  const grouped = Number(num).toLocaleString('en-US');
  if (plain === grouped) return escapeRegExp(plain);
  return `(?:${escapeRegExp(plain)}|${escapeRegExp(grouped)})`;
}

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-contract-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const SECTION_1 = extractSection(
  PROTOCOL_DOC,
  '## 1. DecisionRequest schema',
  '## 2.',
);
const SECTION_3 = extractSection(
  PROTOCOL_DOC,
  '## 3.',
  '## 4.',
);

test('protocol contract constants are exported and frozen', () => {
  assert.equal(Array.isArray(REQUEST_FIELDS), true);
  assert.equal(Object.isFrozen(REQUEST_FIELDS), true);
  assert.equal(Number.isInteger(MAX_OPTIONS), true);
  assert.ok(MAX_OPTIONS > 0);
  assert.equal(typeof LIMITS, 'object');
  assert.notEqual(LIMITS, null);
  assert.equal(Object.isFrozen(LIMITS), true);
});

test('docs/protocol.md section 1 schema table documents every field in REQUEST_FIELDS', () => {
  const tableFields = new Set();
  for (const line of SECTION_1.split(/\r?\n/)) {
    const match = line.match(/^\|\s*`([^`]+)`\s*\|/);
    if (match) tableFields.add(match[1]);
  }

  for (const field of REQUEST_FIELDS) {
    assert.equal(
      tableFields.has(field),
      true,
      `REQUEST_FIELDS entry "${field}" is missing from docs/protocol.md section 1 schema table`,
    );
  }
});

test('docs/protocol.md section 1 documents MAX_OPTIONS, every bound in LIMITS, and fail-closed allowed_approvers', () => {
  assert.match(
    SECTION_1,
    new RegExp(`MAX_OPTIONS\\s*=\\s*${limitNumberPattern(MAX_OPTIONS)}`),
    `docs/protocol.md section 1 must document MAX_OPTIONS = ${MAX_OPTIONS}`,
  );

  // Every key in LIMITS must be explicitly checked against section 1 so adding
  // or changing a bound in src/hitl-protocol.mjs without updating docs/protocol.md fails.
  const limitMatchers = {
    source_bot: (n) => new RegExp(`\`source_bot\`[^\\n]*≤\\s*${limitNumberPattern(n)}\\s*chars`),
    title: (n) => new RegExp(`\`title\`[^\\n]*≤\\s*${limitNumberPattern(n)}\\s*chars`),
    summary: (n) => new RegExp(`\`summary\`[^\\n]*≤\\s*${limitNumberPattern(n)}\\s*chars`),
    detail: (n) => new RegExp(`\`detail_markdown\`[^\\n]*≤\\s*${limitNumberPattern(n)}\\s*chars`),
    optionId: (n) => new RegExp(`\`id\`\\s*≤\\s*${limitNumberPattern(n)}\\s*chars`),
    optionLabel: (n) => new RegExp(`\`label\`\\s*≤\\s*${limitNumberPattern(n)}\\s*chars`),
    optionDescription: (n) => new RegExp(`\`description\\?:\\s*string\`[^\\n]*≤\\s*${limitNumberPattern(n)}\\s*chars`),
    optionButtonLabel: (n) => new RegExp(`\`button_label\\?:\\s*string\`[^\\n]*≤\\s*${limitNumberPattern(n)}\\s*chars`),
    imageKey: (n) => new RegExp(`\`img_key\`[^\\n]*≤\\s*${limitNumberPattern(n)}\\s*chars`),
    imageAlt: (n) => new RegExp(`\`alt\`[^\\n]*≤\\s*${limitNumberPattern(n)}\\s*chars`),
    subjectId: (n) => new RegExp(`\`subject_id\`[^\\n]*≤\\s*${limitNumberPattern(n)}\\s*chars`),
    subjectRevision: (n) => new RegExp(`\`subject_revision\`[^\\n]*≤\\s*${limitNumberPattern(n)}\\s*chars`),
  };

  assert.deepEqual(
    Object.keys(LIMITS).sort(),
    Object.keys(limitMatchers).sort(),
    'LIMITS keys drifted from protocol contract test coverage',
  );

  for (const [limitKey, bound] of Object.entries(LIMITS)) {
    assert.match(
      SECTION_1,
      limitMatchers[limitKey](bound),
      `docs/protocol.md section 1 does not document LIMITS.${limitKey} = ${bound}`,
    );
  }

  const allowedApproversRow = SECTION_1.split(/\r?\n/).find((line) =>
    line.startsWith('| `allowed_approvers` |'),
  );
  assert.ok(allowedApproversRow, 'Missing allowed_approvers row in docs/protocol.md section 1');
  assert.match(allowedApproversRow, /`null`/);
  assert.match(allowedApproversRow, /`\[\]`/);
  assert.match(allowedApproversRow, /fail-closed/i);
});

test('docs/protocol.md section 3 forwarded webhook payload matches live createCardActionHandler payload', async (t) => {
  const docWebhook = extractFirstJsonBlockAfter(
    SECTION_3,
    '### Forwarded payload (default `generic` adapter)',
  );

  const store = new HitlRequestStore({
    filePath: path.join(tmpDir(t), 'requests.json'),
    now: () => new Date('2026-12-15T14:30:00.000Z'),
  });
  const request = normalizeDecisionRequest({
    request_id: 'req_contract_webhook_1',
    source_bot: 'assistant',
    goal_id: 'goal_contract',
    item_id: 1,
    subject_id: 'pr:example-repo#42',
    subject_revision: 'rev-1',
    kind: 'approval',
    title: 'Contract check',
    summary: 'Verify webhook payload keys.',
  });
  store.register(request, { message_id: 'om_contract_1', chat_id: 'oc_contract_1' });

  const forwarded = [];
  const forwardedContexts = [];
  const handler = createCardActionHandler({
    config: {
      allowedSenderOpenIds: ['ou_owner'],
      allowedOpenIds: ['ou_owner'],
    },
    hitlStore: store,
    forwardToWebhook: async (payload, context) => {
      forwarded.push(payload);
      forwardedContexts.push(context);
      return { ok: true };
    },
    now: () => '2026-12-15T14:32:05.000Z',
  });

  await handler({
    schema: '2.0',
    header: {
      event_id: 'evt_contract_1',
      event_type: 'card.action.trigger',
      create_time: '1765809000000',
    },
    event: {
      operator: { open_id: 'ou_owner' },
      token: 'tok',
      action: {
        tag: 'button',
        value: {
          protocol: 'agent_hitl_v1',
          request_id: 'req_contract_webhook_1',
          source_bot: 'assistant',
          choice_id: 'approve',
          subject_revision: 'rev-1',
        },
      },
      context: {
        open_message_id: 'om_contract_1',
        open_chat_id: 'oc_contract_1',
      },
    },
  });
  await handler.waitForIdle();

  assert.equal(forwarded.length, 1);
  const livePayload = forwarded[0];
  assert.deepEqual(
    Object.keys(livePayload).sort(),
    Object.keys(docWebhook).sort(),
    'Outbound card.action.trigger webhook keys drifted from docs/protocol.md section 3 example',
  );

  const orcaPayload = formatOrcaInboundPayload(livePayload, forwardedContexts[0]);
  for (const key of Object.keys(livePayload)) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(orcaPayload, key),
      true,
      `orca-inbound adapter dropped webhook key "${key}"`,
    );
  }
});

test('docs/protocol.md section 3 HitlRequestStore record shape documents live v2 store keys', (t) => {
  const docRecord = extractFirstJsonBlockAfter(
    SECTION_3,
    'Record shape (same fields persisted inside revision envelopes):',
  );
  const docTopKeys = new Set(Object.keys(docRecord));
  const docProcessingKeys = new Set(Object.keys(docRecord.processing));
  const docResolutionKeys = new Set(Object.keys(docRecord.resolution));

  const store = new HitlRequestStore({
    filePath: path.join(tmpDir(t), 'store-contract.json'),
    now: () => new Date('2026-12-15T14:30:00.000Z'),
  });

  const reqResolved = normalizeDecisionRequest({
    request_id: 'req_store_contract_1',
    source_bot: 'assistant',
    kind: 'approval',
    title: 'Store contract 1',
    summary: 'Check pending, processing, and resolved store keys.',
    subject_id: 'pr:example-repo#101',
    subject_revision: 'rev-1',
  });
  store.register(reqResolved, { message_id: 'om_1', chat_id: 'oc_1' });
  const pending = store.get('req_store_contract_1');
  assert.ok(pending);
  for (const key of Object.keys(pending)) {
    assert.equal(
      docTopKeys.has(key),
      true,
      `HitlRequestStore pending record key "${key}" is missing from docs/protocol.md section 3 record shape`,
    );
  }

  const begun = store.beginProcessing(
    'req_store_contract_1',
    {
      operator_id: 'ou_owner',
      event_id: 'evt_store_1',
      choice_id: 'approve',
      choice_label: '✅ 批准',
      input_text: '',
      started_at: '2026-12-15T14:32:05.000Z',
    },
    '2026-12-15T14:32:05.000Z',
  );
  assert.equal(begun.ok, true);
  for (const key of Object.keys(begun.record)) {
    assert.equal(
      docTopKeys.has(key),
      true,
      `HitlRequestStore processing record key "${key}" is missing from docs/protocol.md section 3 record shape`,
    );
  }
  for (const key of Object.keys(begun.record.processing)) {
    assert.equal(
      docProcessingKeys.has(key),
      true,
      `HitlRequestStore processing.${key} is missing from docs/protocol.md section 3 record shape`,
    );
  }

  const resolved = store.commitResolved(
    'req_store_contract_1',
    {
      choice_id: 'approve',
      choice_label: '✅ 批准',
      input_text: 'LGTM',
      operator_id: 'ou_owner',
      resolved_at: '2026-12-15T14:32:06.000Z',
      event_id: 'evt_store_1',
    },
    { lease_id: begun.record.processing.lease_id },
  );
  assert.equal(resolved.ok, true);
  for (const key of Object.keys(resolved.record)) {
    assert.equal(
      docTopKeys.has(key),
      true,
      `HitlRequestStore resolved record key "${key}" is missing from docs/protocol.md section 3 record shape`,
    );
  }
  for (const key of Object.keys(resolved.record.resolution)) {
    assert.equal(
      docResolutionKeys.has(key),
      true,
      `HitlRequestStore resolution.${key} is missing from docs/protocol.md section 3 record shape`,
    );
  }

  const reqInvalidated = normalizeDecisionRequest({
    request_id: 'req_store_contract_2',
    source_bot: 'assistant',
    kind: 'approval',
    title: 'Store contract 2',
    summary: 'Check invalidated_at and subject_generation.',
    subject_id: 'pr:example-repo#102',
    subject_revision: 'rev-1',
  });
  store.register(reqInvalidated, { message_id: 'om_2', chat_id: 'oc_1' });
  const invalidated = store.invalidate('req_store_contract_2', {
    reason: 'superseded',
  });
  assert.equal(invalidated.ok, true);
  assert.ok(invalidated.record.invalidated_at);
  assert.equal(
    docTopKeys.has('invalidated_at'),
    true,
    'HitlRequestStore key "invalidated_at" is missing from docs/protocol.md section 3 record shape',
  );
  assert.equal(
    docTopKeys.has('subject_generation'),
    true,
    'HitlRequestStore key "subject_generation" is missing from docs/protocol.md section 3 record shape',
  );

  const reqCancelled = normalizeDecisionRequest({
    request_id: 'req_store_contract_3',
    source_bot: 'assistant',
    kind: 'approval',
    title: 'Store contract 3',
    summary: 'Check cancelled_at.',
  });
  store.register(reqCancelled, { message_id: 'om_3', chat_id: 'oc_1' });
  const cancelled = store.cancel('req_store_contract_3', {
    reason: 'withdrawn',
  });
  assert.equal(cancelled.ok, true);
  assert.ok(cancelled.record.cancelled_at);
  assert.equal(
    docTopKeys.has('cancelled_at'),
    true,
    'HitlRequestStore key "cancelled_at" is missing from docs/protocol.md section 3 record shape',
  );
});
