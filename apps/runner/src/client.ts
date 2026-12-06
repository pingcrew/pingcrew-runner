import { randomUUID } from 'node:crypto';
import WebSocket, { type ClientOptions } from 'ws';
import { controlPlaneToRunnerSchema, type ApprovalDecision, type ApprovalDetails, type RunnerToControlPlaneMessage } from '@pingcrew/core';
import type { AgentRuntime, RuntimeTask } from './runtime.js';

export interface RunnerClientOptions {
  url: string;
  token: string;
  name: string;
  projects?: string[];
  runtime: AgentRuntime;
  heartbeatMs?: number;
  reconnectMs?: number;
  connectSocket?: (url: string, options: ClientOptions) => WebSocket | Promise<WebSocket>;
}

interface ActiveTask {
  controller: AbortController;
  done: Promise<void>;
  approval?: { requestId: string; reason: string; details?: ApprovalDetails; decide: (decision: ApprovalDecision) => void };
}

type TerminalMessage = Extract<RunnerToControlPlaneMessage, { type: 'task.completed' | 'task.failed' | 'task.cancelled' }>;

export class RunnerClient {
  readonly runnerId = randomUUID();
  private socket?: WebSocket;
  private heartbeat?: NodeJS.Timeout;
  private reconnect?: NodeJS.Timeout;
  private running = false;
  private registered = false;
  private readonly active = new Map<string, ActiveTask>();
  private readonly recentResults = new Map<string, TerminalMessage>();

  constructor(private readonly options: RunnerClientOptions) {
    if (!options.token) throw new Error('Runner token is required');
  }

  start() {
    if (this.running) return;
    this.running = true;
    void this.connect();
  }

  async stop() {
    this.running = false;
    this.registered = false;
    clearInterval(this.heartbeat);
    clearTimeout(this.reconnect);
    this.socket?.terminate();
    await Promise.all([...this.active].map(async ([id, task]) => {
      await this.cancel(id);
      await task.done;
    }));
  }

  private send(message: RunnerToControlPlaneMessage) {
    const socket = this.socket;
    if ((!this.registered && message.type !== 'runner.register') || socket?.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify(message), error => { if (error) socket.terminate(); });
  }

  private async connect() {
    const { token, url, name, runtime, projects = [], heartbeatMs = 10_000, reconnectMs = 1000 } = this.options;
    const config = { headers: { Authorization: `Bearer ${token}` }, handshakeTimeout: 5000, maxPayload: 128 * 1024 };
    let socket: WebSocket;
    try {
      socket = this.options.connectSocket
        ? await this.options.connectSocket(url, config)
        : new WebSocket(url, config);
    } catch (error) {
      console.error('Runner connection failed', error);
      if (this.running) this.reconnect = setTimeout(() => void this.connect(), reconnectMs);
      return;
    }
    if (!this.running) {
      socket.on('error', () => {});
      socket.terminate();
      return;
    }
    this.socket = socket;
    let receivedPong = true;
    socket.on('error', () => socket.terminate());
    socket.on('pong', () => { receivedPong = true; });
    const register = () => {
      this.send({ type: 'runner.register', runnerId: this.runnerId, name, runtime: runtime.kind, projects });
      this.heartbeat = setInterval(() => {
        if (!receivedPong) { socket.terminate(); return; }
        receivedPong = false;
        socket.ping();
        this.send({ type: 'runner.heartbeat' });
      }, heartbeatMs);
    };
    socket.on('message', raw => {
      if (this.socket !== socket || !this.running) return;
      let json: unknown;
      try { json = JSON.parse(raw.toString()); } catch { socket.close(1007); return; }
      const parsed = controlPlaneToRunnerSchema.safeParse(json);
      if (!parsed.success) { socket.close(1008); return; }
      const message = parsed.data;
      if (message.type === 'runner.registered') {
        if (message.runnerId !== this.runnerId) { socket.close(1008); return; }
        this.registered = true;
        for (const result of this.recentResults.values()) this.send(result);
        for (const [taskId, task] of this.active) {
          if (task.approval) this.send({
            type: 'approval.request', taskId, requestId: task.approval.requestId, reason: task.approval.reason, details: task.approval.details,
          });
        }
      } else if (!this.registered) {
        socket.close(1008);
      } else if (message.type === 'task.dispatch') {
        if (!this.active.has(message.taskId) && !this.recentResults.has(message.taskId)) this.runTask(message);
      } else if (message.type === 'approval.decision') {
        const approval = this.active.get(message.taskId)?.approval;
        if (approval?.requestId === message.requestId) approval.decide(message.decision);
      } else if (this.active.has(message.taskId)) {
        void this.cancel(message.taskId);
      } else {
        this.send(this.recentResults.get(message.taskId) ?? { type: 'task.cancelled', taskId: message.taskId });
      }
    });
    socket.once('close', () => {
      if (this.socket !== socket) return;
      clearInterval(this.heartbeat);
      this.registered = false;
      this.socket = undefined;
      if (this.running) this.reconnect = setTimeout(() => void this.connect(), reconnectMs);
    });
    if (socket.readyState === WebSocket.OPEN) register();
    else socket.once('open', register);
  }

  private runTask(task: RuntimeTask) {
    const { taskId } = task;
    const controller = new AbortController();
    const active: ActiveTask = { controller, done: Promise.resolve() };
    this.active.set(taskId, active);
    active.done = (async () => {
      let result: TerminalMessage;
      try {
        const outcome = await this.options.runtime.startTask(task, {
          signal: controller.signal,
          onProgress: progress => this.send({ type: 'task.progress', taskId, progress }),
          onApprovalNeeded: async (reason, details) => {
            if (controller.signal.aborted) return 'REJECTED';
            if (active.approval) throw new Error('A task can only wait on one approval at a time');
            const requestId = randomUUID();
            return new Promise<ApprovalDecision>(resolve => {
              active.approval = { requestId, reason, details, decide: decision => {
                active.approval = undefined;
                resolve(decision);
              } };
              this.send({ type: 'approval.request', taskId, requestId, reason, details });
            });
          },
        });
        result = outcome.status === 'CANCELLED' || controller.signal.aborted
          ? { type: 'task.cancelled', taskId }
          : { type: 'task.completed', taskId, prUrl: outcome.prUrl, summary: outcome.summary };
      } catch (error) {
        result = controller.signal.aborted ? { type: 'task.cancelled', taskId } : {
          type: 'task.failed', taskId, error: (error instanceof Error ? error.message : String(error)).slice(0, 4000) || 'Runtime failed',
        };
      }
      this.active.delete(taskId);
      this.recentResults.set(taskId, result);
      if (this.recentResults.size > 256) this.recentResults.delete(this.recentResults.keys().next().value!);
      this.send(result);
    })();
  }

  private async cancel(taskId: string) {
    const task = this.active.get(taskId);
    if (!task) return;
    try {
      task.controller.abort();
      task.approval?.decide('REJECTED');
      await this.options.runtime.cancelTask(taskId);
    } catch (error) {
      console.error('Runtime cancellation failed', error);
    }
  }
}
