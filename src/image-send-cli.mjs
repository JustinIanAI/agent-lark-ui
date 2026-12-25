/**
 * Outbound image CLI: parse CLI arguments, inspect local images, and send
 * standalone image messages or Card 2.0 `img` components.
 *
 * Reuses the bridge `.env` (`LARK_APP_ID` / `LARK_APP_SECRET` or `FEISHU_*`).
 */

import {
  UsageError,
  bootstrapSendCli,
  parseCliFlags,
  parseDoneEmojiFlag,
  resolveAndValidateTarget,
  scrubSecrets,
} from './cli-helpers.mjs';
import { DEFAULT_ACK_EMOJI, DEFAULT_DONE_EMOJI, loadConfig } from './config.mjs';
import { buildImageCard, sendImageMessage } from './image-send.mjs';
import { createLogger } from './logger.mjs';
import { MAX_UPLOAD_BYTES, inspectImageFile } from './media.mjs';
import { completeMessageReaction } from './reactions.mjs';
import { createFeishuClient, loadSdk } from './sdk.mjs';

export { UsageError };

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

const IMAGE_BOOLEAN_FLAGS = {
  '--dry-run': 'dryRun',
  '--json': 'json',
  '--no-reaction': 'noReaction',
  '--help': 'help',
  '-h': 'help',
};

const IMAGE_VALUE_FLAGS = {
  '--image': 'image',
  '--chat-id': 'chatId',
  '--message-id': 'messageId',
  '--mode': { key: 'mode', transform: (value) => value.toLowerCase() },
  '--title': 'title',
  '--caption': 'caption',
  '--env-file': 'envFile',
  '--done-emoji': { key: 'doneEmoji', transform: parseDoneEmojiFlag },
};

/**
 * Parse CLI arguments and validate required combinations.
 *
 * @param {string[]} argv
 * @param {{ defaultChatId?: string }} [parserOptions]
 */
export function parseImageSendArgs(argv = [], parserOptions = {}) {
  const { defaultChatId } = parserOptions ?? {};
  const opts = parseCliFlags(argv, {
    defaults: {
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
    },
    booleanFlags: IMAGE_BOOLEAN_FLAGS,
    valueFlags: IMAGE_VALUE_FLAGS,
  });

  if (opts.help) return opts;

  if (!opts.image) throw new UsageError('--image <path> is required.');
  resolveAndValidateTarget(opts, { defaultChatId, requireTargetOnDryRun: true });

  if (opts.mode !== 'image' && opts.mode !== 'card') {
    throw new UsageError('--mode must be "image" or "card".');
  }

  return opts;
}

/**
 * CLI entry point. Returns the process exit code.
 *
 * @param {string[]} argv
 * @param {object} [io] injectable streams/env/sdk/client for tests
 */
export async function main(argv = process.argv.slice(2), io = {}) {
  const boot = bootstrapSendCli(argv, io, {
    programName: 'agent-lark-image',
    usage: IMAGE_SEND_USAGE,
    parseArgs: parseImageSendArgs,
    defaultChatOptions: { requiredFlags: ['--image'] },
  });
  if (!boot.ok) return boot.exitCode;
  const { opts, stdout, stderrWrite } = boot;

  const target = opts.messageId ? { type: 'message', id: opts.messageId } : { type: 'chat', id: opts.chatId };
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
      const doneEmoji = opts.doneEmoji !== undefined ? opts.doneEmoji : (config.doneEmoji ?? DEFAULT_DONE_EMOJI);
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
    stderrWrite(`agent-lark-image: ${scrubSecrets(error?.message ?? error, [config.appSecret])}`);
    return error instanceof UsageError ? 2 : 1;
  }
}
