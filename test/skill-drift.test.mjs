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
    'references/blocks-schema.json',
    '--template pr-review --schema',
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
});
