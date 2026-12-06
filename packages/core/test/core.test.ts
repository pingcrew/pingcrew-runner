import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertTransition, canTransition, classifyToolUse, controlPlaneToRunnerSchema, evaluateApprovalPolicy, runnerToControlPlaneSchema, type TaskStatus } from '../src/index.js';

describe('task state machine', () => {
  const valid: Record<TaskStatus, TaskStatus[]> = {
    QUEUED: ['RUNNING', 'FAILED', 'CANCELLED'],
    RUNNING: ['AWAITING_APPROVAL', 'COMPLETED', 'FAILED', 'CANCELLED'],
    AWAITING_APPROVAL: ['RUNNING', 'CANCELLED'],
    COMPLETED: [], FAILED: [], CANCELLED: [],
  };

  it('accepts exactly the allowed transitions', () => {
    const statuses = Object.keys(valid) as TaskStatus[];
    for (const from of statuses) {
      for (const to of statuses) {
        const allowed = valid[from].includes(to);
        expect(canTransition(from, to)).toBe(allowed);
        if (allowed) expect(() => assertTransition(from, to)).not.toThrow();
        else expect(() => assertTransition(from, to)).toThrow(/Invalid task transition/);
      }
    }
  });
});

describe('approval policy', () => {
  it.each(['git push origin main', 'rm -rf ./temp', 'rm -fr temp', 'deploy', 'DROP TABLE foo', 'migrate up', 'git clean --force'])(
    'flags %s', command => {
      expect(evaluateApprovalPolicy({ command }).reasons).toContain('Dangerous command');
    },
  );

  it.each(['.env', 'apps/api/.env.production', 'db/migrations/001.sql', 'infra/app.tf', 'src\\auth\\index.ts'])(
    'flags %s', path => {
      expect(evaluateApprovalPolicy({ paths: [path] }).requiresApproval).toBe(true);
    },
  );

  it('flags changes above ten and both publication actions', () => {
    expect(evaluateApprovalPolicy({ filesChanged: 11 }).requiresApproval).toBe(true);
    expect(evaluateApprovalPolicy({ action: 'create_pr' }).requiresApproval).toBe(true);
    expect(evaluateApprovalPolicy({ action: 'git_push' }).requiresApproval).toBe(true);
    expect(evaluateApprovalPolicy({ filesChanged: 10, command: 'git status', paths: ['src/oauth/index.ts'] })).toEqual({
      requiresApproval: false, reasons: [],
    });
  });
});

describe('runner protocol', () => {
  it.each([
    { type: 'runner.register', runnerId: 'r', name: 'runner', runtime: 'mock' },
    { type: 'runner.heartbeat' },
    { type: 'task.progress', taskId: 't', progress: { message: 'Working', percent: 90 } },
    { type: 'approval.request', taskId: 't', requestId: 'a', reason: 'Push' },
    { type: 'task.completed', taskId: 't', prUrl: 'https://example.com/pr/1' },
    { type: 'task.failed', taskId: 't', error: 'Failed' },
    { type: 'task.cancelled', taskId: 't' },
  ])('accepts $type', message => {
    expect(runnerToControlPlaneSchema.safeParse(message).success).toBe(true);
    expect(controlPlaneToRunnerSchema.safeParse(message).success).toBe(false);
  });

  it.each([
    { type: 'runner.registered', runnerId: 'r' },
    { type: 'task.dispatch', taskId: 't', prompt: 'Do work' },
    { type: 'approval.decision', taskId: 't', requestId: 'a', decision: 'APPROVED' },
    { type: 'task.cancel', taskId: 't' },
  ])('accepts $type', message => {
    expect(controlPlaneToRunnerSchema.safeParse(message).success).toBe(true);
    expect(runnerToControlPlaneSchema.safeParse(message).success).toBe(false);
  });

  it('retains previews and summaries within protocol limits', () => {
    const approval = { type: 'approval.request', taskId: 't', requestId: 'a', reason: 'Review diff' };
    const completed = { type: 'task.completed', taskId: 't' };
    const withDiff = { ...approval, details: { diffPreview: '+'.repeat(4000) } };
    const withSummary = { ...completed, summary: 's'.repeat(2000) };
    expect(runnerToControlPlaneSchema.parse(withDiff)).toEqual(withDiff);
    expect(runnerToControlPlaneSchema.parse(withSummary)).toEqual(withSummary);
    expect(runnerToControlPlaneSchema.safeParse({ ...approval, details: { diffPreview: '+'.repeat(4001) } }).success).toBe(false);
    expect(runnerToControlPlaneSchema.safeParse({ ...completed, summary: 's'.repeat(2001) }).success).toBe(false);
  });

  it('rejects malformed payloads', () => {
    expect(runnerToControlPlaneSchema.safeParse({ type: 'task.progress', taskId: 't', progress: { message: 'Working', percent: 101 } }).success).toBe(false);
    expect(runnerToControlPlaneSchema.safeParse({ type: 'approval.request', taskId: 't' }).success).toBe(false);
    expect(controlPlaneToRunnerSchema.safeParse({ type: 'approval.decision', taskId: 't', requestId: 'a', decision: 'yes' }).success).toBe(false);
  });
});

