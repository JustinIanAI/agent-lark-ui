/**
 * `agent-lark-ui setup`: generate or merge client MCP configuration for
 * codex (TOML), claude and cursor (JSON), with safe dry-run previews and
 * optional packaged skill installation.
 *
 * Zero external dependencies (Node built-ins only). Never reads secret
 * values from the env file; only the resolved env-file path is written.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { PACKAGE_ROOT, resolveEnvFilePath } from './config.mjs';

const USAGE = [
  'Usage: agent-lark-ui setup --client codex|claude|cursor',
  '                            [--install-skill] [--dry-run] [--env-file <path>]',
  '                            [--command <path>] [--out <path>] [--skill-dir <dir>]',
  '                            [--force] [--json] [--help|-h]',
  '',
  'Configure the agent-lark-ui MCP server for a client.',
  '',
  'Options:',
  '  --client <name>       Target client: codex, claude or cursor (required)',
  '  --env-file <path>     Env file path recorded in AGENT_ENV_FILE',
  '  --command <path>      Override the MCP server command path',
  '  --out <path>          Override the target config file path',
  '  --install-skill       Copy SKILL.md and references/*.json into the client skill dir',
  '  --skill-dir <dir>     Override the exact skill destination directory',
  '  --dry-run             Validate and preview planned changes without writing',
  '  --force               Replace a differing canonical agent-lark-ui entry',
  '  --json                Print one compact JSON object',
  '  --help, -h            Print this help and exit',
  '',
].join('\n');

const CLIENTS = new Set(['codex', 'claude', 'cursor']);
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const CANONICAL_HEADER_PATTERN = /^\s*\[mcp_servers\.agent-lark-ui\]\s*(#.*)?$/;
const SERVER_KEY = 'agent-lark-ui';
const CONTAINER_KEY = 'mcp_servers';
const TOML_CONTAINER_KEY = 'mcp_servers';
const TOML_SERVER_KEY = 'agent-lark-ui';

class SetupError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SetupError';
    this.code = code;
  }
}

function exitCodeFor(code) {
  return code === 'USAGE_ERROR' || code === 'MISSING_ENV_FILE' ? 2 : 1;
}

function oneLine(text) {
  return String(text).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300);
}

// ── Argument parsing ───────────────────────────────────────────────────────

const VALUE_FLAGS = new Map([
  ['--client', 'client'],
  ['--env-file', 'envFile'],
  ['--command', 'command'],
  ['--out', 'out'],
  ['--skill-dir', 'skillDir'],
]);

function parseSetupArgs(argv) {
  const options = {
    client: undefined,
    envFile: undefined,
    command: undefined,
    out: undefined,
    skillDir: undefined,
    installSkill: false,
    dryRun: false,
    force: false,
    json: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--install-skill') {
      options.installSkill = true;
      continue;
    }
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    if (arg === '--force') {
      options.force = true;
      continue;
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }

    let flag = null;
    let value;
    if (arg.startsWith('--') && arg.includes('=')) {
      const eq = arg.indexOf('=');
      flag = arg.slice(0, eq);
      value = arg.slice(eq + 1);
      if (!VALUE_FLAGS.has(flag)) {
        throw new SetupError('USAGE_ERROR', `unknown option: ${flag}`);
      }
      if (value === '') {
        throw new SetupError('USAGE_ERROR', `${flag} requires a value`);
      }
    } else if (VALUE_FLAGS.has(arg)) {
      flag = arg;
      value = argv[index + 1];
      if (value === undefined || value === '' || value.startsWith('--')) {
        throw new SetupError('USAGE_ERROR', `${flag} requires a value`);
      }
      index += 1;
    } else if (arg.startsWith('-')) {
      throw new SetupError('USAGE_ERROR', `unknown option: ${arg}`);
    } else {
      throw new SetupError('USAGE_ERROR', `unexpected argument: ${arg}`);
    }

    const key = VALUE_FLAGS.get(flag);
    if (options[key] !== undefined) {
      throw new SetupError('USAGE_ERROR', `duplicate ${flag}`);
    }
    options[key] = value;
  }
  if (options.help) return options;
  if (options.client === undefined) {
    throw new SetupError('USAGE_ERROR', '--client is required (codex, claude or cursor)');
  }
  if (!CLIENTS.has(options.client)) {
    throw new SetupError('USAGE_ERROR', 'invalid --client; expected codex, claude or cursor');
  }
  for (const [key, flag] of [
    ['envFile', '--env-file'],
    ['command', '--command'],
    ['out', '--out'],
    ['skillDir', '--skill-dir'],
  ]) {
    if (options[key] !== undefined && CONTROL_PATTERN.test(options[key])) {
      throw new SetupError('USAGE_ERROR', `${flag} must not contain control characters`);
    }
  }
  return options;
}

// ── Env-file path resolution (§6.2) ────────────────────────────────────────

function resolveSetupEnvFile({ explicitPath, env, cwd, packageRoot, existsSync }) {
  let resolved;
  if (explicitPath !== undefined) {
    resolved = path.resolve(cwd, explicitPath);
  } else {
    const agent = String(env.AGENT_ENV_FILE ?? '').trim();
    const feishu = String(env.FEISHU_ENV_FILE ?? '').trim();
    if (agent !== '') {
      resolved = path.resolve(cwd, agent);
    } else if (feishu !== '') {
      resolved = path.resolve(cwd, feishu);
    } else {
      let unified = null;
      try {
        unified = resolveEnvFilePath({ env, cwd, packageRoot, existsSync });
      } catch {
        unified = null;
      }
      if (!unified) {
        throw new SetupError(
          'MISSING_ENV_FILE',
          'No env file path found. Pass --env-file <path> or run agent-lark-ui init.',
        );
      }
      resolved = unified;
    }
  }
  if (CONTROL_PATTERN.test(resolved)) {
    throw new SetupError('USAGE_ERROR', 'env file path must not contain control characters');
  }
  return resolved;
}

// ── TOML key-path-aware scanner and merge (§6.5) ───────────────────────────

function splitLinesWithOffsets(text) {
  const lines = [];
  if (text.length === 0) return lines;
  let pos = 0;
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos);
    if (nl === -1) {
      lines.push({ raw: text.slice(pos), start: pos, end: text.length });
      break;
    }
    lines.push({ raw: text.slice(pos, nl), start: pos, end: nl + 1 });
    pos = nl + 1;
  }
  return lines;
}

function isBareKeyChar(ch) {
  return /[A-Za-z0-9_-]/.test(ch);
}

function parseKeyPath(input, startPos) {
  let pos = startPos;
  const len = input.length;
  const skipWs = () => {
    while (pos < len && (input[pos] === ' ' || input[pos] === '\t')) pos += 1;
  };
  const path = [];
  skipWs();
  for (;;) {
    skipWs();
    if (pos >= len) return { error: true };
    const ch = input[pos];
    if (ch === '"') {
      pos += 1;
      let value = '';
      let closed = false;
      while (pos < len) {
        const c = input[pos];
        if (c === '"') {
          pos += 1;
          closed = true;
          break;
        }
        if (c === '\\') {
          pos += 1;
          if (pos >= len) return { error: true };
          const esc = input[pos];
          if (esc === 'b') value += '\b';
          else if (esc === 't') value += '\t';
          else if (esc === 'n') value += '\n';
          else if (esc === 'f') value += '\f';
          else if (esc === 'r') value += '\r';
          else if (esc === '"') value += '"';
          else if (esc === '\\') value += '\\';
          else if (esc === 'u' || esc === 'U') {
            const count = esc === 'u' ? 4 : 8;
            const hex = input.slice(pos + 1, pos + 1 + count);
            if (hex.length !== count || !/^[0-9A-Fa-f]+$/.test(hex)) {
              return { error: true };
            }
            value += String.fromCodePoint(parseInt(hex, 16));
            pos += 1 + count;
            continue;
          } else {
            return { error: true };
          }
          pos += 1;
          continue;
        }
        if (c === '\n' || c === '\r') return { error: true };
        value += c;
        pos += 1;
      }
      if (!closed) return { error: true };
      path.push(value);
    } else if (ch === "'") {
      pos += 1;
      const close = input.indexOf("'", pos);
      if (close === -1) return { error: true };
      path.push(input.slice(pos, close));
      pos = close + 1;
    } else if (isBareKeyChar(ch)) {
      let end = pos + 1;
      while (end < len && isBareKeyChar(input[end])) end += 1;
      path.push(input.slice(pos, end));
      pos = end;
    } else {
      return { error: true };
    }
    skipWs();
    if (pos < len && input[pos] === '.') {
      pos += 1;
      continue;
    }
    return { path, pos };
  }
}

function parseTomlHeader(cleanLine) {
  const start = cleanLine.search(/[^ \t]/);
  if (start === -1) return { error: true };
  const s = cleanLine.slice(start);
  if (!s.startsWith('[')) return { error: true };
  const isArray = s.startsWith('[[');
  const parsed = parseKeyPath(s, isArray ? 2 : 1);
  if (parsed.error) return { error: true };
  let pos = parsed.pos;
  while (pos < s.length && (s[pos] === ' ' || s[pos] === '\t')) pos += 1;
  if (isArray) {
    if (!s.startsWith(']]', pos)) return { error: true };
    pos += 2;
  } else {
    if (s[pos] !== ']') return { error: true };
    pos += 1;
  }
  while (pos < s.length && (s[pos] === ' ' || s[pos] === '\t')) pos += 1;
  if (pos < s.length && s[pos] !== '#') return { error: true };
  return { path: parsed.path };
}

function parseTomlAssignment(cleanLine) {
  const start = cleanLine.search(/[^ \t]/);
  const parsed = parseKeyPath(cleanLine, start);
  if (parsed.error) return { error: true };
  let pos = parsed.pos;
  while (pos < cleanLine.length && (cleanLine[pos] === ' ' || cleanLine[pos] === '\t')) {
    pos += 1;
  }
  if (cleanLine[pos] !== '=') return { error: true };
  return { path: parsed.path, valueOffset: pos + 1 };
}

const TOML_DATE_RE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
const TOML_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.[0-9]+)?$/;
const TOML_DATETIME_RE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])[Tt ](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.[0-9]+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/;
const TOML_DECIMAL_INT_RE = /^[+-]?(?:0|[1-9](?:_?[0-9])*)$/;
const TOML_PREFIX_INT_RE = /^(?:0x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*)$/;
const TOML_FLOAT_RE = /^[+-]?(?:inf|nan|(?:0|[1-9](?:_?[0-9])*)(?:\.[0-9](?:_?[0-9])*)?(?:[eE][+-]?[0-9](?:_?[0-9])*)?)$/;

function isValidTomlScalar(token) {
  return (
    token === 'true' ||
    token === 'false' ||
    TOML_DECIMAL_INT_RE.test(token) ||
    TOML_PREFIX_INT_RE.test(token) ||
    TOML_FLOAT_RE.test(token) ||
    TOML_DATE_RE.test(token) ||
    TOML_TIME_RE.test(token) ||
    TOML_DATETIME_RE.test(token)
  );
}

function parseTomlValueAt(source, startIndex) {
  let pos = startIndex;
  const len = source.length;
  const stack = [];

  const isInlineWs = (ch) => ch === ' ' || ch === '\t';
  const isScalarDelimiter = (ch) =>
    ch === ' ' ||
    ch === '\t' ||
    ch === '\r' ||
    ch === '\n' ||
    ch === '#' ||
    ch === ',' ||
    ch === ']' ||
    ch === '}';
  const fail = () => {
    throw new Error('TOML_VALUE_SYNTAX');
  };
  const skipInlineWs = () => {
    while (pos < len && isInlineWs(source[pos])) pos += 1;
  };
  const skipArrayTrivia = () => {
    for (;;) {
      while (
        pos < len &&
        (isInlineWs(source[pos]) || source[pos] === '\n' || source[pos] === '\r')
      ) {
        pos += 1;
      }
      if (pos < len && source[pos] === '#') {
        while (pos < len && source[pos] !== '\n' && source[pos] !== '\r') pos += 1;
        continue;
      }
      break;
    }
  };
  const closeBracket = (closeChar) => {
    const opener = closeChar === ']' ? '[' : '{';
    if (stack.length === 0) fail();
    if (stack[stack.length - 1] !== opener) fail();
    stack.pop();
  };

  const parseBasicString = () => {
    pos += 1;
    while (pos < len) {
      const ch = source[pos];
      if (ch === '"') {
        pos += 1;
        return;
      }
      if (ch === '\n' || ch === '\r') fail();
      if (ch === '\\') {
        if (pos + 1 >= len) fail();
        const esc = source[pos + 1];
        if ('btnfr"\\'.includes(esc)) {
          pos += 2;
          continue;
        }
        if (esc === 'u' || esc === 'U') {
          const count = esc === 'u' ? 4 : 8;
          const hex = source.slice(pos + 2, pos + 2 + count);
          if (hex.length !== count || !/^[0-9A-Fa-f]+$/.test(hex)) fail();
          pos += 2 + count;
          continue;
        }
        fail();
      }
      pos += 1;
    }
    fail();
  };

  const parseLiteralString = () => {
    pos += 1;
    while (pos < len) {
      const ch = source[pos];
      if (ch === "'") {
        pos += 1;
        return;
      }
      if (ch === '\n' || ch === '\r') fail();
      pos += 1;
    }
    fail();
  };

  const parseMultilineBasic = () => {
    pos += 3;
    while (pos < len) {
      const ch = source[pos];
      if (ch === '\\') {
        if (pos + 1 >= len) fail();
        const next = source[pos + 1];
        if (next === '\n') {
          pos += 2;
          continue;
        }
        if (next === '\r') {
          pos += 2;
          if (pos < len && source[pos] === '\n') pos += 1;
          continue;
        }
        // Escaped characters (including \" before two quote characters) do
        // not close the multiline string.
        pos += 2;
        continue;
      }
      if (ch === '"') {
        let run = 0;
        while (source[pos + run] === '"') run += 1;
        if (run >= 3) {
          pos += run;
          return;
        }
        pos += run;
        continue;
      }
      pos += 1;
    }
    fail();
  };

  const parseMultilineLiteral = () => {
    pos += 3;
    while (pos < len) {
      if (source.startsWith("'''", pos)) {
        let run = 0;
        while (source[pos + run] === "'") run += 1;
        pos += run;
        return;
      }
      pos += 1;
    }
    fail();
  };

  const parseScalar = () => {
    const begin = pos;
    while (pos < len && !isScalarDelimiter(source[pos])) pos += 1;
    let token = source.slice(begin, pos);
    if (token === '') fail();
    // TOML permits a space between a date and time in a local/offset datetime.
    if (TOML_DATE_RE.test(token) && pos < len && source[pos] === ' ') {
      const rest = source.slice(pos);
      const match = rest.match(
        /^ (\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?)/,
      );
      if (match) {
        const after = pos + match[0].length;
        if (after >= len || isScalarDelimiter(source[after])) {
          token += ` ${match[1]}`;
          pos = after;
        }
      }
    }
    if (!isValidTomlScalar(token)) fail();
  };

  let parseValue;

  const parseArray = () => {
    stack.push('[');
    pos += 1;
    for (;;) {
      skipArrayTrivia();
      if (pos >= len) fail();
      const ch = source[pos];
      if (ch === ']') {
        closeBracket(']');
        pos += 1;
        return;
      }
      if (ch === '}') {
        closeBracket('}');
        fail();
      }
      parseValue();
      skipArrayTrivia();
      if (pos >= len) fail();
      const sep = source[pos];
      if (sep === ',') {
        pos += 1;
        continue;
      }
      if (sep === ']') {
        closeBracket(']');
        pos += 1;
        return;
      }
      if (sep === '}') {
        closeBracket('}');
        fail();
      }
      fail();
    }
  };

  const parseInlineKey = () => {
    for (;;) {
      skipInlineWs();
      if (pos >= len) fail();
      const ch = source[pos];
      if (ch === '"') parseBasicString();
      else if (ch === "'") parseLiteralString();
      else if (isBareKeyChar(ch)) {
        while (pos < len && isBareKeyChar(source[pos])) pos += 1;
      } else {
        fail();
      }
      skipInlineWs();
      if (pos < len && source[pos] === '.') {
        pos += 1;
        continue;
      }
      return;
    }
  };

  const parseInlineTable = () => {
    stack.push('{');
    pos += 1;
    skipInlineWs();
    if (pos >= len) fail();
    if (source[pos] === '}') {
      closeBracket('}');
      pos += 1;
      return;
    }
    for (;;) {
      skipInlineWs();
      if (pos >= len) fail();
      const ch = source[pos];
      if (ch === ']') {
        closeBracket(']');
        fail();
      }
      parseInlineKey();
      if (source[pos] !== '=') fail();
      pos += 1;
      skipInlineWs();
      if (pos >= len) fail();
      parseValue();
      skipInlineWs();
      if (pos >= len) fail();
      const sep = source[pos];
      if (sep === ',') {
        pos += 1;
        skipInlineWs();
        if (pos >= len || source[pos] === '}') fail();
        continue;
      }
      if (sep === '}') {
        closeBracket('}');
        pos += 1;
        return;
      }
      if (sep === ']') {
        closeBracket(']');
        fail();
      }
      fail();
    }
  };

  parseValue = () => {
    if (pos >= len) fail();
    const ch = source[pos];
    if (ch === '"') {
      if (source.startsWith('"""', pos)) parseMultilineBasic();
      else parseBasicString();
      return;
    }
    if (ch === "'") {
      if (source.startsWith("'''", pos)) parseMultilineLiteral();
      else parseLiteralString();
      return;
    }
    if (ch === '[') {
      parseArray();
      return;
    }
    if (ch === '{') {
      parseInlineTable();
      return;
    }
    if (ch === ']' || ch === '}') {
      closeBracket(ch);
      fail();
    }
    parseScalar();
  };

  skipInlineWs();
  if (
    pos >= len ||
    source[pos] === '\n' ||
    source[pos] === '\r' ||
    source[pos] === '#'
  ) {
    fail();
  }
  parseValue();
  if (stack.length !== 0) fail();
  skipInlineWs();
  if (pos < len && source[pos] === '#') {
    while (pos < len && source[pos] !== '\n' && source[pos] !== '\r') pos += 1;
  }
  if (pos < len && source[pos] !== '\n' && source[pos] !== '\r') fail();
  return pos;
}

function isConflictingTomlPath(keyPath) {
  if (!Array.isArray(keyPath) || keyPath.length === 0) return false;
  if (keyPath.length === 1 && keyPath[0] === TOML_CONTAINER_KEY) return true;
  return (
    keyPath.length >= 2 &&
    keyPath[0] === TOML_CONTAINER_KEY &&
    keyPath[1] === TOML_SERVER_KEY
  );
}

function scanToml(text) {
  const lines = splitLinesWithOffsets(text);
  let currentPath = [];
  const blocks = [];
  let openBlock = null;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const clean = line.raw.endsWith('\r') ? line.raw.slice(0, -1) : line.raw;

    const lead = clean.search(/[^ \t]/);
    if (lead === -1 || clean[lead] === '#') continue;

    if (clean[lead] === '[') {
      if (openBlock !== null) {
        blocks.push({
          start: openBlock.start,
          end: idx,
          startOffset: lines[openBlock.start].start,
          endOffset: line.start,
        });
        openBlock = null;
      }
      const parsed = parseTomlHeader(clean);
      if (parsed.error) {
        throw new SetupError(
          'INVALID_CLIENT_CONFIG',
          `Malformed TOML header syntax at line ${idx + 1}.`,
        );
      }
      if (CANONICAL_HEADER_PATTERN.test(clean)) {
        openBlock = { start: idx };
        currentPath = parsed.path;
        continue;
      }
      if (isConflictingTomlPath(parsed.path)) {
        throw new SetupError(
          'MCP_SERVER_EXISTS',
          `Existing mcp_servers declaration at line ${idx + 1} conflicts with the managed [mcp_servers.agent-lark-ui] table.`,
        );
      }
      currentPath = parsed.path;
      continue;
    }

    const parsed = parseTomlAssignment(clean);
    if (parsed.error) {
      throw new SetupError(
        'INVALID_CLIENT_CONFIG',
        `Malformed TOML key syntax at line ${idx + 1}.`,
      );
    }
    if (openBlock === null) {
      const absolutePath = [...currentPath, ...parsed.path];
      if (isConflictingTomlPath(absolutePath)) {
        throw new SetupError(
          'MCP_SERVER_EXISTS',
          `Existing mcp_servers declaration at line ${idx + 1} conflicts with the managed [mcp_servers.agent-lark-ui] table.`,
        );
      }
    }

    let endPos;
    try {
      endPos = parseTomlValueAt(text, line.start + parsed.valueOffset);
    } catch (error) {
      if (error instanceof Error && error.message === 'TOML_VALUE_SYNTAX') {
        throw new SetupError(
          'INVALID_CLIENT_CONFIG',
          `Malformed TOML value syntax at line ${idx + 1}.`,
        );
      }
      throw error;
    }
    let lastLineIndex = idx;
    while (
      lastLineIndex + 1 < lines.length &&
      lines[lastLineIndex + 1].start <= endPos
    ) {
      lastLineIndex += 1;
    }
    idx = lastLineIndex;
  }

  if (openBlock !== null) {
    blocks.push({
      start: openBlock.start,
      end: lines.length,
      startOffset: lines[openBlock.start].start,
      endOffset: text.length,
    });
  }
  return { blocks };
}

function buildCodexBlock(command, envFile) {
  return [
    '[mcp_servers.agent-lark-ui]',
    `command = ${JSON.stringify(command)}`,
    'args = []',
    `env = { AGENT_ENV_FILE = ${JSON.stringify(envFile)} }`,
  ].join('\n');
}

function normalizeBlock(text) {
  return String(text)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .trim();
}

function readConfigText(target) {
  try {
    return fs.readFileSync(target, 'utf8');
  } catch (error) {
    throw new SetupError(
      'IO_ERROR',
      `cannot read ${target}: ${oneLine(error?.message ?? error)}`,
    );
  }
}

function planCodex({ target, exists, command, envFile, force }) {
  const block = buildCodexBlock(command, envFile);
  if (!exists) {
    return {
      status: 'configured',
      changed: true,
      content: `${block}\n`,
      existing: false,
    };
  }
  const original = readConfigText(target);
  const scan = scanToml(original);
  if (scan.blocks.length > 1) {
    throw new SetupError(
      'MCP_SERVER_EXISTS',
      'Multiple [mcp_servers.agent-lark-ui] tables exist; refusing to modify.',
    );
  }
  if (scan.blocks.length === 1) {
    const info = scan.blocks[0];
    const existingBlock = original.slice(info.startOffset, info.endOffset);
    if (normalizeBlock(existingBlock) === normalizeBlock(block)) {
      return {
        status: 'already_configured',
        changed: false,
        content: original,
        existing: true,
      };
    }
    if (!force) {
      throw new SetupError(
        'MCP_SERVER_EXISTS',
        `Existing [mcp_servers.agent-lark-ui] block differs in ${target}; use --force to replace it.`,
      );
    }
    const content =
      original.slice(0, info.startOffset) +
      `${block}\n` +
      original.slice(info.endOffset);
    return { status: 'configured', changed: true, content, existing: true };
  }
  let prefix = original;
  if (prefix !== '') {
    if (!prefix.endsWith('\n')) prefix += '\n';
    prefix += '\n';
  }
  return {
    status: 'configured',
    changed: true,
    content: `${prefix}${block}\n`,
    existing: true,
  };
}

function planJson({ target, exists, desiredEntry, force }) {
  if (!exists) {
    const obj = { mcpServers: { [SERVER_KEY]: desiredEntry } };
    return {
      status: 'configured',
      changed: true,
      content: `${JSON.stringify(obj, null, 2)}\n`,
      existing: false,
    };
  }
  const original = readConfigText(target);
  let parsed;
  try {
    parsed = JSON.parse(original);
  } catch {
    throw new SetupError(
      'INVALID_CLIENT_CONFIG',
      `Invalid JSON in client config: ${target}`,
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SetupError(
      'INVALID_CLIENT_CONFIG',
      `Client config root must be a JSON object: ${target}`,
    );
  }
  if (Object.prototype.hasOwnProperty.call(parsed, 'mcpServers')) {
    const servers = parsed.mcpServers;
    if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) {
      throw new SetupError(
        'INVALID_CLIENT_CONFIG',
        `Client config mcpServers must be a JSON object: ${target}`,
      );
    }
  } else {
    parsed.mcpServers = {};
  }
  const servers = parsed.mcpServers;
  if (Object.prototype.hasOwnProperty.call(servers, SERVER_KEY)) {
    if (isDeepStrictEqual(servers[SERVER_KEY], desiredEntry)) {
      return {
        status: 'already_configured',
        changed: false,
        content: original,
        existing: true,
      };
    }
    if (!force) {
      throw new SetupError(
        'MCP_SERVER_EXISTS',
        `Existing mcpServers.${SERVER_KEY} entry differs in ${target}; use --force to replace it.`,
      );
    }
    servers[SERVER_KEY] = desiredEntry;
  } else {
    servers[SERVER_KEY] = desiredEntry;
  }
  return {
    status: 'configured',
    changed: true,
    content: `${JSON.stringify(parsed, null, 2)}\n`,
    existing: true,
  };
}

// ── Skill source enumeration and copy (§6.6) ───────────────────────────────

function isWithin(parentReal, candidateReal) {
  return (
    candidateReal === parentReal ||
    candidateReal.startsWith(parentReal + path.sep)
  );
}

function planSkill({ packageRoot, skillDest }) {
  const sourceDir = path.resolve(packageRoot, 'skills', 'agent-lark-ui');
  let sourceStat;
  try {
    sourceStat = fs.lstatSync(sourceDir);
  } catch {
    throw new SetupError('IO_ERROR', `Skill source is missing: ${sourceDir}`);
  }
  if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) {
    throw new SetupError('IO_ERROR', `Skill source is invalid: ${sourceDir}`);
  }
  const realSource = fs.realpathSync(sourceDir);

  const checkRegularFile = (abs, label) => {
    let stat;
    try {
      stat = fs.lstatSync(abs);
    } catch {
      throw new SetupError('IO_ERROR', `${label} is missing: ${abs}`);
    }
    if (stat.isSymbolicLink()) {
      throw new SetupError('IO_ERROR', `Skill source contains a symlink: ${abs}`);
    }
    if (!stat.isFile()) {
      throw new SetupError('IO_ERROR', `${label} is not a regular file: ${abs}`);
    }
    const real = fs.realpathSync(abs);
    if (!isWithin(realSource, real)) {
      throw new SetupError('IO_ERROR', `Skill source path escapes package source: ${abs}`);
    }
  };

  const skillMd = path.join(sourceDir, 'SKILL.md');
  checkRegularFile(skillMd, 'SKILL.md');

  const refsDir = path.join(sourceDir, 'references');
  let refsStat;
  try {
    refsStat = fs.lstatSync(refsDir);
  } catch {
    throw new SetupError('IO_ERROR', `Skill source references directory is missing: ${refsDir}`);
  }
  if (refsStat.isSymbolicLink() || !refsStat.isDirectory()) {
    throw new SetupError('IO_ERROR', `Skill source references directory is invalid: ${refsDir}`);
  }
  const realRefs = fs.realpathSync(refsDir);
  if (!isWithin(realSource, realRefs)) {
    throw new SetupError('IO_ERROR', 'Skill source references directory escapes package source');
  }

  const files = [{ rel: 'SKILL.md', abs: skillMd }];
  for (const name of fs.readdirSync(refsDir).sort()) {
    const abs = path.join(refsDir, name);
    let stat;
    try {
      stat = fs.lstatSync(abs);
    } catch {
      throw new SetupError('IO_ERROR', `Cannot inspect skill source entry: ${abs}`);
    }
    if (stat.isSymbolicLink()) {
      throw new SetupError('IO_ERROR', `Skill source contains a symlink: ${abs}`);
    }
    if (!name.endsWith('.json')) continue;
    if (!stat.isFile()) {
      throw new SetupError('IO_ERROR', `Skill source entry is not a regular file: ${abs}`);
    }
    const real = fs.realpathSync(abs);
    if (!isWithin(realSource, real)) {
      throw new SetupError('IO_ERROR', `Skill source path escapes package source: ${abs}`);
    }
    files.push({ rel: `references/${name}`, abs });
  }

  const copies = files.map((file) => ({
    from: path.relative(packageRoot, file.abs).split(path.sep).join('/'),
    to: path.join(skillDest, ...file.rel.split('/')),
    rel: file.rel,
    abs: file.abs,
  }));
  return { copies };
}

function writeFileAtomic(targetPath, data, mode) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(
    dir,
    `.${path.basename(targetPath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, data);
    try {
      fs.fchmodSync(fd, mode);
    } catch {
      fs.chmodSync(tmp, mode);
    }
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, targetPath);
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      // temp file may not exist
    }
    throw error;
  }
}

function createBackup(target, originalBuffer) {
  const bak = `${target}.bak`;
  if (fs.existsSync(bak)) return null;
  let mode = 0o600;
  try {
    mode = fs.statSync(target).mode & 0o777;
  } catch {
    mode = 0o600;
  }
  try {
    fs.writeFileSync(bak, originalBuffer, { flag: 'wx', mode });
    fs.chmodSync(bak, mode);
    return bak;
  } catch (error) {
    if (error?.code === 'EEXIST') return null;
    throw new SetupError(
      'IO_ERROR',
      `cannot create backup ${bak}: ${oneLine(error?.message ?? error)}`,
    );
  }
}

function applyConfigWrite({ target, plan, exists }) {
  let backupPath = null;
  let existingMode = 0o600;
  let originalBuffer = null;
  if (exists) {
    try {
      originalBuffer = fs.readFileSync(target);
      existingMode = fs.statSync(target).mode & 0o777;
    } catch (error) {
      throw new SetupError(
        'IO_ERROR',
        `cannot inspect ${target}: ${oneLine(error?.message ?? error)}`,
      );
    }
    backupPath = createBackup(target, originalBuffer);
  }
  try {
    writeFileAtomic(target, plan.content, exists ? existingMode : 0o600);
  } catch (error) {
    throw new SetupError(
      'IO_ERROR',
      `cannot write ${target}: ${oneLine(error?.message ?? error)}`,
    );
  }
  return backupPath;
}

function lstatSkillPath(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new SetupError(
      'IO_ERROR',
      `cannot inspect skill destination ${targetPath}: ${oneLine(error?.message ?? error)}`,
    );
  }
}

function assertSkillDirectoryPath(dirPath) {
  const resolved = path.resolve(dirPath);
  let current = resolved;
  let stat = lstatSkillPath(current);
  if (stat === null) {
    // Walk up to the nearest existing ancestor so a planned copy into a path
    // under a regular file or symlink fails closed during the plan phase.
    for (;;) {
      const parent = path.dirname(current);
      if (parent === current) return;
      current = parent;
      stat = lstatSkillPath(current);
      if (stat !== null) break;
    }
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new SetupError(
      'IO_ERROR',
      `skill destination is not a directory: ${current}`,
    );
  }
}

function validateSkillDestination(skillDest, skillPlan) {
  const dirs = [path.resolve(skillDest)];
  for (const copy of skillPlan.copies) {
    const dir = path.dirname(copy.to);
    if (!dirs.includes(dir)) dirs.push(dir);
  }
  for (const dir of dirs) {
    assertSkillDirectoryPath(dir);
    const parent = path.dirname(dir);
    if (parent !== dir) {
      const parentStat = lstatSkillPath(parent);
      if (
        parentStat !== null &&
        (parentStat.isSymbolicLink() || !parentStat.isDirectory())
      ) {
        throw new SetupError(
          'IO_ERROR',
          `skill destination is not a directory: ${parent}`,
        );
      }
    }
  }
}

function ensureDestinationDirectory(dirPath) {
  let stat;
  try {
    stat = fs.lstatSync(dirPath);
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw new SetupError(
        'IO_ERROR',
        `cannot inspect skill destination ${dirPath}: ${oneLine(error?.message ?? error)}`,
      );
    }
    try {
      fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    } catch (mkdirError) {
      throw new SetupError(
        'IO_ERROR',
        `cannot create skill destination ${dirPath}: ${oneLine(mkdirError?.message ?? mkdirError)}`,
      );
    }
    return;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new SetupError(
      'IO_ERROR',
      `skill destination is not a directory: ${dirPath}`,
    );
  }
}

function applySkillCopies(skillPlan, skillDest) {
  ensureDestinationDirectory(skillDest);
  for (const copy of skillPlan.copies) {
    const destDir = path.dirname(copy.to);
    ensureDestinationDirectory(destDir);
    let data;
    let mode = 0o644;
    try {
      data = fs.readFileSync(copy.abs);
      mode = fs.statSync(copy.abs).mode & 0o777;
    } catch (error) {
      throw new SetupError(
        'IO_ERROR',
        `cannot read skill file ${copy.abs}: ${oneLine(error?.message ?? error)}`,
      );
    }
    try {
      writeFileAtomic(copy.to, data, mode);
    } catch (error) {
      throw new SetupError(
        'IO_ERROR',
        `cannot write skill file ${copy.to}: ${oneLine(error?.message ?? error)}`,
      );
    }
  }
}

// ── Main command ───────────────────────────────────────────────────────────

/**
 * Run the setup command.
 *
 * @param {string[]} [argv]
 * @param {object} [io] injectable streams, env, cwd, homeDir, packageRoot
 * @returns {Promise<number>} exit code
 */
