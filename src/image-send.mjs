/**
 * Outbound image CLI: upload a local image to Feishu and send it either as a
 * standalone `msg_type: "image"` message or embedded in a Card 2.0 `img`
 * component with an optional header title and Markdown caption.
 *
 * Reuses the bridge `.env` (`LARK_APP_ID` / `LARK_APP_SECRET` or `FEISHU_*`).
 */

import {
  ConfigError,
  DEFAULT_ACK_EMOJI,
  DEFAULT_DONE_EMOJI,
  isValidChatId,
  loadConfig,
  resolveDefaultChatId,
  resolveEnvFilePath,
  resolveReactionEmoji,
} from './config.mjs';
import { buildImageElement } from './hitl-card.mjs';
import { createLogger } from './logger.mjs';
import {
  MAX_UPLOAD_BYTES,
  MediaError,
  inspectImageFile,
  uploadImage,
} from './media.mjs';
import { completeMessageReaction } from './reactions.mjs';
import { createFeishuClient, loadSdk } from './sdk.mjs';

export const IMAGE_SEND_USAGE = `Usage: agent-lark-image.mjs --image <path> (--chat-id <oc_...> | --message-id <om_...>) [options]

Required:
  --image <path>            Local image file (PNG, JPEG, GIF, WebP or BMP; <= 10 MB)

Target (exactly one):
  --chat-id <oc_...>        Send to a chat via im.message.create
  --message-id <om_...>     Reply to a message via im.message.reply

Options:
  --mode <image|card>       image (default): standalone image message
                            card: Card 2.0 with an img component (+ optional title/caption)
  --title <string>          Card 2.0 header title (card mode)
  --caption <string>        Markdown caption under the image (card mode)
  --env-file <path>         Override the agent-lark-ui .env file
  --no-reaction             Skip the working→done reaction transition
  --done-emoji <type|none>  Override FEISHU_DONE_EMOJI for this image ("none"/
                            "off"/"false" skips the entire reaction transition)
  --dry-run                 Validate and print the planned payload without calling Feishu
  --json                    Machine-readable result
  -h, --help                Show this help

Examples:
  node bin/agent-lark-image.mjs --image ./report.png --chat-id oc_xxx --json
  node bin/agent-lark-image.mjs --image ./chart.png --message-id om_xxx --mode card --title "Chart" --caption "Q4" --json
  node bin/agent-lark-image.mjs --image ./report.png --chat-id oc_xxx --dry-run --json`;

const VALUE_FLAGS = new Set([
  '--image',
  '--chat-id',
  '--message-id',
  '--mode',
  '--title',
  '--caption',
  '--env-file',
  '--done-emoji',
]);
const BOOLEAN_FLAGS = new Set([
  '--dry-run',
  '--json',
  '--no-reaction',
  '--help',
  '-h',
]);

function parseDoneEmojiFlag(value) {
  if (String(value ?? '').trim() === '') {
    throw new UsageError('--done-emoji must not be blank.');
  }
  try {
    return resolveReactionEmoji(value, '', '--done-emoji');
  } catch (error) {
    throw new UsageError(error.message);
  }
}

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

export class ImageSendError extends Error {
  /**
   * @param {string} message
   * @param {{code?: string, cause?: unknown}} [options]
   */
  constructor(message, { code = 'IMAGE_SEND_ERROR', cause } = {}) {
    super(message);
    this.name = 'ImageSendError';
    this.code = code;
    if (cause) this.cause = cause;
  }
}

function assertTargetShape(type, id) {
  const prefix = type === 'message' ? 'om_' : 'oc_';
  const label = type === 'message' ? '--message-id' : '--chat-id';
  if (!id.startsWith(prefix)) {
    throw new UsageError(`${label} must start with "${prefix}" (got "${id}").`);
  }
}

function argFlagName(token) {
  if (typeof token !== 'string') return '';
  if (token.startsWith('--') && token.includes('=')) {
    return token.slice(0, token.indexOf('='));
  }
  return token;
}

function prescanEnvFileArg(argv = []) {
  let envFile;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--env-file') {
      const value = argv[index + 1];
      if (typeof value === 'string' && value !== '' && !value.startsWith('--')) {
        envFile = value;
      }
      index += 1;
    } else if (typeof token === 'string' && token.startsWith('--env-file=')) {
      const value = token.slice('--env-file='.length);
      if (value !== '') envFile = value;
    }
  }
  return envFile;
}

function shouldResolveDefaultChatId(argv = []) {
  let hasImage = false;
  let hasTarget = false;
  for (const token of argv) {
    const name = argFlagName(token);
    if (name === '--help' || name === '-h' || name === '--dry-run') return false;
    if (name === '--image') hasImage = true;
    if (name === '--message-id' || name === '--chat-id') hasTarget = true;
  }
  return hasImage && !hasTarget;
}

