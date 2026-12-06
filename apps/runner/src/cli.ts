#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { runHookClient } from './hook-gate.js';
import {
  DirectCliRuntime, MockRuntime, RunnerClient, T3CodeBridgeRuntime,
  git, resolveCommand, type AgentRuntime, type T3CodeBridgeHooks,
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
  version: { type: 'boolean' },
  'claude-hook-port': { type: 'string' },
  'claude-hook-token': { type: 'string' },
} });

function available(command: string) {
  try {
    const { executable, prefixArgs } = resolveCommand(command);
    return spawnSync(executable, [...prefixArgs, '--version'], {
      stdio: 'ignore', timeout: 5000, windowsHide: true,
    }).status === 0;
  } catch {
    return false;
  }
}

async function insideWorkTree(repo: string) {
  try {
    return (await git(repo, ['rev-parse', '--is-inside-work-tree'])).stdout.trim() === 'true';
  } catch {
    return false;
  }
}

async function demoRepo() {
  const repo = join(homedir(), '.pingcrew', 'demo-repo');
  await mkdir(repo, { recursive: true });
  const entries = await readdir(repo);
  if (!entries.includes('.git')) {
    if (entries.length) throw new Error(`Move existing files out of ${repo} to initialize the demo repository.`);
    await git(repo, ['init']);
  }
  try {
    await git(repo, ['rev-parse', '--verify', 'HEAD']);
  } catch {
    try {
      await writeFile(join(repo, 'README.md'), '# PingCrew demo\n\nTry asking your agent to add a section to this file.\n', { flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    await git(repo, ['add', '--', 'README.md']);
    await git(repo, ['-c', 'user.name=PingCrew', '-c', 'user.email=demo@pingcrew.local',
      '-c', 'commit.gpgsign=false', 'commit', '--only', '-m', 'Initialize PingCrew demo', '--', 'README.md']);
  }
  return repo;
}

async function main() {
  if (values['claude-hook-port'] && values['claude-hook-token']) {
    runHookClient(values['claude-hook-port'], values['claude-hook-token']);
    return;
  }
  if (values.version) {
    console.log('pingcrew-runner 0.1.0');
    return;
  }
  if (values.help) {
    console.log('Usage: pingcrew-runner [--runtime auto|direct-claude|direct-codex|t3code-bridge|mock] [--name NAME] [--repo PATH] [--url WS_URL] [--token TOKEN] [--publish git_push|create_pr] [--always-approve]');
    console.log('Defaults to auto: tries Codex, then Claude Code, then mock.');
    return;
  }
  const env = process.env;
  const name = values.name ?? env.PINGCREW_RUNNER_NAME ?? 'local-runner';
  let repo = resolve(values.repo ?? env.PINGCREW_REPO_PATH ?? '.');
  const url = values.url ?? env.PINGCREW_CONTROL_PLANE_WS ?? 'ws://localhost:3080/ws/runner';
  const token = values.token ?? env.RUNNER_AUTH_TOKEN;
  if (!token) throw new Error('Provide --token or set RUNNER_AUTH_TOKEN');
  let runtime: AgentRuntime;
  let kind = values.runtime ?? env.PINGCREW_RUNTIME ?? 'auto';
  const auto = kind === 'auto';
  if (auto) {
    if (available('codex')) kind = 'direct-codex';
    else if (available('claude')) kind = 'direct-claude';
    else {
      console.warn('[PingCrew] Codex and Claude Code are unavailable on PATH. Using mock so you can test the approval loop.');
      kind = 'mock';
    }
  }
  if (kind === 'direct-codex' || kind === 'direct-claude') {
    const agent = kind === 'direct-codex' ? 'codex' : 'claude';
    const hasGit = available('git');
    const hasAgent = auto || available(agent);
    if (!hasGit) {
      const install = process.platform === 'win32' ? 'winget install --id Git.Git -e' : 'https://git-scm.com/install/';
      console.warn(`[PingCrew] Git is unavailable on PATH. Install Git: ${install}. Then open a new terminal.`);
    }
    if (!hasAgent) {
      const install = agent === 'codex' ? 'npm install -g @openai/codex' : 'https://code.claude.com/docs/en/setup';
      console.warn(`[PingCrew] ${agent} is unavailable on PATH. Install it (${install}), then open a new terminal and sign in.`);
    }
    if (!hasGit || !hasAgent) {
      console.warn('[PingCrew] Using mock so you can test the approval loop.');
      kind = 'mock';
    } else if (!await insideWorkTree(repo)) {
      console.warn(`[PingCrew] "${repo}" is not a Git work tree. Preparing a demo repository.`);
      try {
        repo = await demoRepo();
        console.warn(`[PingCrew] Using demo repository at "${repo}".`);
      } catch (error) {
        console.warn(`[PingCrew] Could not prepare the demo repository. Using mock. ${(error as Error).message}`);
        kind = 'mock';
      }
    }
  }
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
