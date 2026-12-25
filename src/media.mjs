/**
 * Feishu/Lark bidirectional image media helpers.
 *
 * Security posture:
 *   - `message_id` / `image_key` are strictly allowlist-validated before any
 *     filesystem path is constructed (no path traversal, no separators).
 *   - Downloads stream through a hard `maxBytes` cap and fail closed on
 *     oversized or empty payloads.
 *   - File extensions come from magic-byte sniffing, never from untrusted
 *     headers (unknown bytes fall back to `.bin`).
 *   - Cache files are written atomically with mode `0o600` into a dedicated
 *     media directory and pruned by TTL / max file count.
 *   - Uploads validate regular-file status, size (Feishu's 10 MB limit) and
 *     magic bytes before calling `im.image.create`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { redactSensitiveText } from './security/redact.mjs';

export const DEFAULT_MEDIA_MAX_BYTES = 10 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MEDIA_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MEDIA_MAX_FILES = 200;
export const DEFAULT_MEDIA_STREAM_TIMEOUT_MS = 30_000;

export const SUPPORTED_IMAGE_EXTENSIONS = Object.freeze([
  'png',
  'jpg',
  'gif',
  'webp',
  'bmp',
]);

const MAX_SEGMENT_LENGTH = 128;
const SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const IMAGE_KEY_RE = /^img_[A-Za-z0-9_-]{1,255}$/;
const MAX_FILENAME_BASE = 200;
const HEADER_SNIFF_BYTES = 32;

export class MediaError extends Error {
  /**
   * @param {string} message
   * @param {{code?: string, cause?: unknown}} [options]
   */
  constructor(message, { code = 'MEDIA_ERROR', cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'MediaError';
    this.code = code;
  }
}

function asBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  return null;
}

/**
 * Sniff a Feishu-supported image extension from magic bytes.
 *
 * Returns `null` when the bytes are not a recognized PNG/JPEG/GIF/WebP/BMP.
 *
 * @param {unknown} buffer
 * @returns {'png'|'jpg'|'gif'|'webp'|'bmp'|null}
 */
export function detectImageExtension(buffer) {
  const buf = asBuffer(buffer);
  if (!buf || buf.length < 2) return null;

  if (
    buf.length >= 4 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return 'png';
  }
  if (
    buf.length >= 3 &&
    buf[0] === 0xff &&
    buf[1] === 0xd8 &&
    buf[2] === 0xff
  ) {
    return 'jpg';
  }
  if (
    buf.length >= 4 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38
  ) {
    return 'gif';
  }
  if (
    buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'webp';
  }
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return 'bmp';
  }
  return null;
}

/**
 * Validate a filename segment from untrusted Feishu identifiers.
 *
 * Allows only `[A-Za-z0-9._-]`, 1..128 chars, and rejects any `..` sequence
 * (path traversal) or bare `.`.
 *
 * @param {unknown} value
 * @returns {string}
 * @throws {MediaError}
 */
export function sanitizeMediaSegment(value) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_SEGMENT_LENGTH ||
    !SEGMENT_RE.test(value) ||
    value === '.' ||
    value.includes('..')
  ) {
    throw new MediaError(
      `Invalid media identifier segment: ${JSON.stringify(value)} (allowed: [A-Za-z0-9._-], max ${MAX_SEGMENT_LENGTH} chars, no "..").`,
      { code: 'INVALID_MEDIA_SEGMENT' },
    );
  }
  return value;
}

function buildMediaFilename(messageId, imageKey, ext) {
  const base = `${messageId}_${imageKey}`;
  if (base.length <= MAX_FILENAME_BASE) return `${base}.${ext}`;
  const hash = crypto.createHash('sha256').update(base).digest('hex').slice(0, 16);
  const prefix = base.slice(0, MAX_FILENAME_BASE - hash.length - 1);
  return `${prefix}_${hash}.${ext}`;
}

/**
 * Best-effort cache cleanup: delete files older than `ttlMs`, then trim the
 * oldest remaining files until at most `maxFiles` are left.
 *
 * Regular files only (symlinks and subdirectories are ignored). Never throws.
 *
 * @param {string} mediaDir
 * @param {{ttlMs?: number, maxFiles?: number, now?: number|(() => number)}} [options]
 * @returns {Promise<{removed: number, remaining: number}>}
 */