/**
 * Parse CLI arguments and validate required combinations.
 *
 * @param {string[]} argv
 * @param {{ defaultChatId?: string }} [parserOptions]
 */
export function parseImageSendArgs(argv = [], parserOptions = {}) {
  const { defaultChatId } = parserOptions ?? {};
  const opts = {
    image: '',
    messageId: '',
    chatId: '',
    mode: 'image',
    title: undefined,
    caption: undefined,
    envFile: undefined,
    noReaction: false,
    doneEmoji: undefined,
    dryRun: false,
    json: false,
    help: false,
  };

  const args = [...argv];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (typeof token !== 'string' || token === '') {
      throw new UsageError('Unexpected empty argument.');
    }

    if (BOOLEAN_FLAGS.has(token)) {
      if (token === '--json') opts.json = true;
      else if (token === '--dry-run') opts.dryRun = true;
      else if (token === '--no-reaction') opts.noReaction = true;
      else opts.help = true;
      continue;
    }

    if (!token.startsWith('--')) {
      throw new UsageError(`Unexpected argument: ${token}`);
    }

    const eq = token.indexOf('=');
    const flag = eq === -1 ? token : token.slice(0, eq);
    let value = eq === -1 ? undefined : token.slice(eq + 1);

    if (BOOLEAN_FLAGS.has(flag)) {
      throw new UsageError(`Option ${flag} does not take a value.`);
    }
    if (!VALUE_FLAGS.has(flag)) {
      throw new UsageError(`Unknown option: ${flag}`);
    }

    if (value === undefined) {
      index += 1;
      value = args[index];
      if (
        value === undefined ||
        BOOLEAN_FLAGS.has(value) ||
        VALUE_FLAGS.has(value.split('=')[0])
      ) {
        throw new UsageError(`Missing value for ${flag}.`);
      }
    }
    if (value === '') throw new UsageError(`Empty value for ${flag}.`);

    switch (flag) {
      case '--image':
        opts.image = value;
        break;
      case '--chat-id':
        opts.chatId = value;
        break;
      case '--message-id':
        opts.messageId = value;
        break;
      case '--mode':
        opts.mode = value.toLowerCase();
        break;
      case '--title':
        opts.title = value;
        break;
      case '--caption':
        opts.caption = value;
        break;
      case '--env-file':
        opts.envFile = value;
        break;
      case '--done-emoji':
        opts.doneEmoji = parseDoneEmojiFlag(value);
        break;
      default:
        throw new UsageError(`Unknown option: ${flag}`);
    }
  }

  if (opts.help) return opts;

  if (!opts.image) throw new UsageError('--image <path> is required.');
  if (!opts.dryRun && !opts.messageId && !opts.chatId && defaultChatId) {
    if (!isValidChatId(defaultChatId)) {
      throw new UsageError(
        'FEISHU_CHAT_ID/LARK_CHAT_ID must be a Feishu chat id (oc_...)',
      );
    }
    opts.chatId = defaultChatId;
  }
  if (!opts.messageId && !opts.chatId) {
    throw new UsageError('One of --message-id or --chat-id is required.');
  }
  if (opts.messageId && opts.chatId) {
    throw new UsageError('Use exactly one of --message-id or --chat-id.');
  }
  if (opts.messageId) assertTargetShape('message', opts.messageId);
  if (opts.chatId) assertTargetShape('chat', opts.chatId);

  if (opts.mode !== 'image' && opts.mode !== 'card') {
    throw new UsageError('--mode must be "image" or "card".');
  }

  return opts;
}

/**
 * Build a Card 2.0 message containing one `img` component and an optional
 * Markdown caption.
 *
 * @param {object} params
 * @param {string} params.imageKey
 * @param {string} [params.title]
 * @param {string} [params.caption]
 * @param {string} [params.alt]
 */
export function buildImageCard({ imageKey, title, caption, alt } = {}) {
  const cleanTitle = typeof title === 'string' ? title.trim() : '';
  const altText =
    typeof alt === 'string' && alt.trim() !== ''
      ? alt.trim()
      : cleanTitle || 'image';
  const img = buildImageElement({ img_key: imageKey, alt: altText });

  const elements = [img];
  if (typeof caption === 'string' && caption.trim() !== '') {
    elements.push({ tag: 'markdown', content: caption.trim() });
  }

  const card = {
    schema: '2.0',
    config: { width_mode: 'fill', update_multi: true },
    body: { elements },
  };
  if (cleanTitle !== '') {
    card.header = {
      title: { tag: 'plain_text', content: cleanTitle },
      template: 'blue',
    };
  }
  return card;
}

