import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { filterLinesOutsideCodeFences, listFilesRecursive } from '../scripts/lib/guard-utils.mjs';
import { listFilesRecursive as checkHelpersListFilesRecursive } from '../scripts/release-gate/lib/check-helpers.mjs';

test('filterLinesOutsideCodeFences strips backtick and tilde fences while preserving 0-based indices', () => {
  const lines = [
    'intro line', // 0
    '```js', // 1
    'const ignored = "[link](broken.md)";', // 2
    '~~~', // 3 (mismatched delimiter inside backtick fence)
    '``` trailing text does not close', // 4
    '```', // 5
    'middle line', // 6
    '  ~~~~markdown', // 7
    'inside tilde fence', // 8
    '~~~', // 9 (shorter than opening fence, does not close)
    '  ~~~~', // 10
    'outro line', // 11
  ];

  assert.deepEqual(filterLinesOutsideCodeFences(lines), [
    { index: 0, line: 'intro line' },
    { index: 6, line: 'middle line' },
    { index: 11, line: 'outro line' },
  ]);
});

test('listFilesRecursive handles missing dirs, sorted traversal, posix/prefix/base options, and check-helpers parity', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-utils-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.deepEqual(listFilesRecursive(path.join(root, 'does-not-exist')), []);

  fs.mkdirSync(path.join(root, 'b-dir', 'nested'), { recursive: true });
  fs.mkdirSync(path.join(root, 'a-dir'), { recursive: true });
  fs.writeFileSync(path.join(root, 'z.txt'), 'z', 'utf8');
  fs.writeFileSync(path.join(root, 'a-dir', '2.txt'), '2', 'utf8');
  fs.writeFileSync(path.join(root, 'a-dir', '1.txt'), '1', 'utf8');
  fs.writeFileSync(path.join(root, 'b-dir', 'nested', 'leaf.json'), '{}', 'utf8');

  // Symlinked directory must not be traversed (lstatSync treats it as non-directory)
  fs.symlinkSync(path.join(root, 'a-dir'), path.join(root, 'link-dir'));

  const posixWithPrefix = listFilesRecursive(root, { prefix: 'pkg', posix: true });
  assert.deepEqual(posixWithPrefix, [
    'pkg/a-dir/1.txt',
    'pkg/a-dir/2.txt',
    'pkg/b-dir/nested/leaf.json',
    'pkg/link-dir',
    'pkg/z.txt',
  ]);

  const platformDefault = listFilesRecursive(root);
  assert.deepEqual(platformDefault, [
    path.join('a-dir', '1.txt'),
    path.join('a-dir', '2.txt'),
    path.join('b-dir', 'nested', 'leaf.json'),
    'link-dir',
    'z.txt',
  ]);

  // check-helpers.mjs re-export preserves (dir, base) signature and platform-relative output
  assert.deepEqual(checkHelpersListFilesRecursive(root), platformDefault);
  assert.deepEqual(
    checkHelpersListFilesRecursive(path.join(root, 'a-dir'), root),
    listFilesRecursive(path.join(root, 'a-dir'), { base: root, posix: false }),
  );
});
