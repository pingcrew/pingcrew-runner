import { describe, expect, it, vi } from 'vitest';
import { handleToolUse } from '../src/hook-gate.js';
import type { RuntimeHooks } from '../src/runtime.js';

const worktree = process.cwd();
const bash = (command: string) => ({ tool_name: 'Bash', tool_input: { command } });
const edit = (file_path: string) => ({ tool_name: 'Edit', tool_input: { file_path } });
const allow = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } };
const deny = { hookSpecificOutput: {
  hookEventName: 'PreToolUse', permissionDecision: 'deny',
  permissionDecisionReason: 'Rejected in PingCrew approval gate',
} };

function createHooks() {
  const controller = new AbortController();
  return {
    controller,
    hooks: {
      signal: controller.signal,
      onProgress: vi.fn(),
      onApprovalNeeded: vi.fn<RuntimeHooks['onApprovalNeeded']>(),
    },
  };
}

describe('Claude PreToolUse approval gate', () => {
  it('immediately allows green tools without requesting approval', async () => {
    const { hooks } = createHooks();
    expect(await handleToolUse(bash('npm test'), worktree, hooks)).toEqual(allow);
    expect(await handleToolUse(edit('src/file.ts'), worktree, hooks)).toEqual(allow);
    expect(hooks.onApprovalNeeded).not.toHaveBeenCalled();
  });

  it('waits for a live approval before allowing a red command', async () => {
    const { hooks } = createHooks();
    const decision = Promise.withResolvers<'APPROVED'>();
    hooks.onApprovalNeeded.mockReturnValue(decision.promise);
    const pending = handleToolUse(bash('git push'), worktree, hooks);
    const resolved = vi.fn();
    void pending.then(resolved);
    await Promise.resolve();
    expect(resolved).not.toHaveBeenCalled();
    expect(hooks.onApprovalNeeded).toHaveBeenCalledWith(expect.any(String), {
      toolUse: true, command: 'git push', files: undefined,
    });
    decision.resolve('APPROVED');
    expect(await pending).toEqual(allow);
  });

  it('denies a red tool on rejection', async () => {
    const { hooks } = createHooks();
    hooks.onApprovalNeeded.mockResolvedValue('REJECTED');
    expect(await handleToolUse(edit('.env'), worktree, hooks)).toEqual(deny);
    expect(hooks.onApprovalNeeded).toHaveBeenCalledWith(expect.any(String), {
      toolUse: true, command: undefined, files: ['.env'],
    });
  });

  it('denies a pending red tool as soon as the task aborts', async () => {
    const { controller, hooks } = createHooks();
    const decision = Promise.withResolvers<'APPROVED'>();
    hooks.onApprovalNeeded.mockReturnValue(decision.promise);
    const pending = handleToolUse(bash('git push'), worktree, hooks);
    controller.abort();
    expect(await pending).toEqual(deny);
    decision.resolve('APPROVED');
  });
});
