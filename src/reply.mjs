/**
 * Outbound replies to Feishu/Lark.
 *
 * Reuses the bridge's `.env` (`LARK_APP_ID` / `LARK_APP_SECRET` or the
 * `FEISHU_*` fallbacks, Feishu domain) and supports both replying to a
 * message (`im.message.reply`) and sending to a chat (`im.message.create`),
 * as plain text or a Feishu Card 2.0 (`schema: "2.0"`) message.
 *
 * Card 2.0 replies segment Markdown deterministically: fenced code blocks are
 * preserved verbatim, standalone horizontal rules become `hr` elements, and
 * GitHub-style pipe tables are routed through the three-tier adaptive table
 * renderer (`native_table` / `kv_cards` / `wide_fallback`). There is no Card
 * 1.0 fallback path.
 */

import { headerTemplateForIntent } from './im-capability.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {
  ConfigError,
  DEFAULT_ACK_EMOJI,
  DEFAULT_DONE_EMOJI,
  isValidChatId,
  loadConfig,
  parseEnvFile,
  resolveDefaultChatId,
  resolveEnvFilePath,
  resolveReactionEmoji,
} from './config.mjs';
import { ackInboundMessages, createInboundInbox } from './inbound-inbox.mjs';
import { waitForDispatchedAck } from './inbound-ack.mjs';
import { scrubConfiguredSecrets } from './security/redact.mjs';
import { createLogger } from './logger.mjs';
import { completeMessageReaction } from './reactions.mjs';
import { createFeishuClient, loadSdk } from './sdk.mjs';
import { renderTableElements } from './table-card.mjs';
import { REPLY_FOLD_MIN_BYTES, foldedEntriesToPanelElements, normalizeMarkdownForCard } from './markdown-normalize.mjs';

// R2 P1-1: placeholders are rewritten to a unique indexed form per chunk so
// two equal-length oversized blocks never collide across chunk boundaries.
const FOLDED_PLACEHOLDER_GLOBAL_RE = /<!-- folded: (\d+) chars -->/g;

/**
 * Conservative per-message character cap. Feishu's content limit is about
 * 30 KB; CJK characters can take 3 bytes each, so 8000 characters stays under
 * the limit with room for JSON escaping and card markup.
 */
export const MAX_MESSAGE_CHARS = 8000;
export const CARD_PAYLOAD_BYTE_LIMIT = 28672;
export { REPLY_FOLD_MIN_BYTES };

export const MAX_REPLY_TITLE_LENGTH = 200;

export const REPLY_HEADER_TEMPLATES = Object.freeze([
  'blue',
  'wathet',
  'turquoise',
  'green',
  'yellow',
  'orange',
  'red',
  'carmine',
  'violet',
  'purple',
  'indigo',
  'grey',
]);

const DEFAULT_HEADER_TEMPLATE = 'blue';
const TITLE_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const CELL_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const MAX_TABLE_DISPLAY_NAME_LENGTH = 200;
const MAX_TABLE_CELL_LENGTH = 10_000;

/**
 * Single-line ATX heading: 1-3 leading `#` followed by non-empty text.
 * `####+` deep headings are not promoted (they stay body Markdown).
 * Per CommonMark, a trailing `#` sequence is a closing sequence ONLY when
 * preceded by whitespace — `# C#` keeps its content hash, `# Title ###`
 * strips the closing ` ###`.
 */
const ATX_HEADING_RE = /^( {0,3})(#{1,3})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * Slice a title down to a UTF-16-unit budget without ever emitting an
 * unpaired surrogate (a lone high surrogate before the ` (i/N)` suffix would
 * render as U+FFFD in Feishu). The budget is counted in UTF-16 code units
 * (a surrogate pair counts as 2); a trailing high surrogate is dropped.
 */
function truncateTitleUtf16Safe(title, maxUtf16Units) {
  if (title.length <= maxUtf16Units) return title;
  let cut = title.slice(0, maxUtf16Units);
  const lastUnit = cut.charCodeAt(cut.length - 1);
  if (isHighSurrogate(lastUnit)) cut = cut.slice(0, -1);
  return cut;
}

const COMMONMARK_ESCAPABLE = new Set(
  '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~'.split(''),
);

const WORD_EDGE_RE = /[\p{L}\p{N}_]/u;

/**
 * Strip common inline Markdown wrappers so a promoted heading becomes
 * visible plain text for Feishu Card 2.0 `plain_text` header content:
 * `**bold**`, `__bold__`, `*italic*`, `_italic_`, `` `code` ``, `~~strike~~`.
 *
 * Zero-sentinel token scanner (no placeholder strings at all): the raw text
 * is lexed left-to-right into typed segments — matching-length backtick
 * code spans (CommonMark: inner leading/trailing space stripped when the
 * content is not all spaces) and full CommonMark ASCII punctuation backslash
 * escapes become opaque `literal` segments; everything else is `text`. A
 * delimiter matcher then runs over an atomic unit array where each literal
 * segment is ONE opaque unit that can never open or close emphasis, so
 * emphasis wrapping literals (`**\`code\`**`) is handled cleanly. `_`/`__`
 * flanking is Unicode-aware (intraword `中文_foo_中文` is never stripped).
 */
function stripInlineMarkdown(raw) {
  const text = String(raw ?? '');
  const segments = [];
  let i = 0;
  const n = text.length;
  let textBuf = '';

  const pushText = () => {
    if (textBuf !== '') {
      segments.push({ type: 'text', value: textBuf });
      textBuf = '';
    }
  };
  const pushLiteral = (value) => {
    pushText();
    segments.push({ type: 'literal', value });
  };

  while (i < n) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < n && COMMONMARK_ESCAPABLE.has(text[i + 1])) {
      pushLiteral(text[i + 1]);
      i += 2;
      continue;
    }
    if (ch === '`') {
      let run = 0;
      while (i + run < n && text[i + run] === '`') run += 1;
      // Scan forward for the next exact run of `run` backticks that is not
      // part of a longer run.
      let j = i + run;
      let close = -1;
      while (j < n) {
        if (text[j] === '`') {
          let k = 0;
          while (j + k < n && text[j + k] === '`') k += 1;
          if (k === run) {
            close = j;
            break;
          }
          j += k;
        } else {
          j += 1;
        }
      }
      if (close === -1) {
        pushLiteral('`'.repeat(run));
        i += run;
        continue;
      }
      let inner = text.slice(i + run, close);
      if (inner.length >= 2 && inner[0] === ' ' && inner[inner.length - 1] === ' '
          && inner.trim() !== '') {
        inner = inner.slice(1, -1);
      }
      pushLiteral(inner);
      i = close + run;
      continue;
    }
    textBuf += ch;
    i += 1;
  }
  pushText();

  // Atomic units: each literal segment is ONE opaque unit that never
  // matches a delimiter; each text char is its own unit.
  const units = [];
  for (const segment of segments) {
    if (segment.type === 'literal') {
      units.push({ text: segment.value, literal: true });
    } else {
      for (const ch of segment.value) {
        units.push({ text: ch, literal: false });
      }
    }
  }

  const output = [];
  const isDelimiter = (index, run) => {
    if (index + run > units.length) return false;
    for (let k = 0; k < run; k += 1) {
      const unit = units[index + k];
      if (unit.literal || unit.text !== '*' && unit.text !== '_' && unit.text !== '~') {
        return false;
      }
      if (unit.text !== units[index].text) return false;
    }
    return true;
  };

  let u = 0;
  while (u < units.length) {
    const unit = units[u];
    if (unit.literal) {
      output.push(unit.text);
      u += 1;
      continue;
    }
    if (unit.text === '*' || unit.text === '_' || unit.text === '~') {
      const run = isDelimiter(u, 2) ? 2 : 1;
      // `_` / `__` flanking (Unicode-aware CommonMark intraword rules):
      // never open when immediately preceded by a word char, never close
      // when immediately followed by a word char — so `foo_bar_baz`,
      // `a__b__c` and `中文_foo_中文` stay completely untouched.
      if (unit.text === '_') {
        const prevWord = u > 0 && !units[u - 1].literal && WORD_EDGE_RE.test(units[u - 1].text);
        if (prevWord) {
          output.push(unit.text);
          u += 1;
          continue;
        }
      }
      // Find the next matching delimiter run of the same run length.
      let v = u + run;
      let close = -1;
      while (v < units.length) {
        if (!isDelimiter(v, run)) {
          v += 1;
          continue;
        }
        if (units[v].text === '_') {
          const nextWord =
            v + run < units.length &&
            !units[v + run].literal &&
            WORD_EDGE_RE.test(units[v + run].text);
          if (nextWord) {
            v += 1;
            continue;
          }
        }
        close = v;
        break;
      }
      if (close === -1) {
        output.push(unit.text);
        u += 1;
        continue;
      }
      const content = units
        .slice(u + run, close)
        .map((inner) => inner.text)
        .join('');
      if (content !== '') output.push(content);
      u = close + run;
      continue;
    }
    output.push(unit.text);
    u += 1;
  }

  return output.join('');
}

/** Collapse whitespace and trim a plain-text (already unformatted) value. */
function normalizePlainText(value) {
  return String(value ?? '')
    .trim()
    .replace(/\s+/g, ' ');
}