const activePrunesByDir = new Map();

export async function pruneMediaDir(
  mediaDir,
  {
    ttlMs = DEFAULT_MEDIA_TTL_MS,
    maxFiles = DEFAULT_MEDIA_MAX_FILES,
    now = Date.now,
  } = {},
) {
  if (typeof mediaDir !== 'string' || mediaDir.trim() === '') {
    return { removed: 0, remaining: 0 };
  }
  const dirKey = path.resolve(mediaDir);
  const previous = activePrunesByDir.get(dirKey) ?? Promise.resolve();
  const run = previous
    .catch(() => {})
    .then(() =>
      pruneMediaDirOnce(mediaDir, { ttlMs, maxFiles, now }),
    );
  activePrunesByDir.set(dirKey, run);
  try {
    return await run;
  } finally {
    if (activePrunesByDir.get(dirKey) === run) {
      activePrunesByDir.delete(dirKey);
    }
  }
}

async function pruneMediaDirOnce(
  mediaDir,
  {
    ttlMs = DEFAULT_MEDIA_TTL_MS,
    maxFiles = DEFAULT_MEDIA_MAX_FILES,
    now = Date.now,
  } = {},
) {
  const result = { removed: 0, remaining: 0 };

  let names;
  try {
    names = await fs.promises.readdir(mediaDir);
  } catch {
    return result;
  }

  const nowMs = typeof now === 'function' ? now() : now;
  const entries = [];
  for (const name of names) {
    const full = path.join(mediaDir, name);
    try {
      const stat = await fs.promises.lstat(full);
      if (!stat.isFile()) continue;
      entries.push({ full, mtimeMs: stat.mtimeMs });
    } catch {
      // Entry disappeared or is unreadable; ignore.
    }
  }

  // Newest first so the tail is the oldest.
  entries.sort(
    (left, right) =>
      right.mtimeMs - left.mtimeMs || left.full.localeCompare(right.full),
  );

  const limit = Number.isFinite(maxFiles) ? Math.max(0, Math.floor(maxFiles)) : 0;
  const ttl = Number.isFinite(ttlMs) ? ttlMs : DEFAULT_MEDIA_TTL_MS;
  const kept = [];
  for (const entry of entries) {
    const expired = ttl >= 0 && nowMs - entry.mtimeMs > ttl;
    const overLimit = kept.length >= limit;
    if (expired || overLimit) {
      try {
        await fs.promises.unlink(entry.full);
        result.removed += 1;
        continue;
      } catch (error) {
        if (error?.code === 'ENOENT') {
          // Entry was already removed concurrently; do not count as remaining.
          continue;
        }
        // Fall through and count it as remaining when unlink fails.
      }
    }
    kept.push(entry);
  }
  result.remaining = kept.length;
  return result;
}

export async function readStreamCapped(
  stream,
  maxBytes,
  label,
  timeoutMs = DEFAULT_MEDIA_STREAM_TIMEOUT_MS,
) {
  if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
    throw new MediaError(`${label}: Feishu response is not a readable stream.`, {
      code: 'MEDIA_STREAM_INVALID',
    });
  }
  const effectiveTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : DEFAULT_MEDIA_STREAM_TIMEOUT_MS;

  const destroyStream = () => {
    if (typeof stream.destroy === 'function') {
      try {
        stream.destroy();
      } catch {
        // Best-effort cancel.
      }
    }
  };

  const iterator = stream[Symbol.asyncIterator]();
  const chunks = [];
  let total = 0;
  let timer = null;

  const clearIdleTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const nextWithIdleTimeout = () =>
    new Promise((resolve, reject) => {
      let settled = false;
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        timer = null;
        destroyStream();
        if (typeof iterator.return === 'function') {
          try {
            Promise.resolve(iterator.return()).catch(() => {});
          } catch {
            // Best-effort iterator cleanup.
          }
        }
        reject(
          new MediaError(
            `${label}: image stream timed out after ${effectiveTimeoutMs}ms without data.`,
            { code: 'MEDIA_STREAM_TIMEOUT' },
          ),
        );
      }, effectiveTimeoutMs);

      Promise.resolve()
        .then(() => iterator.next())
        .then(
          (result) => {
            if (settled) return;
            settled = true;
            clearIdleTimer();
            resolve(result);
          },
          (error) => {
            if (settled) return;
            settled = true;
            clearIdleTimer();
            reject(error);
          },
        );
    });

  try {
    while (true) {
      const { value: chunk, done } = await nextWithIdleTimeout();
      if (done) break;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        destroyStream();
        if (typeof iterator.return === 'function') {
          try {
            await iterator.return();
          } catch {
            // Best-effort iterator cleanup.
          }
        }
        throw new MediaError(
          `${label} exceeds the ${maxBytes}-byte download limit.`,
          { code: 'MEDIA_TOO_LARGE' },
        );
      }
      chunks.push(buf);
    }
  } catch (error) {
    clearIdleTimer();
    if (error instanceof MediaError) throw error;
    throw new MediaError(
      `${label}: failed while reading image stream: ${error?.message ?? error}`,
      { code: 'MEDIA_DOWNLOAD_FAILED', cause: error },
    );
  } finally {
    clearIdleTimer();
  }
  return Buffer.concat(chunks, total);
}

