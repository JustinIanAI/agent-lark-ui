const DEFAULT_MAX_DEPTH = 32;
const HARD_MAX_DEPTH = 512;
const FORBIDDEN_KEYS = Object.freeze(['__proto__', 'constructor', 'prototype']);
const SAFE_SEGMENT_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

const SIMPLE_ESCAPES = Object.freeze({
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
});

function isForbiddenKey(key) {
  return key === FORBIDDEN_KEYS[0] || key === FORBIDDEN_KEYS[1] || key === FORBIDDEN_KEYS[2];
}

function memberPath(base, key) {
  return SAFE_SEGMENT_RE.test(key) ? `${base}.${key}` : `${base}.[?]`;
}

function indexPath(base, index) {
  return `${base}[${index}]`;
}

function makeError(code, field, why) {
  return { __strictJsonError: true, code, field, why };
}

class StrictJsonParser {
  constructor(text, maxDepth) {
    this.text = text;
    this.length = text.length;
    this.pos = 0;
    this.maxDepth = maxDepth;
  }

  fail(code, field, why) {
    throw makeError(code, field, why);
  }

  skipWhitespace() {
    const text = this.text;
    let pos = this.pos;
    while (pos < this.length) {
      const code = text.charCodeAt(pos);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
        pos += 1;
      } else {
        break;
      }
    }
    this.pos = pos;
  }

  parseValue(depth, path) {
    this.skipWhitespace();
    if (this.pos >= this.length) {
      this.fail('INVALID_JSON', path, 'unexpected end of JSON input');
    }
    const code = this.text.charCodeAt(this.pos);
    if (code === 0x7b) {
      if (depth + 1 > this.maxDepth) {
        this.fail('MAX_DEPTH', path, 'maximum JSON depth exceeded');
      }
      return this.parseObject(depth + 1, path);
    }
    if (code === 0x5b) {
      if (depth + 1 > this.maxDepth) {
        this.fail('MAX_DEPTH', path, 'maximum JSON depth exceeded');
      }
      return this.parseArray(depth + 1, path);
    }
    if (code === 0x22) {
      return this.parseString(path);
    }
    if (code === 0x74) {
      this.parseLiteral('true', path);
      return true;
    }
    if (code === 0x66) {
      this.parseLiteral('false', path);
      return false;
    }
    if (code === 0x6e) {
      this.parseLiteral('null', path);
      return null;
    }
    if (code === 0x2d || (code >= 0x30 && code <= 0x39)) {
      return this.parseNumber(path);
    }
    this.fail('INVALID_JSON', path, 'unexpected token in JSON input');
  }

  parseLiteral(word, path) {
    for (let i = 0; i < word.length; i += 1) {
      if (this.text.charCodeAt(this.pos + i) !== word.charCodeAt(i)) {
        this.fail('INVALID_JSON', path, 'invalid literal in JSON input');
      }
    }
    this.pos += word.length;
  }

  parseHex4(path) {
    let value = 0;
    for (let i = 0; i < 4; i += 1) {
      const pos = this.pos + i;
      if (pos >= this.length) {
        return -1;
      }
      const code = this.text.charCodeAt(pos);
      let digit;
      if (code >= 0x30 && code <= 0x39) {
        digit = code - 0x30;
      } else if (code >= 0x41 && code <= 0x46) {
        digit = code - 0x41 + 10;
      } else if (code >= 0x61 && code <= 0x66) {
        digit = code - 0x61 + 10;
      } else {
        return -1;
      }
      value = value * 16 + digit;
    }
    return value;
  }

  parseString(path) {
    const text = this.text;
    let pos = this.pos + 1;
    const chunks = [];
    let chunkStart = pos;
    while (pos < this.length) {
      const code = text.charCodeAt(pos);
      if (code === 0x22) {
        if (chunkStart < pos) {
          chunks.push(text.slice(chunkStart, pos));
        }
        this.pos = pos + 1;
        return chunks.join('');
      }
      if (code === 0x5c) {
        if (chunkStart < pos) {
          chunks.push(text.slice(chunkStart, pos));
        }
        pos += 1;
        if (pos >= this.length) {
          this.fail('INVALID_JSON', path, 'unterminated string in JSON input');
        }
        const esc = text[pos];
        const simple = SIMPLE_ESCAPES[esc];
        if (typeof simple === 'string' && esc !== undefined) {
          chunks.push(simple);
          pos += 1;
          chunkStart = pos;
          continue;
        }
        if (esc !== 'u') {
          this.fail('INVALID_JSON', path, 'invalid string escape in JSON input');
        }
        this.pos = pos + 1;
        const unit = this.parseHex4(path);
        if (unit < 0) {
          this.fail('INVALID_JSON', path, 'invalid Unicode escape in JSON input');
        }
        pos = this.pos + 4;
        if (unit >= 0xd800 && unit <= 0xdbff) {
          if (text.charCodeAt(pos) !== 0x5c || text.charCodeAt(pos + 1) !== 0x75) {
            this.fail('INVALID_UNICODE', path, 'unpaired surrogate in JSON string');
          }
          this.pos = pos + 2;
          const low = this.parseHex4(path);
          if (low < 0) {
            this.fail('INVALID_JSON', path, 'invalid Unicode escape in JSON input');
          }
          if (low < 0xdc00 || low > 0xdfff) {
            this.fail('INVALID_UNICODE', path, 'unpaired surrogate in JSON string');
          }
          chunks.push(String.fromCharCode(unit, low));
          pos = this.pos + 4;
          this.pos = pos;
          chunkStart = pos;
          continue;
        }
        if (unit >= 0xdc00 && unit <= 0xdfff) {
          this.fail('INVALID_UNICODE', path, 'unpaired surrogate in JSON string');
        }
        chunks.push(String.fromCharCode(unit));
        this.pos = pos;
        chunkStart = pos;
        continue;
      }
      if (code < 0x20) {
        this.fail('INVALID_JSON', path, 'unescaped control character in JSON string');
      }
      if (code >= 0xd800 && code <= 0xdbff) {
        const low = text.charCodeAt(pos + 1);
        if (!(low >= 0xdc00 && low <= 0xdfff)) {
          this.fail('INVALID_UNICODE', path, 'unpaired surrogate in JSON string');
        }
        pos += 2;
        continue;
      }
      if (code >= 0xdc00 && code <= 0xdfff) {
        this.fail('INVALID_UNICODE', path, 'unpaired surrogate in JSON string');
      }
      pos += 1;
    }
    this.fail('INVALID_JSON', path, 'unterminated string in JSON input');
  }

  parseNumber(path) {
    const text = this.text;
    const start = this.pos;
    let pos = start;
    if (text.charCodeAt(pos) === 0x2d) {
      pos += 1;
    }
    if (pos >= this.length) {
      this.fail('INVALID_JSON', path, 'invalid number literal in JSON input');
    }
    const first = text.charCodeAt(pos);
    if (first === 0x30) {
      pos += 1;
      const next = text.charCodeAt(pos);
      if (next >= 0x30 && next <= 0x39) {
        this.fail('INVALID_JSON', path, 'leading zero in JSON number');
      }
    } else if (first >= 0x31 && first <= 0x39) {
      pos += 1;
      while (pos < this.length) {
        const c = text.charCodeAt(pos);
        if (c >= 0x30 && c <= 0x39) {
          pos += 1;
        } else {
          break;
        }
      }
    } else {
      this.fail('INVALID_JSON', path, 'invalid number literal in JSON input');
    }
    if (text.charCodeAt(pos) === 0x2e) {
      pos += 1;
      let digits = 0;
      while (pos < this.length) {
        const c = text.charCodeAt(pos);
        if (c >= 0x30 && c <= 0x39) {
          pos += 1;
          digits += 1;
        } else {
          break;
        }
      }
      if (digits === 0) {
        this.fail('INVALID_JSON', path, 'invalid number literal in JSON input');
      }
    }
    const exp = text.charCodeAt(pos);
    if (exp === 0x65 || exp === 0x45) {
      pos += 1;
      const sign = text.charCodeAt(pos);
      if (sign === 0x2b || sign === 0x2d) {
        pos += 1;
      }
      let digits = 0;
      while (pos < this.length) {
        const c = text.charCodeAt(pos);
        if (c >= 0x30 && c <= 0x39) {
          pos += 1;
          digits += 1;
        } else {
          break;
        }
      }
      if (digits === 0) {
        this.fail('INVALID_JSON', path, 'invalid number literal in JSON input');
      }
    }
    this.pos = pos;
    const value = Number(text.slice(start, pos));
    if (!Number.isFinite(value)) {
      this.fail('INVALID_JSON', path, 'JSON number is not finite');
    }
    return value;
  }

  parseObject(depth, path) {
    this.pos += 1;
    const result = Object.create(null);
    const seen = new Set();
    this.skipWhitespace();
    if (this.pos < this.length && this.text.charCodeAt(this.pos) === 0x7d) {
      this.pos += 1;
      return result;
    }
    while (true) {
      this.skipWhitespace();
      if (this.pos >= this.length) {
        this.fail('INVALID_JSON', path, 'unexpected end of JSON object');
      }
      if (this.text.charCodeAt(this.pos) !== 0x22) {
        this.fail('INVALID_JSON', path, 'expected quoted object key in JSON input');
      }
      const key = this.parseString(path);
      const childPath = memberPath(path, key);
      if (isForbiddenKey(key)) {
        this.fail('FORBIDDEN_KEY', childPath, 'forbidden object key in JSON input');
      }
      if (seen.has(key)) {
        this.fail('DUPLICATE_KEY', childPath, 'duplicate object key in JSON input');
      }
      seen.add(key);
      this.skipWhitespace();
      if (this.text.charCodeAt(this.pos) !== 0x3a) {
        this.fail('INVALID_JSON', childPath, 'expected colon after object key');
      }
      this.pos += 1;
      const value = this.parseValue(depth, childPath);
      result[key] = value;
      this.skipWhitespace();
      if (this.pos >= this.length) {
        this.fail('INVALID_JSON', path, 'unexpected end of JSON object');
      }
      const sep = this.text.charCodeAt(this.pos);
      if (sep === 0x7d) {
        this.pos += 1;
        return result;
      }
      if (sep !== 0x2c) {
        this.fail('INVALID_JSON', path, 'expected comma or closing brace in JSON object');
      }
      this.pos += 1;
      this.skipWhitespace();
      if (this.pos < this.length && this.text.charCodeAt(this.pos) === 0x7d) {
        this.fail('INVALID_JSON', path, 'trailing comma in JSON object');
      }
    }
  }

  parseArray(depth, path) {
    this.pos += 1;
    const result = [];
    this.skipWhitespace();
    if (this.pos < this.length && this.text.charCodeAt(this.pos) === 0x5d) {
      this.pos += 1;
      return result;
    }
    let index = 0;
    while (true) {
      const childPath = indexPath(path, index);
      const value = this.parseValue(depth, childPath);
      result.push(value);
      index += 1;
      this.skipWhitespace();
      if (this.pos >= this.length) {
        this.fail('INVALID_JSON', path, 'unexpected end of JSON array');
      }
      const sep = this.text.charCodeAt(this.pos);
      if (sep === 0x5d) {
        this.pos += 1;
        return result;
      }
      if (sep !== 0x2c) {
        this.fail('INVALID_JSON', path, 'expected comma or closing bracket in JSON array');
      }
      this.pos += 1;
      this.skipWhitespace();
      if (this.pos < this.length && this.text.charCodeAt(this.pos) === 0x5d) {
        this.fail('INVALID_JSON', path, 'trailing comma in JSON array');
      }
    }
  }
}

