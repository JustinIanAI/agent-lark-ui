/**
 * External declarative template tokenization and placeholder interpolation.
 *
 * Linear-time `{{field}}` tokenizer and bounded leaf renderer with UX-005
 * pre-bound markdown folding support.
 */

import { FEISHU_CARD_V2_PROFILE } from '../im-capability.mjs';
import { normalizeMarkdownForCard } from '../markdown-normalize.mjs';
import { sanitizeTemplateText } from './sanitize.mjs';
import { errorEntry, normalizeMultiline } from './shared.mjs';

export const MAX_EXTERNAL_TEMPLATE_STRING_CHARS = 20_000;
export const MAX_EXTERNAL_PLACEHOLDERS_PER_STRING = 64;
export const MAX_EXTERNAL_RENDERED_CHARS = 262_144;

const PLACEHOLDER_NAME_RE = /^[a-z][a-z0-9_]{0,39}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
export const SINGLE_LINE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
export const MULTILINE_DISALLOWED_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

export function containsPlaceholder(value) {
  return typeof value === 'string' && (value.includes('{{') || value.includes('}}'));
}

export function tokenizeTemplate(raw, path, declaredNames, multiline, errors, secrets) {
  if (raw.length > MAX_EXTERNAL_TEMPLATE_STRING_CHARS) {
    errors.push(
      errorEntry(
        path,
        'INVALID_LENGTH',
        `must be at most ${MAX_EXTERNAL_TEMPLATE_STRING_CHARS} characters`,
        `Shorten the template string to at most ${MAX_EXTERNAL_TEMPLATE_STRING_CHARS} characters.`,
      ),
    );
    return null;
  }
  /** @type {any[]} */
  const tokens = [];
  let placeholderCount = 0;

  function pushLiteral(text) {
    if (text.length === 0) return true;
    let literal = sanitizeTemplateText(text, secrets);
    if (multiline) literal = normalizeMultiline(literal);
    const badControl = multiline ? MULTILINE_DISALLOWED_RE.test(literal) : SINGLE_LINE_CONTROL_RE.test(literal);
    if (badControl) {
      errors.push(
        errorEntry(
          path,
          'INVALID_CONTENT',
          'must not contain disallowed control characters',
          'Remove control characters from the template string.',
        ),
      );
      return false;
    }
    tokens.push(Object.freeze({ kind: 'literal', text: literal }));
    return true;
  }

  let cursor = 0;
  let literalStart = 0;
  while (cursor < raw.length) {
    if (raw.charCodeAt(cursor) === 0x7b && raw.charCodeAt(cursor + 1) === 0x7b) {
      if (!pushLiteral(raw.slice(literalStart, cursor))) return null;
      const close = raw.indexOf('}}', cursor + 2);
      if (close === -1) {
        errors.push(
          errorEntry(
            path,
            'INVALID_PLACEHOLDER_SYNTAX',
            'contains malformed placeholder syntax',
            'Use placeholders of the form {{field_name}}.',
          ),
        );
        return null;
      }
      const inner = raw.slice(cursor + 2, close);
      if (!PLACEHOLDER_NAME_RE.test(inner)) {
        errors.push(
          errorEntry(
            path,
            'INVALID_PLACEHOLDER_SYNTAX',
            'contains malformed placeholder syntax',
            'Use placeholders of the form {{field_name}} without spaces or extra braces.',
          ),
        );
        return null;
      }
      if (!declaredNames.has(inner)) {
        errors.push(
          errorEntry(
            path,
            'UNKNOWN_PLACEHOLDER',
            'references an undeclared field placeholder',
            'Reference only names declared in fields[].name.',
          ),
        );
        return null;
      }
      placeholderCount += 1;
      if (placeholderCount > MAX_EXTERNAL_PLACEHOLDERS_PER_STRING) {
        errors.push(
          errorEntry(
            path,
            'INVALID_LENGTH',
            `must contain at most ${MAX_EXTERNAL_PLACEHOLDERS_PER_STRING} placeholders`,
            `Reduce the number of placeholders to at most ${MAX_EXTERNAL_PLACEHOLDERS_PER_STRING}.`,
          ),
        );
        return null;
      }
      tokens.push(Object.freeze({ kind: 'field', name: inner }));
      cursor = close + 2;
      literalStart = cursor;
      continue;
    }
    if (raw.charCodeAt(cursor) === 0x7d && raw.charCodeAt(cursor + 1) === 0x7d) {
      errors.push(
        errorEntry(
          path,
          'INVALID_PLACEHOLDER_SYNTAX',
          'contains malformed placeholder syntax',
          'Remove stray "}}" or use placeholders of the form {{field_name}}.',
        ),
      );
      return null;
    }
    cursor += 1;
  }
  if (!pushLiteral(raw.slice(literalStart))) return null;

  let scrubbedLength = 0;
  for (const token of tokens) {
    if (token.kind === 'literal') scrubbedLength += token.text.length;
    else scrubbedLength += token.name.length + 4;
    if (scrubbedLength > MAX_EXTERNAL_TEMPLATE_STRING_CHARS) {
      errors.push(
        errorEntry(
          path,
          'INVALID_LENGTH',
          `must be at most ${MAX_EXTERNAL_TEMPLATE_STRING_CHARS} characters after sanitization`,
          `Shorten the template string to at most ${MAX_EXTERNAL_TEMPLATE_STRING_CHARS} characters.`,
        ),
      );
      return null;
    }
  }
  return tokens;
}

