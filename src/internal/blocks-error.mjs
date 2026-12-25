/**
 * Zero-dependency error class shared by the block IR validator and
 * extracted block-domain modules.
 */

export class BlocksValidationError extends Error {
  /**
   * @param {{code: string, path: string, message: string}[]} errors
   */
  constructor(errors) {
    super(`blocks validation failed: ${errors.map((entry) => `${entry.code}@${entry.path}`).join(', ')}`);
    this.name = 'BlocksValidationError';
    this.errors = errors;
  }
}
