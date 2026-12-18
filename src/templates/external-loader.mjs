/**
 * Cross-platform external declarative JSON template loader.
 *
 * Honest local single-user threat model: this loader defends against path
 * traversal, symlinks, symlink loops, non-regular files (FIFO/device/socket/
 * directory), oversized files, prototype pollution and secret leakage on both
 * macOS and Linux using the same canonical-root / lstat / single open /
 * fstat / fd-only read contract. Same-UID concurrent parent-directory
 * rename/swap-and-restore races on macOS (node lacks openat(2) fd-relative
 * bindings) are an explicitly documented out-of-scope residual risk; observable
 * symlink/FIFO/traversal/size conditions fail closed.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  MAX_EXTERNAL_BLOCKS as EXT_MAX_BLOCKS,
  MAX_EXTERNAL_FIELDS as EXT_MAX_FIELDS,
  MAX_EXTERNAL_INPUT_CHARS as EXT_MAX_INPUT_CHARS,
  MAX_EXTERNAL_LIST_ITEMS as EXT_MAX_LIST_ITEMS,
  MAX_EXTERNAL_PLACEHOLDERS_PER_STRING as EXT_MAX_PLACEHOLDERS,
  MAX_EXTERNAL_RENDERED_CHARS as EXT_MAX_RENDERED_CHARS,
  MAX_EXTERNAL_TEMPLATE_STRING_CHARS as EXT_MAX_TEMPLATE_STRING_CHARS,
  FORBIDDEN_KEYS as EXTERNAL_FORBIDDEN_KEYS,
  RESERVED_FIELD_NAMES as EXTERNAL_RESERVED_FIELD_NAMES,
  buildExternalTemplate,
  validateExternalTemplateDefinition,
} from './external-template.mjs';
import {
  BUILTIN_TEMPLATE_NAMES,
  getTemplate,
} from './index.mjs';
import { MAX_DIAGNOSTIC_CHARS as EXT_MAX_DIAGNOSTIC_CHARS } from './sanitize.mjs';
import {
  normalizeTemplateSecrets,
  sanitizeTemplateDiagnostic,
  sanitizeTemplatePayload,
  sanitizeTemplateText,
} from './sanitize.mjs';
import { parseStrictJson } from './strict-json.mjs';

export const AGENT_LARK_TEMPLATES_ENV = 'AGENT_LARK_TEMPLATES_DIR';
export const MAX_TEMPLATE_FILE_BYTES = 262144;
export const MAX_TEMPLATE_JSON_DEPTH = 32;
export const MAX_TEMPLATE_DIR_ENTRIES = 1024;
export const MAX_TEMPLATE_FILES = 64;
export const MAX_EXTERNAL_FIELDS = EXT_MAX_FIELDS;
export const MAX_EXTERNAL_BLOCKS = EXT_MAX_BLOCKS;
export const MAX_EXTERNAL_LIST_ITEMS = EXT_MAX_LIST_ITEMS;
export const MAX_EXTERNAL_TEMPLATE_STRING_CHARS = EXT_MAX_TEMPLATE_STRING_CHARS;
export const MAX_EXTERNAL_PLACEHOLDERS_PER_STRING = EXT_MAX_PLACEHOLDERS;
export const MAX_EXTERNAL_INPUT_CHARS = EXT_MAX_INPUT_CHARS;
export const MAX_EXTERNAL_RENDERED_CHARS = EXT_MAX_RENDERED_CHARS;
export const MAX_DIAGNOSTIC_CHARS = EXT_MAX_DIAGNOSTIC_CHARS;
export const EXTERNAL_TEMPLATE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.json$/;
export const TEMPLATE_BASENAME_DIAG_MAX = 80;
export const FORBIDDEN_KEYS = Object.freeze([...EXTERNAL_FORBIDDEN_KEYS]);
export const RESERVED_FIELD_NAMES = Object.freeze([...EXTERNAL_RESERVED_FIELD_NAMES]);

const SAFE_BASENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PATH_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const COMPARE_FALLBACK = 0;

const WHY_PATH_UNSAFE = 'template path is unsafe';
const HINT_PATH_UNSAFE =
  'Provide a regular file or directory path without symlinks, traversal segments, or control characters.';
const WHY_IO_ERROR = 'template source could not be read';
const HINT_IO_ERROR = 'Verify the configured path exists and is readable.';
const WHY_TOO_LARGE = `template file exceeds ${MAX_TEMPLATE_FILE_BYTES} bytes`;
const HINT_TOO_LARGE = `Reduce the template file to at most ${MAX_TEMPLATE_FILE_BYTES} bytes.`;
const WHY_TOO_MANY_ENTRIES = `template directory contains more than ${MAX_TEMPLATE_DIR_ENTRIES} entries`;
const HINT_TOO_MANY_ENTRIES =
  'Reduce the number of direct directory entries to at most 1024.';
const WHY_TOO_MANY_FILES = `template directory contains more than ${MAX_TEMPLATE_FILES} template files`;
const HINT_TOO_MANY_FILES =
  'Reduce the number of matching .json template files to at most 64.';
const WHY_DIR_EMPTY = 'template directory contains no matching .json template files';
const HINT_DIR_EMPTY = 'Add at least one regular .json file matching the template filename pattern.';
const WHY_CONFLICT = 'template name collides with an existing or reserved template';
const HINT_CONFLICT = 'Use a unique lowercase template name that does not shadow built-in templates.';

function hasPathControl(value) {
  return typeof value === 'string' && PATH_CONTROL_RE.test(value);
}

function rejectTraversal(rawPath) {
  const segments = rawPath.split(/[\\/]+/);
  return !segments.some((segment) => segment === '..' || segment === '.');
}

function lockedFlagsAvailable() {
  const constants = fs.constants || {};
  return (
    typeof constants.O_RDONLY === 'number' &&
    typeof constants.O_NOFOLLOW === 'number' &&
    typeof constants.O_NONBLOCK === 'number'
  );
}

function compareCodeUnits(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return COMPARE_FALLBACK;
}

function safeBasename(filePath, secrets) {
  if (typeof filePath !== 'string') return null;
  let base;
  try {
    base = path.basename(filePath);
  } catch {
    return null;
  }
  if (!SAFE_BASENAME_RE.test(base)) return null;
  base = base.slice(0, TEMPLATE_BASENAME_DIAG_MAX);
  return sanitizeTemplateText(base, secrets);
}

function containedRelative(root, candidate) {
  let rel;
  try {
    rel = path.relative(root, candidate);
  } catch {
    return null;
  }
  if (
    typeof rel !== 'string' ||
    rel.length === 0 ||
    rel === '..' ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    return null;
  }
  return rel;
}

function sanitizeErrorEntry(entry, secrets) {
  const cleaned = {
    code: sanitizeTemplateDiagnostic(entry.code, secrets, 128),
    source: entry.source === 'file' || entry.source === 'dir' || entry.source === 'env'
      ? entry.source
      : 'file',
    basename: entry.basename === undefined || entry.basename === null
      ? null
      : sanitizeTemplateDiagnostic(entry.basename, secrets, TEMPLATE_BASENAME_DIAG_MAX),
  };
  if (entry.field !== undefined) {
    cleaned.field = sanitizeTemplateDiagnostic(entry.field, secrets, 400);
  }
  if (entry.detail_code !== undefined) {
    cleaned.detail_code = sanitizeTemplateDiagnostic(entry.detail_code, secrets, 128);
  }
  cleaned.why = sanitizeTemplateDiagnostic(entry.why, secrets);
  cleaned.hint = sanitizeTemplateDiagnostic(entry.hint, secrets);
  return cleaned;
}

function errorEntry(code, source, basename, extra, secrets) {
  const entry = { code, source, basename: basename === undefined ? null : basename };
  if (extra && extra.field !== undefined) entry.field = extra.field;
  if (extra && extra.detail_code !== undefined) entry.detail_code = extra.detail_code;
  entry.why = extra && typeof extra.why === 'string' ? extra.why : WHY_IO_ERROR;
  entry.hint = extra && typeof extra.hint === 'string' ? extra.hint : HINT_IO_ERROR;
  return sanitizeErrorEntry(entry, secrets);
}

function failureResult(errors, secrets) {
  const safeErrors = errors.map((entry) => sanitizeErrorEntry(entry, secrets));
  const payload = {
    ok: false,
    code: safeErrors.length > 0 ? safeErrors[0].code : 'TEMPLATE_IO_ERROR',
    errors: safeErrors,
  };
  try {
    return sanitizeTemplatePayload(payload, secrets);
  } catch {
    return payload;
  }
}

function failure(entry, secrets) {
  return failureResult([entry], secrets);
}

function pathUnsafe(source, basename, secrets, why = WHY_PATH_UNSAFE) {
  return errorEntry(
    'TEMPLATE_PATH_UNSAFE',
    source,
    basename,
    { why, hint: HINT_PATH_UNSAFE },
    secrets,
  );
}

function ioError(source, basename, secrets, why = WHY_IO_ERROR) {
  return errorEntry('TEMPLATE_IO_ERROR', source, basename, { why, hint: HINT_IO_ERROR }, secrets);
}

function tooLarge(source, basename, secrets) {
  return errorEntry(
    'TEMPLATE_FILE_TOO_LARGE',
    source,
    basename,
    { why: WHY_TOO_LARGE, hint: HINT_TOO_LARGE },
    secrets,
  );
}

function mapOpenFailure(error, source, basename, secrets) {
  const code = error && typeof error === 'object' ? error.code : undefined;
  if (code === 'ELOOP' || code === 'ENOTDIR' || code === 'EISDIR' || code === 'ENXIO') {
    return pathUnsafe(source, basename, secrets);
  }
  return ioError(source, basename, secrets);
}

function mapStatFailure(error, source, basename, secrets) {
  const code = error && typeof error === 'object' ? error.code : undefined;
  if (code === 'ELOOP' || code === 'ENOTDIR') {
    return pathUnsafe(source, basename, secrets);
  }
  if (code === 'ENOENT' || code === 'EACCES' || code === 'EPERM' || code === 'EIO') {
    return ioError(source, basename, secrets);
  }
  return ioError(source, basename, secrets);
}

function lstatTarget(target, source, basename, secrets) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    return { ok: false, error: mapStatFailure(error, source, basename, secrets) };
  }
  if (!stat || stat.isSymbolicLink()) {
    return { ok: false, error: pathUnsafe(source, basename, secrets) };
  }
  return { ok: true, stat };
}

function readRegularFileFd(filePath, source, basename, secrets) {
  if (!lockedFlagsAvailable()) {
    return { ok: false, error: pathUnsafe(source, basename, secrets) };
  }
  let fd = null;
  try {
    try {
      fd = fs.openSync(
        filePath,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
      );
    } catch (error) {
      return { ok: false, error: mapOpenFailure(error, source, basename, secrets) };
    }
    let before;
    try {
      before = fs.fstatSync(fd);
    } catch {
      return { ok: false, error: ioError(source, basename, secrets) };
    }
    if (!before || !before.isFile()) {
      return { ok: false, error: pathUnsafe(source, basename, secrets, 'template path is not a regular file') };
    }
    if (typeof before.size !== 'number' || before.size > MAX_TEMPLATE_FILE_BYTES) {
      return { ok: false, error: tooLarge(source, basename, secrets) };
    }
    const chunks = [];
    let total = 0;
    while (true) {
      let bytesRead;
      try {
        const buffer = Buffer.allocUnsafe(65536);
        bytesRead = fs.readSync(fd, buffer, 0, 65536, null);
        if (bytesRead > 0) {
          chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
        }
      } catch {
        return { ok: false, error: ioError(source, basename, secrets) };
      }
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_TEMPLATE_FILE_BYTES) {
        return { ok: false, error: tooLarge(source, basename, secrets) };
      }
    }
    let after;
    try {
      after = fs.fstatSync(fd);
    } catch {
      return { ok: false, error: ioError(source, basename, secrets) };
    }
    if (
      !after ||
      !after.isFile() ||
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.size !== before.size
    ) {
      return {
        ok: false,
        error: pathUnsafe(source, basename, secrets, 'template file changed while reading'),
      };
    }
    return { ok: true, buffer: Buffer.concat(chunks, total) };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Closing failure after bounded read is ignored; the fd is not reused.
      }
    }
  }
}

function parserHint(detailCode) {
  if (detailCode === 'DUPLICATE_KEY') return 'Remove duplicate object keys from the template JSON.';
  if (detailCode === 'FORBIDDEN_KEY') {
    return 'Remove "__proto__", "constructor", and "prototype" keys from the template JSON.';
  }
  if (detailCode === 'MAX_DEPTH') return `Reduce JSON nesting to at most ${MAX_TEMPLATE_JSON_DEPTH} levels.`;
  if (detailCode === 'INVALID_UNICODE') return 'Ensure all strings contain valid Unicode surrogate pairs.';
  return 'Provide a valid JSON template declaration.';
}

function parserWhy(detailCode) {
  if (detailCode === 'DUPLICATE_KEY') return 'template JSON contains a duplicate key';
  if (detailCode === 'FORBIDDEN_KEY') return 'template JSON contains a forbidden key';
  if (detailCode === 'MAX_DEPTH') return `template JSON exceeds maximum depth ${MAX_TEMPLATE_JSON_DEPTH}`;
  if (detailCode === 'INVALID_UNICODE') return 'template JSON contains invalid Unicode';
  return 'template file is not valid JSON';
}

function processTemplateBuffer(buffer, source, basename, secrets, seenNames) {
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xef &&
    buffer[1] === 0xbb &&
    buffer[2] === 0xbf
  ) {
    return {
      ok: false,
      errors: [
        errorEntry(
          'INVALID_JSON',
          source,
          basename,
          {
            field: '$',
            detail_code: 'INVALID_JSON',
            why: 'UTF-8 BOM is not allowed',
            hint: parserHint('INVALID_JSON'),
          },
          secrets,
        ),
      ],
    };
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    return {
      ok: false,
      errors: [
        errorEntry(
          'INVALID_JSON',
          source,
          basename,
          {
            field: '$',
            detail_code: 'INVALID_JSON',
            why: 'template file is not valid UTF-8',
            hint: parserHint('INVALID_JSON'),
          },
          secrets,
        ),
      ],
    };
  }
  const parsed = parseStrictJson(text, { maxDepth: MAX_TEMPLATE_JSON_DEPTH });
  if (!parsed.ok) {
    const detailCode = parsed.code || 'INVALID_JSON';
    const loaderCode = detailCode === 'FORBIDDEN_KEY' ? 'FORBIDDEN_KEY' : 'INVALID_JSON';
    return {
      ok: false,
      errors: [
        errorEntry(
          loaderCode,
          source,
          basename,
          {
            field: typeof parsed.field === 'string' && parsed.field.length > 0 ? parsed.field : '$',
            detail_code: detailCode,
            why: parserWhy(detailCode),
            hint: parserHint(detailCode),
          },
          secrets,
        ),
      ],
    };
  }

  const validated = validateExternalTemplateDefinition(parsed.value, { secrets });
  if (!validated.ok) {
    const wrapped = validated.errors.map((item) =>
      errorEntry(
        'INVALID_EXTERNAL_TEMPLATE',
        source,
        basename,
        {
          field: item.field,
          detail_code: item.code,
          why: item.why,
          hint: item.hint,
        },
        secrets,
      ),
    );
    return { ok: false, errors: wrapped };
  }

  let template;
  try {
    template = buildExternalTemplate(validated.definition, { secrets });
  } catch (error) {
    const result = error && typeof error === 'object' ? error.result : null;
    if (result && Array.isArray(result.errors) && result.errors.length > 0) {
      const wrapped = result.errors.map((item) =>
        errorEntry(
          'INVALID_EXTERNAL_TEMPLATE',
          source,
          basename,
          {
            field: item.field,
            detail_code: item.code,
            why: item.why,
            hint: item.hint,
          },
          secrets,
        ),
      );
      return { ok: false, errors: wrapped };
    }
    return {
      ok: false,
      errors: [
        errorEntry(
          'INVALID_EXTERNAL_TEMPLATE',
          source,
          basename,
          {
            field: 'minimal_example',
            detail_code: 'INVALID_EXAMPLE',
            why: 'minimal_example did not compile (TEMPLATE_COMPILE_ERROR)',
            hint: 'Fix minimal_example so it compiles against this template.',
          },
          secrets,
        ),
      ],
    };
  }

  const name = template.name;
  if (
    BUILTIN_TEMPLATE_NAMES.includes(name) ||
    getTemplate(name) !== null ||
    seenNames.has(name)
  ) {
    return {
      ok: false,
      errors: [
        errorEntry(
          'TEMPLATE_NAME_CONFLICT',
          source,
          basename,
          { why: WHY_CONFLICT, hint: HINT_CONFLICT },
          secrets,
        ),
      ],
    };
  }
  seenNames.add(name);
  return { ok: true, template };
}

function validateSourcePath(rawPath, source, secrets, basename = null) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    return { ok: false, error: pathUnsafe(source, basename, secrets) };
  }
  if (hasPathControl(rawPath)) {
    return { ok: false, error: pathUnsafe(source, basename, secrets) };
  }
  if (!rejectTraversal(rawPath)) {
    return { ok: false, error: pathUnsafe(source, basename, secrets) };
  }
  let resolved;
  try {
    resolved = path.resolve(rawPath);
  } catch {
    return { ok: false, error: pathUnsafe(source, basename, secrets) };
  }
  const leaf = path.basename(resolved);
  if (leaf.length === 0 || leaf === '.' || leaf === '..') {
    return { ok: false, error: pathUnsafe(source, basename, secrets) };
  }
  return { ok: true, resolved, leaf };
}

function loadExplicitFile(rawPath, secrets, seenNames) {
  const basename = safeBasename(rawPath, secrets);
  const validated = validateSourcePath(rawPath, 'file', secrets, basename);
  if (!validated.ok) return { ok: false, result: failure(validated.error, secrets) };

  const firstStat = lstatTarget(validated.resolved, 'file', basename, secrets);
  if (!firstStat.ok) return { ok: false, result: failure(firstStat.error, secrets) };
  if (!firstStat.stat.isFile()) {
    return {
      ok: false,
      result: failure(
        pathUnsafe('file', basename, secrets, 'template path is not a regular file'),
        secrets,
      ),
    };
  }

  let canonicalRoot;
  try {
    canonicalRoot = fs.realpathSync(path.dirname(validated.resolved));
  } catch (error) {
    const code = error && typeof error === 'object' ? error.code : undefined;
    const mapped =
      code === 'ELOOP' || code === 'ENOTDIR'
        ? pathUnsafe('file', basename, secrets)
        : ioError('file', basename, secrets);
    return { ok: false, result: failure(mapped, secrets) };
  }
  const resolvedPath = path.join(canonicalRoot, validated.leaf);
  const relativeLeaf = containedRelative(canonicalRoot, resolvedPath);
  if (
    relativeLeaf === null ||
    relativeLeaf !== validated.leaf ||
    path.dirname(resolvedPath) !== canonicalRoot
  ) {
    return { ok: false, result: failure(pathUnsafe('file', basename, secrets), secrets) };
  }

  const canonicalStat = lstatTarget(resolvedPath, 'file', basename, secrets);
  if (!canonicalStat.ok) return { ok: false, result: failure(canonicalStat.error, secrets) };
  if (!canonicalStat.stat.isFile()) {
    return {
      ok: false,
      result: failure(
        pathUnsafe('file', basename, secrets, 'template path is not a regular file'),
        secrets,
      ),
    };
  }

  const read = readRegularFileFd(resolvedPath, 'file', basename, secrets);
  if (!read.ok) return { ok: false, result: failure(read.error, secrets) };

  const processed = processTemplateBuffer(read.buffer, 'file', basename, secrets, seenNames);
  if (!processed.ok) return { ok: false, result: failureResult(processed.errors, secrets) };
  return { ok: true, template: processed.template };
}

function loadDirectorySource(rawPath, source, secrets, seenNames) {
  const rootBasename = source === 'env' ? null : safeBasename(rawPath, secrets);
  const validated = validateSourcePath(rawPath, source, secrets, rootBasename);
  if (!validated.ok) return { ok: false, result: failure(validated.error, secrets) };

  const rootStat = lstatTarget(validated.resolved, source, rootBasename, secrets);
  if (!rootStat.ok) return { ok: false, result: failure(rootStat.error, secrets) };
  if (!rootStat.stat.isDirectory()) {
    return {
      ok: false,
      result: failure(
        pathUnsafe(source, rootBasename, secrets, 'template directory path is not a directory'),
        secrets,
      ),
    };
  }

  let canonicalRoot;
  try {
    canonicalRoot = fs.realpathSync(validated.resolved);
  } catch (error) {
    const code = error && typeof error === 'object' ? error.code : undefined;
    const mapped =
      code === 'ELOOP' || code === 'ENOTDIR'
        ? pathUnsafe(source, rootBasename, secrets)
        : ioError(source, rootBasename, secrets);
    return { ok: false, result: failure(mapped, secrets) };
  }

  const canonicalStat = lstatTarget(canonicalRoot, source, rootBasename, secrets);
  if (!canonicalStat.ok) return { ok: false, result: failure(canonicalStat.error, secrets) };
  if (!canonicalStat.stat.isDirectory()) {
    return {
      ok: false,
      result: failure(pathUnsafe(source, rootBasename, secrets), secrets),
    };
  }

  if (!lockedFlagsAvailable()) {
    return { ok: false, result: failure(pathUnsafe(source, rootBasename, secrets), secrets) };
  }
  let rootFd = null;
  try {
    try {
      rootFd = fs.openSync(
        canonicalRoot,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
      );
    } catch (error) {
      return { ok: false, result: failure(mapOpenFailure(error, source, rootBasename, secrets), secrets) };
    }
    let fdStat;
    try {
      fdStat = fs.fstatSync(rootFd);
    } catch {
      return { ok: false, result: failure(ioError(source, rootBasename, secrets), secrets) };
    }
    if (!fdStat || !fdStat.isDirectory()) {
      return { ok: false, result: failure(pathUnsafe(source, rootBasename, secrets), secrets) };
    }
  } finally {
    if (rootFd !== null) {
      try {
        fs.closeSync(rootFd);
      } catch {
        // Closing failure after directory verification is ignored.
      }
    }
  }

  let entries;
  try {
    entries = fs.readdirSync(canonicalRoot, { withFileTypes: true });
  } catch (error) {
    return { ok: false, result: failure(mapStatFailure(error, source, rootBasename, secrets), secrets) };
  }
  if (!Array.isArray(entries)) {
    return { ok: false, result: failure(ioError(source, rootBasename, secrets), secrets) };
  }
  if (entries.length > MAX_TEMPLATE_DIR_ENTRIES) {
    return {
      ok: false,
      result: failure(
        errorEntry(
          'TEMPLATE_DIR_TOO_MANY_ENTRIES',
          source,
          null,
          { why: WHY_TOO_MANY_ENTRIES, hint: HINT_TOO_MANY_ENTRIES },
          secrets,
        ),
        secrets,
      ),
    };
  }

  const candidates = [];
  for (const entry of entries) {
    if (!entry || typeof entry.name !== 'string') continue;
    if (!EXTERNAL_TEMPLATE_FILENAME_RE.test(entry.name)) continue;
    candidates.push(entry.name);
  }
  if (candidates.length > MAX_TEMPLATE_FILES) {
    return {
      ok: false,
      result: failure(
        errorEntry(
          'TEMPLATE_DIR_TOO_MANY_FILES',
          source,
          null,
          { why: WHY_TOO_MANY_FILES, hint: HINT_TOO_MANY_FILES },
          secrets,
        ),
        secrets,
      ),
    };
  }
  if (candidates.length === 0) {
    return {
      ok: false,
      result: failure(
        errorEntry(
          'TEMPLATE_DIR_EMPTY',
          source,
          null,
          { why: WHY_DIR_EMPTY, hint: HINT_DIR_EMPTY },
          secrets,
        ),
        secrets,
      ),
    };
  }
  candidates.sort(compareCodeUnits);

  const loaded = [];
  for (const candidate of candidates) {
    const candidateBasename = safeBasename(candidate, secrets);
    const entryPath = path.join(canonicalRoot, candidate);
    const relativeEntry = containedRelative(canonicalRoot, entryPath);
    if (
      relativeEntry === null ||
      relativeEntry !== candidate ||
      path.dirname(entryPath) !== canonicalRoot ||
      path.basename(entryPath) !== candidate
    ) {
      return { ok: false, result: failure(pathUnsafe(source, candidateBasename, secrets), secrets) };
    }
    const candidateStat = lstatTarget(entryPath, source, candidateBasename, secrets);
    if (!candidateStat.ok) {
      return { ok: false, result: failure(candidateStat.error, secrets) };
    }
    if (!candidateStat.stat.isFile()) {
      return {
        ok: false,
        result: failure(
          pathUnsafe(source, candidateBasename, secrets, 'template path is not a regular file'),
          secrets,
        ),
      };
    }
    const read = readRegularFileFd(entryPath, source, candidateBasename, secrets);
    if (!read.ok) return { ok: false, result: failure(read.error, secrets) };
    const processed = processTemplateBuffer(
      read.buffer,
      source,
      candidateBasename,
      secrets,
      seenNames,
    );
    if (!processed.ok) return { ok: false, result: failureResult(processed.errors, secrets) };
    loaded.push(processed.template);
  }
  return { ok: true, templates: loaded };
}

function successEmpty() {
  return {
    ok: true,
    templates: Object.freeze([]),
    sources: { file_count: 0, dir_count: 0 },
  };
}

function successResult(templates, fileCount, dirCount) {
  const sorted = [...templates].sort((left, right) => compareCodeUnits(left.name, right.name));
  return {
    ok: true,
    templates: Object.freeze(sorted),
    sources: { file_count: fileCount, dir_count: dirCount },
  };
}

/**
 * Load external declarative JSON templates from an explicit file, a direct
 * directory, or the `AGENT_LARK_TEMPLATES_DIR` env fallback.
 *
 * @param {{file?: string, dir?: string, env?: object, secrets?: string[]}} [options]
 * @returns {object} structured result; expected configuration errors never throw
 */