/**
 * Inspect the first non-empty line of `markdown`.
 *
 * If it is a single-line ATX heading outside any fenced code block, return
 * `{ title, body }` with the heading text promoted into `title` (escapes
 * unescaped and inline Markdown stripped to visible plain text) and the
 * heading line plus any immediately following blank line stripped from the
 * body. Returns `null` when there is no promotable leading heading (including
 * when the first non-empty line opens a fenced code block).
 */
export function extractLeadingCardHeading(markdown) {
  const source = String(markdown ?? '').replace(/\r\n?/g, '\n');
  const lines = source.split('\n');
  let index = 0;
  while (index < lines.length && lines[index].trim() === '') index += 1;
  if (index >= lines.length) return null;

  const first = lines[index];
  const match = ATX_HEADING_RE.exec(first);
  if (!match) return null;
  // A heading line can never open a fence, so no fence tracking is needed
  // for the first line; fenced blocks later in the body are untouched.
  // stripInlineMarkdown unescapes backslash escapes itself (protected via
  // placeholders), so the raw ATX content goes straight in.
  const title = stripInlineMarkdown(match[3]).trim();
  if (title === '') return null;

  const bodyLines = lines.slice(index + 1);
  if (bodyLines[0]?.trim() === '') bodyLines.shift();
  return { title, body: bodyLines.join('\n') };
}

/**
 * Resolve the Card 2.0 header contract for a card reply text.
 *
 * Product-level guardrail (UX-004): `--format card` must never silently
 * degrade to a headerless card. When no explicit title is given, a leading
 * single-line ATX heading is auto-promoted into `header.title` (validated
 * through the exact same `validateReplyTitle` contract as an explicit
 * `--title`, BEFORE chunking); otherwise the call fails closed with a
 * `UsageError` carrying `MISSING_CARD_TITLE` unless `noHeader` explicitly
 * opts out. `noHeader: true` combined with a `title` or `headerTemplate`
 * is a `UsageError` and never emits a header. When an explicit title IS
 * given, a duplicate leading heading matching the title (after visible
 * plain-text normalization) is stripped from the body (unless that would
 * leave the body empty).
 *
 * @param {string} markdown
 * @param {{title?: string, noHeader?: boolean, headerTemplate?: string}} [options]
 * @returns {{text: string, title: string|undefined}}
 */
export const FALLBACK_CARD_TITLE = '通知';
const MAX_FALLBACK_TITLE_UNITS = 40;

const IMPLICIT_TITLE_FALLBACK_WARNING = {
  code: 'IMPLICIT_TITLE_FALLBACK',
  message:
    'Card 2.0 reply had no --title and no leading Markdown heading; derived a fallback header title so delivery was not blocked.',
  suggestion:
    'Pass --title "<title>" --template <color> (or start the Markdown with a #/## heading) to control the card header explicitly.',
};

/**
 * Resolve the configured fallback default title with the exact same
 * single-authoritative-file semantics `loadConfig` uses: `resolveEnvFilePath`
 * selects ONE env file (explicit `--env-file`, then `AGENT_ENV_FILE`, then
 * `FEISHU_BRIDGE_ENV_FILE` / `FEISHU_ENV_FILE`, then the package-root `.env`),
 * that file is read ONCE, and an omitted key falls straight through to the
 * built-in default — there is NEVER a fallthrough to lower-priority files.
 * Process environment values win over the selected file (empty process values
 * are ignored so they cannot mask the file). A missing explicit
 * `--env-file` or missing default `.env` behaves consistently without
 * throwing here (loadConfig reports those).
 *
 * @param {Record<string, string|undefined>} env
 * @param {{envFile?: string, packageRoot?: string}} [options]
 * @returns {string|undefined}
 */
function resolveEnvDefaultTitle(env, { envFile, packageRoot } = {}) {
  const fromEnv = env?.AGENT_LARK_DEFAULT_TITLE;
  if (fromEnv !== undefined && String(fromEnv).trim() !== '') {
    return String(fromEnv);
  }
  let fileVars;
  try {
    const resolved = resolveEnvFilePath({
      explicitPath: envFile,
      env,
      packageRoot,
    });
    if (resolved === null) return undefined;
    fileVars = parseEnvFile(fs.readFileSync(resolved, 'utf8'));
  } catch {
    // A missing/unreadable file is reported by loadConfig; the
    // fallback-title lookup proceeds with the built-in default.
    return undefined;
  }
  const fromFile = fileVars.AGENT_LARK_DEFAULT_TITLE;
  if (fromFile !== undefined && String(fromFile).trim() !== '') {
    return String(fromFile);
  }
  return undefined;
}

/**
 * Derive a clean fallback Card 2.0 header title from the first non-empty
 * plain-text line of the body (Strategy B never-block fallback):
 * strip inline Markdown, collapse whitespace, strip leading list/quote
 * markers, scrub control chars, UTF-16-safe truncate to <= 40 units with a
 * single `…`. Falls back to AGENT_LARK_DEFAULT_TITLE (if valid) or
 * FALLBACK_CARD_TITLE when the first line is inside a fenced code block or
 * yields empty after stripping.
 *
 * @param {string} markdown
 * @param {{env?: Record<string, string|undefined>, envFile?: string, packageRoot?: string}} [options]
 * @returns {string}
 */
