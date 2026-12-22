/**
 * MCP handlers for the durable local inbound inbox:
 *   - peek_inbound_inbox
 *   - claim_inbound_batch
 *   - ack_inbound_messages
 */

import { loadConfig } from '../../config.mjs';
import { InboundInboxError } from '../../inbound-inbox.mjs';
import {
  ackInboundQueue,
  claimInboundQueue,
  createConfiguredInbox,
  peekInboundQueue,
} from '../../inbox-consumer.mjs';
import { scrubText } from '../sanitize.mjs';
import { invalidToolArguments } from '../validator.mjs';

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;

export function createInboxHandlers(ctx) {
  const {
    env,
    configuredConfig,
    serverOptions,
    sanitizer: { rememberConfig, activeSecrets, scrubInboxErrorText },
  } = ctx;

  const inboxNow = () => {
    if (typeof serverOptions.inboxNow !== 'function') return Date.now();
    try {
      const value = serverOptions.inboxNow();
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      if (value instanceof Date) {
        const ms = value.getTime();
        if (Number.isFinite(ms)) return ms;
      }
    } catch {
      // Fall back to wall clock for unusable injected clocks.
    }
    return Date.now();
  };

  const openInboxForTool = (tool, ensure = false) => {
    let config;
    try {
      config =
        configuredConfig ??
        loadConfig({
          env,
          envFile: serverOptions.envFile,
          cwd: serverOptions.cwd,
          packageRoot: serverOptions.packageRoot,
          existsSync: serverOptions.existsSync,
          readFileSync: serverOptions.readFileSync,
          requireWebhook: false,
          requireCredentials: false,
        });
      rememberConfig(config);
    } catch (error) {
      return {
        ok: false,
        payload: {
          ok: false,
          code: 'CONFIG_ERROR',
          tool,
          message: scrubInboxErrorText(error?.message ?? 'configuration error'),
        },
      };
    }
    try {
      const inbox = createConfiguredInbox(config, {
        now: inboxNow,
        scrubber: (text) => scrubText(text, activeSecrets()),
        ensure,
      });
      return { ok: true, inbox };
    } catch (error) {
      if (error?.code === 'INBOX_NOT_CONFIGURED') {
        return {
          ok: false,
          payload: {
            ok: false,
            code: 'INBOX_NOT_CONFIGURED',
            tool,
            message: scrubInboxErrorText(
              error.message ??
                'INBOX_NOT_CONFIGURED: AGENT_LARK_INBOUND_INBOX_DIR is not set.',
            ),
          },
        };
      }
      return {
        ok: false,
        payload: {
          ok: false,
          code: error?.code ?? 'INBOX_ERROR',
          tool,
          message: scrubInboxErrorText(error?.message ?? 'inbox error'),
        },
      };
    }
  };

  const mapInboxToolError = (tool, error) => {
    if (
      error instanceof InboundInboxError ||
      (typeof error?.code === 'string' && error.code.startsWith('INBOX_'))
    ) {
      return {
        ok: false,
        code: error.code,
        tool,
        message: scrubInboxErrorText(error.message ?? 'inbox error'),
      };
    }
    return {
      ok: false,
      code: 'INBOX_ERROR',
      tool,
      message: scrubInboxErrorText(error?.message ?? 'inbox error'),
    };
  };

  const runPeekInboundTool = async (args) => {
    const tool = 'peek_inbound_inbox';
    if (
      args.limit !== undefined &&
      (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 500)
    ) {
      return invalidToolArguments(tool, [
        { path: 'arguments.limit', why: 'must be an integer between 1 and 500' },
      ]);
    }
    const opened = openInboxForTool(tool, false);
    if (!opened.ok) return opened.payload;
    try {
      const result = peekInboundQueue({
        inbox: opened.inbox,
        chatId: args.chat_id,
        limit: args.limit ?? 50,
      });
      return {
        ok: true,
        configured: true,
        mode: 'peek',
        batches: result.batches,
        total_batches: result.total_batches,
        truncated: result.truncated,
      };
    } catch (error) {
      return mapInboxToolError(tool, error);
    }
  };

  const runClaimInboundTool = async (args) => {
    const tool = 'claim_inbound_batch';
    if (
      args.limit !== undefined &&
      (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 50)
    ) {
      return invalidToolArguments(tool, [
        { path: 'arguments.limit', why: 'must be an integer between 1 and 50' },
      ]);
    }
    const opened = openInboxForTool(tool, false);
    if (!opened.ok) return opened.payload;
    try {
      const result = claimInboundQueue({
        inbox: opened.inbox,
        chatId: args.chat_id,
        limit: args.limit ?? 1,
        at: inboxNow(),
      });
      return {
        ok: true,
        configured: true,
        mode: 'claim',
        batches: result.batches,
        claimed_count: result.claimed_count,
      };
    } catch (error) {
      return mapInboxToolError(tool, error);
    }
  };

  const runAckInboundTool = async (args) => {
    const tool = 'ack_inbound_messages';
    const errors = [];
    const messageIds = [];
    const seen = new Set();
    if (
      !Array.isArray(args.message_ids) ||
      args.message_ids.length < 1 ||
      args.message_ids.length > 500
    ) {
      errors.push({
        path: 'arguments.message_ids',
        why: 'must contain 1..500 message ids',
      });
    } else {
      for (let index = 0; index < args.message_ids.length; index += 1) {
        const id = args.message_ids[index];
        if (
          typeof id !== 'string' ||
          id.length < 1 ||
          id.length > 256 ||
          id.trim() === '' ||
          CONTROL_CHAR_RE.test(id)
        ) {
          errors.push({
            path: `arguments.message_ids[${index}]`,
            why: 'must be a non-blank message id without control characters',
          });
          continue;
        }
        if (!seen.has(id)) {
          seen.add(id);
          messageIds.push(id);
        }
      }
    }
    if (args.lease_id !== undefined) {
      if (
        typeof args.lease_id !== 'string' ||
        args.lease_id.length < 1 ||
        args.lease_id.length > 128 ||
        args.lease_id.trim() === '' ||
        CONTROL_CHAR_RE.test(args.lease_id)
      ) {
        errors.push({
          path: 'arguments.lease_id',
          why: 'must be a non-blank lease id of at most 128 characters without control characters',
        });
      }
    }
    if (errors.length > 0) return invalidToolArguments(tool, errors);
    const opened = openInboxForTool(tool, false);
    if (!opened.ok) return opened.payload;
    try {
      const envelope = ackInboundQueue({
        inbox: opened.inbox,
        messageIds,
        leaseId: args.lease_id,
        at: inboxNow(),
      });
      return { ...envelope, mode: 'ack', configured: true };
    } catch (error) {
      return mapInboxToolError(tool, error);
    }
  };

  return {
    peek_inbound_inbox: runPeekInboundTool,
    claim_inbound_batch: runClaimInboundTool,
    ack_inbound_messages: runAckInboundTool,
  };
}
