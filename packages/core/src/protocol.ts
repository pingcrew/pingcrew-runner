import { z } from 'zod';
import { runtimeKinds } from './types.js';

const id = z.string().min(1);
const task = { taskId: id };
export const approvalDecisionSchema = z.enum(['APPROVED', 'REJECTED']);
export const progressSchema = z.object({ message: id, percent: z.number().min(0).max(100).optional(), branch: id.optional() });
export const approvalDetailsSchema = z.object({
  toolUse: z.boolean().optional(),
  filesChanged: z.number().int().nonnegative().optional(),
  diffStat: id.optional(),
  diffPreview: z.string().max(4000).optional(),
  files: z.array(id).optional(),
  command: id.optional(),
});
export const runnerToControlPlaneSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('runner.register'), runnerId: id, name: id, runtime: z.enum(runtimeKinds), projects: z.array(id).default([]) }),
  z.object({ type: z.literal('runner.heartbeat') }),
  z.object({ type: z.literal('task.progress'), ...task, progress: progressSchema }),
  z.object({ type: z.literal('approval.request'), ...task, requestId: id, reason: id, details: approvalDetailsSchema.optional() }),
  z.object({ type: z.literal('task.completed'), ...task, prUrl: z.string().url().optional(), summary: z.string().max(2000).optional() }),
  z.object({ type: z.literal('task.failed'), ...task, error: id }),
  z.object({ type: z.literal('task.cancelled'), ...task }),
]);
export const controlPlaneToRunnerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('runner.registered'), runnerId: id }),
  z.object({ type: z.literal('task.dispatch'), ...task, prompt: id, project: id.optional() }),
  z.object({ type: z.literal('approval.decision'), ...task, requestId: id, decision: approvalDecisionSchema }),
  z.object({ type: z.literal('task.cancel'), ...task }),
]);
export type RunnerToControlPlaneMessage = z.infer<typeof runnerToControlPlaneSchema>;
export type ControlPlaneToRunnerMessage = z.infer<typeof controlPlaneToRunnerSchema>;