function deriveFallbackCardTitle(markdown, { env = process.env, envFile, packageRoot } = {}) {
  const source = String(markdown ?? '').replace(/\r\n?/g, '\n');
  const lines = source.split('\n');
  let index = 0;
  while (index < lines.length && lines[index].trim() === '') index += 1;

  let candidate = index < lines.length ? lines[index] : '';
  // A first line that opens a fenced code block is not plain prose — the
  // whole message is effectively a code dump; fall back to the default.
  if (matchOpeningFence(candidate)) {
    candidate = '';
  } else {
    candidate = stripInlineMarkdown(candidate);
    candidate = candidate
      .replace(/^(?:[-*+>])[ \t]+/, '')
      .replace(/^#{1,6}[ \t]+/, '')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
      .trim()
      .replace(/\s+/g, ' ');
  }

  if (candidate !== '') {
    // Exact UTF-16 boundary: a candidate that already fits the 40-unit
    // budget (including surrogate pairs) stays untouched; only an overlong
    // one is truncated surrogate-safely to 39 units and gets a single `…`.
    if (candidate.length <= MAX_FALLBACK_TITLE_UNITS) return candidate;
    return truncateTitleUtf16Safe(candidate, MAX_FALLBACK_TITLE_UNITS - 1) + '…';
  }

  const configured = String(resolveEnvDefaultTitle(env, { envFile, packageRoot }) ?? '').trim();
  if (configured !== '') {
    try {
      const validated = validateReplyTitle(configured);
      if (validated !== undefined) return validated;
    } catch {
      // Invalid configured title: fall through to the built-in default.
    }
  }
  return FALLBACK_CARD_TITLE;
}

/**
 * Resolve the Card 2.0 header contract for a card reply text.
 *
 * Product-level guardrail (UX-004, Strategy B): `--format card` must never
 * silently degrade AND never block a real Agent interaction. Priority:
 * explicit `title` → auto-promoted leading ATX heading → never-block
 * fallback (derive a title from the first prose line + structured
 * `IMPLICIT_TITLE_FALLBACK` warning), unless `strict` opts into the old
 * fail-closed `MISSING_CARD_TITLE` contract. `noHeader: true` builds a
 * genuinely headerless card.
 *
 * @param {string} markdown
 * @param {{title?: string, noHeader?: boolean, headerTemplate?: string, strict?: boolean, env?: Record<string, string|undefined>, envFile?: string}} [options]
 * @returns {{text: string, title: string|undefined, headerSource: 'explicit'|'promoted'|'fallback'|'none', warnings: object[]}}
 */
function resolveCardHeader(markdown, { title, noHeader, headerTemplate, intent, strict = false, env = process.env, envFile, packageRoot } = {}) {
  const warnings = [];
  if (noHeader === true && strict === true) {
    throw new UsageError('--strict cannot be combined with --no-header.');
  }
  if (noHeader === true && (title !== undefined || headerTemplate !== undefined || intent !== undefined)) {
    throw new UsageError(
      '--no-header cannot be combined with --title, --template, or --intent.',
    );
  }

  if (title !== undefined) {
    let normalized;
    try {
      normalized = validateReplyTitle(title);
    } catch (error) {
      throw new UsageError(
        error.message.replace(/^title\b/, '--title'),
      );
    }
    const explicitTitle = normalized === undefined ? undefined : normalized;
    if (explicitTitle === undefined) {
      return { text: String(markdown ?? ''), title: undefined, headerSource: 'none', warnings };
    }
    const extracted = extractLeadingCardHeading(String(markdown ?? ''));
    // extracted.title is ALREADY visible plain text (extractLeadingCardHeading
    // strips inline Markdown once) — compare whitespace-normalized ONLY,
    // never run stripInlineMarkdown a second time.
    if (extracted && normalizePlainText(extracted.title) === normalizePlainText(explicitTitle)) {
      // Never strip into an empty body: keep the original body verbatim.
      if (extracted.body.trim() !== '') {
        return { text: extracted.body, title: explicitTitle, headerSource: 'explicit', warnings };
      }
    }
    return { text: String(markdown ?? ''), title: explicitTitle, headerSource: 'explicit', warnings };
  }

  if (noHeader === true) {
    return { text: String(markdown ?? ''), title: undefined, headerSource: 'none', warnings };
  }

  const extracted = extractLeadingCardHeading(String(markdown ?? ''));
  if (extracted) {
    // Validate the promoted heading through the exact same contract as an
    // explicit --title BEFORE chunking: a >200-char or control-char heading
    // fails closed with UsageError, never as a raw RangeError mid-chunk.
    let promotedTitle;
    try {
      promotedTitle = validateReplyTitle(extracted.title);
    } catch (error) {
      throw new UsageError(
        error.message.replace(/^title\b/, '--title'),
      );
    }
    if (promotedTitle === undefined) {
      throw new UsageError(
        'MISSING_CARD_TITLE: --format card requires a card title. ' +
          'Pass --title, start the Markdown with a #/##/### heading, or pass --no-header explicitly.',
      );
    }
    if (extracted.body.trim() !== '') {
      return { text: extracted.body, title: promotedTitle, headerSource: 'promoted', warnings };
    }
    // Heading-only message: promote the title but keep a minimal non-empty
    // body so the card is never stripped into emptiness.
    return { text: String(markdown ?? ''), title: promotedTitle, headerSource: 'promoted', warnings };
  }

  if (strict === true) {
    throw new UsageError(
      'MISSING_CARD_TITLE: --format card requires a card title. ' +
        'Pass --title, start the Markdown with a #/##/### heading, or pass --no-header explicitly.',
    );
  }

  // Strategy B never-block fallback: derive a title from the first prose
  // line and surface a structured warning; the full body stays intact.
  const fallbackTitle = deriveFallbackCardTitle(String(markdown ?? ''), { env, envFile, packageRoot });
  return {
    text: String(markdown ?? ''),
    title: fallbackTitle,
    headerSource: 'fallback',
    warnings: [ { ...IMPLICIT_TITLE_FALLBACK_WARNING } ],
  };
}

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

export class ReplyError extends Error {
  constructor(message, { cause, delivered = 0, messageIds = [] } = {}) {
    super(message);
    this.name = 'ReplyError';
    this.delivered = delivered;
    this.messageIds = messageIds;
    if (cause) this.cause = cause;
  }
}

export const REPLY_USAGE = `Usage: agent-lark-reply.mjs (--message-id <om_...> | --chat-id <oc_...>) (--text <string> | --text-file <path|->) [options]

Target (exactly one, optional with --dry-run):
  --message-id <om_...>   Reply to a Feishu message via im.message.reply
  --chat-id <oc_...>      Send to a chat via im.message.create

Content (exactly one):
  --text <string>         Inline reply text
  --text-file <path|->    Read reply text from a file, or "-" for stdin

Options:
  --format <text|card>    text (default) or a Card 2.0 interactive card (Markdown
                          with auto pipe-table rendering and --- horizontal rules)
  --title <string>        Card 2.0 header title (card format only; optional — a
                          leading #/##/### Markdown heading is auto-promoted)
  --template <color>      Card 2.0 header color (card format only; default blue;
                          may be used with an auto-promoted heading)
  --intent <success|info|warning|error>
                          Semantic Card 2.0 header intent mapped through the IM
                          capability profile (success→green, info→blue,
                          warning→orange, error→red). Wins over --template;
                          card format only, rejected with --no-header. Does
                          not set a title.
  --no-header             Card 2.0 without a header (card format only; rejects
                          --title/--template/--intent)
  --strict                Fail closed with MISSING_CARD_TITLE when a card has no
                          --title and no leading heading (card format only;
                          rejects --format text / --no-header). Default (without
                          --strict) derives a fallback header title and reports
                          an IMPLICIT_TITLE_FALLBACK warning so delivery is
                          never blocked.
  --env-file <path>       Override the .env file. Variables inside it (e.g.
                          AGENT_LARK_DEFAULT_TITLE, default '通知') feed the
                          fallback header title; a non-empty process
                          environment value still overrides the file.
  --no-reaction           Skip the working→done reaction transition
  --done-emoji <type|none> Override FEISHU_DONE_EMOJI for this reply ("none"/"off"/"false" skips the entire reaction transition)
  --ack-message-id <om_...>  Ack an inbound inbox record without sending (requires AGENT_LARK_INBOUND_INBOX_DIR). Mutually exclusive with --message-id, --chat-id, --text, --text-file and --dry-run.
  --lease-id <lease_id>   Lease id (1-128 chars) for the inbox record. Valid only with --message-id (auto-ack) or --ack-message-id; required to complete an in_flight record without waiting.
  --dry-run               Validate and print rendered payload JSON without Feishu
  --json                  Print a machine-readable delivery result. --json /
                          --dry-run --json results include a structured
                          warnings[] field — e.g. [{ code:
                          "IMPLICIT_TITLE_FALLBACK", message, suggestion }] —
                          populated when the fallback header title derivation
                          occurs (delivery still succeeds); empty otherwise.
  -h, --help              Show this help

Examples:
  node bin/agent-lark-reply.mjs --message-id om_xxx --text-file /tmp/reply.md --format card --json
  node bin/agent-lark-reply.mjs --chat-id oc_example --format card \
    --text-file examples/reply-card2-markdown.md --dry-run --json
  printf 'hello' | node bin/agent-lark-reply.mjs --chat-id oc_xxx --text-file -`;

const VALUE_FLAGS = new Set([
  '--message-id',
  '--chat-id',
  '--text',
  '--text-file',
  '--format',
  '--title',
  '--template',
  '--intent',
  '--env-file',
  '--done-emoji',
  '--ack-message-id',
  '--lease-id',
]);

const BOOLEAN_FLAGS = new Set([
  '--dry-run',
  '--json',
  '--no-reaction',
  '--no-header',
  '--strict',
  '--help',
  '-h',
]);

const LEASE_ID_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const MAX_LEASE_ID_LENGTH = 128;

function validateLeaseIdFlag(value) {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > MAX_LEASE_ID_LENGTH ||
    value.trim() === '' ||
    LEASE_ID_CONTROL_RE.test(value)
  ) {
    throw new UsageError(
      `INVALID_LEASE_ID: --lease-id must be a non-empty string of at most ${MAX_LEASE_ID_LENGTH} characters without control characters.`,
    );
  }
  return value;
}

function parseDoneEmojiFlag(value, { label = '--done-emoji' } = {}) {
  if (String(value ?? '').trim() === '') {
    throw new UsageError(`${label} must not be blank.`);
  }
  try {
    return resolveReactionEmoji(value, '', label);
  } catch (error) {
    throw new UsageError(error.message);
  }
}

function assertTargetShape(type, id) {
  const prefix = type === 'message' ? 'om_' : 'oc_';
  const label = type === 'message' ? '--message-id' : '--chat-id';
  if (!id.startsWith(prefix)) {
    throw new UsageError(
      `${label} must start with "${prefix}" (got "${id}").`,
    );
  }
}

function validateReplyTitle(title) {
  if (typeof title !== 'string') {
    throw new RangeError('title must be a string.');
  }
  if (TITLE_CONTROL_RE.test(title)) {
    throw new RangeError('title must not contain control characters.');
  }
  const trimmed = title.trim();
  if (trimmed.length > MAX_REPLY_TITLE_LENGTH) {
    throw new RangeError(
      `title must be at most ${MAX_REPLY_TITLE_LENGTH} characters.`,
    );
  }
  return trimmed === '' ? undefined : trimmed;
}

function validateHeaderTemplate(template) {
  if (
    typeof template !== 'string' ||
    !REPLY_HEADER_TEMPLATES.includes(template)
  ) {
    throw new RangeError(
      `header_template must be one of ${REPLY_HEADER_TEMPLATES.join(', ')}.`,
    );
  }
  return template;
}

/**
 * Validate card header options fail-closed.
 *
 * @param {{title?: unknown, headerTemplate?: unknown, header_template?: unknown}} options
 * @returns {{title: string|undefined, headerTemplate: string}}
 */
function normalizeHeaderOptionsWithWarnings(options) {
  if (options === undefined || options === null) {
    return {
      title: undefined,
      headerTemplate: DEFAULT_HEADER_TEMPLATE,
      warnings: [],
    };
  }
  if (typeof options !== 'object' || Array.isArray(options)) {
    throw new RangeError('buildCardContent options must be an object.');
  }
  if (
    options.headerTemplate !== undefined &&
    options.header_template !== undefined &&
    options.headerTemplate !== options.header_template
  ) {
    throw new RangeError('headerTemplate and header_template must match.');
  }
  const rawTemplate =
    options.headerTemplate !== undefined
      ? options.headerTemplate
      : options.header_template;
  const warnings = [];
  let headerTemplate = DEFAULT_HEADER_TEMPLATE;
  if (options.intent !== undefined) {
    const mapped = headerTemplateForIntent(options.intent);
    if (rawTemplate !== undefined) {
      const validatedRaw = validateHeaderTemplate(rawTemplate);
      if (validatedRaw !== mapped) {
        warnings.push({
          code: 'INTENT_OVERRIDES_HEADER_TEMPLATE',
          field: 'header_template',
          message: `Explicit header template "${validatedRaw}" was overridden by intent "${options.intent}" (mapped to "${mapped}").`,
          suggestion:
            'Pass only --intent for semantic header color, or align --template with the mapped color.',
        });
      }
    }
    headerTemplate = mapped;
  } else if (rawTemplate !== undefined) {
    headerTemplate = validateHeaderTemplate(rawTemplate);
  }
  let title;
  if (options.title !== undefined) {
    title = validateReplyTitle(options.title);
  }
  return { title, headerTemplate, warnings };
}

