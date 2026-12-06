export type TaskStatus = 'QUEUED' | 'RUNNING' | 'AWAITING_APPROVAL' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
export const runtimeKinds = ['direct-claude', 'direct-codex', 't3code-bridge', 'mock'] as const;
export type RuntimeKind = typeof runtimeKinds[number];
export type ApprovalDecision = 'APPROVED' | 'REJECTED';

export interface ProgressUpdate {
  message: string;
  percent?: number;
  branch?: string;
}

export interface TaskRecord {
  id: string;
  parentTaskId?: string;
  prompt: string;
  project?: string;
  chatId?: string;
  sourceMessageId?: string;
  threadId?: string;
  requesterName: string;
  status: TaskStatus;
  runnerId?: string;
  branch?: string;
  cardId?: string;
  progress?: ProgressUpdate;
  prUrl?: string;
  summary?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ApprovalDetails {
  toolUse?: boolean;
  filesChanged?: number;
  diffStat?: string;
  diffPreview?: string;
  files?: string[];
  command?: string;
}

export interface ApprovalRecord {
  id: string;
  taskId: string;
  nonce: string;
  reason: string;
  details?: ApprovalDetails;
  status: 'PENDING' | ApprovalDecision;
  cardId?: string;
  actorName?: string;
  createdAt: string;
  resolvedAt?: string;
}

export interface RunnerRecord {
  id: string;
  name: string;
  runtime: RuntimeKind;
  projects: string[];
  lastHeartbeatAt: string;
}

export interface AuditLogRecord {
  id: string;
  taskId: string;
  action: string;
  actorName?: string;
  createdAt: string;
}

export interface DailyDigestSummary {
  date: string;
  total: number;
  counts: Record<TaskStatus, number>;
}