function normalizeMaxDepth(maxDepth) {
  if (!Number.isInteger(maxDepth) || maxDepth < 0) {
    return DEFAULT_MAX_DEPTH;
  }
  return Math.min(maxDepth, HARD_MAX_DEPTH);
}

export function parseStrictJson(text, options = {}) {
  if (typeof text !== 'string') {
    return {
      ok: false,
      code: 'INVALID_JSON',
      field: '$',
      why: 'JSON input must be a string',
    };
  }
  if (text.length > 0 && text.charCodeAt(0) === 0xfeff) {
    return {
      ok: false,
      code: 'INVALID_JSON',
      field: '$',
      why: 'UTF-8 BOM is not allowed',
    };
  }
  const maxDepth = normalizeMaxDepth(
    options && typeof options === 'object' && 'maxDepth' in options
      ? options.maxDepth
      : DEFAULT_MAX_DEPTH,
  );
  try {
    const parser = new StrictJsonParser(text, maxDepth);
    parser.skipWhitespace();
    if (parser.pos >= parser.length) {
      return {
        ok: false,
        code: 'INVALID_JSON',
        field: '$',
        why: 'JSON input is empty',
      };
    }
    const value = parser.parseValue(0, '$');
    parser.skipWhitespace();
    if (parser.pos < parser.length) {
      return {
        ok: false,
        code: 'INVALID_JSON',
        field: '$',
        why: 'trailing data after JSON value',
      };
    }
    return { ok: true, value };
  } catch (error) {
    if (error && error.__strictJsonError === true) {
      return {
        ok: false,
        code: error.code,
        field: error.field,
        why: error.why,
      };
    }
    return {
      ok: false,
      code: 'INVALID_JSON',
      field: '$',
      why: 'invalid JSON input',
    };
  }
}
