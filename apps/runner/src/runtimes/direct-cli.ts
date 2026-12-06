import { spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { delimiter, dirname, extname, isAbsolute, join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { evaluateApprovalPolicy } from '@pingcrew/core';
import type { AgentRuntime, RuntimeHooks, RuntimeResult, RuntimeTask } from '../runtime.js';
import { standalone } from '../standalone.js';
import { startHookGate } from '../hook-gate.js';
import { git, WorktreeManager } from '../worktree.js';

type DirectKind = 'direct-claude' | 'direct-codex';

export interface DirectCliOptions {
  repo: string;
  kind: DirectKind;
  publish?: 'git_push' | 'create_pr';
  requireApprovalForChanges?: boolean;
  claudeTools?: string;
}

export function resolveCommand(command: string, platform = process.platform): { executable: string; prefixArgs: string[] } {
  if (platform === 'win32') {
    const extensions = extname(command) ? [''] : ['.exe', '.cmd', '.bat'];
    const searchPaths = isAbsolute(command) ? [''] : (process.env.PATH ?? '').split(delimiter)
      .map(directory => directory.replace(/^"(.*)"$/, '$1'))
      .filter(isAbsolute);
    for (const directory of searchPaths) {
      for (const extension of extensions) {
        const candidate = join(directory, command + extension);
        if (!statSync(candidate, { throwIfNoEntry: false })?.isFile()) continue;
        if (/\.exe$/i.test(candidate)) return { executable: candidate, prefixArgs: [] };
        if (!/\.(?:cmd|bat)$/i.test(candidate)) continue;

        // Invoke npm shim targets directly so task prompts stay literal arguments, including newlines.
        const shim = readFileSync(candidate, 'utf8');
        const shimDirectory = dirname(candidate);
        const shimTarget = (target: string) => join(shimDirectory, ...target.split('\\'));
        const native = /^"%dp0%\\([^"\r\n]+\.exe)"[ \t]+%\*[ \t]*$/im.exec(shim);
        if (native) return { executable: shimTarget(native[1]), prefixArgs: [] };
        const script = /"%_prog%"[ \t]+"%dp0%\\([^"\r\n]+)"[ \t]+%\*[ \t]*$/im.exec(shim);
        if (script && /SET "_prog=node"/i.test(shim)) {
          const localNode = join(shimDirectory, 'node.exe');
          return {
            executable: statSync(localNode, { throwIfNoEntry: false })?.isFile() ? localNode : standalone ? 'node.exe' : process.execPath,
            prefixArgs: [shimTarget(script[1])],
          };
        }
        throw new Error(`Unsupported Windows CLI shim: ${candidate}. Use a native executable or an npm-generated shim.`);
      }
    }
  }
  return { executable: command, prefixArgs: [] };
}

function run(command: string, args: string[], cwd: string, signal?: AbortSignal, options: {
  onLine?: (line: string) => void;
  prefixLimit?: number;
} = {}): Promise<string> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const { executable, prefixArgs } = resolveCommand(command);
    const child = spawn(executable, [...prefixArgs, ...args], {
      cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32',
    });
    let output = '';
    let errors = '';
    let escalation: NodeJS.Timeout | undefined;
    const kill = (signalName: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        if (process.platform === 'win32') child.kill(signalName);
        else process.kill(-child.pid, signalName);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    };
    const abort = () => {
      kill('SIGTERM');
      escalation = setTimeout(() => kill('SIGKILL'), 2_000);
      escalation.unref();
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (options.onLine) {
      createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', options.onLine);
    } else {
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        output = options.prefixLimit === undefined
          ? (output + chunk).slice(-65_536)
          : (output + chunk).slice(0, options.prefixLimit);
      });
    }
    child.stderr.on('data', (chunk: Buffer) => { errors = (errors + chunk.toString()).slice(-65_536); });
    child.once('error', reject);
    child.once('close', code => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) {
        kill('SIGKILL');
        reject(signal.reason);
      } else if (code === 0) resolve(options.prefixLimit === undefined ? output.trim() : output);
      else reject(new Error(`${command} exited with code ${code}${errors ? `: ${errors.slice(-1000)}` : ''}`));
      clearTimeout(escalation);
    });
  });
}