function addSaturated(current, amount, cap) {
  if (amount >= cap || current > cap - amount) return cap;
  return current + amount;
}

export function predictTokensLength(tokens, values, leafMax) {
  const limit = leafMax + 1;
  let total = 0;
  for (const token of tokens) {
    let tokenLength = 0;
    if (token.kind === 'literal') {
      tokenLength = token.text.length;
    } else {
      const value = values[token.name];
      if (typeof value === 'string') {
        tokenLength = value.length;
      } else if (Array.isArray(value)) {
        if (value.length > 0) {
          let listLength = 0;
          for (const item of value) {
            listLength = addSaturated(listLength, item.length + 2, limit);
            if (listLength >= limit) break;
          }
          if (listLength < limit) {
            listLength = addSaturated(listLength, value.length - 1, limit);
          }
          tokenLength = listLength;
        }
      }
    }
    total = addSaturated(total, tokenLength, limit);
    if (total > leafMax) return limit;
  }
  return total;
}

export function joinTokens(tokens, values) {
  const pieces = [];
  for (const token of tokens) {
    if (token.kind === 'literal') {
      pieces.push(token.text);
    } else {
      const value = values[token.name];
      if (typeof value === 'string') {
        pieces.push(value);
      } else if (Array.isArray(value)) {
        if (value.length === 0) pieces.push('');
        else pieces.push(value.map((item) => `- ${item}`).join('\n'));
      } else {
        pieces.push('');
      }
    }
  }
  return pieces.join('');
}

/**
 * True when the rendered leaf is a single oversized block that the UX-005
 * normalizer folds whole (one block over the budget folds into a
 * placeholder, short enough to pass the bound). Only a leaf dominated by
 * ONE string field value qualifies — list amplification and repeated
 * placeholders still fail closed (pre-existing budget behavior preserved).
 */
export function canFoldRendered(tokens, values, leafMax, _folded = [], profile = FEISHU_CARD_V2_PROFILE) {
  const fieldTokens = tokens.filter((token) => token.kind === 'field');
  if (fieldTokens.length !== 1) return false;
  const value = values[fieldTokens[0].name];
  if (typeof value !== 'string') return false;
  const rawValue = joinTokens(tokens, values);
  if (rawValue.length <= leafMax) return false;
  const localFolded = [];
  const normalized = normalizeMarkdownForCard(rawValue, {
    profile,
    warnings: [],
    folded: localFolded,
  });
  return localFolded.length === 1 && normalized.text.length <= leafMax && localFolded[0].content.length > leafMax;
}

/**
 * UX-005 block-markdown render (REQ-CU-015): the rendered leaf is
 * normalized BEFORE the MAX_BLOCK_MARKDOWN bound is enforced so an
 * oversized rendered block folds (placeholder + folded[] content) instead
 * of failing the template. Callers wire folded[] into collapsible_panel
 * elements downstream.
 */
export function renderBlockMarkdown(
  tokens,
  values,
  leafMax,
  path,
  state,
  _secrets,
  folded,
  profile = FEISHU_CARD_V2_PROFILE,
) {
  const predicted = predictTokensLength(tokens, values, leafMax);
  const remaining = MAX_EXTERNAL_RENDERED_CHARS - state.renderedTotal;
  if (predicted > remaining) {
    return {
      ok: false,
      error: errorEntry(
        path,
        'INVALID_LENGTH',
        'rendered output exceeds the maximum total rendered length',
        'Reduce template input text and list items so total rendered output stays within 262144 characters.',
      ),
    };
  }
  const rawValue = joinTokens(tokens, values);
  const normalized = normalizeMarkdownForCard(rawValue, {
    profile,
    folded,
  });
  if (predicted > leafMax && !canFoldRendered(tokens, values, leafMax, folded, profile)) {
    return {
      ok: false,
      error: errorEntry(
        path,
        'INVALID_LENGTH',
        `rendered value must be at most ${leafMax} characters`,
        `Shorten the input fields used in ${path} to stay within ${leafMax} characters.`,
      ),
    };
  }
  const value = normalized.text.trim();
  state.renderedTotal += value.length;
  return { ok: true, value };
}