function scrubSecrets(message, secrets) {
  let value = String(message);
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      value = value.split(secret).join('[redacted]');
    }
  }
  return value;
}

/**
 * Upload a local image and send it to a Feishu chat or as a reply.
 *
 * @param {object} params
 * @param {object} params.client Feishu SDK client
 * @param {{type: 'chat'|'message', id: string}} params.target
 * @param {string} params.imagePath
 * @param {'image'|'card'} [params.mode]
 * @param {string} [params.title]
 * @param {string} [params.caption]
 * @param {string} [params.alt]
 * @param {number} [params.maxBytes]
 * @param {'message'|'avatar'} [params.imageType]
 * @param {object} [params.logger]
 * @param {string[]} [params.secrets]
 */
export async function sendImageMessage({
  client,
  target,
  imagePath,
  mode = 'image',
  title,
  caption,
  alt,
  maxBytes = MAX_UPLOAD_BYTES,
  imageType = 'message',
  logger,
  secrets = [],
} = {}) {
  if (!client?.im?.image?.create) {
    throw new ImageSendError('Feishu SDK client is not available.', {
      code: 'CLIENT_UNAVAILABLE',
    });
  }
  if (
    !target ||
    !['chat', 'message'].includes(target.type) ||
    typeof target.id !== 'string' ||
    target.id === ''
  ) {
    throw new ImageSendError('Invalid image send target.', {
      code: 'INVALID_TARGET',
    });
  }
  const sender =
    target.type === 'message'
      ? client?.im?.message?.reply
      : client?.im?.message?.create;
  if (typeof sender !== 'function') {
    throw new ImageSendError('Feishu SDK client is not available.', {
      code: 'CLIENT_UNAVAILABLE',
    });
  }
  if (mode !== 'image' && mode !== 'card') {
    throw new ImageSendError('Invalid image send mode.', {
      code: 'INVALID_MODE',
    });
  }

  let uploaded;
  try {
    uploaded = await uploadImage({
      client,
      filePath: imagePath,
      imageType,
      maxBytes,
    });
  } catch (error) {
    const raw = scrubSecrets(error?.message ?? String(error), secrets);
    const message = /^Failed to upload image/i.test(raw)
      ? raw
      : `Failed to upload image: ${raw}`;
    throw new ImageSendError(message, {
      code: error instanceof MediaError ? error.code : 'UPLOAD_FAILED',
      cause: error,
    });
  }

  let msgType;
  let content;
  let card;
  if (mode === 'card') {
    card = buildImageCard({
      imageKey: uploaded.image_key,
      title,
      caption,
      alt,
    });
    msgType = 'interactive';
    content = JSON.stringify(card);
  } else {
    msgType = 'image';
    content = JSON.stringify({ image_key: uploaded.image_key });
  }

  let response;
  try {
    if (target.type === 'message') {
      response = await client.im.message.reply({
        path: { message_id: target.id },
        data: { msg_type: msgType, content },
      });
    } else {
      response = await client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: target.id, msg_type: msgType, content },
      });
    }
  } catch (error) {
    throw new ImageSendError(
      `Failed to send image message: ${scrubSecrets(error?.message ?? error, secrets)}`,
      { code: 'SEND_FAILED', cause: error },
    );
  }

  if (!response || (typeof response.code === 'number' && response.code !== 0)) {
    const code = response?.code ?? 'unknown';
    const msg = scrubSecrets(response?.msg ?? 'unknown error', secrets);
    throw new ImageSendError(
      `Feishu API rejected the image message: code=${code} msg=${msg}`,
      { code: 'FEISHU_API_ERROR' },
    );
  }

  const messageId = response?.data?.message_id ?? null;
  const result = {
    ok: true,
    mode,
    target: { type: target.type, id: target.id },
    image_key: uploaded.image_key,
    bytes: uploaded.bytes,
    ext: uploaded.ext,
    msg_type: msgType,
    message_id: messageId,
  };
  if (mode === 'card') result.card_schema = '2.0';

  logger?.debug?.('Sent Feishu image message', {
    mode,
    target_type: target.type,
    target_id: target.id,
    image_key: uploaded.image_key,
    message_id: messageId,
    ext: uploaded.ext,
    bytes: uploaded.bytes,
  });
  return result;
}

/**
 * CLI entry point. Returns the process exit code.
 *
 * @param {string[]} argv
 * @param {object} [io] injectable streams/env/sdk/client for tests
 */
