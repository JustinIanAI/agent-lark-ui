import { spawn } from 'node:child_process';

/**
 * @param {string} code
 * @param {string} message
 * @param {unknown} [response]
 */
function codedError(code, message, response = undefined) {
  /** @type {Error & { code?: string; response?: unknown }} */
  const error = new Error(message);
  error.code = code;
  if (response !== undefined) error.response = response;
  return error;
}

function protocolError(message) {
  return codedError('MCP_PROTOCOL_ERROR', message);
}

export function createMcpClient({
  command = undefined,
  args = [],
  env = undefined,
  cwd = undefined,
  requestTimeoutMs = 10000,
} = {}) {
  const child = spawn(command, args, {
    cwd,
    env,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let nextId = 1;
  let stdoutBuffer = '';
  let stderrText = '';
  const pending = new Map();
  const notifications = [];
  const protocolErrors = [];
  let exited = false;
  let exitInfo = null;

  const rejectPending = (error) => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(error);
    }
  };

  child.stderr?.on('data', (chunk) => {
    stderrText += chunk.toString('utf8');
  });
  let rejectedSpawn = null;
  child.on('error', (error) => {
    rejectedSpawn = error;
    rejectPending(error);
  });
  child.on('exit', (code, signal) => {
    exited = true;
    exitInfo = { code, signal };
    const error = codedError('MCP_PROCESS_EXITED', `MCP child exited (code=${code}, signal=${signal})`);
    rejectPending(error);
  });

  function handleMessage(message) {
    if (!message || typeof message !== 'object') {
      protocolErrors.push('non-object JSON-RPC message');
      return;
    }
    if (Object.hasOwn(message, 'id') && pending.has(message.id)) {
      const entry = pending.get(message.id);
      clearTimeout(entry.timer);
      pending.delete(message.id);
      if (message.error) {
        const error = codedError(
          message.error.code ?? 'MCP_ERROR',
          message.error.message ?? 'MCP error response',
          message,
        );
        entry.reject(error);
      } else {
        entry.resolve(message.result);
      }
      return;
    }
    if (Object.hasOwn(message, 'id') && message.id !== null) {
      if (message.method) {
        notifications.push(message);
      } else {
        protocolErrors.push(`unmatched response id ${message.id}`);
      }
      return;
    }
    notifications.push(message);
  }

  child.stdout?.on('data', (chunk) => {
    stdoutBuffer += chunk.toString('utf8');
    let newlineIndex = stdoutBuffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = stdoutBuffer.slice(0, newlineIndex).trim();
      stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
      if (line.length > 0) {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          const error = protocolError('invalid JSON on MCP stdout');
          protocolErrors.push(error.message);
          rejectPending(error);
          newlineIndex = stdoutBuffer.indexOf('\n');
          continue;
        }
        handleMessage(message);
      }
      newlineIndex = stdoutBuffer.indexOf('\n');
    }
  });

  function request(method, params) {
    if (rejectedSpawn) return Promise.reject(rejectedSpawn);
    if (exited) {
      return Promise.reject(codedError('MCP_PROCESS_EXITED', 'MCP child already exited'));
    }
    const id = nextId;
    nextId += 1;
    const payload = { jsonrpc: '2.0', id, method };
    if (params !== undefined) payload.params = params;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(codedError('MCP_TIMEOUT', `MCP request timed out: ${method}`));
        }
      }, requestTimeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`);
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
  }

  function notify(method, params) {
    if (exited) return false;
    const payload = { jsonrpc: '2.0', method };
    if (params !== undefined) payload.params = params;
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  async function close() {
    try {
      child.stdin.end();
    } catch {}
    if (!exited) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (!exited) {
      try {
        child.kill('SIGTERM');
      } catch {}
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (!exited) {
      try {
        child.kill('SIGKILL');
      } catch {}
    }
    try {
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.stdin?.destroy();
    } catch {}
    rejectPending(codedError('MCP_CLOSED', 'MCP client closed'));
    return { stderr: stderrText, exit: exitInfo, notifications, protocolErrors };
  }

  async function callTool(name, args = {}) {
    const response = await request('tools/call', { name, arguments: args });
    const result = response?.result ?? response;
    const content = result?.content;
    if (!Array.isArray(content) || content.length === 0 || content[0]?.type !== 'text') {
      throw protocolError(`tools/call ${name} did not return text content`);
    }
    const raw = content[0].text;
    const payload = JSON.parse(raw);
    if (result.structuredContent !== undefined) {
      if (JSON.stringify(result.structuredContent) !== JSON.stringify(payload)) {
        throw protocolError(`tools/call ${name} structuredContent mismatch`);
      }
    }
    return { response, result, payload };
  }

  return { request, notify, close, stderr: () => stderrText, child, callTool, protocolErrors };
}
