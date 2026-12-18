import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BLOCKS_SCHEMA } from '../src/blocks.mjs';
import { getTemplate } from '../src/index.mjs';

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

test('Skill index is minimal progressive disclosure and references match runtime sources', () => {
  const skillPath = path.join(ROOT, 'skills', 'agent-lark-ui', 'SKILL.md');
  const skill = fs.readFileSync(skillPath, 'utf8');
  const lineCount = skill.trimEnd().split(/\r?\n/).length;
  assert.ok(lineCount >= 35 && lineCount <= 50, `SKILL.md lines=${lineCount}`);

  for (const required of [
    'references/pr-review.json',
    'references/contract-change.json',
    'references/tech-decision.json',
    'references/execution-blocked.json',
    'references/release-approval.json',
    'references/resource-coordination.json',
    'references/risk-authorization.json',
    'references/info-request.json',
    'references/blocks-schema.json',
    '--template pr-review --schema',
    '--template contract-change --schema',
    '--template tech-decision --schema',
    '--template execution-blocked --schema',
    '--template release-approval --schema',
    '--template resource-coordination --schema',
    '--template risk-authorization --schema',
    '--template info-request --schema',
    '--list-templates',
    '--template-file',
    '--templates-dir',
    'AGENT_LARK_TEMPLATES_DIR',
    'TEMPLATE_NAME_CONFLICT',
    'declarative JSON v1',
    '--blocks-schema',
    'agent_hitl_v1',
    'MISSING_REQUIRED_EVIDENCE',
    'allow_input',
    'false',
  ]) {
    assert.ok(skill.includes(required), `SKILL.md missing: ${required}`);
  }

  const prReviewDisk = JSON.parse(
    fs.readFileSync(
      path.join(ROOT, 'skills', 'agent-lark-ui', 'references', 'pr-review.json'),
      'utf8',
    ),
  );
  const blocksDisk = JSON.parse(
    fs.readFileSync(
      path.join(
        ROOT,
        'skills',
        'agent-lark-ui',
        'references',
        'blocks-schema.json',
      ),
      'utf8',
    ),
  );

  assert.deepEqual(prReviewDisk, getTemplate('pr-review').getSchema());
  assert.deepEqual(blocksDisk, BLOCKS_SCHEMA);

  for (const name of [
    'contract-change',
    'tech-decision',
    'execution-blocked',
    'release-approval',
    'resource-coordination',
    'risk-authorization',
    'info-request',
  ]) {
    const filePath = path.join(
      ROOT,
      'skills',
      'agent-lark-ui',
      'references',
      `${name}.json`,
    );
    const raw = fs.readFileSync(filePath, 'utf8');
    assert.equal(raw.endsWith('\n'), true, `${name}.json must end with newline`);
    const disk = JSON.parse(raw);
    assert.deepEqual(disk, getTemplate(name).getSchema());
    assert.equal(raw, `${JSON.stringify(getTemplate(name).getSchema(), null, 2)}\n`);
  }
  const prReviewRaw = fs.readFileSync(
    path.join(ROOT, 'skills', 'agent-lark-ui', 'references', 'pr-review.json'),
    'utf8',
  );
  assert.equal(prReviewRaw.endsWith('\n'), true);
  assert.equal(
    prReviewRaw,
    `${JSON.stringify(getTemplate('pr-review').getSchema(), null, 2)}\n`,
  );
});
