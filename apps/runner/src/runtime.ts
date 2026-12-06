import type { ApprovalDecision, ApprovalDetails, ProgressUpdate, RuntimeKind } from '@pingcrew/core';

export interface RuntimeTask {
  taskId: string;
  prompt: string;
  project?: string;
}

export interface RuntimeHooks {
  signal: AbortSignal;
  onProgress(update: ProgressUpdate): void;
  onApprovalNeeded(reason: string, details?: ApprovalDetails): Promise<ApprovalDecision>;
}

export type RuntimeResult =
  | { status: 'COMPLETED'; prUrl?: string; summary?: string }
  | { status: 'CANCELLED' };

export interface AgentRuntime {
  readonly kind: RuntimeKind;
  healthCheck(): Promise<boolean>;
  startTask(task: RuntimeTask, hooks: RuntimeHooks): Promise<RuntimeResult>;
  cancelTask(taskId: string): Promise<void>;
}
