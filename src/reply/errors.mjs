/**
 * Outbound reply error types.
 *
 * Zero-dependency leaf within `src/reply/` so pure Card 2.0 builders and
 * Feishu transport modules share `ReplyError` without circular imports.
 */

export class ReplyError extends Error {
  /**
   * @param {string} message
   * @param {{ cause?: unknown, delivered?: number, messageIds?: string[] }} [options]
   */
  constructor(message, { cause = undefined, delivered = 0, messageIds = [] } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ReplyError';
    this.delivered = delivered;
    this.messageIds = messageIds;
  }
}
