import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DirectCliRuntime, resolveCommand } from '../src/runtimes/direct-cli.js';
import type { RuntimeHooks } from '../src/runtime.js';
import { git } from '../src/worktree.js';

it('resolves Windows executables and npm shims without changing POSIX commands', async () => {
  const bin = await mkdtemp(join(tmpdir(), 'pingcrew win shim '));
  vi.stubEnv('PATH', `"${bin}"`);
  try {
    await writeFile(join(bin, 'git.exe'), '');
    await writeFile(join(bin, 'codex.cmd'), [
      '@ECHO off',
      '  SET "_prog=node"',
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\codex\\bin\\codex.js" %*',
      '',
    ].join('\r\n'));
    await writeFile(join(bin, 'claude.cmd'), '"%dp0%\\node_modules\\claude\\claude.exe"  %*\r\n');
    expect(resolveCommand('git', 'win32')).toEqual({ executable: join(bin, 'git.exe'), prefixArgs: [] });
    expect(resolveCommand('codex', 'win32')).toEqual({
      executable: process.execPath, prefixArgs: [join(bin, 'node_modules', 'codex', 'bin', 'codex.js')],
    });
    expect(resolveCommand('claude', 'win32')).toEqual({
      executable: join(bin, 'node_modules', 'claude', 'claude.exe'), prefixArgs: [],
    });
    expect(resolveCommand('codex', 'darwin')).toEqual({ executable: 'codex', prefixArgs: [] });
  } finally {
    vi.unstubAllEnvs();
    await rm(bin, { recursive: true, force: true });
  }
});

