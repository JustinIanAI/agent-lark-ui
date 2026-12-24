/**
 * Lightweight zero-dependency JSON Schema validator for MCP tool inputs.
 */

export function isPlainObject(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

export function validateSchema(schema, value, pathName, errors = []) {
  if (!schema || typeof schema !== 'object') return errors;

  if (schema.type !== undefined) {
    const typeOk =
      (schema.type === 'object' && isPlainObject(value)) ||
      (schema.type === 'array' && Array.isArray(value)) ||
      (schema.type === 'string' && typeof value === 'string') ||
      (schema.type === 'boolean' && typeof value === 'boolean') ||
      (schema.type === 'number' &&
        typeof value === 'number' &&
        Number.isFinite(value)) ||
      (schema.type === 'integer' && Number.isInteger(value)) ||
      (schema.type === 'null' && value === null);
    if (!typeOk) {
      errors.push({
        path: pathName,
        why: `must be of type ${schema.type}`,
      });
      return errors;
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push({
      path: pathName,
      why: `must be one of ${schema.enum.join(', ')}`,
    });
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push({
        path: pathName,
        why: `must be >= ${schema.minimum}`,
      });
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push({
        path: pathName,
        why: `must be <= ${schema.maximum}`,
      });
    }
  }

  if (typeof value === 'string') {
    if (
      typeof schema.minLength === 'number' &&
      value.length < schema.minLength
    ) {
      errors.push({
        path: pathName,
        why: `must be at least ${schema.minLength} characters`,
      });
    }
    if (
      typeof schema.maxLength === 'number' &&
      value.length > schema.maxLength
    ) {
      errors.push({
        path: pathName,
        why: `must be at most ${schema.maxLength} characters`,
      });
    }
    if (typeof schema.pattern === 'string') {
      let pattern;
      try {
        pattern = new RegExp(schema.pattern);
      } catch {
        pattern = null;
      }
      if (pattern && !pattern.test(value)) {
        errors.push({
          path: pathName,
          why: 'does not match the required pattern',
        });
      }
    }
  }

  if (isPlainObject(value)) {
    const properties = isPlainObject(schema.properties)
      ? schema.properties
      : {};
    if (Array.isArray(schema.required)) {
      for (const field of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(value, field)) {
          errors.push({
            path: `${pathName}.${field}`,
            why: 'is required',
          });
        }
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(properties, key)) {
          errors.push({
            path: `${pathName}.${key}`,
            why: 'is not allowed',
          });
        }
      }
    }
    for (const [key, propertySchema] of Object.entries(properties)) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        validateSchema(
          propertySchema,
          value[key],
          `${pathName}.${key}`,
          errors,
        );
      }
    }
  }

  if (Array.isArray(value) && schema.type === 'array') {
    if (
      typeof schema.minItems === 'number' &&
      value.length < schema.minItems
    ) {
      errors.push({
        path: pathName,
        why: `must contain at least ${schema.minItems} items`,
      });
    }
    if (
      typeof schema.maxItems === 'number' &&
      value.length > schema.maxItems
    ) {
      errors.push({
        path: pathName,
        why: `must contain at most ${schema.maxItems} items`,
      });
    }
    if (schema.items) {
      for (let index = 0; index < value.length; index += 1) {
        validateSchema(
          schema.items,
          value[index],
          `${pathName}[${index}]`,
          errors,
        );
      }
    }
  }

  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((candidate) =>
      validateSchema(candidate, value, pathName, []).length === 0,
    ).length;
    if (matches !== 1) {
      errors.push({
        path: pathName,
        why: 'must satisfy exactly one of the allowed shapes',
      });
    }
  }
  if (Array.isArray(schema.anyOf)) {
    const matches = schema.anyOf.some(
      (candidate) => validateSchema(candidate, value, pathName, []).length === 0,
    );
    if (!matches) {
      errors.push({
        path: pathName,
        why: 'must satisfy at least one of the allowed shapes',
      });
    }
  }
  return errors;
}

export function invalidToolArguments(tool, errors) {
  return {
    ok: false,
    code: 'INVALID_TOOL_ARGUMENTS',
    tool,
    errors,
  };
}
