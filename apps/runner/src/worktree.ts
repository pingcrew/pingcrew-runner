import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export function git(cwd: string, args: string[], signal?: AbortSignal) {
  return exec('git', args, { cwd, signal, maxBuffer: 8 * 1024 * 1024 });
}

export interface TaskWorktree {
  path: string;
  branch: string;
  baseCommit: string;
}

export class WorktreeManager {
  private readonly repo: string;
  constructor(repo: string) { this.repo = resolve(repo); }

  async create(taskId: string): Promise<TaskWorktree> {
    if (!/^[a-z\d][a-z\d_-]{0,127}$/i.test(taskId)) throw new Error('Invalid worktree task ID');
    const path = resolve(this.repo, '.pingcrew', 'worktrees', taskId);
    const branch = `pingcrew/${taskId}`;
    await mkdir(dirname(path), { recursive: true });
    const { stdout } = await git(this.repo, ['rev-parse', 'HEAD']);
    const baseCommit = stdout.trim();
    await git(this.repo, ['worktree', 'add', '-b', branch, path, baseCommit]);
    return { path, branch, baseCommit };
  }

  async remove(worktree: TaskWorktree, preserveBranch = false): Promise<void> {
    await git(this.repo, ['worktree', 'remove', '--force', worktree.path]);
    if (!preserveBranch) await git(this.repo, ['branch', '-D', worktree.branch]);
  }
}