function normalizeHeaderOptions(options) {
  const { title, headerTemplate } = normalizeHeaderOptionsWithWarnings(options);
  return { title, headerTemplate };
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
  let hasTarget = false;
  for (const token of argv) {
    const name = argFlagName(token);
    if (
      name === '--help' ||
      name === '-h' ||
      name === '--dry-run' ||
      name === '--ack-message-id'
    ) {
      return false;
    }
    if (name === '--message-id' || name === '--chat-id') hasTarget = true;
  }
  return !hasTarget;
}

/**
 * Parse CLI arguments and validate required combinations.
 *
 * @param {string[]} argv
 * @param {{ defaultChatId?: string }} [parserOptions]
 */
export function parseReplyArgs(argv, parserOptions = {}) {
  const { defaultChatId } = parserOptions ?? {};
  const opts = {
    messageId: '',
    chatId: '',
    text: undefined,
    textFile: undefined,
    format: 'text',
    title: undefined,
    template: undefined,
    intent: undefined,
    noHeader: false,
    strict: false,
    envFile: undefined,
    noReaction: false,
    doneEmoji: undefined,
    ackMessageId: '',
    leaseId: undefined,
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
      else if (token === '--no-header') opts.noHeader = true;
      else if (token === '--strict') opts.strict = true;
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
      if (value === undefined || BOOLEAN_FLAGS.has(value) || VALUE_FLAGS.has(value.split('=')[0])) {
        if (flag === '--intent') {
          throw new UsageError(
            'INVALID_INTENT: --intent requires one of success, info, warning, error.',
          );
        }
        if (flag === '--lease-id') {
          throw new UsageError(
            `INVALID_LEASE_ID: --lease-id must be a non-empty string of at most ${MAX_LEASE_ID_LENGTH} characters without control characters.`,
          );
        }
        throw new UsageError(`Missing value for ${flag}.`);
      }
    }
    if (value === '') {
      if (flag === '--intent') {
        throw new UsageError(
          'INVALID_INTENT: --intent requires one of success, info, warning, error.',
        );
      }
      if (flag === '--lease-id') {
        throw new UsageError(
          `INVALID_LEASE_ID: --lease-id must be a non-empty string of at most ${MAX_LEASE_ID_LENGTH} characters without control characters.`,
        );
      }
      throw new UsageError(`Empty value for ${flag}.`);
    }

    switch (flag) {
      case '--message-id':
        opts.messageId = value;
        break;
      case '--chat-id':
        opts.chatId = value;
        break;
      case '--text':
        opts.text = value;
        break;
      case '--text-file':
        opts.textFile = value;
        break;
      case '--format':
        opts.format = value.toLowerCase();
        break;
      case '--title':
        opts.title = value;
        break;
      case '--template':
        opts.template = value;
        break;
      case '--intent':
        opts.intent = value;
        break;
      case '--env-file':
        opts.envFile = value;
        break;
      case '--done-emoji':
        opts.doneEmoji = parseDoneEmojiFlag(value);
        break;
      case '--ack-message-id':
        opts.ackMessageId = value;
        break;
      case '--lease-id':
        opts.leaseId = validateLeaseIdFlag(value);
        break;
      default:
        throw new UsageError(`Unknown option: ${flag}`);
    }
  }

  if (opts.help) return opts;

  if (opts.leaseId !== undefined && !opts.messageId && !opts.ackMessageId) {
    throw new UsageError(
      '--lease-id requires --message-id or --ack-message-id.',
    );
  }

  if (opts.ackMessageId) {
    if (opts.intent !== undefined) {
      throw new UsageError('--intent is only supported with --format card.');
    }
    if (opts.messageId || opts.chatId || opts.text !== undefined || opts.textFile !== undefined || opts.dryRun) {
      throw new UsageError(
        '--ack-message-id cannot be combined with --message-id, --chat-id, --text, --text-file or --dry-run.',
      );
    }
    assertTargetShape('message', opts.ackMessageId);
    return opts;
  }

  if (!opts.dryRun && !opts.messageId && !opts.chatId && defaultChatId) {
    if (!isValidChatId(defaultChatId)) {
      throw new UsageError(
        'FEISHU_CHAT_ID/LARK_CHAT_ID must be a Feishu chat id (oc_...)',
      );
    }
    opts.chatId = defaultChatId;
  }
  if (!opts.dryRun && !opts.messageId && !opts.chatId) {
    throw new UsageError('One of --message-id or --chat-id is required.');
  }
  if (opts.messageId && opts.chatId) {
    throw new UsageError('Use exactly one of --message-id or --chat-id.');
  }
  if (opts.messageId) assertTargetShape('message', opts.messageId);
  if (opts.chatId) assertTargetShape('chat', opts.chatId);

  if (opts.text === undefined && opts.textFile === undefined) {
    throw new UsageError('One of --text or --text-file is required.');
  }
  if (opts.text !== undefined && opts.textFile !== undefined) {
    throw new UsageError('Use exactly one of --text or --text-file.');
  }

  if (opts.format !== 'text' && opts.format !== 'card') {
    throw new UsageError('--format must be "text" or "card".');
  }

  if (opts.format === 'text') {
    if (opts.title !== undefined) {
      throw new UsageError('--title is only supported with --format card.');
    }
    if (opts.template !== undefined) {
      throw new UsageError('--template is only supported with --format card.');
    }
    if (opts.intent !== undefined) {
      throw new UsageError('--intent is only supported with --format card.');
    }
    if (opts.noHeader) {
      throw new UsageError('--no-header is only supported with --format card.');
    }
    if (opts.strict) {
      throw new UsageError('--strict is only supported with --format card.');
    }
  }

  if (opts.strict && opts.noHeader) {
    throw new UsageError('--strict cannot be combined with --no-header.');
  }

  if (opts.noHeader && opts.title !== undefined) {
    throw new UsageError('--no-header cannot be combined with --title.');
  }
  if (opts.noHeader && opts.template !== undefined) {
    throw new UsageError('--no-header cannot be combined with --template.');
  }
  if (opts.noHeader && opts.intent !== undefined) {
    throw new UsageError(
      '--no-header cannot be combined with --title, --template, or --intent.',
    );
  }

  if (opts.title !== undefined) {
    try {
      const normalized = validateReplyTitle(opts.title);
      if (normalized === undefined) {
        throw new UsageError('--title must not be blank.');
      }
      opts.title = normalized;
    } catch (error) {
      if (error instanceof UsageError) throw error;
      throw new UsageError(error.message.replace(/^title\b/, '--title'));
    }
  }

  if (opts.template !== undefined) {
    try {
      validateHeaderTemplate(opts.template);
    } catch (error) {
      throw new UsageError(
        error.message.replace(/^header_template\b/, '--template'),
      );
    }
  }

  if (opts.intent !== undefined) {
    try {
      headerTemplateForIntent(opts.intent);
    } catch (error) {
      throw new UsageError(`INVALID_INTENT: ${error.message}`);
    }
  }

  return opts;
}

/**
 * Split text into chunks no longer than `maxChars` code points.
 *
 * Prefers line boundaries; a single overlong line is hard-split without
 * breaking surrogate pairs.
 *
 * @param {string} text
 * @param {number} [maxChars]
 * @returns {string[]}
 */
export function chunkText(text, maxChars = MAX_MESSAGE_CHARS) {
  if (!Number.isInteger(maxChars) || maxChars < 1) {
    throw new RangeError('maxChars must be a positive integer.');
  }

  const normalized = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .trim();
  if (!normalized) return [];

  const chunks = [];
  let current = '';
  const flush = () => {
    if (current.trim() !== '') chunks.push(current.trimEnd());
    current = '';
  };

  for (const line of normalized.split('\n')) {
    let rest = line;
    while (Array.from(rest).length > maxChars) {
      flush();
      const chars = Array.from(rest);
      chunks.push(chars.slice(0, maxChars).join(''));
      rest = chars.slice(maxChars).join('');
    }

    const candidate = current === '' ? rest : `${current}\n${rest}`;
    if (Array.from(candidate).length <= maxChars) {
      current = candidate;
    } else {
      flush();
      current = rest;
    }
  }
  flush();

  return chunks;
}


function formatCardChunkTitle(baseTitle, index, total) {
  if (baseTitle === undefined) return undefined;
  if (total <= 1) return baseTitle;
  const suffix = ` (${index + 1}/${total})`;
  const maxBase = MAX_REPLY_TITLE_LENGTH - suffix.length;
  return `${truncateTitleUtf16Safe(baseTitle, maxBase)}${suffix}`;
}

function budgetMeasureTitle(baseTitle) {
  if (baseTitle === undefined) return undefined;
  const reserve = ' (9999/9999)';
  const maxBase = MAX_REPLY_TITLE_LENGTH - reserve.length;
  return `${truncateTitleUtf16Safe(baseTitle, maxBase)}${reserve}`;
}

function splitCardUnits(text, placeholderSet) {
  const lines = String(text).split('\n');
  const units = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (placeholderSet.has(line)) {
      units.push({ text: line, kind: 'placeholder' });
      index += 1;
      continue;
    }
    const opened = matchOpeningFence(line);
    if (opened) {
      let cursor = index + 1;
      while (cursor < lines.length && !isClosingFence(lines[cursor], opened)) {
        cursor += 1;
      }
      const end = cursor < lines.length ? cursor + 1 : lines.length;
      units.push({ text: lines.slice(index, end).join('\n'), kind: 'atomic' });
      index = end;
      continue;
    }
    const table = tryParseTable(lines, index);
    if (table) {
      units.push({
        text: lines.slice(index, table.nextIndex).join('\n'),
        kind: 'atomic',
      });
      index = table.nextIndex;
      continue;
    }
    units.push({ text: line, kind: 'line' });
    index += 1;
  }
  return units;
}

