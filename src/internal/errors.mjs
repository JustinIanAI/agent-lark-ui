/**
 * Package-internal leaf error types.
 *
 * Zero-dependency leaf module with no `src/` imports so delivery, protocol,
 * and CLI layers can share `UsageError` without coupling delivery modules to
 * `src/cli-helpers.mjs`.
 */

export class UsageError extends Error {
  /**
   * @param {string} message
   */
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}