async function runClaude(args: string[], cwd: string, signal: AbortSignal, hooks: RuntimeHooks) {
  let lastUpdate = 0;
  let pending: string | undefined;
  let timer: NodeJS.Timeout | undefined;
  let summary: string | undefined;
  let sawResult = false;
  let failed = false;

  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    if (pending && !signal.aborted) {
      hooks.onProgress({ message: pending });
      lastUpdate = Date.now();
    }
    pending = undefined;
  };
  const progress = (message: string) => {
    pending = message.trim().slice(0, 500);
    if (!pending) return;
    const remaining = 1000 - (Date.now() - lastUpdate);
    if (remaining <= 0) flush();
    else timer ??= setTimeout(flush, remaining);
  };

  try {
    await run('claude', args, cwd, signal, { onLine: line => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event?.type === 'result') {
        sawResult = true;
        failed = event.is_error === true || (typeof event.subtype === 'string' && event.subtype !== 'success');
        if (typeof event.result === 'string') summary = event.result.trim().slice(0, 2000) || undefined;
      }
      if (event?.type !== 'assistant' || !Array.isArray(event.message?.content)) return;
      for (const block of event.message.content) {
        if (block?.type === 'tool_use' && typeof block.name === 'string') {
          const path = block.input?.file_path ?? block.input?.path;
          const displayPath = typeof path === 'string' && isAbsolute(path) ? relative(cwd, path) : path;
          progress(`Using ${block.name}${typeof displayPath === 'string' && displayPath ? ` on ${displayPath}` : ''}`);
        } else if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          progress(block.text);
        }
      }
    } });
    if (failed) throw new Error('Claude reported an unsuccessful result');
    if (!sawResult) throw new Error('Claude exited without a result event');
    return summary;
  } catch (error) {
    if (failed && summary && !signal.aborted) throw new Error(summary, { cause: error });
    throw error;
  } finally {
    flush();
  }
}

const previewLimit = 3800;
const redactedFile = '[redacted sensitive file]';
const sensitivePath = (path: string) => path.split('/').some(part =>
  /^\.env|^\.(?:npmrc|netrc|pypirc|aws|ssh|docker|kube)$|^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:\.|$)|\.(?:pem|key|p12|pfx|keystore|jks)$|(?:^|[._-])(?:secrets?|credentials?|passwords?|tokens?|private[._-]?keys?|service[._-]?accounts?)(?:[._-]|$)/i.test(part),
);

async function buildDiffPreview(cwd: string, base: string, tree: string, paths: string[], signal: AbortSignal) {
  const hidden = paths.filter(sensitivePath);
  let preview = hidden.length ? redactedFile + '\n' : '';
  if (paths.length > hidden.length) {
    const exclusions = hidden.map(path => ':(top,literal,exclude)' + path);
    preview += await run('git', ['diff', '--no-renames', '--unified=2', '--no-ext-diff',
      '--no-textconv', '--no-color', '--submodule=short', base, tree, '--', ...exclusions],
      cwd, signal, { prefixLimit: previewLimit + 1 });
  }
  if (preview.length <= previewLimit) return preview.replace(/\n$/, '');
  const suffix = '\n[preview truncated]';
  const cutoff = previewLimit - suffix.length;
  const newline = preview.lastIndexOf('\n', cutoff);
  return preview.slice(0, newline >= cutoff - 200 ? newline : cutoff) + suffix;
}

export class DirectCliRuntime implements AgentRuntime {
  readonly kind: DirectKind;
  private readonly worktrees: WorktreeManager;
  private readonly command: 'claude' | 'codex';
  private readonly active = new Map<string, AbortController>();

  constructor(private readonly options: DirectCliOptions) {
    this.kind = options.kind;
    this.command = this.kind === 'direct-claude' ? 'claude' : 'codex';
    this.worktrees = new WorktreeManager(options.repo);
  }

  async healthCheck() {
    try {
      await run(this.command, ['--version'], this.options.repo, AbortSignal.timeout(5000));
      await git(this.options.repo, ['rev-parse', '--git-dir']);
      return true;
    } catch { return false; }
  }