function chunkCardMarkdown(
  markdown,
  { maxChars, title, headerTemplate, noHeader, folded },
) {
  if (
    maxChars !== undefined &&
    (!Number.isInteger(maxChars) || maxChars < 1)
  ) {
    throw new RangeError('maxChars must be a positive integer.');
  }
  const normalized = String(markdown ?? '')
    .replace(/\r\n?/g, '\n')
    .trim();
  if (normalized === '') return [];

  const foldedEntries = Array.isArray(folded) ? folded : [];
  const placeholderSet = new Set(foldedEntries.map((entry) => entry.placeholder));
  const measureOptions = {
    title: budgetMeasureTitle(title),
    headerTemplate,
    noHeader: title === undefined,
    folded: foldedEntries,
  };
  const fits = (candidate) => {
    if (maxChars !== undefined && Array.from(candidate).length > maxChars) {
      return false;
    }
    const cardJson = buildCardContent(candidate, measureOptions);
    return Buffer.byteLength(cardJson, 'utf8') <= CARD_PAYLOAD_BYTE_LIMIT;
  };

  const units = splitCardUnits(normalized, placeholderSet);
  const chunks = [];
  let current = '';
  const flush = () => {
    if (current.trim() !== '') chunks.push(current.trimEnd());
    current = '';
  };
  const joinUnit = (base, unitText) =>
    base === '' ? unitText : `${base}\n${unitText}`;

  const queue = [...units];
  while (queue.length > 0) {
    const unit = queue.shift();
    if (unit.kind === 'placeholder') {
      const candidate = joinUnit(current, unit.text);
      if (fits(candidate)) {
        current = candidate;
        continue;
      }
      if (current !== '') flush();
      if (fits(unit.text)) {
        current = unit.text;
      } else {
        // Placeholder lines are never split; degrade downstream if needed.
        chunks.push(unit.text);
      }
      continue;
    }
    if (unit.kind === 'atomic') {
      const candidate = joinUnit(current, unit.text);
      if (fits(candidate)) {
        current = candidate;
        continue;
      }
      if (current !== '') flush();
      if (fits(unit.text)) {
        current = unit.text;
        continue;
      }
      const subLines = unit.text.split('\n');
      for (let index = subLines.length - 1; index >= 0; index -= 1) {
        const text = subLines[index];
        queue.unshift({
          text,
          kind: placeholderSet.has(text) ? 'placeholder' : 'line',
        });
      }
      continue;
    }
    const candidate = joinUnit(current, unit.text);
    if (fits(candidate)) {
      current = candidate;
      continue;
    }
    if (current !== '') flush();
    if (fits(unit.text)) {
      current = unit.text;
      continue;
    }
    // Overlong single line: split at Unicode-safe code-point boundaries.
    let remaining = Array.from(unit.text);
    while (remaining.length > 0) {
      let low = 0;
      let high = remaining.length;
      if (maxChars !== undefined) high = Math.min(high, maxChars);
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        const prefix = remaining.slice(0, mid).join('');
        if (fits(prefix)) low = mid;
        else high = mid - 1;
      }
      const take = Math.max(1, low);
      chunks.push(remaining.slice(0, take).join(''));
      remaining = remaining.slice(take);
    }
    current = '';
  }
  flush();
  return chunks;
}

function degradeOverBudgetCard({
  chunk,
  title,
  headerTemplate,
  noHeader,
  folded,
  warnings,
}) {
  const baseOptions = {
    title,
    headerTemplate,
    noHeader: title === undefined,
    folded,
  };
  const originalBytes = Buffer.byteLength(
    buildCardContent(chunk, baseOptions),
    'utf8',
  );
  const byPlaceholder = new Map(
    (Array.isArray(folded) ? folded : []).map((entry) => [
      entry.placeholder,
      entry,
    ]),
  );
  const visible = String(chunk)
    .split('\n')
    .map((line) =>
      byPlaceholder.has(line) ? byPlaceholder.get(line).content : line,
    )
    .join('\n');
  const plainOptions = {
    title,
    headerTemplate,
    noHeader: title === undefined,
    folded: [],
  };
  const points = Array.from(visible);
  let low = 0;
  let high = points.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = buildCardContent(points.slice(0, mid).join(''), plainOptions);
    if (Buffer.byteLength(candidate, 'utf8') <= CARD_PAYLOAD_BYTE_LIMIT) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  let content = buildCardContent(points.slice(0, low).join(''), plainOptions);
  if (Buffer.byteLength(content, 'utf8') > CARD_PAYLOAD_BYTE_LIMIT) {
    content = JSON.stringify({
      schema: '2.0',
      config: { width_mode: 'fill', update_multi: true },
      body: { elements: [{ tag: 'markdown', content: ' ' }] },
    });
  }
  warnings.push({
    code: 'CARD_PAYLOAD_OVER_BUDGET',
    message: `Card payload exceeded the ${CARD_PAYLOAD_BYTE_LIMIT}-byte limit and was truncated.`,
    bytes: originalBytes,
    limit: CARD_PAYLOAD_BYTE_LIMIT,
  });
  return content;
}

export function buildTextContent(text) {
  return JSON.stringify({ text });
}

function hasUnescapedPipe(line) {
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '\\') {
      index += 1;
      continue;
    }
    if (char === '|') return true;
  }
  return false;
}

/**
 * Split one Markdown table row into trimmed cells, honoring `\|` escapes and
 * optional leading/trailing pipes. Linear scan; no regex backtracking.
 */
function splitTableRow(line) {
  const text = line.trim();
  const cells = [];
  let current = '';
  let lastWasUnescapedPipe = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '\\' && index + 1 < text.length) {
      const next = text[index + 1];
      if (next === '|') {
        current += '|';
      } else if (next === '\\') {
        current += '\\';
      } else {
        current += char;
        current += next;
      }
      index += 1;
      lastWasUnescapedPipe = false;
      continue;
    }
    if (char === '|') {
      cells.push(current);
      current = '';
      lastWasUnescapedPipe = true;
      continue;
    }
    current += char;
    lastWasUnescapedPipe = false;
  }
  cells.push(current);
  if (text.startsWith('|')) cells.shift();
  if (lastWasUnescapedPipe) cells.pop();
  return cells.map((cell) => cell.trim());
}

function matchOpeningFence(line) {
  const match = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  const fence = match[2];
  const info = match[3];
  if (fence[0] === '`' && info.includes('`')) return null;
  return { char: fence[0], length: fence.length };
}

function isClosingFence(line, fence) {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!match) return false;
  const candidate = match[1];
  return candidate[0] === fence.char && candidate.length >= fence.length;
}

function isHorizontalRule(line) {
  const trimmed = line.trim();
  return /^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed);
}

function sanitizeTableDisplayName(value, index) {
  const sanitized = value.replace(CELL_CONTROL_RE, ' ').trim();
  if (sanitized === '') return `Column ${index + 1}`;
  return sanitized.slice(0, MAX_TABLE_DISPLAY_NAME_LENGTH);
}

function sanitizeTableCell(value) {
  return value.replace(CELL_CONTROL_RE, ' ').slice(0, MAX_TABLE_CELL_LENGTH);
}

function parseDelimiterRow(line, expectedColumns) {
  if (!hasUnescapedPipe(line)) return null;
  const cells = splitTableRow(line);
  if (cells.length === 0 || cells.length !== expectedColumns) return null;
  const alignments = [];
  for (const cell of cells) {
    const match = /^(:?)(-+)(:?)$/.exec(cell);
    if (!match) return null;
    const [, leading, , trailing] = match;
    if (leading && trailing) alignments.push('center');
    else if (trailing) alignments.push('right');
    else alignments.push('left');
  }
  return alignments;
}

function normalizeTableRow(cells, columnCount) {
  const output = cells.slice(0, columnCount);
  while (output.length < columnCount) output.push('');
  if (cells.length > columnCount) {
    output[columnCount - 1] = cells.slice(columnCount - 1).join(' | ');
  }
  return output.map(sanitizeTableCell);
}

function tryParseTable(lines, start) {
  if (start + 2 >= lines.length) return null;
  const headerLine = lines[start];
  if (!hasUnescapedPipe(headerLine)) return null;
  const headerCells = splitTableRow(headerLine);
  if (headerCells.length === 0) return null;

  const alignments = parseDelimiterRow(lines[start + 1], headerCells.length);
  if (!alignments) return null;

  const rawRows = [];
  let cursor = start + 2;
  while (cursor < lines.length) {
    const line = lines[cursor];
    if (line.trim() === '') break;
    if (!hasUnescapedPipe(line)) break;
    if (isHorizontalRule(line)) break;
    if (matchOpeningFence(line)) break;
    rawRows.push(splitTableRow(line));
    cursor += 1;
  }
  if (rawRows.length === 0) return null;

  const columns = headerCells.map((label, index) => ({
    name: `col_${index}`,
    display_name: sanitizeTableDisplayName(label, index),
    data_type: 'lark_md',
    horizontal_align: alignments[index],
  }));

  const rows = rawRows.map((cells) => {
    const normalized = normalizeTableRow(cells, columns.length);
    const row = {};
    for (let index = 0; index < columns.length; index += 1) {
      row[columns[index].name] = normalized[index];
    }
    return row;
  });

  return {
    spec: { columns, rows },
    nextIndex: cursor,
  };
}