describe('tool-use policy', () => {
  it.each([
    'npm test', 'npm run test', 'npm run build && npm run typecheck && npm run lint',
    'npx vitest run', 'npx tsc --noEmit', 'vitest run', 'tsc -b', 'pytest', 'go test ./...',
    'cargo test', 'git status --short', 'git diff HEAD', 'git log -5', 'ls -l', 'pwd', 'cat README.md',
    'rg classifyToolUse packages', 'find src -type f',
  ])('allows %s', command => {
    expect(classifyToolUse({ toolName: 'Bash', command })).toEqual({ level: 'green' });
  });

  it.each([
    'rm -rf temp', 'git push', 'curl example.com', 'wget example.com', 'sudo ls',
    'npm run deploy', 'npm run migrate', 'drop table foo', 'kill 123', 'chmod 777 file',
    'chown boss file', 'npm run custom', 'npm test; git status', 'git status > output',
    'npm test >> output', 'git log | sh', 'git log | bash', 'git log | cat',
    'git diff $(pwd)', 'ls `pwd`', 'npm test && unknown', 'npm test &', 'npm test\ngit status',
    'find . -delete', 'find . -exec touch marker +', 'rg --pre=node needle', 'git diff --output=out',
    'cat .env', 'git diff -- .env',
  ])('requires approval for %s', command => {
    expect(classifyToolUse({ toolName: 'Bash', command })).toMatchObject({ level: 'red', reason: expect.any(String) });
  });

  it('allows worktree files and blocks traversal, symlinks and sensitive paths', () => {
    const worktreeRoot = mkdtempSync(join(tmpdir(), 'pingcrew-policy-'));
    try {
      const classify = (filePath: string, toolName = 'Edit') => classifyToolUse({ toolName, filePath, worktreeRoot }).level;
      for (const toolName of ['Read', 'Edit', 'Write', 'Glob', 'Grep']) {
        expect(classify('src/feature.ts', toolName)).toBe('green');
      }
      symlinkSync(tmpdir(), join(worktreeRoot, 'outside'));
      symlinkSync(join(tmpdir(), 'missing-pingcrew-policy-target'), join(worktreeRoot, 'dangling'));
      symlinkSync(join(worktreeRoot, '.env'), join(worktreeRoot, 'credentials'));
      for (const path of ['../other.ts', join(worktreeRoot + '-sibling', 'file.ts'),
        'outside/new.ts', 'dangling', 'credentials', 'apps/.env', '.env.local', 'db/migrations/001.sql',
        'infra/config.ts', 'src/auth/login.ts', '.claude/settings.json', '.git/config', '.ssh/config', 'id_rsa', 'cert.pem', 'secret.key']) {
        expect(classify(path), path).toBe('red');
      }
    } finally {
      rmSync(worktreeRoot, { recursive: true, force: true });
    }
  });
});
