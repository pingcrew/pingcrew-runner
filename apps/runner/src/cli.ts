#!/usr/bin/env node
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  DirectCliRuntime, MockRuntime, RunnerClient, T3CodeBridgeRuntime,
  type AgentRuntime, type T3CodeBridgeHooks,
} from './index.js';

const { values } = parseArgs({ options: {
  runtime: { type: 'string' },
  name: { type: 'string' },
  repo: { type: 'string' },
  url: { type: 'string' },
  token: { type: 'string' },
  publish: { type: 'string' },
  'always-approve': { type: 'boolean' },
  help: { type: 'boolean' },
} });

async function main() {
  if (values.help) {
    console.log('Usage: pingcrew-runner [--runtime direct-claude|direct-codex|t3code-bridge|mock] [--name NAME] [--repo PATH] [--url WS_URL] [--token TOKEN] [--publish git_push|create_pr] [--always-approve]');
    return;
  }
  const env = process.env;
  const name = values.name ?? env.PINGCREW_RUNNER_NAME ?? 'local-runner';
  const repo = resolve(values.repo ?? env.PINGCREW_REPO_PATH ?? '.');
  const url = values.url ?? env.PINGCREW_CONTROL_PLANE_WS ?? 'ws://localhost:3080/ws/runner';
  const token = values.token ?? env.RUNNER_AUTH_TOKEN;
  if (!token) throw new Error('Provide --token or set RUNNER_AUTH_TOKEN');
  let runtime: AgentRuntime;
  const kind = values.runtime ?? env.PINGCREW_RUNTIME ?? 'direct-claude';
  switch (kind) {
    case 'mock':
      runtime = new MockRuntime();
      break;
    case 'direct-codex':
    case 'direct-claude': {
      const publish = (values.publish ?? env.PINGCREW_PUBLISH) || undefined;
      if (publish !== undefined && publish !== 'git_push' && publish !== 'create_pr') throw new Error('Invalid publish action. Use git_push or create_pr.');
      runtime = new DirectCliRuntime({
        repo, kind, publish,
        requireApprovalForChanges: values['always-approve'] ?? (env.PINGCREW_ALWAYS_APPROVE === 'true' ? true : undefined),
        claudeTools: env.PINGCREW_CLAUDE_TOOLS?.trim() || undefined,
      });
      break;
    }
    case 't3code-bridge': {
      const filename = env.PINGCREW_T3CODE_BRIDGE_MODULE;
      const bridge: T3CodeBridgeHooks | undefined = filename
        ? (await import(pathToFileURL(resolve(filename)).href)).default
        : undefined;
      if (!bridge || typeof bridge.runThread !== 'function') throw new Error('Configure PINGCREW_T3CODE_BRIDGE_MODULE with default-exported Effect RPC thread hooks');
      runtime = new T3CodeBridgeRuntime(env.PINGCREW_T3CODE_WS, bridge);
      break;
    }
    default:
      throw new Error(`Unknown runtime: ${kind}`);
  }
  if (!await runtime.healthCheck()) throw new Error(`Runtime health check failed: ${runtime.kind}`);
  const projects = (env.PINGCREW_PROJECTS ?? basename(repo)).split(',').map(alias => alias.trim()).filter(Boolean);
  const client = new RunnerClient({ url, token, name, runtime, projects });
  client.start();
  process.once('SIGINT', () => void client.stop().catch(console.error));
  process.once('SIGTERM', () => void client.stop().catch(console.error));
}

await main();