export function renderTokensRaw(tokens, values, leafMax, path, state, secrets, mode) {
  const predicted = predictTokensLength(tokens, values, leafMax);
  const remaining = MAX_EXTERNAL_RENDERED_CHARS - state.renderedTotal;
  if (predicted > leafMax && !canFoldRendered(tokens, values, leafMax)) {
    return {
      ok: false,
      error: errorEntry(
        path,
        'INVALID_LENGTH',
        `rendered value must be at most ${leafMax} characters`,
        `Shorten the input fields used in ${path} to stay within ${leafMax} characters.`,
      ),
    };
  }
  if (predicted > remaining) {
    return {
      ok: false,
      error: errorEntry(
        path,
        'INVALID_LENGTH',
        'rendered output exceeds the maximum total rendered length',
        'Reduce template input text and list items so total rendered output stays within 262144 characters.',
      ),
    };
  }

  let output = sanitizeTemplateText(joinTokens(tokens, values), secrets);

  let finalValue;
  if (mode === 'multiline') {
    output = normalizeMultiline(output);
    if (MULTILINE_DISALLOWED_RE.test(output)) {
      return {
        ok: false,
        error: errorEntry(
          path,
          'INVALID_CONTENT',
          'must not contain disallowed control characters',
          `Remove control characters from fields used in ${path}.`,
        ),
      };
    }
    output = output.trim();
    if (output.length === 0) {
      return {
        ok: false,
        error: errorEntry(path, 'INVALID_CONTENT', 'must not be blank', `Provide content for fields used in ${path}.`),
      };
    }
    if (output.length > leafMax) {
      return {
        ok: false,
        error: errorEntry(
          path,
          'INVALID_LENGTH',
          `rendered value must be at most ${leafMax} characters`,
          `Shorten the input fields used in ${path} to stay within ${leafMax} characters.`,
        ),
      };
    }
    finalValue = output;
  } else if (mode === 'subject') {
    output = output.trim();
    if (output.length === 0) {
      return { ok: true, value: '' };
    }
    if (SINGLE_LINE_CONTROL_RE.test(output)) {
      return {
        ok: false,
        error: errorEntry(
          path,
          'INVALID_CONTENT',
          'must not contain control characters',
          `Remove control characters from fields used in ${path}.`,
        ),
      };
    }
    if (output.length > leafMax) {
      return {
        ok: false,
        error: errorEntry(
          path,
          'INVALID_LENGTH',
          `rendered value must be at most ${leafMax} characters`,
          `Shorten the input fields used in ${path} to stay within ${leafMax} characters.`,
        ),
      };
    }
    finalValue = output;
  } else {
    if (SINGLE_LINE_CONTROL_RE.test(output)) {
      return {
        ok: false,
        error: errorEntry(
          path,
          'INVALID_CONTENT',
          'must not contain control characters',
          `Remove control characters or line breaks from fields used in ${path}.`,
        ),
      };
    }
    output = output.trim();
    if (output.length === 0) {
      return {
        ok: false,
        error: errorEntry(path, 'INVALID_CONTENT', 'must not be blank', `Provide content for fields used in ${path}.`),
      };
    }
    if (output.length > leafMax) {
      return {
        ok: false,
        error: errorEntry(
          path,
          'INVALID_LENGTH',
          `rendered value must be at most ${leafMax} characters`,
          `Shorten the input fields used in ${path} to stay within ${leafMax} characters.`,
        ),
      };
    }
    finalValue = output;
  }

  const remainingAfter = MAX_EXTERNAL_RENDERED_CHARS - state.renderedTotal;
  if (finalValue.length > leafMax) {
    return {
      ok: false,
      error: errorEntry(
        path,
        'INVALID_LENGTH',
        `rendered value must be at most ${leafMax} characters`,
        `Shorten the input fields used in ${path} to stay within ${leafMax} characters.`,
      ),
    };
  }
  if (finalValue.length > remainingAfter) {
    return {
      ok: false,
      error: errorEntry(
        path,
        'INVALID_LENGTH',
        'rendered output exceeds the maximum total rendered length',
        'Reduce template input text and list items so total rendered output stays within 262144 characters.',
      ),
    };
  }
  state.renderedTotal += finalValue.length;
  return { ok: true, value: finalValue };
}

export function renderTokens(tokens, values, leafMax, path, state, secrets, mode) {
  return renderTokensRaw(tokens, values, leafMax, path, state, secrets, mode);
}