/**
 * Deterministically segment Markdown into Card 2.0 body pieces.
 *
 * Pure, zero I/O. Fenced code blocks (` ``` ` / `~~~`) are kept verbatim and
 * never scanned for rules or tables. Standalone horizontal rules become
 * `{ type: 'hr' }`; valid GitHub-style pipe tables become `{ type: 'table' }`
 * with a normalized `TableSpec`; everything else accumulates into trimmed
 * non-empty `{ type: 'markdown' }` chunks.
 *
 * @param {unknown} markdown
 * @returns {Array<{type: 'markdown', content: string}|{type: 'hr'}|{type: 'table', spec: object}>}
 */
export function parseMarkdownSegments(markdown) {
  const source = String(markdown ?? '').replace(/\r\n?/g, '\n');
  const lines = source.split('\n');
  const segments = [];
  let buffer = [];
  let fence = null;

  const flushMarkdown = () => {
    const content = buffer.join('\n').trim();
    if (content !== '') segments.push({ type: 'markdown', content });
    buffer = [];
  };

  let index = 0;
  while (index < lines.length) {
    const line = lines[index];

    if (fence) {
      buffer.push(line);
      if (isClosingFence(line, fence)) fence = null;
      index += 1;
      continue;
    }

    const opened = matchOpeningFence(line);
    if (opened) {
      fence = opened;
      buffer.push(line);
      index += 1;
      continue;
    }

    if (isHorizontalRule(line)) {
      flushMarkdown();
      segments.push({ type: 'hr' });
      index += 1;
      continue;
    }

    const table = tryParseTable(lines, index);
    if (table) {
      flushMarkdown();
      segments.push({ type: 'table', spec: table.spec });
      index = table.nextIndex;
      continue;
    }

    buffer.push(line);
    index += 1;
  }

  flushMarkdown();
  return segments;
}

/**
 * Convert parsed segments into Card 2.0 body elements. Tables go through the
 * three-tier adaptive renderer from `table-card.mjs`.
 */
function segmentsToElements(segments) {
  const elements = [];
  let tableIndex = 0;
  for (const segment of segments) {
    if (segment.type === 'markdown') {
      elements.push({ tag: 'markdown', content: segment.content });
    } else if (segment.type === 'hr') {
      elements.push({ tag: 'hr' });
    } else if (segment.type === 'table') {
      elements.push(
        ...renderTableElements(segment.spec, { table_index: tableIndex }),
      );
      tableIndex += 1;
    }
  }
  return elements;
}

/**
 * Build a Feishu Card 2.0 (`schema: "2.0"`) payload string.
 *
 * @param {string} markdown
 * @param {{title?: string, headerTemplate?: string, header_template?: string, noHeader?: boolean, folded?: Array<{placeholder: string, content: string, chars: number}>}} [options]
 * @returns {string} JSON string
 */
export function buildCardContent(markdown, options) {
  return buildCardContentWithMeta(markdown, options).content;
}

/**
 * Like `buildCardContent`, but returns `{ content, warnings }` where
 * `content` is byte-identical to the string `buildCardContent` returns and
 * `warnings` carries header-resolution diagnostics such as
 * `INTENT_OVERRIDES_HEADER_TEMPLATE`.
 *
 * @param {string} markdown
 * @param {{title?: string, headerTemplate?: string, header_template?: string, intent?: string, noHeader?: boolean, folded?: Array<{placeholder: string, content: string, chars: number}>}} [options]
 * @returns {{content: string, warnings: object[]}}
 */
export function buildCardContentWithMeta(markdown, options) {
  const { title, headerTemplate, warnings } =
    normalizeHeaderOptionsWithWarnings(options);
  const noHeader = options === null || options === undefined ? false : options.noHeader === true;
  const folded = options && Array.isArray(options.folded) ? options.folded : [];
  const source = String(markdown ?? '');
  const segments = parseMarkdownSegments(source);
  // UX-005 folded[] → collapsible_panel wiring (§3.1): each folded entry's
  // placeholder is a single-line Markdown comment emitted by the normalizer
  // inside the block it replaced. We scan ALL segments for ALL placeholders
  // sequentially — multiple oversized blocks in the same markdown segment
  // (or across chunk boundaries) are each substituted 1:1.
  const panels = foldedEntriesToPanelElements(folded);
  // R2 P1-1: placeholders are unique per entry (indexed suffix added before
  // chunking), so each chunk substitutes the entries IT contains by exact
  // placeholder match — never a sequential cursor that assumes chunk order.
  const panelByPlaceholder = new Map(folded.map((entry, index) => [entry.placeholder, panels[index]]));
  const elements = [];
  let tableIndex = 0;
  for (const segment of segments) {
    if (segment.type !== 'markdown') {
      if (segment.type === 'hr') {
        elements.push({ tag: 'hr' });
      } else if (segment.type === 'table') {
        elements.push(
          ...renderTableElements(segment.spec, { table_index: tableIndex }),
        );
        tableIndex += 1;
      }
      continue;
    }
    // Substitute ALL folded placeholders that appear in this segment
    const lines = segment.content.split('\n');
    const output = [];
    for (const line of lines) {
      if (panelByPlaceholder.has(line)) {
        output.push(panelByPlaceholder.get(line));
      } else {
        output.push(line);
      }
    }
    // Rejoin: mix of strings (markdown lines) and panel elements
    const content = [];
    let currentLines = [];
    for (const item of output) {
      if (item && typeof item === 'object' && item.tag === 'collapsible_panel') {
        if (currentLines.length > 0) {
          content.push({ tag: 'markdown', content: currentLines.join('\n') });
          currentLines = [];
        }
        content.push(item);
      } else {
        currentLines.push(item);
      }
    }
    if (currentLines.length > 0) {
      content.push({ tag: 'markdown', content: currentLines.join('\n') });
    }
    elements.push(...content);
  }
  if (elements.length === 0) {
    // Whitespace-only input still yields a structurally valid Card 2.0 body.
    elements.push({ tag: 'markdown', content: source === '' ? ' ' : source });
  }

  const card = {
    schema: '2.0',
    config: { width_mode: 'fill', update_multi: true },
  };
  if (title !== undefined && !noHeader) {
    card.header = {
      template: headerTemplate,
      title: { tag: 'plain_text', content: title },
    };
  }
  card.body = { elements };
  return { content: JSON.stringify(card), warnings };
}

export function buildReplyPayloads({
  text,
  format = 'text',
  title,
  headerTemplate,
  intent,
  noHeader = false,
  strict = false,
  env = process.env,
  envFile,
  packageRoot,
  maxChars = undefined,
}) {
  if (format !== 'text' && format !== 'card') {
    throw new ReplyError('Invalid reply format.');
  }
  if (format === 'text' && (title !== undefined || headerTemplate !== undefined || intent !== undefined)) {
    throw new ReplyError(
      'Reply --title, --template and --intent are only supported with --format card.',
    );
  }
  if (format === 'text' && noHeader) {
    throw new ReplyError('Reply --no-header is only supported with --format card.');
  }
  if (format === 'card' && noHeader && intent !== undefined) {
    throw new UsageError(
      '--no-header cannot be combined with --title, --template, or --intent.',
    );
  }
  if (format === 'text' && strict) {
    // UsageError (not ReplyError): a strict/format misuse is an operator
    // contract violation that must fail closed BEFORE any Feishu API call.
    throw new UsageError('Reply --strict is only supported with --format card.');
  }
  if (format === 'card' && noHeader && strict) {
    throw new UsageError('--strict cannot be combined with --no-header.');
  }

  let resolvedHeader;
  let effectiveText = text;
  let warnings = [];
  let foldedEntries = [];
  if (format === 'card') {
    try {
      const headerNormalized = normalizeHeaderOptionsWithWarnings({ title, headerTemplate, intent });
      resolvedHeader = { title: headerNormalized.title, headerTemplate: headerNormalized.headerTemplate };
      const headerWarnings = headerNormalized.warnings;
      const resolved = resolveCardHeader(text, {
        title: resolvedHeader.title,
        noHeader,
        headerTemplate,
        intent,
        strict,
        env,
        envFile,
        packageRoot,
      });
      effectiveText = resolved.text;
      // Deterministic order: title-fallback warning first, then conflict warning.
      warnings = [...resolved.warnings, ...headerWarnings];
      if (resolved.title !== undefined) resolvedHeader = { ...resolvedHeader, title: resolved.title };
    } catch (error) {
      if (error instanceof UsageError || error?.code === 'INVALID_INTENT') throw error;
      throw new ReplyError(error.message, { cause: error });
    }
    // UX-005 (Slice 1): normalize the effective card text BEFORE segment
    // parsing so backticked URLs, malformed tables, <br>/GFM markers and
    // oversized blocks are fixed up (and reported) in one pass. Delivery is
    // never blocked — the normalizer cannot throw on content.
    const normalized = normalizeMarkdownForCard(effectiveText);
    effectiveText = normalized.text;
    warnings = [...warnings, ...normalized.warnings];
    // folded[] → collapsible_panel wiring (§3.1): the folded entries belong
    // to the segment that contained their placeholder, so they are carried
    // per-chunk (a placeholder never spans a chunk boundary).
    foldedEntries = normalized.folded;
    // R2 P1-1: rewrite each placeholder to a unique indexed form BEFORE
    // chunking so equal-length oversized blocks are substituted 1:1 even
    // when chunks split the text — chunk N's placeholder can never be
    // confused with chunk M's panel.
    const placeholderQueues = new Map();
    foldedEntries.forEach((entry, index) => {
      const list = placeholderQueues.get(entry.placeholder) ?? [];
      list.push(index);
      placeholderQueues.set(entry.placeholder, list);
    });
    effectiveText = effectiveText.replace(FOLDED_PLACEHOLDER_GLOBAL_RE, (match) => {
      const list = placeholderQueues.get(match);
      if (list && list.length > 0) {
        const entryIndex = list.shift();
        return `${foldedEntries[entryIndex].placeholder} #${entryIndex}`;
      }
      return match;
    });
    foldedEntries = foldedEntries.map((entry, index) => ({
      ...entry,
      placeholder: `${entry.placeholder} #${index}`,
    }));
  }

  let chunks;
  if (format === 'text') {
    chunks = chunkText(
      effectiveText,
      maxChars === undefined ? MAX_MESSAGE_CHARS : maxChars,
    );
  } else {
    chunks = chunkCardMarkdown(effectiveText, {
      maxChars,
      title: resolvedHeader.title,
      headerTemplate: resolvedHeader.headerTemplate,
      noHeader: resolvedHeader.title === undefined,
      folded: foldedEntries,
    });
  }
  if (chunks.length === 0) throw new ReplyError('Reply text is empty.');

  const payloads = chunks.map((chunk, index) => {
    if (format === 'text') {
      return { msg_type: 'text', content: buildTextContent(chunk) };
    }
    const chunkTitle = formatCardChunkTitle(
      resolvedHeader.title,
      index,
      chunks.length,
    );
    const cardOptions = {
      title: chunkTitle,
      headerTemplate: resolvedHeader.headerTemplate,
      noHeader: resolvedHeader.title === undefined,
      folded: foldedEntries,
    };
    let content = buildCardContent(chunk, cardOptions);
    if (Buffer.byteLength(content, 'utf8') > CARD_PAYLOAD_BYTE_LIMIT) {
      content = degradeOverBudgetCard({
        chunk,
        title: chunkTitle,
        headerTemplate: resolvedHeader.headerTemplate,
        noHeader: resolvedHeader.title === undefined,
        folded: foldedEntries,
        warnings,
      });
    }
    return {
      msg_type: 'interactive',
      content,
    };
  });
  // Structured non-blocking feedback for calling Agents (empty unless the
  // Strategy B implicit-title fallback triggered).
  payloads.warnings = warnings;
  return payloads;
}

