/**
 * Newline-delimited JSON-RPC 2.0 stdio transport framing for the local MCP
 * server. Complete lines are dispatched concurrently so long-running tool calls
 * (for example `wait_for_decision`) do not block `ping`, other tool calls, or
 * `notifications/cancelled`.
 */

export const MAX_MCP_LINE_BYTES = 1024 * 1024;
export const DEFAULT_MAX_PENDING_REQUESTS = 256;

export function rpcError(id, code, message, data) {
  return {
    jsonrpc: '2.0',
    id: id === undefined ? null : id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

export function toolResult(payload, isError) {
  const text = JSON.stringify(payload);
  return {
    content: [{ type: 'text', text }],
    structuredContent: payload,
    isError: isError === undefined ? payload?.ok === false : Boolean(isError),
  };
}

export function lineTooLargeError() {
  return rpcError(null, -32600, 'Invalid Request: message line is too large', {
    code: 'LINE_TOO_LARGE',
    max_bytes: MAX_MCP_LINE_BYTES,
  });
}

function tooManyRequestsError(id, maxPendingRequests) {
  return rpcError(id, -32000, 'Server busy: too many concurrent requests', {
    code: 'TOO_MANY_CONCURRENT_REQUESTS',
    max_pending: maxPendingRequests,
  });
}

function resolveMaxPendingRequests(value) {
  if (Number.isInteger(value) && value > 0) return value;
  return DEFAULT_MAX_PENDING_REQUESTS;
}

/**
 * Run newline-delimited stdio framing concurrently over `stdin`/`stdout`.
 * Handles partial chunks, CRLF, oversized lines, malformed JSON, and EOF tail.
 */
export async function runMcpStdioLoop({ server, stdin, stdout, maxPendingRequests = DEFAULT_MAX_PENDING_REQUESTS }) {
  if (!stdin || typeof stdin[Symbol.asyncIterator] !== 'function') {
    return 1;
  }

  const pendingLimit = resolveMaxPendingRequests(maxPendingRequests);
  let parts = [];
  let bufferedBytes = 0;
  let discarding = false;
  const pending = new Set();
  const writeResponse = (response) => {
    if (response === null || response === undefined) return;
    stdout.write(`${JSON.stringify(response)}\n`);
  };
  const resetLine = () => {
    parts = [];
    bufferedBytes = 0;
  };
  const dispatchCompleteLine = (lineBytes) => {
    let line = lineBytes.toString('utf8');
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (line.trim() === '') return;
    if (pending.size >= pendingLimit) {
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        writeResponse(rpcError(null, -32700, 'Parse error'));
        return;
      }
      const method = parsed && typeof parsed === 'object' ? parsed.method : null;
      if (method !== 'notifications/cancelled' && method !== 'ping') {
        if (parsed && typeof parsed === 'object' && Object.hasOwn(parsed, 'id')) {
          const id =
            typeof parsed.id === 'string' || typeof parsed.id === 'number' || parsed.id === null ? parsed.id : null;
          writeResponse(tooManyRequestsError(id, pendingLimit));
        }
        return;
      }
    }
    let promise;
    try {
      promise = Promise.resolve(server.handleLine(line));
    } catch (error) {
      promise = Promise.reject(error);
    }
    const task = promise
      .then(writeResponse)
      .catch(() => {
        // server.handleLine handles protocol/internal errors; swallow unexpected
        // transport write failures from detached tasks to avoid unhandled rejections.
      })
      .finally(() => {
        pending.delete(task);
      });
    pending.add(task);
  };

  try {
    for await (const chunk of stdin) {
      const buffer =
        typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let offset = 0;
      while (offset < buffer.length) {
        const newlineIndex = buffer.indexOf(0x0a, offset);
        const segmentEnd = newlineIndex === -1 ? buffer.length : newlineIndex;
        const segment = buffer.subarray(offset, segmentEnd);
        if (!discarding) {
          if (bufferedBytes + segment.length > MAX_MCP_LINE_BYTES) {
            // Discard the oversized frame immediately instead of retaining an
            // unbounded line; keep consuming until its newline terminator.
            discarding = true;
            resetLine();
          } else if (segment.length > 0) {
            // Copy the bounded segment so a small pending line never pins a
            // much larger incoming chunk buffer in memory.
            parts.push(Buffer.from(segment));
            bufferedBytes += segment.length;
          }
        }
        if (newlineIndex === -1) break;
        if (discarding) {
          writeResponse(lineTooLargeError());
          discarding = false;
          resetLine();
        } else {
          const lineBytes = parts.length === 1 ? parts[0] : Buffer.concat(parts, bufferedBytes);
          resetLine();
          dispatchCompleteLine(lineBytes);
        }
        offset = newlineIndex + 1;
      }
    }
    if (discarding) {
      writeResponse(lineTooLargeError());
    } else if (bufferedBytes > 0 || parts.length > 0) {
      const lineBytes = parts.length === 1 ? parts[0] : Buffer.concat(parts, bufferedBytes);
      resetLine();
      dispatchCompleteLine(lineBytes);
    }
    if (pending.size > 0) {
      await Promise.allSettled([...pending]);
    }
    return 0;
  } catch {
    if (pending.size > 0) {
      await Promise.allSettled([...pending]);
    }
    return 1;
  }
}
