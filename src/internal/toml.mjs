/**
 * Zero-dependency key-path-aware TOML scanner and value syntax validator.
 *
 * Package-private internal leaf module (zero imports from `src/`).
 * Used by `agent-lark-ui setup --client codex` to safely locate and validate
 * `[mcp_servers.agent-lark-ui]` blocks while rejecting malformed TOML or
 * conflicting table/dotted-key declarations.
 */

export const DEFAULT_TOML_CONTAINER_KEY = 'mcp_servers';
export const DEFAULT_TOML_SERVER_KEY = 'agent-lark-ui';
export const DEFAULT_CANONICAL_HEADER_PATTERN = /^\s*\[mcp_servers\.agent-lark-ui\]\s*(#.*)?$/;

const TOML_DATE_RE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
const TOML_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.[0-9]+)?$/;
const TOML_DATETIME_RE =
  /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])[Tt ](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.[0-9]+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/;
const TOML_DECIMAL_INT_RE = /^[+-]?(?:0|[1-9](?:_?[0-9])*)$/;
const TOML_PREFIX_INT_RE = /^(?:0x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*)$/;
const TOML_FLOAT_RE =
  /^[+-]?(?:inf|nan|(?:0|[1-9](?:_?[0-9])*)(?:\.[0-9](?:_?[0-9])*)?(?:[eE][+-]?[0-9](?:_?[0-9])*)?)$/;

export class TomlScanError extends Error {
  /**
   * @param {'INVALID_CLIENT_CONFIG' | 'MCP_SERVER_EXISTS'} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'TomlScanError';
    this.code = code;
  }
}

export function splitLinesWithOffsets(text) {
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

export function parseKeyPath(input, startPos) {
  let pos = startPos;
  const len = input.length;
  const skipWs = () => {
    while (pos < len && (input[pos] === ' ' || input[pos] === '\t')) pos += 1;
  };
  const keyPath = [];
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
      keyPath.push(value);
    } else if (ch === "'") {
      pos += 1;
      const close = input.indexOf("'", pos);
      if (close === -1) return { error: true };
      keyPath.push(input.slice(pos, close));
      pos = close + 1;
    } else if (isBareKeyChar(ch)) {
      let end = pos + 1;
      while (end < len && isBareKeyChar(input[end])) end += 1;
      keyPath.push(input.slice(pos, end));
      pos = end;
    } else {
      return { error: true };
    }
    skipWs();
    if (pos < len && input[pos] === '.') {
      pos += 1;
      continue;
    }
    return { path: keyPath, pos };
  }
}

export function parseTomlHeader(cleanLine) {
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

export function parseTomlAssignment(cleanLine) {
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

export function isValidTomlScalar(token) {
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

export function parseTomlValueAt(source, startIndex) {
  let pos = startIndex;
  const len = source.length;
  const stack = [];

  const isInlineWs = (ch) => ch === ' ' || ch === '\t';
  const isScalarDelimiter = (ch) =>
    ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '#' || ch === ',' || ch === ']' || ch === '}';
  const fail = () => {
    throw new Error('TOML_VALUE_SYNTAX');
  };
  const skipInlineWs = () => {
    while (pos < len && isInlineWs(source[pos])) pos += 1;
  };
  const skipArrayTrivia = () => {
    for (;;) {
      while (pos < len && (isInlineWs(source[pos]) || source[pos] === '\n' || source[pos] === '\r')) {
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
    if (TOML_DATE_RE.test(token) && pos < len && source[pos] === ' ') {
      const rest = source.slice(pos);
      const match = rest.match(/^ (\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?)/);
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
  if (pos >= len || source[pos] === '\n' || source[pos] === '\r' || source[pos] === '#') {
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

export function isConflictingTomlPath(
  keyPath,
  { containerKey = DEFAULT_TOML_CONTAINER_KEY, serverKey = DEFAULT_TOML_SERVER_KEY } = {},
) {
  if (!Array.isArray(keyPath) || keyPath.length === 0) return false;
  if (keyPath.length === 1 && keyPath[0] === containerKey) return true;
  return keyPath.length >= 2 && keyPath[0] === containerKey && keyPath[1] === serverKey;
}

/**
 * Scan a TOML document for canonical managed table blocks while validating
 * headers, assignments, values, and conflicting key paths.
 *
 * @param {string} text
 * @param {{
 *   containerKey?: string,
 *   serverKey?: string,
 *   canonicalHeaderPattern?: RegExp,
 * }} [options]
 * @returns {{ blocks: Array<{ start: number, end: number, startOffset: number, endOffset: number }> }}
 */
export function scanToml(
  text,
  {
    containerKey = DEFAULT_TOML_CONTAINER_KEY,
    serverKey = DEFAULT_TOML_SERVER_KEY,
    canonicalHeaderPattern = DEFAULT_CANONICAL_HEADER_PATTERN,
  } = {},
) {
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
        throw new TomlScanError('INVALID_CLIENT_CONFIG', `Malformed TOML header syntax at line ${idx + 1}.`);
      }
      if (canonicalHeaderPattern.test(clean)) {
        openBlock = { start: idx };
        currentPath = parsed.path;
        continue;
      }
      if (isConflictingTomlPath(parsed.path, { containerKey, serverKey })) {
        throw new TomlScanError(
          'MCP_SERVER_EXISTS',
          `Existing ${containerKey} declaration at line ${idx + 1} conflicts with the managed [${containerKey}.${serverKey}] table.`,
        );
      }
      currentPath = parsed.path;
      continue;
    }

    const parsed = parseTomlAssignment(clean);
    if (parsed.error) {
      throw new TomlScanError('INVALID_CLIENT_CONFIG', `Malformed TOML key syntax at line ${idx + 1}.`);
    }
    if (openBlock === null) {
      const absolutePath = [...currentPath, ...parsed.path];
      if (isConflictingTomlPath(absolutePath, { containerKey, serverKey })) {
        throw new TomlScanError(
          'MCP_SERVER_EXISTS',
          `Existing ${containerKey} declaration at line ${idx + 1} conflicts with the managed [${containerKey}.${serverKey}] table.`,
        );
      }
    }

    let endPos;
    try {
      endPos = parseTomlValueAt(text, line.start + parsed.valueOffset);
    } catch (error) {
      if (error instanceof Error && error.message === 'TOML_VALUE_SYNTAX') {
        throw new TomlScanError('INVALID_CLIENT_CONFIG', `Malformed TOML value syntax at line ${idx + 1}.`);
      }
      throw error;
    }
    let lastLineIndex = idx;
    while (lastLineIndex + 1 < lines.length && lines[lastLineIndex + 1].start <= endPos) {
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
