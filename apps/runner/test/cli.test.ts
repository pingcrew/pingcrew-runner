import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

it('prints the version without requiring an auth token', () => {
  const result = spawnSync(process.execPath, ['--import', 'tsx', cli, '--version'], { encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe('pingcrew-runner 0.1.0');
});

it('prints usage without requiring an auth token', () => {
  const result = spawnSync(process.execPath, ['--import', 'tsx', cli, '--help'], { encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toMatch(/^Usage: pingcrew-runner/);
  expect(result.stdout).toContain('--runtime auto|');
});

it.each(['mock', 'auto', 'direct-codex', 'direct-claude'])(
  'starts %s with mock registration when the repo and PATH are empty',
  (runtime) => {
    const repo = mkdtempSync(join(tmpdir(), 'pingcrew-cli-'));
    try {
      // Intercept only the network connection so this can run without a listening socket.
      const preload = join(repo, 'preload.mjs');
      const stub = join(repo, 'websocket.mjs');
      writeFileSync(stub, `
        import { EventEmitter } from 'node:events';
        export default class WebSocket extends EventEmitter {
          static OPEN = 1;
          readyState = 1;
          send(message) {
            console.log(message);
            process.exit(0);
          }
        }
      `);
      const hook = `
        export function resolve(specifier, context, nextResolve) {
          if (specifier === 'ws') return { url: ${JSON.stringify(pathToFileURL(stub).href)}, shortCircuit: true };
          return nextResolve(specifier, context);
        }
      `;
      writeFileSync(preload, `
        import { register } from 'node:module';
        register(${JSON.stringify('data:text/javascript,' + encodeURIComponent(hook))});
      `);
      const tsx = pathToFileURL(require.resolve('tsx')).href;
      const result = spawnSync(process.execPath, [
        '--import', tsx, '--import', pathToFileURL(preload).href, cli,
        '--runtime', runtime, '--repo', repo, '--token', 'test',
      ], {
        cwd: repo, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL',
        env: { ...process.env, PATH: '', PINGCREW_PROJECTS: '' },
      });
      expect(result.status, result.stderr || result.error?.message).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ type: 'runner.register', runtime: 'mock' });
      if (runtime === 'mock') expect(result.stderr).toBe('');
      else expect(result.stderr).toContain('Using mock');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  },
);