  async startTask(task: RuntimeTask, hooks: RuntimeHooks): Promise<RuntimeResult> {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, hooks.signal]);
    this.active.set(task.taskId, controller);
    let worktree;
    let preserveBranch = false;
    try {
      signal.throwIfAborted();
      worktree = await this.worktrees.create(task.taskId);
      hooks.onProgress({ message: `Running ${this.command} in ${worktree.branch}`, branch: worktree.branch });
      const prompt = 'Make the requested changes locally. Leave commits, publishing, and pull requests to PingCrew.\n\n' + task.prompt;
      let summary: string | undefined;
      if (this.command === 'claude') {
        const gate = await startHookGate(worktree.path, { ...hooks, signal }, () => controller.abort());
        try {
          summary = await runClaude(['--print', '--verbose', '--output-format', 'stream-json',
            '--tools', this.options.claudeTools ?? 'Read,Edit,Write,Glob,Grep,Bash',
            '--permission-mode', 'acceptEdits',
            ...(gate ? ['--settings', gate.settingsPath] : []), '--', prompt], worktree.path, signal, hooks);
        } finally {
          await gate?.close();
        }
      } else {
        await run('codex', ['exec', '--sandbox', 'workspace-write', '--', prompt], worktree.path, signal);
      }

      const head = await git(worktree.path, ['symbolic-ref', '--short', 'HEAD'], signal);
      if (head.stdout.trim() !== worktree.branch) throw new Error('Agent switched away from the task branch');
      const revision = await git(worktree.path, ['rev-parse', 'HEAD'], signal);
      if (revision.stdout.trim() !== worktree.baseCommit) {
        await git(worktree.path, ['reset', '--soft', worktree.baseCommit], signal);
      }
      // Snapshot staged changes so the preview includes new files and matches the proposed commit.
      await git(worktree.path, ['add', '-A'], signal);
      const tree = (await git(worktree.path, ['write-tree'], signal)).stdout.trim();
      const { stdout } = await git(worktree.path, ['diff', '--no-renames', '--name-only', '-z', worktree.baseCommit, tree], signal);
      const paths = stdout.split('\0').filter(Boolean);
      if (!paths.length) return { status: 'COMPLETED', summary };
      const policy = evaluateApprovalPolicy({
        paths,
        action: this.options.publish,
        command: this.options.publish ? 'git push' : undefined,
      });
      const requireApproval = this.options.requireApprovalForChanges ??
        (Boolean(this.options.publish) || process.env.PINGCREW_ALWAYS_APPROVE === 'true');
      if (requireApproval || policy.requiresApproval) {
        const stat = await git(worktree.path, ['diff', '--no-renames', '--shortstat', worktree.baseCommit, tree], signal);
        const diffPreview = await buildDiffPreview(worktree.path, worktree.baseCommit, tree, paths, signal);
        const decision = await hooks.onApprovalNeeded(policy.reasons.join(', ') || 'Review code changes', {
          filesChanged: paths.length,
          diffStat: stat.stdout.trim() || undefined,
          diffPreview,
          files: paths.slice(0, 20).map(path => sensitivePath(path) ? redactedFile : path.slice(0, 150)),
          command: this.options.publish === 'create_pr' ? 'git push, then gh pr create'
            : this.options.publish === 'git_push' ? 'git push' : undefined,
        });
        if (decision === 'REJECTED') return { status: 'CANCELLED' };
      }

      signal.throwIfAborted();
      const staged = await git(worktree.path, ['write-tree'], signal);
      if (staged.stdout.trim() !== tree) throw new Error('The Git index changed after the approval preview was prepared');
      await git(worktree.path, ['commit', '-m', `PingCrew task ${task.taskId}`], signal);
      preserveBranch = true;
      if (this.options.publish) {
        hooks.onProgress({ message: `Pushing ${worktree.branch}` });
        await git(worktree.path, ['push', '--set-upstream', 'origin', worktree.branch], signal);
        if (this.options.publish === 'create_pr') {
          hooks.onProgress({ message: 'Creating pull request' });
          const title = task.prompt.trim().split(/\r?\n/, 1)[0].slice(0, 72).trimEnd() || `PingCrew task ${task.taskId}`;
          const body = summary ? `## Agent summary\n\n${summary}\n\n## Task\n\n${task.prompt}` : task.prompt;
          const output = await run('gh', ['pr', 'create', '--head', worktree.branch, '--title', title, '--body', body], worktree.path, signal);
          const prUrl = output.split(/\r?\n/).at(-1);
          if (!prUrl || !/^https?:\/\/\S+$/.test(prUrl)) throw new Error('gh did not return a pull request URL');
          return { status: 'COMPLETED', prUrl, summary };
        }
      }
      hooks.onProgress({ message: `Changes saved on ${worktree.branch}`, percent: 100 });
      return { status: 'COMPLETED', summary };
    } catch (error) {
      if (!signal.aborted) throw error;
      return { status: 'CANCELLED' };
    } finally {
      try {
        if (worktree) await this.worktrees.remove(worktree, preserveBranch);
      } finally {
        this.active.delete(task.taskId);
      }
    }
  }

  async cancelTask(taskId: string) { this.active.get(taskId)?.abort(); }
}