describe('DirectCliRuntime', () => {
  let directory: string;
  let repo: string;
  let bin: string;

  async function executable(name: string, source: string) {
    await writeFile(join(bin, name), '#!' + process.execPath + '\n' + source, { mode: 0o755 });
  }

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'pingcrew-direct-'));
    repo = join(directory, 'repo');
    bin = join(directory, 'bin');
    await mkdir(repo);
    await mkdir(bin);
    vi.stubEnv('PATH', bin + delimiter + process.env.PATH);
    await git(repo, ['init', '-b', 'main']);
    await git(repo, ['config', 'user.email', 'runner@example.com']);
    await git(repo, ['config', 'user.name', 'PingCrew Test']);
    await git(repo, ['config', 'commit.gpgsign', 'false']);
    await git(repo, ['config', 'core.hooksPath', '/dev/null']);
    await writeFile(join(repo, 'app.ts'), 'export const value = 1;\n');
    await writeFile(join(repo, '.env.local'), 'OLD_TRACKED_CREDENTIAL');
    await git(repo, ['add', '.']);
    await git(repo, ['commit', '-m', 'Initial code']);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });

  it('streams split NDJSON before exit, redacts sensitive paths, and publishes after approval', async () => {
    const remote = join(directory, 'origin.git');
    const argsLog = join(directory, 'gh-args.json');
    const continueFile = join(directory, 'continue');
    await git(directory, ['init', '--bare', remote]);
    await git(repo, ['remote', 'add', 'origin', remote]);
    await executable('claude', `
      const fs = require('node:fs');
      const assert = require('node:assert/strict');
      const args = process.argv.slice(2, -1);
      assert.deepEqual(args.slice(0, 8), [
        '--print', '--verbose', '--output-format', 'stream-json',
        '--tools', 'Read,Edit', '--permission-mode', 'acceptEdits'
      ]);
      if (args[8] === '--settings') {
        const settings = JSON.parse(fs.readFileSync(args[9], 'utf8'));
        const { execSync } = require('node:child_process');
        const output = execSync(settings.hooks.PreToolUse[0].hooks[0].command, {
          input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git status' } }),
        });
        assert.equal(JSON.parse(output).hookSpecificOutput.permissionDecision, 'allow');
        assert.equal(args[10], '--');
      } else {
        assert.equal(args[8], '--');
      }
      process.stdout.write('non-JSON diagnostic\\n{"type":"assis');
      setTimeout(() => {
        process.stdout.write('tant","message":{"content":[{"type":"tool_use","name":"Edit","input":{"file_path":"app.ts"}}]}}\\n');
        const waiting = setInterval(() => {
          if (!fs.existsSync(${JSON.stringify(continueFile)})) return;
          clearInterval(waiting);
          fs.writeFileSync('app.ts', 'export const value = 2;\\n');
          fs.writeFileSync('new.ts', 'export const added = true;\\n');
          fs.writeFileSync('.env.local', 'NEW_TRACKED_CREDENTIAL');
          fs.mkdirSync('config');
          fs.writeFileSync('config/service-account.json', 'UNTRACKED_CREDENTIAL');
          fs.writeFileSync('z-large.txt', Array.from({length: 1000}, (_, i) => 'line ' + i).join('\\n'));
          console.log(JSON.stringify({type: 'assistant', message: {content: [{type: 'text', text: 'Values updated.'}]}}));
          process.stdout.write(JSON.stringify({type: 'result', subtype: 'success', result: 'Updated the value and added a helper.'}));
        }, 10);
      }, 10);
    `);
    await executable('gh', `
      require('node:fs').writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));
      console.log('https://github.example/crew/demo/pull/1');
    `);

    const runtime = new DirectCliRuntime({ repo, kind: 'direct-claude', publish: 'create_pr', claudeTools: 'Read,Edit' });
    const onProgress = vi.fn();
    const title = 'Improve the feature with a clearly labeled value that fits in a useful pull request title';
    const prompt = title + '\nMore details here.';
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]);
    const onApprovalNeeded = vi.fn<RuntimeHooks['onApprovalNeeded']>(async (_reason, details) => {
      if (!details?.diffPreview) throw new Error('Missing approval diff');
      expect(details.filesChanged).toBe(5);
      expect(details.diffPreview).toContain('-export const value = 1;');
      expect(details.diffPreview).toContain('+export const value = 2;');
      expect(details.diffPreview).toContain('+export const added = true;');
      expect(details.diffPreview).toContain('[redacted sensitive file]');
      expect(details.diffPreview).toContain('[preview truncated]');
      expect(details.diffPreview.length).toBeLessThanOrEqual(3800);
      expect(JSON.stringify(details)).not.toMatch(/CREDENTIAL|\.env\.local|service-account/);
      expect((await git(repo, ['rev-parse', 'pingcrew/publish'])).stdout).toBe((await git(repo, ['rev-parse', 'main'])).stdout);
      expect((await git(repo, ['ls-remote', 'origin'])).stdout).toBe('');
      return 'APPROVED' as const;
    });
    const completing = runtime.startTask({ taskId: 'publish', prompt }, { signal, onProgress, onApprovalNeeded });
    try {
      await Promise.race([
        vi.waitFor(() => expect(onProgress).toHaveBeenCalledWith({ message: 'Using Edit on app.ts' }), { timeout: 2500 }),
        completing.then(() => { throw new Error('Claude finished before emitting its first progress update'); }),
      ]);
      expect(onApprovalNeeded).not.toHaveBeenCalled();
      await writeFile(continueFile, '');
    } catch (error) {
      controller.abort();
      await completing.catch(() => undefined);
      throw error;
    }
    const result = await completing;
    expect(onProgress).toHaveBeenCalledWith({ message: 'Values updated.' });
    expect(onApprovalNeeded).toHaveBeenCalledOnce();
    expect(result).toEqual({
      status: 'COMPLETED', prUrl: 'https://github.example/crew/demo/pull/1', summary: 'Updated the value and added a helper.',
    });
    expect((await git(repo, ['ls-remote', 'origin'])).stdout).toContain('refs/heads/pingcrew/publish');
    expect(JSON.parse(await readFile(argsLog, 'utf8'))).toEqual([
      'pr', 'create', '--head', 'pingcrew/publish', '--title', title.slice(0, 72).trimEnd(),
      '--body', '## Agent summary\n\nUpdated the value and added a helper.\n\n## Task\n\n' + prompt,
    ]);
  });

  it('requires approval for local changes when configured and removes a rejected worktree', async () => {
    await executable('claude', `
      require('node:assert/strict').equal(process.argv[process.argv.indexOf('--tools') + 1], 'Read,Edit,Write,Glob,Grep,Bash');
      require('node:fs').writeFileSync('app.ts', 'changed');
      console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'Updated code' }));
    `);
    vi.stubEnv('PINGCREW_ALWAYS_APPROVE', 'true');
    const runtime = new DirectCliRuntime({ repo, kind: 'direct-claude' });
    const onApprovalNeeded = vi.fn(async () => 'REJECTED' as const);
    await expect(runtime.startTask({ taskId: 'rejected', prompt: 'Update the app' }, {
      signal: AbortSignal.timeout(4000), onProgress: vi.fn(), onApprovalNeeded,
    })).resolves.toEqual({ status: 'CANCELLED' });
    expect(onApprovalNeeded).toHaveBeenCalledWith('Review code changes', expect.objectContaining({ diffPreview: expect.stringContaining('+changed') }));
    expect((await git(repo, ['branch', '--list', 'pingcrew/rejected'])).stdout).toBe('');
  });
});
