import { describe, expect, it } from 'vitest';
import { assertTransition, canTransition, controlPlaneToRunnerSchema, evaluateApprovalPolicy, runnerToControlPlaneSchema, type TaskStatus } from '../src/index.js';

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

  it('rejects malformed payloads', () => {
    expect(runnerToControlPlaneSchema.safeParse({ type: 'task.progress', taskId: 't', progress: { message: 'Working', percent: 101 } }).success).toBe(false);
    expect(runnerToControlPlaneSchema.safeParse({ type: 'approval.request', taskId: 't' }).success).toBe(false);
    expect(controlPlaneToRunnerSchema.safeParse({ type: 'approval.decision', taskId: 't', requestId: 'a', decision: 'yes' }).success).toBe(false);
  });
});
