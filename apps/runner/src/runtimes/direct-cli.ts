import { spawn } from 'node:child_process';
import { evaluateApprovalPolicy } from '@pingcrew/core';
import type { AgentRuntime, RuntimeHooks, RuntimeResult, RuntimeTask } from '../runtime.js';
import { git, WorktreeManager } from '../worktree.js';

type DirectKind = 'direct-claude' | 'direct-codex';

export interface DirectCliOptions {
  repo: string;
  kind: DirectKind;
  publish?: 'git_push' | 'create_pr';
}

function run(command: string, args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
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
    child.stdout.on('data', (chunk: Buffer) => { output = (output + chunk.toString()).slice(-65_536); });
    child.stderr.on('data', (chunk: Buffer) => { errors = (errors + chunk.toString()).slice(-65_536); });
    child.once('error', reject);
    child.once('close', code => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) {
        kill('SIGKILL');
        reject(signal.reason);
      } else if (code === 0) resolve(output.trim());
      else reject(new Error(`${command} exited with code ${code}${errors ? `: ${errors.slice(-1000)}` : ''}`));
      clearTimeout(escalation);
    });
  });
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
      const prompt = 'Make the requested changes locally. Leave publishing and pull requests to PingCrew.\n\n' + task.prompt;
      const args = this.command === 'claude'
        ? ['--print', '--tools', 'Read,Edit,Write,Glob,Grep', '--permission-mode', 'acceptEdits', '--', prompt]
        : ['exec', '--sandbox', 'workspace-write', '--', prompt];
      await run(this.command, args, worktree.path, signal);

      const head = await git(worktree.path, ['symbolic-ref', '--short', 'HEAD'], signal);
      if (head.stdout.trim() !== worktree.branch) throw new Error('Agent switched away from the task branch');
      const { stdout } = await git(worktree.path, ['diff', '--no-renames', '--name-only', '-z', worktree.baseCommit], signal);
      const untracked = await git(worktree.path, ['ls-files', '--others', '--exclude-standard', '-z'], signal);
      const paths = [...new Set((stdout + untracked.stdout).split('\0').filter(Boolean))];
      if (!paths.length) return { status: 'COMPLETED' };
      const policy = evaluateApprovalPolicy({
        paths,
        action: this.options.publish,
        command: this.options.publish ? 'git push' : undefined,
      });
      if (policy.requiresApproval) {
        const stat = await git(worktree.path, ['diff', '--no-renames', '--shortstat', worktree.baseCommit], signal);
        const decision = await hooks.onApprovalNeeded(policy.reasons.join(', '), {
          filesChanged: paths.length,
          diffStat: stat.stdout.trim() || undefined,
          files: paths.slice(0, 20).map(path => path.slice(0, 150)),
          command: this.options.publish === 'create_pr' ? 'git push, then gh pr create'
            : this.options.publish === 'git_push' ? 'git push' : undefined,
        });
        if (decision === 'REJECTED') return { status: 'CANCELLED' };
      }

      signal.throwIfAborted();
      await git(worktree.path, ['add', '-A'], signal);
      const staged = await git(worktree.path, ['diff', '--cached', '--name-only', '-z'], signal);
      if (staged.stdout) await git(worktree.path, ['commit', '-m', `PingCrew task ${task.taskId}`], signal);
      preserveBranch = true;
      if (this.options.publish) {
        await git(worktree.path, ['push', '--set-upstream', 'origin', worktree.branch], signal);
        if (this.options.publish === 'create_pr') {
          const output = await run('gh', ['pr', 'create', '--head', worktree.branch, '--title', `PingCrew task ${task.taskId}`, '--body', task.prompt], worktree.path, signal);
          const prUrl = output.split(/\r?\n/).at(-1);
          if (!prUrl || !/^https?:\/\/\S+$/.test(prUrl)) throw new Error('gh did not return a pull request URL');
          return { status: 'COMPLETED', prUrl };
        }
      }
      hooks.onProgress({ message: `Changes saved on ${worktree.branch}`, percent: 100 });
      return { status: 'COMPLETED' };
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
