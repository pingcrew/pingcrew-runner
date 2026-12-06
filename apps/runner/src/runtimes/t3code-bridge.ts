import WebSocket from 'ws';
import type { AgentRuntime, RuntimeHooks, RuntimeResult, RuntimeTask } from '../runtime.js';

export interface T3CodeBridgeHooks {
  runThread(socket: WebSocket, task: RuntimeTask, hooks: RuntimeHooks): Promise<RuntimeResult>;
  cancelThread?(socket: WebSocket, taskId: string): Promise<void>;
}

export class T3CodeBridgeRuntime implements AgentRuntime {
  readonly kind = 't3code-bridge';
  private readonly active = new Map<string, { socket: WebSocket; controller: AbortController }>();

  constructor(
    private readonly url = 'ws://127.0.0.1:3773/ws',
    private readonly bridge?: T3CodeBridgeHooks,
  ) {}

  private async connect(signal?: AbortSignal): Promise<WebSocket> {
    signal?.throwIfAborted();
    const socket = new WebSocket(this.url, { handshakeTimeout: 3000 });
    await new Promise<void>((resolve, reject) => {
      const abort = () => socket.terminate();
      signal?.addEventListener('abort', abort, { once: true });
      // Keep an error listener attached through close, including after the handshake.
      socket.on('error', reject);
      socket.once('open', resolve);
      socket.once('close', () => reject(new Error('t3code WebSocket closed during handshake')));
      socket.once('close', () => signal?.removeEventListener('abort', abort));
    });
    return socket;
  }

  async healthCheck() {
    try {
      const socket = await this.connect();
      socket.terminate();
      return true;
    } catch { return false; }
  }

  async startTask(task: RuntimeTask, hooks: RuntimeHooks): Promise<RuntimeResult> {
    if (!this.bridge) throw new Error('t3code Effect RPC thread hooks are required (PINGCREW_T3CODE_BRIDGE_MODULE)');
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, hooks.signal]);
    const socket = await this.connect(signal);
    this.active.set(task.taskId, { socket, controller });
    let rejectDisconnect: (error: Error) => void = () => {};
    const disconnected = new Promise<never>((_, reject) => { rejectDisconnect = reject; });
    const onClose = () => rejectDisconnect(new Error('t3code WebSocket disconnected'));
    socket.once('close', onClose);
    try {
      return await Promise.race([this.bridge.runThread(socket, task, { ...hooks, signal }), disconnected]);
    } catch (error) {
      if (!signal.aborted) throw error;
      return { status: 'CANCELLED' };
    } finally {
      this.active.delete(task.taskId);
      socket.off('close', onClose);
      socket.terminate();
    }
  }

  async cancelTask(taskId: string) {
    const active = this.active.get(taskId);
    if (!active) return;
    try {
      if (active.socket.readyState === WebSocket.OPEN) await this.bridge?.cancelThread?.(active.socket, taskId);
    } finally {
      active.controller.abort();
    }
  }
}