export async function runSetup(argv = [], io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const wantsJson = argv.includes('--json');

  try {
    const options = parseSetupArgs(argv);
    if (options.help) {
      stdout.write(USAGE);
      return 0;
    }

    const env = io.env ?? process.env;
    const cwd = io.cwd ?? process.cwd();
    const packageRoot = io.packageRoot ?? PACKAGE_ROOT;
    const existsSync = io.existsSync ?? fs.existsSync;
    const homeDir = io.homeDir ?? (String(env.HOME ?? '').trim() || os.homedir());
    const codexHomeRaw = String(env.CODEX_HOME ?? '').trim();
    const codexHome =
      codexHomeRaw !== ''
        ? path.resolve(cwd, codexHomeRaw)
        : path.join(homeDir, '.codex');

    const envFile = resolveSetupEnvFile({
      explicitPath: options.envFile,
      env,
      cwd,
      packageRoot,
      existsSync,
    });
    const command =
      options.command !== undefined
        ? options.command
        : path.resolve(packageRoot, 'bin', 'agent-lark-mcp.mjs');
    if (CONTROL_PATTERN.test(command)) {
      throw new SetupError('USAGE_ERROR', 'command must not contain control characters');
    }

    let target;
    if (options.out !== undefined) {
      target = path.resolve(cwd, options.out);
    } else if (options.client === 'codex') {
      target = path.join(codexHome, 'config.toml');
    } else if (options.client === 'claude') {
      target = path.join(cwd, '.mcp.json');
    } else {
      target = path.join(homeDir, '.cursor', 'mcp.json');
    }

    const defaultSkillDest =
      options.client === 'codex'
        ? path.join(codexHome, 'skills', 'agent-lark-ui')
        : options.client === 'claude'
          ? path.join(homeDir, '.claude', 'skills', 'agent-lark-ui')
          : path.join(homeDir, '.cursor', 'skills', 'agent-lark-ui');
    const skillDest =
      options.skillDir !== undefined
        ? path.resolve(cwd, options.skillDir)
        : defaultSkillDest;
    if (CONTROL_PATTERN.test(skillDest)) {
      throw new SetupError('USAGE_ERROR', 'skill directory must not contain control characters');
    }

    const exists = Boolean(existsSync(target));
    const desiredEntry = {
      command,
      args: [],
      env: { AGENT_ENV_FILE: envFile },
    };

    const plan =
      options.client === 'codex'
        ? planCodex({
            target,
            exists,
            command,
            envFile,
            force: options.force,
          })
        : planJson({
            target,
            exists,
            desiredEntry,
            force: options.force,
          });

    const skillPlan = options.installSkill
      ? planSkill({ packageRoot, skillDest })
      : null;
    if (skillPlan) {
      validateSkillDestination(skillDest, skillPlan);
    }
    const skillFiles = skillPlan ? skillPlan.copies.map((copy) => copy.rel) : [];
    const skillCopies = skillPlan
      ? skillPlan.copies.map((copy) => ({ from: copy.from, to: copy.to }))
      : [];

    if (options.dryRun) {
      const status = plan.changed ? 'dry_run' : 'already_configured';
      const backupPath =
        plan.changed && exists && !existsSync(`${target}.bak`)
          ? `${target}.bak`
          : null;
      if (wantsJson) {
        const payload = {
          ok: true,
          client: options.client,
          status,
          dry_run: true,
          config_path: target,
          config_changed: plan.changed,
          backup_path: backupPath,
          skill_path: options.installSkill ? skillDest : null,
          skill_files: skillFiles,
          mcp_command: command,
        };
        if (options.installSkill) payload.skill_copies = skillCopies;
        stdout.write(`${JSON.stringify(payload)}\n`);
      } else {
        if (plan.changed) {
          stdout.write(`dry_run ${target}\n`);
          stdout.write(plan.content.endsWith('\n') ? plan.content : `${plan.content}\n`);
        } else {
          stdout.write(`already_configured ${target} (dry run; no changes)\n`);
        }
        if (options.client === 'claude') {
          stdout.write(
            `claude mcp add --transport stdio agent-lark-ui -e AGENT_ENV_FILE=${envFile} -- ${command}\n`,
          );
        }
        if (options.installSkill) {
          stdout.write(`skill ${skillDest} (${skillCopies.length} file(s))\n`);
          for (const copy of skillCopies) {
            stdout.write(`copy ${copy.from} -> ${copy.to}\n`);
          }
        }
      }
      return 0;
    }

    let backupPath = null;
    if (plan.changed) {
      backupPath = applyConfigWrite({ target, plan, exists });
    }
    if (options.installSkill) {
      applySkillCopies(skillPlan, skillDest);
    }

    if (wantsJson) {
      stdout.write(
        `${JSON.stringify({
          ok: true,
          client: options.client,
          status: plan.status,
          dry_run: false,
          config_path: target,
          config_changed: plan.changed,
          backup_path: backupPath,
          skill_path: options.installSkill ? skillDest : null,
          skill_files: skillFiles,
          mcp_command: command,
        })}\n`,
      );
    } else {
      stdout.write(`${plan.status} ${target}\n`);
      if (options.client === 'claude') {
        stdout.write(
          `claude mcp add --transport stdio agent-lark-ui -e AGENT_ENV_FILE=${envFile} -- ${command}\n`,
        );
      }
      if (options.installSkill) {
        stdout.write(
          `installed skill: ${skillDest} (${skillFiles.length} file(s))\n`,
        );
      }
    }
    return 0;
  } catch (error) {
    if (error instanceof SetupError) {
      if (wantsJson) {
        stdout.write(
          `${JSON.stringify({ ok: false, code: error.code, message: error.message })}\n`,
        );
      } else {
        stderr.write(`agent-lark-ui setup: ${error.message}\n`);
        if (error.code === 'USAGE_ERROR') {
          stderr.write('Run with --help for usage.\n');
        }
      }
      return exitCodeFor(error.code);
    }
    throw error;
  }
}