async function readStream(stream) {
  if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
    throw new ReplyError('stdin is not available for --text-file -.');
  }
  let data = '';
  if (typeof stream.setEncoding === 'function') stream.setEncoding('utf8');
  for await (const chunk of stream) data += chunk;
  return data;
}

/**
 * Resolve reply text from --text, --text-file, or stdin.
 */
export async function resolveReplyText(
  opts,
  { stdin = process.stdin, readFile = fs.promises.readFile } = {},
) {
  let text;
  try {
    if (opts.text !== undefined) {
      text = opts.text;
    } else if (opts.textFile === '-') {
      text = await readStream(stdin);
    } else {
      text = await readFile(path.resolve(opts.textFile), 'utf8');
    }
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new ReplyError(`Text file not found: ${opts.textFile}`);
    }
    if (error instanceof ReplyError) throw error;
    throw new ReplyError(`Cannot read reply text: ${error?.message ?? error}`);
  }

  if (String(text).trim() === '') {
    throw new ReplyError('Reply text is empty.');
  }
  return String(text);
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

async function sendChunk(client, target, msgType, content) {
  if (target.type === 'message') {
    return client.im.message.reply({
      path: { message_id: target.id },
      data: { msg_type: msgType, content },
    });
  }
  return client.im.message.create({
    params: { receive_id_type: 'chat_id' },
    data: { receive_id: target.id, msg_type: msgType, content },
  });
}

/**
 * Send a reply, chunking oversized text.
 *
 * @param {object} params
 * @param {object} params.client Feishu SDK client
 * @param {{type: 'message'|'chat', id: string}} params.target
 * @param {string} params.text
 * @param {'text'|'card'} [params.format]
 * @param {string} [params.title] Card 2.0 header title (card format only)
 * @param {string} [params.headerTemplate] Card 2.0 header color (card only)
 * @param {number} [params.maxChars]
 * @param {object} [params.logger]
 * @param {string[]} [params.secrets]
 */
export async function deliverReply({
  client,
  target,
  text,
  format = 'text',
  title,
  headerTemplate,
  intent,
  noHeader = false,
  strict = false,
  env = process.env,
  envFile,
  packageRoot,
  maxChars = undefined,
  logger,
  secrets = [],
  // BLOCK-5 (Codex R1): injectable clock. Omitted unless the caller passes
  // `now` — deliverReply never overwrites an injected feedDedup clock.
  now,
  // v0.8.0 Slice 2 (REQ-RA-012): optional feed-dedup guard. When supplied,
  // decide() runs BEFORE any Feishu call: suppress/coalesce skips the send
  // and surfaces a FEED_SUPPRESSED/FEED_COALESCED warning; priority bypass
  // sends normally and never warns.
  feedDedup = null,
  chatId = null,
  dedupKey = null,
  priority = 'normal',
  urgency = 'normal',
  eventType = null,
  subjectId = null,
  // BLOCK-5 (Codex R1): optional audit sink. When supplied, every
  // feed_suppressed outcome is recorded exactly once.
  auditLog = null,
  auditPath = null,
}) {
  if (intent !== undefined) {
    // Validate intent before client/target validation or any side effect.
    headerTemplateForIntent(intent);
  }
  if (!client?.im?.message?.reply || !client?.im?.message?.create) {
    throw new ReplyError('Feishu SDK client is not available.');
  }
  if (!target || !['message', 'chat'].includes(target.type) || !target.id) {
    throw new ReplyError('Invalid reply target.');
  }
  if (format !== 'text' && format !== 'card') {
    throw new ReplyError('Invalid reply format.');
  }

  // Feed-dedup decision runs BEFORE any Feishu API call. BLOCK-5: the clock is
  // NOT overwritten when the caller injects its own `now` (tests injecting a
  // deterministic clock must see their own timestamps back).
  const feedDecision = feedDedup
    ? feedDedup.decide({
        chatId: chatId ?? target.id,
        dedupKey: dedupKey ?? text,
        priority,
        urgency,
        subjectId,
        eventType,
        ...(now !== undefined ? { at: now() } : {}),
      })
    : null;
  if (feedDecision && feedDecision.action !== 'send') {
    if (auditLog && typeof auditLog.record === 'function') {
      try {
        auditLog.record({
          event: 'feed_suppressed',
          event_ts: now !== undefined ? now() : new Date().toISOString(),
          request_id: null,
          subject_id: subjectId ?? null,
          execution_id: null,
          created_at: null,
          resolved_at: null,
          reported_at: null,
          outcome: feedDecision.action,
          actor_open_id: null,
          kind: null,
          choice_id: null,
          data: {
            reason: feedDecision.reason,
            suppressed_count: feedDecision.suppressed_count ?? 0,
            next_allowed_at: feedDecision.next_allowed_at ?? null,
          },
        });
      } catch { /* audit is best-effort */ }
    } else if (auditPath) {
      // No auditLog object: lazily create one from the path (best-effort).
      try {
        const { createAuditLog } = await import('./audit-metrics.mjs');
        const audit = createAuditLog({ filePath: auditPath });
        audit.record({
          event: 'feed_suppressed',
          event_ts: new Date().toISOString(),
          request_id: null,
          subject_id: subjectId ?? null,
          execution_id: null,
          created_at: null,
          resolved_at: null,
          reported_at: null,
          outcome: feedDecision.action,
          actor_open_id: null,
          kind: null,
          choice_id: null,
          data: {
            reason: feedDecision.reason,
            suppressed_count: feedDecision.suppressed_count ?? 0,
            next_allowed_at: feedDecision.next_allowed_at ?? null,
          },
        });
      } catch { /* audit is best-effort */ }
    }
    return {
      ok: true,
      target: { type: target.type, id: target.id },
      format,
      chunks: 0,
      message_ids: [],
      warnings: [
        {
          code: feedDecision.action === 'suppress' ? 'FEED_SUPPRESSED' : 'FEED_COALESCED',
          reason: feedDecision.reason,
          suppressed_count: feedDecision.suppressed_count ?? 0,
          next_allowed_at: feedDecision.next_allowed_at ?? null,
        },
      ],
    };
  }

  const payloads = buildReplyPayloads({
    text,
    format,
    title,
    headerTemplate,
    intent,
    noHeader,
    strict,
    env,
    envFile,
    packageRoot,
    maxChars,
  });
  const messageIds = [];

  for (let index = 0; index < payloads.length; index += 1) {
    const { msg_type: msgType, content } = payloads[index];
    let response;
    try {
      response = await sendChunk(client, target, msgType, content);
    } catch (error) {
      throw new ReplyError(
        scrubSecrets(
          `Failed to send chunk ${index + 1}/${payloads.length}: ${error?.message ?? error}`,
          secrets,
        ),
        { cause: error, delivered: index, messageIds },
      );
    }

    if (!response || (typeof response.code === 'number' && response.code !== 0)) {
      const code = response?.code ?? 'unknown';
      const msg = scrubSecrets(response?.msg ?? 'unknown error', secrets);
      throw new ReplyError(
        `Feishu API rejected chunk ${index + 1}/${payloads.length}: code=${code} msg=${msg}`,
        { delivered: index, messageIds },
      );
    }

    const messageId = response?.data?.message_id;
    if (typeof messageId === 'string' && messageId) messageIds.push(messageId);

    logger?.debug?.('Sent Feishu reply chunk', {
      chunk: index + 1,
      total: payloads.length,
      message_id: messageId ?? null,
    });
  }

  const result = {
    ok: true,
    target: { type: target.type, id: target.id },
    format,
    chunks: payloads.length,
    message_ids: messageIds,
    warnings: payloads.warnings ?? [],
  };
  if (format === 'card') result.card_schema = '2.0';
  return result;
}

