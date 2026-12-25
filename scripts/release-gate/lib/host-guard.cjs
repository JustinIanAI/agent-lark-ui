'use strict';

// Host-access guard preload for release-gate Node children.
// Activates only when GATE_PROTECTED_ROOTS is a non-empty JSON array.
(function hostGuard() {
  if (globalThis.__AGENT_LARK_HOST_GUARD__) return;
  const rootsRaw = process.env.GATE_PROTECTED_ROOTS;
  if (typeof rootsRaw !== 'string' || rootsRaw.length === 0) return;
  globalThis.__AGENT_LARK_HOST_GUARD__ = true;

  const fs = require('node:fs');
  const fsp = require('node:fs/promises');
  const path = require('node:path');
  const os = require('node:os');
  const { fileURLToPath } = require('node:url');

  const origAppendFileSync = fs.appendFileSync;
  const origRealpathSync = fs.realpathSync;
  const origRealpathSyncNative = fs.realpathSync && fs.realpathSync.native;
  const origLstatSync = fs.lstatSync;
  const origReaddirSync = fs.readdirSync;
  const origGlobSync = fs.globSync;
  const origGlob = fs.glob;
  const origPromisesGlob = fsp.glob;
  const logPath = process.env.GATE_HOST_ACCESS_LOG;

  let parsedRoots;
  try {
    parsedRoots = JSON.parse(rootsRaw);
  } catch {
    parsedRoots = null;
  }
  if (!Array.isArray(parsedRoots)) {
    throw guardError('GATE_HOST_GUARD_INVALID', 'GATE_PROTECTED_ROOTS must be a JSON array');
  }

  function guardError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  const homeDir = (() => {
    try {
      return os.homedir();
    } catch {
      return '';
    }
  })();

  function redactPath(value) {
    let text = String(value);
    if (homeDir.length > 1) text = text.split(homeDir + '/').join('~/').split(homeDir).join('~');
    return text;
  }

  function recordEntry(entry) {
    if (!logPath) return;
    try {
      origAppendFileSync(logPath, JSON.stringify(entry) + '\n');
    } catch {
      try {
        fs.mkdirSync(path.dirname(logPath), { recursive: true });
        origAppendFileSync(logPath, JSON.stringify(entry) + '\n');
      } catch {}
    }
  }

  function block(api, value) {
    recordEntry({ api, path: redactPath(value), ts: Date.now() });
    throw guardError('GATE_HOST_ACCESS_BLOCKED', `host access blocked by release gate (${api})`);
  }

  function tryRealpath(value) {
    try {
      return origRealpathSync(value);
    } catch {
      return null;
    }
  }

  const roots = [];
  for (const raw of parsedRoots) {
    if (typeof raw !== 'string' || raw.length === 0) continue;
    const lexical = path.resolve(raw);
    const canonical = tryRealpath(lexical) || lexical;
    roots.push({ lexical, canonical });
  }

  // Kept self-contained for synchronous CommonJS NODE_OPTIONS=--require preload;
  // intentionally matches isInsideOrEqual in scripts/release-gate/lib/sandbox.mjs.
  function isInsideOrEqual(candidate, root) {
    const rel = path.relative(root, candidate);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  }

  function canonicalize(value) {
    const resolved = path.resolve(value);
    let current = resolved;
    const suffix = [];
    for (let guard = 0; guard < 128; guard += 1) {
      try {
        const real = origRealpathSync(current);
        return suffix.length === 0 ? real : path.join(real, ...suffix.reverse());
      } catch (error) {
        const code = error && error.code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') return resolved;
        const parent = path.dirname(current);
        if (parent === current) return resolved;
        suffix.push(path.basename(current));
        current = parent;
      }
    }
    return resolved;
  }

  function hitsProtected(candidate) {
    const lexical = path.resolve(candidate);
    const canonical = canonicalize(lexical);
    for (const root of roots) {
      if (
        isInsideOrEqual(lexical, root.lexical) ||
        isInsideOrEqual(lexical, root.canonical) ||
        isInsideOrEqual(canonical, root.lexical) ||
        isInsideOrEqual(canonical, root.canonical)
      ) {
        return true;
      }
    }
    return false;
  }

  function pathFrom(value) {
    if (typeof value === 'string') return value;
    if (Buffer.isBuffer(value)) return value.toString('utf8');
    if (value instanceof URL) {
      try {
        if (value.protocol === 'file:') return fileURLToPath(value);
      } catch {
        return null;
      }
      return null;
    }
    return null;
  }

  function checkValue(api, value, baseDir) {
    const raw = pathFrom(value);
    if (raw === null) return;
    const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(baseDir || process.cwd(), raw);
    if (hitsProtected(resolved)) block(api, resolved);
  }

  function wrapSingle(api, orig, argIndex = 0) {
    return function guardedPathCall(...args) {
      checkValue(api, args[argIndex]);
      return orig.apply(this, args);
    };
  }

  function wrapTwo(api, orig, { secondBaseFirst = false } = {}) {
    return function guardedTwoPathCall(...args) {
      const first = pathFrom(args[0]);
      const second = pathFrom(args[1]);
      if (first !== null) {
        checkValue(api, first);
        if (secondBaseFirst && second !== null) {
          const secondRaw = pathFrom(args[1]);
          const secondResolved = path.isAbsolute(secondRaw)
            ? path.resolve(secondRaw)
            : path.resolve(process.cwd(), secondRaw);
          const firstResolved = path.isAbsolute(first)
            ? path.resolve(first)
            : path.resolve(path.dirname(secondResolved), first);
          if (hitsProtected(firstResolved)) block(api, firstResolved);
        }
      }
      if (second !== null) checkValue(api, args[1]);
      return orig.apply(this, args);
    };
  }

  const FS_SINGLE = [
    'access',
    'accessSync',
    'appendFile',
    'appendFileSync',
    'chmod',
    'chmodSync',
    'chown',
    'chownSync',
    'createReadStream',
    'createWriteStream',
    'exists',
    'existsSync',
    'lchmod',
    'lchmodSync',
    'lchown',
    'lchownSync',
    'lstat',
    'lstatSync',
    'lutimes',
    'lutimesSync',
    'mkdir',
    'mkdirSync',
    'mkdtemp',
    'mkdtempSync',
    'mkdtempDisposableSync',
    'mkstemp',
    'mkstempSync',
    'open',
    'openSync',
    'openAsBlob',
    'openAsBlobSync',
    'opendir',
    'opendirSync',
    'readFile',
    'readFileSync',
    'readdir',
    'readdirSync',
    'readlink',
    'readlinkSync',
    'realpath',
    'realpathSync',
    'rm',
    'rmSync',
    'rmdir',
    'rmdirSync',
    'stat',
    'statSync',
    'statfs',
    'statfsSync',
    'truncate',
    'truncateSync',
    'unlink',
    'unlinkSync',
    'unwatchFile',
    'utimes',
    'utimesSync',
    'watch',
    'watchFile',
    'writeFile',
    'writeFileSync',
  ];
  const FS_TWO = ['copyFile', 'copyFileSync', 'cp', 'cpSync', 'link', 'linkSync', 'rename', 'renameSync'];
  const FS_SYMLINK = ['symlink', 'symlinkSync'];
  const FS_GLOB = ['glob', 'globSync'];
  const FS_PATH_ALL = new Set([...FS_SINGLE, ...FS_TWO, ...FS_SYMLINK, ...FS_GLOB]);

  const PROMISES_PATH = [
    'access',
    'appendFile',
    'chmod',
    'chown',
    'copyFile',
    'cp',
    'glob',
    'lchmod',
    'lchown',
    'link',
    'lstat',
    'lutimes',
    'mkdir',
    'mkdtemp',
    'mkdtempDisposable',
    'mkstemp',
    'open',
    'opendir',
    'readFile',
    'readdir',
    'readlink',
    'realpath',
    'rename',
    'rm',
    'rmdir',
    'stat',
    'statfs',
    'symlink',
    'truncate',
    'unlink',
    'utimes',
    'watch',
    'writeFile',
  ];
  const PROMISES_PATH_SET = new Set(PROMISES_PATH);
  const PROMISES_TWO = new Set(['copyFile', 'cp', 'link', 'rename']);
  const PROMISES_SYMLINK = new Set(['symlink']);

  const NON_PATH_ALLOWLIST = new Set([
    'Dir',
    'Dirent',
    'FileReadStream',
    'FileWriteStream',
    'ReadStream',
    'Stats',
    'Utf8Stream',
    'WriteStream',
    '_toUnixTimestamp',
    'close',
    'closeSync',
    'fchmod',
    'fchmodSync',
    'fchown',
    'fchownSync',
    'fdatasync',
    'fdatasyncSync',
    'fstat',
    'fstatSync',
    'fsync',
    'fsyncSync',
    'ftruncate',
    'ftruncateSync',
    'futimes',
    'futimesSync',
    'read',
    'readSync',
    'readv',
    'readvSync',
    'write',
    'writeSync',
    'writev',
    'writevSync',
  ]);

  const GLOB_BRACE_MAX_ALTERNATIVES = 256;
  const GLOB_PRESCAN_MAX_ENTRIES = 4096;
  const GLOB_PRESCAN_MAX_DEPTH = 8;

  function globError(api, subject, message) {
    recordEntry({ api, path: redactPath(subject), ts: Date.now() });
    return guardError('GATE_HOST_ACCESS_BLOCKED', message || `host access blocked by release gate (${api})`);
  }

  function assertBalancedBraces(pattern) {
    let depth = 0;
    for (let index = 0; index < pattern.length; index += 1) {
      const ch = pattern[index];
      if (ch === '\\') throw new Error('backslash');
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth < 0) throw new Error('unbalanced');
      }
    }
    if (depth !== 0) throw new Error('unbalanced');
  }

  function expandBraces(pattern) {
    assertBalancedBraces(pattern);
    let open = -1;
    for (let index = 0; index < pattern.length; index += 1) {
      if (pattern[index] === '{') {
        open = index;
        break;
      }
    }
    if (open === -1) return [pattern];
    let depth = 0;
    let close = -1;
    const commas = [];
    for (let index = open; index < pattern.length; index += 1) {
      const ch = pattern[index];
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          close = index;
          break;
        }
      } else if (ch === ',' && depth === 1) {
        commas.push(index);
      }
    }
    if (close === -1) throw new Error('unbalanced');
    if (commas.length === 0) throw new Error('empty brace');
    const prefix = pattern.slice(0, open);
    const suffix = pattern.slice(close + 1);
    const parts = [];
    let start = open + 1;
    for (const comma of commas) {
      parts.push(pattern.slice(start, comma));
      start = comma + 1;
    }
    parts.push(pattern.slice(start, close));
    const results = [];
    for (const part of parts) {
      const headOptions = expandBraces(part);
      const tailOptions = expandBraces(suffix);
      for (const head of headOptions) {
        for (const tail of tailOptions) {
          results.push(prefix + head + tail);
          if (results.length > GLOB_BRACE_MAX_ALTERNATIVES) throw new Error('brace cap exceeded');
        }
      }
    }
    return results;
  }

  function validateWildcardSegment(segment) {
    let index = 0;
    while (index < segment.length) {
      const ch = segment[index];
      if (ch === '[') {
        const close = segment.indexOf(']', index + 1);
        if (close === -1) throw new Error('unclosed bracket');
        if (close === index + 1) throw new Error('empty bracket');
        index = close + 1;
        continue;
      }
      if (ch === ']') throw new Error('unmatched bracket');
      if (ch === '(' || ch === ')' || ch === '|') throw new Error('extglob syntax unsupported');
      if (ch === '{' || ch === '}') throw new Error('unexpanded brace');
      if (ch === '*' || ch === '?') {
        index += 1;
        continue;
      }
      index += 1;
    }
  }

  function validateExpandedPattern(expanded) {
    if (expanded.length === 0) throw new Error('empty pattern');
    if (expanded.includes('\0') || expanded.includes('\\')) throw new Error('invalid character');
    if (
      path.isAbsolute(expanded) ||
      expanded.startsWith('/') ||
      expanded.startsWith('//') ||
      /^[A-Za-z]:/.test(expanded)
    ) {
      throw new Error('absolute pattern');
    }
    const normalized = path.posix.normalize(expanded);
    if (normalized === '..' || normalized.startsWith('../') || path.posix.isAbsolute(normalized)) {
      throw new Error('pattern escapes base');
    }
    const segments = expanded.split('/');
    for (const segment of segments) {
      if (segment === '..') throw new Error('parent segment');
      if (segment.includes('**') && segment !== '**') throw new Error('invalid globstar');
      validateWildcardSegment(segment);
    }
  }

  function validatePatternContainer(api, patterns) {
    if (typeof patterns === 'string') {
      if (patterns.length === 0) throw globError(api, '<invalid-pattern>', 'pattern must be non-empty');
      return [patterns];
    }
    if (!Array.isArray(patterns) || patterns.length === 0) {
      throw globError(api, '<invalid-pattern>', 'pattern must be a non-empty string or string array');
    }
    for (const entry of patterns) {
      if (typeof entry !== 'string' || entry.length === 0) {
        throw globError(api, '<invalid-pattern>', 'every pattern entry must be a non-empty string');
      }
    }
    return patterns;
  }

  function validateGlobPatternList(api, patterns) {
    const list = validatePatternContainer(api, patterns);
    for (const raw of list) {
      let expanded;
      try {
        expanded = expandBraces(raw);
      } catch (error) {
        throw globError(api, raw, `invalid glob pattern: ${error.message}`);
      }
      if (expanded.length > GLOB_BRACE_MAX_ALTERNATIVES) {
        throw globError(api, raw, 'glob brace expansion limit exceeded');
      }
      for (const branch of expanded) {
        try {
          validateExpandedPattern(branch);
        } catch (error) {
          throw globError(api, raw, `invalid glob pattern: ${error.message}`);
        }
      }
    }
    return list;
  }

  function validateCwd(api, rawCwd) {
    let cwdValue = rawCwd;
    if (cwdValue === undefined) cwdValue = process.cwd();
    if (cwdValue instanceof URL) {
      try {
        if (cwdValue.protocol !== 'file:') throw new Error('non-file URL');
        cwdValue = fileURLToPath(cwdValue);
      } catch {
        throw globError(api, '<invalid-cwd>', 'invalid glob cwd');
      }
    }
    if (typeof cwdValue !== 'string' || cwdValue.length === 0) {
      throw globError(api, '<invalid-cwd>', 'invalid glob cwd');
    }
    const lexical = path.resolve(cwdValue);
    const canonical = tryRealpath(lexical) || lexical;
    for (const root of roots) {
      if (
        isInsideOrEqual(lexical, root.lexical) ||
        isInsideOrEqual(lexical, root.canonical) ||
        isInsideOrEqual(root.lexical, lexical) ||
        isInsideOrEqual(root.canonical, canonical) ||
        isInsideOrEqual(canonical, root.lexical) ||
        isInsideOrEqual(canonical, root.canonical) ||
        isInsideOrEqual(root.lexical, canonical) ||
        isInsideOrEqual(root.canonical, lexical)
      ) {
        throw globError(api, lexical, 'glob cwd intersects protected root');
      }
    }
    return { lexical, canonical };
  }

  function prescanBase(api, base) {
    let count = 0;
    const visit = (dir, depth) => {
      let names;
      try {
        names = origReaddirSync(dir);
      } catch (error) {
        if (error && error.code === 'ENOENT') return;
        throw globError(api, dir, 'glob pre-scan failed');
      }
      names.sort();
      for (const name of names) {
        count += 1;
        if (count > GLOB_PRESCAN_MAX_ENTRIES) {
          throw globError(api, dir, 'glob pre-scan entry limit exceeded');
        }
        const full = path.join(dir, name);
        let st;
        try {
          st = origLstatSync(full);
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) {
          const resolved = tryRealpath(full);
          if (resolved && hitsProtected(resolved)) {
            throw globError(api, full, 'glob pre-scan found symlink into protected root');
          }
          continue;
        }
        if (st.isDirectory()) {
          if (depth + 1 > GLOB_PRESCAN_MAX_DEPTH) {
            throw globError(api, dir, 'glob pre-scan depth limit exceeded');
          }
          visit(full, depth + 1);
        }
      }
    };
    let st;
    try {
      st = origLstatSync(base);
    } catch (error) {
      if (error && error.code === 'ENOENT') return;
      throw globError(api, base, 'glob pre-scan failed');
    }
    if (st.isSymbolicLink()) {
      const resolved = tryRealpath(base);
      if (resolved && hitsProtected(resolved)) throw globError(api, base, 'glob base symlink protected');
      return;
    }
    if (st.isDirectory()) visit(base, 0);
  }

  function validateMatch(api, match, baseInfo) {
    const raw = pathFrom(match);
    if (raw === null) throw globError(api, '<invalid-match>', 'invalid glob match');
    const resolved = path.resolve(baseInfo.lexical, raw);
    if (!isInsideOrEqual(resolved, baseInfo.lexical)) {
      throw globError(api, resolved, 'glob match escapes base');
    }
    const canonical = tryRealpath(resolved);
    if (canonical) {
      if (!isInsideOrEqual(canonical, baseInfo.canonical)) {
        throw globError(api, resolved, 'glob match resolves outside base');
      }
      if (hitsProtected(resolved) || hitsProtected(canonical)) {
        throw globError(api, resolved, 'glob match resolves into protected root');
      }
    } else if (hitsProtected(resolved)) {
      throw globError(api, resolved, 'glob match resolves into protected root');
    }
  }

  function validateGlobOptions(api, options) {
    if (options === undefined) return {};
    if (options === null || typeof options !== 'object') {
      throw globError(api, '<invalid-options>', 'invalid glob options');
    }
    if (Object.hasOwn(options, 'exclude') && options.exclude !== undefined) {
      if (typeof options.exclude === 'string') {
        if (options.exclude.length === 0) throw globError(api, '<invalid-exclude>', 'invalid glob exclude');
        validateGlobPatternList(api, options.exclude);
      } else if (Array.isArray(options.exclude)) {
        if (options.exclude.length === 0) throw globError(api, '<invalid-exclude>', 'invalid glob exclude');
        validateGlobPatternList(api, options.exclude);
      } else {
        throw globError(api, '<invalid-exclude>', 'invalid glob exclude');
      }
    }
    return options;
  }

  function prepareGlob(api, patterns, options) {
    validateGlobPatternList(api, patterns);
    const checkedOptions = validateGlobOptions(api, options);
    const baseInfo = validateCwd(api, checkedOptions.cwd);
    prescanBase(api, baseInfo.lexical);
    return baseInfo;
  }

  function guardedGlobSync(...args) {
    const baseInfo = prepareGlob('fs.globSync', args[0], args[1]);
    const matches = origGlobSync.apply(fs, args);
    for (const match of matches) validateMatch('fs.globSync', match, baseInfo);
    return matches;
  }

  function guardedGlob(...args) {
    const callback = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : null;
    const hasOptions = args.length >= 3 || (typeof args[1] === 'function' ? false : typeof args[1] === 'object');
    const options = typeof args[1] === 'function' ? undefined : args[1];
    const baseInfo = prepareGlob('fs.glob', args[0], hasOptions ? options : undefined);
    if (!callback) {
      return origGlob.apply(fs, args);
    }
    const wrappedCallback = (error, matches) => {
      if (error) return callback(error);
      try {
        for (const match of matches) validateMatch('fs.glob', match, baseInfo);
      } catch (blocked) {
        return callback(blocked);
      }
      return callback(null, matches);
    };
    const nextArgs = [...args];
    nextArgs[nextArgs.length - 1] = wrappedCallback;
    return origGlob.apply(fs, nextArgs);
  }

  function guardedPromisesGlob(...args) {
    const options = args[1];
    return (async function* guardedGlobIterator() {
      const baseInfo = prepareGlob('fs.promises.glob', args[0], options);
      const iterable = origPromisesGlob.apply(fsp, args);
      const iterator = iterable[Symbol.asyncIterator]
        ? iterable[Symbol.asyncIterator]()
        : iterable[Symbol.iterator]();
      while (true) {
        const step = await iterator.next();
        if (step.done) return;
        validateMatch('fs.promises.glob', step.value, baseInfo);
        yield step.value;
      }
    })();
  }

  const wrappedFsKeys = new Set();

  function patchFsKey(key, wrapper) {
    fs[key] = wrapper;
    wrappedFsKeys.add(key);
  }

  for (const key of FS_SINGLE) {
    if (typeof fs[key] !== 'function') continue;
    const orig = fs[key];
    const wrapper = wrapSingle(`fs.${key}`, orig, 0);
    if ((key === 'realpath' || key === 'realpathSync') && orig.native) {
      const nativeOrig = orig.native;
      const nativeWrapper = wrapSingle(`fs.${key}.native`, nativeOrig, 0);
      wrapper.native = nativeWrapper;
    }
    patchFsKey(key, wrapper);
  }
  for (const key of FS_TWO) {
    if (typeof fs[key] !== 'function') continue;
    patchFsKey(key, wrapTwo(`fs.${key}`, fs[key]));
  }
  for (const key of FS_SYMLINK) {
    if (typeof fs[key] !== 'function') continue;
    patchFsKey(key, wrapTwo(`fs.${key}`, fs[key], { secondBaseFirst: true }));
  }
  if (typeof fs.globSync === 'function') patchFsKey('globSync', guardedGlobSync);
  if (typeof fs.glob === 'function') patchFsKey('glob', guardedGlob);

  const wrappedPromisesKeys = new Set();
  function patchPromise(key, wrapper) {
    fsp[key] = wrapper;
    if (fs.promises && fs.promises !== fsp) fs.promises[key] = wrapper;
    wrappedPromisesKeys.add(key);
  }
  for (const key of PROMISES_PATH) {
    if (typeof fsp[key] !== 'function') continue;
    if (key === 'glob') {
      patchPromise('glob', guardedPromisesGlob);
      continue;
    }
    const orig = fsp[key];
    if (PROMISES_TWO.has(key)) {
      patchPromise(
        key,
        function guardedPromiseTwo(...args) {
          checkValue(`fs.promises.${key}`, args[0]);
          checkValue(`fs.promises.${key}`, args[1]);
          return orig.apply(fsp, args);
        },
      );
      continue;
    }
    if (PROMISES_SYMLINK.has(key)) {
      patchPromise(
        key,
        function guardedPromiseSymlink(...args) {
          const targetRaw = pathFrom(args[0]);
          const linkRaw = pathFrom(args[1]);
          if (linkRaw !== null) checkValue(`fs.promises.${key}`, linkRaw);
          if (targetRaw !== null && linkRaw !== null) {
            const linkResolved = path.isAbsolute(linkRaw)
              ? path.resolve(linkRaw)
              : path.resolve(process.cwd(), linkRaw);
            const targetResolved = path.isAbsolute(targetRaw)
              ? path.resolve(targetRaw)
              : path.resolve(path.dirname(linkResolved), targetRaw);
            if (hitsProtected(targetResolved)) block(`fs.promises.${key}`, targetResolved);
          } else if (targetRaw !== null) {
            checkValue(`fs.promises.${key}`, targetRaw);
          }
          return orig.apply(fsp, args);
        },
      );
      continue;
    }
    patchPromise(
      key,
      function guardedPromisePath(...args) {
        checkValue(`fs.promises.${key}`, args[0]);
        return orig.apply(fsp, args);
      },
    );
  }

  // Runtime parity reflection: fail closed on any unpatched function export.
  const drift = [];
  for (const key of Object.keys(fs)) {
    if (typeof fs[key] !== 'function') continue;
    if (FS_PATH_ALL.has(key)) {
      if (!wrappedFsKeys.has(key)) drift.push(`fs.${key}`);
      continue;
    }
    if (NON_PATH_ALLOWLIST.has(key)) continue;
    drift.push(`fs.${key}`);
  }
  for (const key of Object.keys(fsp)) {
    if (typeof fsp[key] !== 'function') continue;
    if (PROMISES_PATH_SET.has(key)) {
      if (!wrappedPromisesKeys.has(key)) drift.push(`fs.promises.${key}`);
      continue;
    }
    drift.push(`fs.promises.${key}`);
  }
  if (drift.length > 0) {
    const message = `C10_HOST_GUARD_SURFACE_DRIFT: ${drift.sort().join(', ')}`;
    recordEntry({ api: 'patch-failed', detail: message, ts: Date.now() });
    throw guardError('C10_HOST_GUARD_SURFACE_DRIFT', message);
  }

  globalThis.__AGENT_LARK_HOST_GUARD_STATE__ = {
    wrappedFsKeys: [...wrappedFsKeys],
    wrappedPromisesKeys: [...wrappedPromisesKeys],
    protectedRootCount: roots.length,
  };
})();