export function loadExternalTemplates(options = {}) {
  let secrets = [];
  try {
    const opts = options && typeof options === 'object' ? options : {};
    secrets = normalizeTemplateSecrets(opts.secrets);
    const rawFile = opts.file;
    const rawDir = opts.dir;
    const hasFile = rawFile !== undefined && rawFile !== null;
    const hasDir = rawDir !== undefined && rawDir !== null;

    if (!hasFile && !hasDir) {
      let envValue;
      try {
        const envObj = opts.env;
        envValue = envObj && typeof envObj === 'object'
          ? envObj[AGENT_LARK_TEMPLATES_ENV]
          : undefined;
      } catch {
        envValue = undefined;
      }
      if (envValue === undefined || envValue === null || envValue === '') {
        return successEmpty();
      }
      if (typeof envValue !== 'string') {
        return successEmpty();
      }
      const envErrors = [];
      const envEntry = validateSourcePath(envValue, 'env', secrets, null);
      if (!envEntry.ok) {
        return failure(envEntry.error, secrets);
      }
      if (hasPathControl(envValue) || !rejectTraversal(envValue)) {
        envErrors.push(pathUnsafe('env', null, secrets));
        return failureResult(envErrors, secrets);
      }
      const seenNames = new Set();
      const loaded = loadDirectorySource(envValue, 'env', secrets, seenNames);
      if (!loaded.ok) return loaded.result;
      return successResult(loaded.templates, 0, loaded.templates.length);
    }

    const templates = [];
    let fileCount = 0;
    let dirCount = 0;
    const seenNames = new Set();

    if (hasFile) {
      const loadedFile = loadExplicitFile(rawFile, secrets, seenNames);
      if (!loadedFile.ok) return loadedFile.result;
      templates.push(loadedFile.template);
      fileCount += 1;
    }
    if (hasDir) {
      const loadedDir = loadDirectorySource(rawDir, 'dir', secrets, seenNames);
      if (!loadedDir.ok) return loadedDir.result;
      for (const template of loadedDir.templates) templates.push(template);
      dirCount += loadedDir.templates.length;
    }
    return successResult(templates, fileCount, dirCount);
  } catch {
    return failure(ioError('file', null, secrets), secrets);
  }
}
