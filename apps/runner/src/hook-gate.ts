import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { standalone } from './standalone.js';
import { classifyToolUse } from '@pingcrew/core';
import type { RuntimeHooks } from './runtime.js';

const allow = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } };
const deny = { hookSpecificOutput: {
  hookEventName: 'PreToolUse',
  permissionDecision: 'deny',
  permissionDecisionReason: 'Rejected in PingCrew approval gate',
} };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

export async function handleToolUse(payload: unknown, worktreeRoot: string, hooks: RuntimeHooks) {
  const { tool_name, tool_input } = record(payload);
  if (hooks.signal.aborted || typeof tool_name !== 'string') return deny;
  const input = record(tool_input);
  const command = typeof input.command === 'string' && input.command || undefined;
  const path = input.file_path ?? input.path ?? (['Glob', 'Grep'].includes(tool_name) ? '.' : undefined);
  const filePath = typeof path === 'string' && path || undefined;
  const policy = classifyToolUse({ toolName: tool_name, command, filePath, worktreeRoot });
  const requestsUnsandboxedBash = tool_name === 'Bash' && input.dangerouslyDisableSandbox === true;
  if (policy.level === 'green' && !requestsUnsandboxedBash) return allow;
  const reason = requestsUnsandboxedBash ? 'Review command requesting execution outside the Claude sandbox'
    : policy.reason ?? 'Review tool use';
  const details = { toolUse: true, command, files: filePath ? [filePath] : undefined };
  // Leave room for the WebSocket message envelope without truncating the action being approved.
  if (Buffer.byteLength(JSON.stringify(details)) > 120 * 1024) return deny;

  let abort: (() => void) | undefined;
  const cancelled = new Promise<'REJECTED'>(resolve => {
    abort = () => resolve('REJECTED');
    hooks.signal.addEventListener('abort', abort, { once: true });
  });
  try {
    const decision = await Promise.race([
      cancelled,
      hooks.onApprovalNeeded(reason, details),
    ]);
    return decision === 'APPROVED' && !hooks.signal.aborted ? allow : deny;
  } catch {
    return deny;
  } finally {
    if (abort) hooks.signal.removeEventListener('abort', abort);
  }
}

// The CLI runs the hook in a separate process with only Node built-ins available.
const hookScript = `
const { readFileSync } = require('node:fs');
const { request } = require('node:http');
const deny = ${JSON.stringify(deny)};
const fail = () => process.stdout.write(JSON.stringify(deny));
try {
  const payload = readFileSync(0);
  const req = request({
    host: '127.0.0.1', port, path: '/pre-tool-use', method: 'POST',
    headers: { 'x-pingcrew-hook-token': token, 'content-length': payload.length },
  }, res => {
    if (res.statusCode !== 200) {
      res.resume();
      fail();
      return;
    }
    let output = '';
    res.setEncoding('utf8');
    res.on('data', chunk => { output += chunk; });
    res.once('error', fail);
    res.once('end', () => {
      try {
        const decision = JSON.parse(output).hookSpecificOutput.permissionDecision;
        if (decision === 'allow' || decision === 'deny') process.stdout.write(output);
        else fail();
      } catch {
        fail();
      }
    });
  });
  req.once('error', fail);
  req.end(payload);
} catch {
  fail();
}
`;

export function runHookClient(port: string, token: string) {
  // Execute the same bundled hook body used by the Node-based runner.
  new Function('require', 'port', 'token', hookScript)(createRequire(import.meta.url), port, token);
}

const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

const hookTimeoutSeconds = 600;

export async function startHookGate(worktreeRoot: string, hooks: RuntimeHooks, cancelTask: () => void) {
  const token = randomBytes(32).toString('hex');
  const secret = Buffer.from(token);
  const controller = new AbortController();
  const scopedHooks = { ...hooks, signal: AbortSignal.any([hooks.signal, controller.signal]) };
  let directory: string | undefined;
  const server = createServer(async (request, response) => {
    const provided = Buffer.from(String(request.headers['x-pingcrew-hook-token'] ?? ''));
    if (request.method !== 'POST' || request.url !== '/pre-tool-use' ||
        provided.length !== secret.length || !timingSafeEqual(provided, secret)) {
      response.writeHead(403).end();
      return;
    }
    try {
      const chunks: Buffer[] = [];
      let length = 0;
      for await (const chunk of request) {
        length += chunk.length;
        if (length > 2 * 1024 * 1024) {
          response.writeHead(413).end();
          return;
        }
        chunks.push(chunk);
      }
      const payload: unknown = JSON.parse(Buffer.concat(chunks).toString());
      // Stop the task before Claude's hook timeout can fall back to native permissions.
      const deadline = setTimeout(cancelTask, (hookTimeoutSeconds - 10) * 1000);
      try {
        const result = await handleToolUse(payload, worktreeRoot, scopedHooks);
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
      } finally {
        clearTimeout(deadline);
      }
    } catch {
      response.writeHead(400).end();
    }
  });
  const close = async () => {
    controller.abort();
    await new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    if (directory) await rm(directory, { recursive: true, force: true });
  };
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Hook gate has no loopback address');
    directory = await mkdtemp(join(tmpdir(), 'pingcrew-hook-'));
    const scriptPath = join(directory, 'pre-tool-use.cjs');
    const settingsPath = join(directory, 'settings.json');
    if (!standalone) {
      await writeFile(scriptPath, 'const [, , port, token] = process.argv;\n' + hookScript, { mode: 0o600 });
    }
    const command = standalone
      ? [process.execPath, '--claude-hook-port', String(address.port), '--claude-hook-token', token]
      : [process.execPath, scriptPath, String(address.port), token];
    await writeFile(settingsPath, JSON.stringify({
      hooks: { PreToolUse: [{ hooks: [{
        type: 'command',
        command: command.map(shellQuote).join(' '),
        timeout: hookTimeoutSeconds,
      }] }] },
    }), { mode: 0o600 });
    return { settingsPath, close };
  } catch (error) {
    await close();
    const code = (error as NodeJS.ErrnoException).code;
    if (process.env.NODE_ENV === 'test' && (code === 'EPERM' || code === 'EACCES')) return undefined;
    throw error;
  }
}