async function readViaWriteFile(
  response,
  dir,
  maxBytes,
  label,
  timeoutMs = DEFAULT_MEDIA_STREAM_TIMEOUT_MS,
) {
  const effectiveTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : DEFAULT_MEDIA_STREAM_TIMEOUT_MS;
  const tmpPath = path.join(
    dir,
    `.download-${process.pid}-${crypto.randomBytes(8).toString('hex')}.tmp`,
  );
  let timer = null;
  const clearDeadline = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        timer = null;
        if (typeof response?.destroy === 'function') {
          try {
            response.destroy();
          } catch {
            // Best-effort cancel.
          }
        }
        reject(
          new MediaError(
            `${label}: SDK writeFile timed out after ${effectiveTimeoutMs}ms.`,
            { code: 'MEDIA_STREAM_TIMEOUT' },
          ),
        );
      }, effectiveTimeoutMs);

      Promise.resolve()
        .then(() => response.writeFile(tmpPath))
        .then(
          (result) => {
            if (settled) return;
            settled = true;
            clearDeadline();
            resolve(result);
          },
          (error) => {
            if (settled) return;
            settled = true;
            clearDeadline();
            reject(error);
          },
        );
    });
    const stat = await fs.promises.lstat(tmpPath);
    if (!stat.isFile()) {
      throw new MediaError(`${label}: SDK writeFile did not produce a regular file.`, {
        code: 'MEDIA_DOWNLOAD_FAILED',
      });
    }
    if (stat.size === 0) {
      throw new MediaError(`${label}: downloaded image is empty.`, {
        code: 'MEDIA_EMPTY',
      });
    }
    if (stat.size > maxBytes) {
      throw new MediaError(
        `${label} exceeds the ${maxBytes}-byte download limit.`,
        { code: 'MEDIA_TOO_LARGE' },
      );
    }
    return await fs.promises.readFile(tmpPath);
  } catch (error) {
    if (error instanceof MediaError) throw error;
    throw new MediaError(
      `${label}: SDK writeFile failed: ${error?.message ?? error}`,
      { code: 'MEDIA_DOWNLOAD_FAILED', cause: error },
    );
  } finally {
    clearDeadline();
    try {
      await fs.promises.rm(tmpPath, { force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  }
}

async function readImageBytes(response, { dir, maxBytes, label, streamTimeoutMs }) {
  if (Buffer.isBuffer(response) || response instanceof Uint8Array) {
    const buf = Buffer.from(response);
    if (buf.length > maxBytes) {
      throw new MediaError(
        `${label} exceeds the ${maxBytes}-byte download limit.`,
        { code: 'MEDIA_TOO_LARGE' },
      );
    }
    return buf;
  }

  if (response && typeof response.getReadableStream === 'function') {
    let stream;
    try {
      stream = response.getReadableStream();
    } catch (error) {
      throw new MediaError(
        `${label}: cannot open SDK readable stream: ${error?.message ?? error}`,
        { code: 'MEDIA_STREAM_INVALID', cause: error },
      );
    }
    return readStreamCapped(stream, maxBytes, label, streamTimeoutMs);
  }

  if (
    response &&
    (typeof response[Symbol.asyncIterator] === 'function' ||
      typeof response.pipe === 'function')
  ) {
    return readStreamCapped(response, maxBytes, label, streamTimeoutMs);
  }

  if (response && typeof response.writeFile === 'function') {
    return readViaWriteFile(response, dir, maxBytes, label, streamTimeoutMs);
  }

  throw new MediaError(
    `${label}: unsupported Feishu messageResource.get response shape.`,
    { code: 'MEDIA_STREAM_INVALID' },
  );
}

/**
 * Download one inbound Feishu message image to the local media cache.
 *
 * @param {object} params
 * @param {object} params.client Feishu SDK client
 * @param {string} params.messageId
 * @param {string} params.imageKey
 * @param {string} params.mediaDir
 * @param {number} [params.maxBytes]
 * @param {number} [params.ttlMs]
 * @param {number} [params.maxFiles]
 * @param {number} [params.streamTimeoutMs]
 * @param {number|(() => number)} [params.now]
 * @param {object} [params.logger]
 * @returns {Promise<{type: 'image', image_key: string, path: string, bytes: number, ext: string}>}
 */
export async function downloadMessageImage({
  client,
  messageId,
  imageKey,
  mediaDir,
  maxBytes = DEFAULT_MEDIA_MAX_BYTES,
  ttlMs = DEFAULT_MEDIA_TTL_MS,
  maxFiles = DEFAULT_MEDIA_MAX_FILES,
  streamTimeoutMs = DEFAULT_MEDIA_STREAM_TIMEOUT_MS,
  now = Date.now,
  logger,
} = {}) {
  const safeMessageId = sanitizeMediaSegment(messageId);
  const safeImageKey = sanitizeMediaSegment(imageKey);
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new MediaError('maxBytes must be a positive number.', {
      code: 'INVALID_MAX_BYTES',
    });
  }
  if (typeof mediaDir !== 'string' || mediaDir.trim() === '') {
    throw new MediaError('mediaDir is required.', { code: 'INVALID_MEDIA_DIR' });
  }
  if (typeof client?.im?.messageResource?.get !== 'function') {
    throw new MediaError(
      'Feishu SDK client is not available for messageResource.get.',
      { code: 'MEDIA_CLIENT_UNAVAILABLE' },
    );
  }

  const dir = path.resolve(mediaDir);
  const label = `image ${safeImageKey}`;

  let response;
  try {
    response = await client.im.messageResource.get({
      path: { message_id: safeMessageId, file_key: safeImageKey },
      params: { type: 'image' },
    });
  } catch (error) {
    throw new MediaError(
      `Failed to download ${label}: ${redactSensitiveText(error?.message ?? error ?? 'unknown error')}`,
      { code: 'MEDIA_DOWNLOAD_FAILED', cause: error },
    );
  }

  if (response && typeof response.code === 'number' && response.code !== 0) {
    throw new MediaError(
      `Feishu messageResource.get rejected ${label}: code=${response.code} msg=${redactSensitiveText(response.msg ?? 'unknown')}`,
      { code: 'MEDIA_API_ERROR' },
    );
  }

  try {
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new MediaError(
      `Cannot create media directory ${dir}: ${redactSensitiveText(error?.message ?? error ?? 'unknown error')}`,
      { code: 'MEDIA_WRITE_FAILED', cause: error },
    );
  }

  const buffer = await readImageBytes(response, {
    dir,
    maxBytes,
    label,
    streamTimeoutMs,
  });
  if (buffer.length === 0) {
    throw new MediaError(`${label}: downloaded image is empty.`, {
      code: 'MEDIA_EMPTY',
    });
  }
  if (buffer.length > maxBytes) {
    throw new MediaError(
      `${label} exceeds the ${maxBytes}-byte download limit.`,
      { code: 'MEDIA_TOO_LARGE' },
    );
  }

  const ext = detectImageExtension(buffer) || 'bin';
  const filename = buildMediaFilename(safeMessageId, safeImageKey, ext);
  const finalPath = path.join(dir, filename);
  const tmpPath = path.join(
    dir,
    `.${filename}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
  );

  try {
    await fs.promises.writeFile(tmpPath, buffer, { mode: 0o600, flag: 'wx' });
    try {
      await fs.promises.chmod(tmpPath, 0o600);
    } catch {
      // Best-effort hardening; the file mode is already 0o600.
    }
    await fs.promises.rename(tmpPath, finalPath);
    try {
      await fs.promises.chmod(finalPath, 0o600);
    } catch {
      // Best-effort hardening.
    }
  } catch (error) {
    try {
      await fs.promises.rm(tmpPath, { force: true });
    } catch {
      // Best-effort temp cleanup.
    }
    throw new MediaError(
      `Failed to write cached image ${finalPath}: ${redactSensitiveText(error?.message ?? error ?? 'unknown error')}`,
      { code: 'MEDIA_WRITE_FAILED', cause: error },
    );
  }

  try {
    const pruned = await pruneMediaDir(dir, {
      ttlMs,
      maxFiles,
      now: typeof now === 'function' ? now() : now,
    });
    if (pruned.removed > 0) {
      logger?.debug?.('Pruned cached Feishu media files', pruned);
    }
  } catch (error) {
    logger?.warn?.('Failed to prune Feishu media cache (non-fatal)', { error });
  }

  return {
    type: 'image',
    image_key: imageKey,
    path: finalPath,
    bytes: buffer.length,
    ext,
  };
}

/**
 * Validate a local image file before upload / dry-run.
 *
 * Only reads the file's header bytes (never the whole file) and enforces the
 * size cap fail-closed.
 *
 * @param {string} filePath
 * @param {{maxBytes?: number}} [options]
 * @returns {{path: string, bytes: number, ext: string}}
 */
export function inspectImageFile(
  filePath,
  { maxBytes = MAX_UPLOAD_BYTES } = {},
) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new MediaError('An image file path is required.', {
      code: 'INVALID_IMAGE_PATH',
    });
  }
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new MediaError('maxBytes must be a positive number.', {
      code: 'INVALID_MAX_BYTES',
    });
  }

  const resolved = path.resolve(filePath);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new MediaError(`Image file not found: ${resolved}`, {
        code: 'MEDIA_NOT_FOUND',
        cause: error,
      });
    }
    throw new MediaError(
      `Cannot read image file ${resolved}: ${error?.message ?? error}`,
      { code: 'MEDIA_READ_FAILED', cause: error },
    );
  }

  if (!stat.isFile()) {
    throw new MediaError(`Image path is not a regular file: ${resolved}`, {
      code: 'MEDIA_NOT_REGULAR_FILE',
    });
  }
  if (stat.size === 0) {
    throw new MediaError(`Image file is empty: ${resolved}`, {
      code: 'MEDIA_EMPTY',
    });
  }
  if (stat.size > maxBytes) {
    throw new MediaError(
      `Image file is ${stat.size} bytes, exceeding the ${maxBytes}-byte limit: ${resolved}`,
      { code: 'MEDIA_TOO_LARGE' },
    );
  }

  let header;
  let fd;
  try {
    fd = fs.openSync(resolved, 'r');
    const chunk = Buffer.alloc(HEADER_SNIFF_BYTES);
    const bytesRead = fs.readSync(fd, chunk, 0, HEADER_SNIFF_BYTES, 0);
    header = chunk.subarray(0, bytesRead);
  } catch (error) {
    throw new MediaError(
      `Cannot read image header from ${resolved}: ${error?.message ?? error}`,
      { code: 'MEDIA_READ_FAILED', cause: error },
    );
  } finally {
    if (typeof fd === 'number') {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }

  const ext = detectImageExtension(header);
  if (!ext || !SUPPORTED_IMAGE_EXTENSIONS.includes(ext)) {
    throw new MediaError(
      `Unsupported image format (magic bytes must match PNG, JPEG, GIF, WebP or BMP): ${resolved}`,
      { code: 'UNSUPPORTED_IMAGE_FORMAT' },
    );
  }

  return { path: resolved, bytes: stat.size, ext };
}

/**
 * Upload a local image to Feishu and return its `image_key`.
 *
 * @param {object} params
 * @param {object} params.client Feishu SDK client
 * @param {string} params.filePath
 * @param {'message'|'avatar'} [params.imageType]
 * @param {number} [params.maxBytes]
 * @param {(path: string) => import('node:stream').Readable} [params.createReadStream]
 * @returns {Promise<{ok: true, image_key: string, bytes: number, ext: string}>}
 */
export async function uploadImage({
  client,
  filePath,
  imageType = 'message',
  maxBytes = MAX_UPLOAD_BYTES,
  createReadStream = fs.createReadStream,
} = {}) {
  if (imageType !== 'message' && imageType !== 'avatar') {
    throw new MediaError(
      `Invalid image_type "${imageType}". Expected "message" or "avatar".`,
      { code: 'INVALID_IMAGE_TYPE' },
    );
  }

  const info = inspectImageFile(filePath, { maxBytes });

  if (typeof client?.im?.image?.create !== 'function') {
    throw new MediaError(
      'Feishu SDK client is not available for image.create.',
      { code: 'MEDIA_CLIENT_UNAVAILABLE' },
    );
  }
  if (typeof createReadStream !== 'function') {
    throw new MediaError('createReadStream must be a function.', {
      code: 'MEDIA_UPLOAD_FAILED',
    });
  }

  let stream;
  let response;

  // A Readable that emits `error` without a listener crashes the process.
  // Convert stream failures into a controlled rejection and keep the listener
  // attached after settle so a late error is contained rather than thrown.
  let rejectStreamError;
  const streamFailure = new Promise((_, reject) => {
    rejectStreamError = reject;
  });
  streamFailure.catch(() => {
    // The race below observes this promise; swallow late rejections too.
  });
  const onStreamError = (error) => {
    rejectStreamError(
      new MediaError(
        `Failed to upload image ${info.path}: ${error?.message ?? error}`,
        { code: 'MEDIA_UPLOAD_FAILED', cause: error },
      ),
    );
  };

  try {
    stream = createReadStream(info.path);
    if (
      !stream ||
      typeof stream.on !== 'function' ||
      (typeof stream[Symbol.asyncIterator] !== 'function' &&
        typeof stream.pipe !== 'function')
    ) {
      throw new MediaError(
        `Failed to upload image ${info.path}: createReadStream did not return a readable stream.`,
        { code: 'MEDIA_UPLOAD_FAILED' },
      );
    }
    stream.on('error', onStreamError);

    // Promise.resolve().then keeps synchronous SDK throws inside the race.
    const upload = Promise.resolve().then(() =>
      client.im.image.create({
        data: {
          image_type: imageType,
          image: stream,
        },
      }),
    );
    response = await Promise.race([upload, streamFailure]);
  } catch (error) {
    throw error instanceof MediaError
      ? error
      : new MediaError(
          `Failed to upload image ${info.path}: ${error?.message ?? error}`,
          { code: 'MEDIA_UPLOAD_FAILED', cause: error },
        );
  } finally {
    // Release the file descriptor on both success and failure paths.
    if (stream && typeof stream.destroy === 'function') {
      try {
        stream.destroy();
      } catch {
        // Best-effort stream cleanup.
      }
    }
  }

  if (response && typeof response.code === 'number' && response.code !== 0) {
    throw new MediaError(
      `Feishu image.create rejected the image: code=${response.code} msg=${response.msg ?? 'unknown'}`,
      { code: 'MEDIA_API_ERROR' },
    );
  }
  if (!response) {
    throw new MediaError('Feishu image.create returned an empty response.', {
      code: 'MEDIA_API_ERROR',
    });
  }

  const payload =
    response.data &&
    typeof response.data === 'object' &&
    'image_key' in response.data
      ? response.data
      : response;
  const imageKey = payload?.image_key;
  if (typeof imageKey !== 'string' || !IMAGE_KEY_RE.test(imageKey)) {
    throw new MediaError(
      `Feishu image.create returned an invalid image_key: ${JSON.stringify(imageKey)}`,
      { code: 'INVALID_IMAGE_KEY' },
    );
  }

  return {
    ok: true,
    image_key: imageKey,
    bytes: info.bytes,
    ext: info.ext,
  };
}
