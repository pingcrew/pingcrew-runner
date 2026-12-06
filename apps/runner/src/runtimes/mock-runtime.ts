import { setTimeout } from 'node:timers/promises';
import type { AgentRuntime, RuntimeHooks, RuntimeResult, RuntimeTask } from '../runtime.js';

export class MockRuntime implements AgentRuntime {
  readonly kind = 'mock';
  private readonly active = new Map<string, AbortController>();
  async healthCheck() { return true; }

  async startTask(task: RuntimeTask, hooks: RuntimeHooks): Promise<RuntimeResult> {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, hooks.signal]);
    this.active.set(task.taskId, controller);
    try {
      hooks.onProgress({ message: 'Mock runtime started', percent: 25 });
      await setTimeout(5, undefined, { signal });
      hooks.onProgress({ message: 'Ready to publish changes', percent: 75 });
      const decision = await hooks.onApprovalNeeded('Final confirmation before git_push');
      if (signal.aborted || decision === 'REJECTED') return { status: 'CANCELLED' };
      hooks.onProgress({ message: 'Mock pull request created', percent: 100 });
      return { status: 'COMPLETED', prUrl: `https://example.com/mock/pull/${encodeURIComponent(task.taskId)}` };
    } catch (error) {
      if (!signal.aborted) throw error;
      return { status: 'CANCELLED' };
    } finally {
      this.active.delete(task.taskId);
    }
  }

  async cancelTask(taskId: string) { this.active.get(taskId)?.abort(); }
}
