import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

export function redact(text, secrets = []) {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length === 0) continue;
    out = out.split(secret).join('<redacted>');
  }
  return out;
}

export function runCommand({
  command = undefined,
  args = [],
  cwd = undefined,
  env = undefined,
  timeoutMs = 60000,
  maxBuffer = 8 * 1024 * 1024,
  input = undefined,
} = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    let stdout = '';
    let stderr = '';
    let combinedBytes = 0;
    let timedOut = false;
    let killTimer = null;
    let settled = false;
    let spawnError = null;

    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      reject(error);
      return;
    }

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve(result);
    };

    const append = (chunk, which) => {
      const text = chunk.toString('utf8');
      combinedBytes += Buffer.byteLength(text);
      if (which === 'stdout') stdout += text;
      else stderr += text;
      if (combinedBytes > maxBuffer) {
        try {
          child.kill('SIGKILL');
        } catch {}
      }
    };

    child.stdout?.on('data', (chunk) => append(chunk, 'stdout'));
    child.stderr?.on('data', (chunk) => append(chunk, 'stderr'));
    child.on('error', (error) => {
      spawnError = error;
      if (!settled) {
        settled = true;
        if (timer) clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        reject(error);
      }
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {}
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
      }, 2000);
    }, timeoutMs);

    if (typeof input === 'string' && child.stdin) {
      child.stdin.end(input);
    } else if (child.stdin) {
      child.stdin.end();
    }

    child.on('close', (code, signal) => {
      const result = {
        code: typeof code === 'number' ? code : null,
        signal: signal ?? null,
        stdout,
        stderr,
        durationMs: Date.now() - started,
        timedOut,
      };
      if (spawnError) result.errorCode = spawnError.code ?? 'SPAWN_ERROR';
      if (timedOut) {
        result.errorCode = 'GATE_TIMEOUT';
        /** @type {Error & { code?: string; result?: unknown }} */
        const error = new Error(`command timed out after ${timeoutMs}ms: ${path.basename(command)}`);
        error.code = 'GATE_TIMEOUT';
        error.result = result;
        if (!settled) {
          settled = true;
          if (timer) clearTimeout(timer);
          if (killTimer) clearTimeout(killTimer);
          reject(error);
        }
        return;
      }
      finish(result);
    });
  });
}

export function which(binary, env = process.env) {
  if (typeof binary !== 'string' || binary.length === 0) return null;
  const isExecutable = (candidate) => {
    try {
      const st = fs.statSync(candidate);
      if (!st.isFile()) return false;
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (binary.includes('/') || binary.includes(path.sep)) {
    const resolved = path.resolve(binary);
    return isExecutable(resolved) ? resolved : null;
  }
  const pathValue = env?.PATH ?? '';
  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binary);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}