/**
 * CLI entry point. Returns the process exit code.
 *
 * @param {string[]} argv
 * @param {object} [io] injectable streams/sdk/client for tests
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
    opts = parseReplyArgs(argv, { defaultChatId });
  } catch (error) {
    stderrWrite(`agent-lark-reply: ${error.message}`);
    if (error instanceof UsageError) {
      stderrWrite('Run with --help for usage.');
    }
    return 2;
  }

  if (opts.help) {
    stdout.write(`${REPLY_USAGE}\n`);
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
        stderrWrite(`agent-lark-reply: ${error.message}`);
        return 2;
      }
      throw error;
    }
  }

  if (opts.ackMessageId) {
    let config;
    try {
      config = loadConfig({
        env: io.env ?? process.env,
        envFile: opts.envFile,
        requireWebhook: false,
      });
    } catch (error) {
      stderrWrite(`agent-lark-reply: ${error.message}`);
      return 2;
    }
    if (!config.inboundInboxDir) {
      stderrWrite('agent-lark-reply: INBOX_NOT_CONFIGURED: AGENT_LARK_INBOUND_INBOX_DIR is not set.');
      return 2;
    }
    try {
      const inbox = createInboundInbox({
        dir: config.inboundInboxDir,
        now: () => Date.now(),
        scrubber: (text) =>
          scrubConfiguredSecrets(text, [config.webhookUrl, config.appSecret, config.appId]),
      });
      const envelope = ackInboundMessages({
        inbox,
        messageIds: [opts.ackMessageId],
        ...(opts.leaseId !== undefined ? { leaseId: opts.leaseId } : {}),
      });
      stdout.write(`${JSON.stringify(envelope)}\n`);
      return envelope.ok ? 0 : 1;
    } catch (error) {
      stderrWrite(`agent-lark-reply: ${error.message}`);
      return 1;
    }
  }

  if (opts.dryRun) {
    try {
      const text = await resolveReplyText(opts, {
        stdin: io.stdin ?? process.stdin,
        readFile: io.readFile,
      });
      const payloads = buildReplyPayloads({
        text,
        format: opts.format,
        title: opts.title,
        headerTemplate: opts.template,
        intent: opts.intent,
        noHeader: opts.noHeader,
        strict: opts.strict,
        env: io.env ?? process.env,
        envFile: opts.envFile,
        packageRoot: io.packageRoot,
        maxChars: io.maxChars,
      });
      const target = opts.messageId
        ? { type: 'message', id: opts.messageId }
        : opts.chatId
          ? { type: 'chat', id: opts.chatId }
          : null;
      const result = {
        ok: true,
        dry_run: true,
        target,
        format: opts.format,
        chunks: payloads.length,
        warnings: payloads.warnings ?? [],
      };
      if (opts.format === 'card') result.card_schema = '2.0';
      result.payloads = payloads;
      for (const warning of result.warnings) {
        stderrWrite(`[warn] ${warning.code}: ${warning.message}`);
      }
      stdout.write(
        opts.json
          ? `${JSON.stringify(result)}\n`
          : `${JSON.stringify(result, null, 2)}\n`,
      );
      return 0;
    } catch (error) {
      stderrWrite(`agent-lark-reply: ${error.message}`);
      return error instanceof UsageError ? 2 : 1;
    }
  }

  let config;
  try {
    config = loadConfig({
      env: io.env ?? process.env,
      envFile: opts.envFile,
      requireWebhook: false,
    });
  } catch (error) {
    stderrWrite(`agent-lark-reply: ${error.message}`);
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
    const text = await resolveReplyText(opts, {
      stdin: io.stdin ?? process.stdin,
      readFile: io.readFile,
    });

    const sdk = io.sdk ?? (await loadSdk());
    const client = io.client ?? createFeishuClient(sdk, config);
    const target = opts.messageId
      ? { type: 'message', id: opts.messageId }
      : { type: 'chat', id: opts.chatId };

    const result = await deliverReply({
      client,
      target,
      text,
      format: opts.format,
      title: opts.title,
      headerTemplate: opts.template,
      intent: opts.intent,
      noHeader: opts.noHeader,
      strict: opts.strict,
      env: io.env ?? process.env,
      envFile: opts.envFile,
      packageRoot: io.packageRoot,
      maxChars: io.maxChars,
      logger,
      secrets: [config.appSecret],
    });
    for (const warning of result.warnings ?? []) {
      stderrWrite(`[warn] ${warning.code}: ${warning.message}`);
    }

    // Reaction lifecycle: only a live reply to a specific message replaces the
    // bridge's working reaction with the done reaction. Best-effort only —
    // `completeMessageReaction` never throws and never fails delivery.
    //
    // v1.1.0 Layer ② (REQ-V11-012 / AC-27/28): auto-ACK uses the shared
    // lease-aware bounded-wait helper. With --lease-id it commits immediately;
    // without a lease an in_flight record is polled read-only for the push
    // bridge `markDispatched` race, and recall during the wait returns terminal
    // `recalled` immediately. Failures are structured in `result.ack` plus a
    // visible INBOUND_ACK_FAILED warning instead of a silent log line.
    const reportAckFailure = (ackCode) => {
      logger.warn('inbound auto-ack failed (non-fatal): INBOUND_ACK_FAILED', {
        message_id: target.id,
        code: ackCode,
      });
      if (!opts.json) {
        stderrWrite(
          scrubSecrets(
            `agent-lark-reply: warning: INBOUND_ACK_FAILED: ${ackCode} (message_id=${target.id})`,
            [config.appSecret, config.appId, config.webhookUrl],
          ),
        );
      }
    };
    if (target.type === 'message' && config.inboundInboxDir) {
      const inboxClock = () => {
        if (typeof io.inboxNow === 'function') {
          try {
            const value = io.inboxNow();
            if (typeof value === 'number' && Number.isFinite(value)) return value;
          } catch {
            // fall through
          }
        }
        if (typeof io.now === 'function') {
          try {
            const value = io.now();
            if (typeof value === 'number' && Number.isFinite(value)) return value;
          } catch {
            // fall through
          }
        }
        return Date.now();
      };
      try {
        const inbox = createInboundInbox({
          dir: config.inboundInboxDir,
          now: inboxClock,
          scrubber: (text) =>
            scrubConfiguredSecrets(text, [config.webhookUrl, config.appSecret, config.appId]),
        });
        const ackSleep =
          typeof io.sleep === 'function'
            ? io.sleep
            : typeof io.waitSleep === 'function'
              ? io.waitSleep
              : undefined;
        const ackOutcome = await waitForDispatchedAck({
          inbox,
          messageId: target.id,
          ...(opts.leaseId !== undefined ? { leaseId: opts.leaseId } : {}),
          now: inboxClock,
          ...(ackSleep !== undefined ? { sleep: ackSleep } : {}),
        });
        if (ackOutcome.ok) {
          result.ack = {
            ok: true,
            message_id: target.id,
            status: ackOutcome.status,
          };
        } else {
          const ackCode =
            typeof ackOutcome.code === 'string'
              ? ackOutcome.code
              : 'INBOX_ACK_FAILED';
          result.ack = { ok: false, message_id: target.id, code: ackCode };
          const ackWarning = {
            code: 'INBOUND_ACK_FAILED',
            message_id: target.id,
            ack_code: ackCode,
          };
          result.warnings = [
            ...(Array.isArray(result.warnings) ? result.warnings : []),
            ackWarning,
          ];
          reportAckFailure(ackCode);
        }
      } catch (error) {
        const ackCode =
          typeof error?.code === 'string' && error.code.startsWith('INBOX_')
            ? error.code
            : 'INBOX_ACK_FAILED';
        result.ack = { ok: false, message_id: target.id, code: ackCode };
        const ackWarning = {
          code: 'INBOUND_ACK_FAILED',
          message_id: target.id,
          ack_code: ackCode,
        };
        result.warnings = [
          ...(Array.isArray(result.warnings) ? result.warnings : []),
          ackWarning,
        ];
        reportAckFailure(ackCode);
      }
    }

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
      const ids = result.message_ids.length
        ? result.message_ids.join(', ')
        : '(none returned)';
      stdout.write(
        `Sent ${result.chunks} ${result.format} message(s) to ${target.type} ${target.id}. message_ids: ${ids}\n`,
      );
    }
    return 0;
  } catch (error) {
    stderrWrite(`agent-lark-reply: ${error.message}`);
    return error instanceof UsageError ? 2 : 1;
  }
}
