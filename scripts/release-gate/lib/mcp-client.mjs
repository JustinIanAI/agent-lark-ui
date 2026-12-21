import { spawn } from 'node:child_process';

function protocolError(message) {
  const error = new Error(message);
  error.code = 'MCP_PROTOCOL_ERROR';
  return error;
}

export function createMcpClient({ command, args = [], env, cwd, requestTimeoutMs = 10000 } = {}) {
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
    const error = new Error(`MCP child exited (code=${code}, signal=${signal})`);
    error.code = 'MCP_PROCESS_EXITED';
    rejectPending(error);
  });

  function handleMessage(message) {
    if (!message || typeof message !== 'object') {
      protocolErrors.push('non-object JSON-RPC message');
      return;
    }
    if (Object.prototype.hasOwnProperty.call(message, 'id') && pending.has(message.id)) {
      const entry = pending.get(message.id);
      clearTimeout(entry.timer);
      pending.delete(message.id);
      if (message.error) {
        const error = new Error(message.error.message ?? 'MCP error response');
        error.code = message.error.code ?? 'MCP_ERROR';
        error.response = message;
        entry.reject(error);
      } else {
        entry.resolve(message.result);
      }
      return;
    }
    if (Object.prototype.hasOwnProperty.call(message, 'id') && message.id !== null) {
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
      const error = new Error('MCP child already exited');
      error.code = 'MCP_PROCESS_EXITED';
      return Promise.reject(error);
    }
    const id = nextId;
    nextId += 1;
    const payload = { jsonrpc: '2.0', id, method };
    if (params !== undefined) payload.params = params;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          const error = new Error(`MCP request timed out: ${method}`);
          error.code = 'MCP_TIMEOUT';
          reject(error);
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
    const error = new Error('MCP client closed');
    error.code = 'MCP_CLOSED';
    rejectPending(error);
    return { stderr: stderrText, exit: exitInfo, notifications, protocolErrors };
  }

  async function callTool(name, args = {}) {
    const response = await request('tools/call', { name, arguments: args });
    const result = response?.result ?? response;
    const content = result?.content;
    if (!Array.isArray(content) || content.length === 0 || content[0]?.type !== 'text') {
      const error = new Error(`tools/call ${name} did not return text content`);
      error.code = 'MCP_PROTOCOL_ERROR';
      throw error;
    }
    const raw = content[0].text;
    const payload = JSON.parse(raw);
    if (result.structuredContent !== undefined) {
      if (JSON.stringify(result.structuredContent) !== JSON.stringify(payload)) {
        const error = new Error(`tools/call ${name} structuredContent mismatch`);
        error.code = 'MCP_PROTOCOL_ERROR';
        throw error;
      }
    }
    return { response, result, payload };
  }

  return { request, notify, close, stderr: () => stderrText, child, callTool, protocolErrors };
}
