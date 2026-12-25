import { CALLOUT_TONES } from '../blocks.mjs';
import { containsPlaceholder, tokenizeTemplate } from './external-interpolation.mjs';
import { sanitizeTemplateText } from './sanitize.mjs';
import { errorEntry, isDenseArray, isPlainObject } from './shared.mjs';

export const MAX_EXTERNAL_BLOCKS = 32;

const BLOCK_TYPES = Object.freeze([
  'summary',
  'callout',
  'collapsible',
  'divider',
  'image',
  'metric_row',
  'checklist',
  'diff_summary',
  'review_bug_matrix',
]);

const FORBIDDEN_BLOCK_TYPES = Object.freeze(['actions']);

const BLOCK_ALLOWED_KEYS = Object.freeze({
  summary: ['type', 'when_field', 'markdown'],
  callout: ['type', 'when_field', 'tone', 'title', 'markdown'],
  collapsible: ['type', 'when_field', 'title', 'expanded', 'markdown'],
  divider: ['type', 'when_field'],
  image: ['type', 'when_field', 'img_key', 'alt'],
  metric_row: ['type', 'when_field', 'items'],
  checklist: ['type', 'when_field', 'items'],
  diff_summary: ['type', 'when_field', 'files', 'added', 'deleted', 'key_files', 'details'],
  review_bug_matrix: ['type', 'when_field', 'categories', 'review_links'],
});

const IMG_KEY_RE = /^img_[A-Za-z0-9._-]{1,252}$/;
const issue = errorEntry;

function readOwnData(object, key) {
  const desc = Object.getOwnPropertyDescriptor(object, key);
  if (!desc) return { present: false, value: undefined };
  if (!Object.hasOwn(desc, 'value')) {
    return { present: true, accessor: true, value: undefined };
  }
  return { present: true, accessor: false, value: desc.value };
}