export async function main(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const stderrWrite = (line) => stderr.write(`${line}\n`);

  let opts;
  try {
    let defaultChatId = '';
    if (shouldResolveDefaultChatId(argv)) {
      defaultChatId = resolveDefaultChatId({
        env: io.env ?? process.env,
        envFile: prescanEnvFileArg(argv),
        cwd: io.cwd,
        packageRoot: io.packageRoot,
        existsSync: io.existsSync,
        readFileSync: io.readFileSync,
      }).chat_id;
    }
    opts = parseImageSendArgs(argv, { defaultChatId });
  } catch (error) {
    stderrWrite(`agent-lark-image: ${error.message}`);
    if (error instanceof UsageError) stderrWrite('Run with --help for usage.');
    return 2;
  }

  if (opts.help) {
    stdout.write(`${IMAGE_SEND_USAGE}\n`);
    return 0;
  }

  if (opts.dryRun && opts.envFile !== undefined) {
    try {
      resolveEnvFilePath({
        explicitPath: opts.envFile,
        env: io.env ?? process.env,
        cwd: io.cwd,
        packageRoot: io.packageRoot,
        existsSync: io.existsSync,
      });
    } catch (error) {
      if (error instanceof ConfigError) {
        stderrWrite(`agent-lark-image: ${error.message}`);
        return 2;
      }
      throw error;
    }
  }

  const target = opts.messageId
    ? { type: 'message', id: opts.messageId }
    : { type: 'chat', id: opts.chatId };
  const maxBytes = io.maxBytes ?? MAX_UPLOAD_BYTES;

  let imageInfo;
  try {
    imageInfo = inspectImageFile(opts.image, { maxBytes });
  } catch (error) {
    stderrWrite(`agent-lark-image: ${error.message}`);
    return 2;
  }

  if (opts.dryRun) {
    const placeholderKey = 'img_dry_run_placeholder';
    const result = {
      ok: true,
      dry_run: true,
      mode: opts.mode,
      target,
      image: imageInfo,
      message: {
        msg_type: opts.mode === 'card' ? 'interactive' : 'image',
        content: '',
      },
    };
    if (opts.mode === 'card') {
      const card = buildImageCard({
        imageKey: placeholderKey,
        title: opts.title,
        caption: opts.caption,
      });
      result.card = card;
      result.message.content = JSON.stringify(card);
    } else {
      result.message.content = JSON.stringify({ image_key: placeholderKey });
    }

    if (opts.json) {
      stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      stdout.write(
        `agent-lark-image: [dry-run] ${opts.mode} -> ${target.type} ${target.id} (${imageInfo.ext}, ${imageInfo.bytes} bytes)\n`,
      );
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    }
    return 0;
  }

  let config;
  try {
    config = loadConfig({
      env: io.env ?? process.env,
      envFile: opts.envFile,
      requireWebhook: false,
    });
  } catch (error) {
    stderrWrite(`agent-lark-image: ${error.message}`);
    return 2;
  }

  const logger = createLogger({
    level: config.logLevel,
    secrets: [config.appSecret],
    sink: {
      debug: stderrWrite,
      info: stderrWrite,
      warn: stderrWrite,
      error: stderrWrite,
    },
  });

  try {
    const sdk = io.sdk ?? (await loadSdk());
    const client = io.client ?? createFeishuClient(sdk, config);
    const result = await sendImageMessage({
      client,
      target,
      imagePath: opts.image,
      mode: opts.mode,
      title: opts.title,
      caption: opts.caption,
      maxBytes: io.maxBytes ?? config.mediaUploadMaxBytes ?? MAX_UPLOAD_BYTES,
      logger,
      secrets: [config.appSecret],
    });

    // Reaction lifecycle: only a live reply (--message-id) replaces the
    // bridge's working reaction with the done reaction. Best-effort only —
    // `completeMessageReaction` never throws and never fails delivery.
    if (target.type === 'message' && !opts.noReaction && opts.doneEmoji !== '') {
      const doneEmoji =
        opts.doneEmoji !== undefined
          ? opts.doneEmoji
          : (config.doneEmoji ?? DEFAULT_DONE_EMOJI);
      result.reaction = await completeMessageReaction(client, {
        messageId: target.id,
        workingEmoji: config.ackEmoji ?? DEFAULT_ACK_EMOJI,
        doneEmoji,
        logger,
      });
    }

    if (opts.json) {
      stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      stdout.write(
        `Sent ${opts.mode} image to ${target.type} ${target.id} (image_key: ${result.image_key}, message_id: ${result.message_id ?? '(none)'})\n`,
      );
    }
    return 0;
  } catch (error) {
    stderrWrite(
      `agent-lark-image: ${scrubSecrets(error?.message ?? error, [config.appSecret])}`,
    );
    return error instanceof UsageError ? 2 : 1;
  }
}