export function validateDeclaredBlocks(rawInput, declaredNames, errors, secrets) {
  const normalizedBlocks = [];
  const blocksDesc = readOwnData(rawInput, 'blocks');
  if (!blocksDesc.present || blocksDesc.value === undefined) {
    errors.push(issue('blocks', 'MISSING_FIELD', 'is required', 'Provide 1-32 content block definitions.'));
    return normalizedBlocks;
  }
  if (!Array.isArray(blocksDesc.value)) {
    errors.push(
      issue('blocks', 'INVALID_TYPE', 'must be an array of block definitions', 'Provide a JSON array of blocks.'),
    );
    return normalizedBlocks;
  }
  if (blocksDesc.value.length < 1 || blocksDesc.value.length > MAX_EXTERNAL_BLOCKS) {
    errors.push(
      issue(
        'blocks',
        'INVALID_LENGTH',
        `must contain between 1 and ${MAX_EXTERNAL_BLOCKS} blocks`,
        `Provide between 1 and ${MAX_EXTERNAL_BLOCKS} block definitions.`,
      ),
    );
    return normalizedBlocks;
  }
  if (!isDenseArray(blocksDesc.value, { rejectAccessors: true })) {
    errors.push(
      issue('blocks', 'INVALID_TYPE', 'must be a dense array of block definitions', 'Remove empty array slots.'),
    );
    return normalizedBlocks;
  }

  for (let index = 0; index < blocksDesc.value.length; index += 1) {
    const rawBlock = blocksDesc.value[index];
    const path = `blocks[${index}]`;
    if (!isPlainObject(rawBlock)) {
      errors.push(issue(path, 'INVALID_TYPE', 'must be a plain block definition object', 'Provide a JSON object.'));
      continue;
    }
    const typeDesc = readOwnData(rawBlock, 'type');
    if (!typeDesc.present || typeDesc.value === undefined) {
      errors.push(
        issue(`${path}.type`, 'MISSING_FIELD', 'is required', `Use a block type: ${BLOCK_TYPES.join(', ')}.`),
      );
      continue;
    }
    if (typeof typeDesc.value !== 'string') {
      errors.push(issue(`${path}.type`, 'INVALID_TYPE', 'must be a string', 'Use a supported block type.'));
      continue;
    }
    if (containsPlaceholder(typeDesc.value)) {
      errors.push(
        issue(
          `${path}.type`,
          'PLACEHOLDER_NOT_ALLOWED',
          'must not contain template placeholders',
          'Block types are static values.',
        ),
      );
      continue;
    }
    const blockType = typeDesc.value;
    if (FORBIDDEN_BLOCK_TYPES.includes(blockType)) {
      errors.push(
        issue(
          `${path}.type`,
          'FORBIDDEN_BLOCK_TYPE',
          'is not allowed in external template blocks',
          'The actions block is generated internally by the compiler.',
        ),
      );
      continue;
    }
    if (!BLOCK_TYPES.includes(blockType)) {
      errors.push(
        issue(
          `${path}.type`,
          'UNKNOWN_BLOCK_TYPE',
          'is not a supported external block type',
          `Use one of: ${BLOCK_TYPES.join(', ')}.`,
        ),
      );
      continue;
    }
    const allowedKeys = BLOCK_ALLOWED_KEYS[blockType];
    if (Object.keys(rawBlock).some((key) => !allowedKeys.includes(key))) {
      errors.push(
        issue(
          path,
          'UNKNOWN_FIELD',
          'contains an unknown field for this block type',
          `Allowed keys: ${allowedKeys.join(', ')}.`,
        ),
      );
    }

    /** @type {Record<string, any>} */
    const block = { type: blockType };
    let blockHasError = false;

    const whenDesc = readOwnData(rawBlock, 'when_field');
    if (whenDesc.present && whenDesc.value !== undefined) {
      if (typeof whenDesc.value !== 'string') {
        errors.push(
          issue(
            `${path}.when_field`,
            'INVALID_WHEN_FIELD',
            'must be a declared field name',
            'Reference a declared field name.',
          ),
        );
        blockHasError = true;
      } else if (containsPlaceholder(whenDesc.value)) {
        errors.push(
          issue(
            `${path}.when_field`,
            'PLACEHOLDER_NOT_ALLOWED',
            'must not contain template placeholders',
            'when_field must name a declared field directly, not via a placeholder.',
          ),
        );
        errors.push(
          issue(
            `${path}.when_field`,
            'INVALID_WHEN_FIELD',
            'must be a declared field name',
            'Reference a declared field name.',
          ),
        );
        blockHasError = true;
      } else if (!declaredNames.has(whenDesc.value)) {
        errors.push(
          issue(
            `${path}.when_field`,
            'INVALID_WHEN_FIELD',
            'must name a declared field',
            'Reference a declared field name.',
          ),
        );
        blockHasError = true;
      } else {
        block.whenField = whenDesc.value;
      }
    }

    const readBlockTemplate = (key, multiline, required) => {
      const desc = readOwnData(rawBlock, key);
      if (!desc.present || desc.value === undefined) {
        if (required) {
          errors.push(issue(`${path}.${key}`, 'MISSING_FIELD', 'is required', `Provide a ${key} template string.`));
          blockHasError = true;
        }
        return null;
      }
      if (typeof desc.value !== 'string') {
        errors.push(issue(`${path}.${key}`, 'INVALID_TYPE', 'must be a string', `Provide a ${key} template string.`));
        blockHasError = true;
        return null;
      }
      const tokens = tokenizeTemplate(desc.value, `${path}.${key}`, declaredNames, multiline, errors, secrets);
      if (tokens === null) blockHasError = true;
      return tokens;
    };

    if (blockType === 'summary') {
      block.markdownTokens = readBlockTemplate('markdown', true, true);
    } else if (blockType === 'callout') {
      let tone = 'info';
      const toneDesc = readOwnData(rawBlock, 'tone');
      if (toneDesc.present && toneDesc.value !== undefined) {
        if (typeof toneDesc.value !== 'string') {
          errors.push(
            issue(`${path}.tone`, 'INVALID_TYPE', 'must be a string', `Use one of: ${CALLOUT_TONES.join(', ')}.`),
          );
          blockHasError = true;
        } else if (containsPlaceholder(toneDesc.value)) {
          errors.push(
            issue(
              `${path}.tone`,
              'PLACEHOLDER_NOT_ALLOWED',
              'must not contain template placeholders',
              'Callout tones are static values.',
            ),
          );
          blockHasError = true;
        } else {
          const scrubbed = sanitizeTemplateText(toneDesc.value, secrets);
          if (!CALLOUT_TONES.includes(scrubbed)) {
            errors.push(
              issue(
                `${path}.tone`,
                'INVALID_CONTENT',
                `must be one of: ${CALLOUT_TONES.join(', ')}`,
                'Use a supported callout tone.',
              ),
            );
            blockHasError = true;
          } else {
            tone = scrubbed;
          }
        }
      }
      block.tone = tone;
      block.titleTokens = readBlockTemplate('title', false, false);
      block.markdownTokens = readBlockTemplate('markdown', true, true);
    } else if (blockType === 'collapsible') {
      block.titleTokens = readBlockTemplate('title', false, true);
      let expanded = false;
      const expandedDesc = readOwnData(rawBlock, 'expanded');
      if (expandedDesc.present && expandedDesc.value !== undefined) {
        if (typeof expandedDesc.value === 'string' && containsPlaceholder(expandedDesc.value)) {
          errors.push(
            issue(
              `${path}.expanded`,
              'PLACEHOLDER_NOT_ALLOWED',
              'must not contain template placeholders',
              'The expanded flag is a static boolean.',
            ),
          );
          blockHasError = true;
        } else if (typeof expandedDesc.value !== 'boolean') {
          errors.push(issue(`${path}.expanded`, 'INVALID_TYPE', 'must be a boolean', 'Use true or false.'));
          blockHasError = true;
        } else {
          expanded = expandedDesc.value;
        }
      }
      block.expanded = expanded;
      block.markdownTokens = readBlockTemplate('markdown', true, true);
    } else if (blockType === 'image') {
      const imgDesc = readOwnData(rawBlock, 'img_key');
      if (!imgDesc.present || imgDesc.value === undefined) {
        errors.push(
          issue(`${path}.img_key`, 'MISSING_FIELD', 'is required', 'Provide an img_key such as "img_release_summary".'),
        );
        blockHasError = true;
      } else if (typeof imgDesc.value !== 'string') {
        errors.push(issue(`${path}.img_key`, 'INVALID_TYPE', 'must be a string', 'Provide an img_key string.'));
        blockHasError = true;
      } else if (containsPlaceholder(imgDesc.value)) {
        errors.push(
          issue(
            `${path}.img_key`,
            'PLACEHOLDER_NOT_ALLOWED',
            'must not contain template placeholders',
            'Image keys are static values.',
          ),
        );
        blockHasError = true;
      } else {
        const scrubbed = sanitizeTemplateText(imgDesc.value, secrets);
        if (!IMG_KEY_RE.test(scrubbed) || scrubbed.includes('..')) {
          errors.push(
            issue(
              `${path}.img_key`,
              'INVALID_CONTENT',
              'must start with "img_" and contain only [A-Za-z0-9._-] without ".."',
              'Use a static image key such as "img_release_summary".',
            ),
          );
          blockHasError = true;
        } else {
          block.imgKey = scrubbed;
        }
      }
      block.altTokens = readBlockTemplate('alt', false, false);
    } else if (
      blockType === 'metric_row' ||
      blockType === 'checklist' ||
      blockType === 'diff_summary' ||
      blockType === 'review_bug_matrix'
    ) {
      block.raw = rawBlock;
    }

    if (!blockHasError) normalizedBlocks.push(block);
  }

  return normalizedBlocks;
}
