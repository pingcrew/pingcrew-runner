# PingCrew Runner (Open-Source BYOS Agent Executor)

**Assign coding agents in Slack or Lark. Approve risky changes on your phone. Code never leaves your machines.**

`pingcrew-runner` is the MIT-licensed, auditable local execution daemon for **[PingCrew](https://getpingcrew.com)** — the Bring-Your-Own-Subscription (BYOS) multi-agent control plane for engineering teams.

## Why the Runner Is 100% Open Source

When an agent runs inside your private repositories, you should be able to inspect every line of code that touches your filesystem and credentials:

- **Zero Token Markup (BYOS)**: Reuses your team's existing local `claude` (Claude Code), `codex`, or `t3code` server subscriptions.
- **Source Code Stays Local**: Every task executes inside an isolated Git worktree (`.pingcrew/worktrees/<taskId>`). Only task progress, diff stats, and approval requests are sent over an authenticated outbound WebSocket (`WSS`) to the Control Plane.
- **Zero Inbound Ports**: Outbound WebSocket connection means no firewall holes, VPN changes, or public IP required.
- **Built-In Safety Gate**: High-risk commands (`git push`, `rm -rf`, migrations, deploys), large/sensitive file edits (`.env`, `migrations/`, `infra/`, `auth/`), and PR submissions pause automatically until approved in Slack or Lark.

## Supported Runtimes

| Runtime | Flag / Env | Description |
| :--- | :--- | :--- |
| **Claude Code CLI** | `PINGCREW_RUNTIME=direct-claude` | Spawns local `claude` CLI inside an isolated Git worktree |
| **Codex CLI** | `PINGCREW_RUNTIME=direct-codex` | Spawns local `codex` CLI inside an isolated Git worktree |
| **T3Code Bridge** | `PINGCREW_RUNTIME=t3code-bridge` | Bridges to a local `t3code` server over WebSocket RPC |
| **Mock Runtime** | `PINGCREW_RUNTIME=mock` | Deterministic dry-run simulator for testing approval flows |

## Quick Start

Requires **Node.js 22+** (tested on Node 24).

```bash
git clone https://github.com/pingcrew/pingcrew-runner.git
cd pingcrew-runner
npm install
npm run build

PINGCREW_CONTROL_PLANE_WS=wss://app.getpingcrew.com/ws/runner \
RUNNER_AUTH_TOKEN=<your-runner-token> \
PINGCREW_RUNNER_NAME=mac-mini-01 \
PINGCREW_RUNTIME=direct-claude \
PINGCREW_REPO_PATH=/path/to/your/repo \
npm start
```

## Development & Verification

```bash
npm run typecheck
npm run build
npm test
```

## PingCrew Control Plane (Hosted & Self-Hosted Docker)

Need the full **Slack & Lark team control plane** (interactive mobile approval cards, multi-runner orchestration, audit logs, and automated daily executive digests)?

- Website: **https://getpingcrew.com**
- Docs & Install: **https://pingcrew.dev**
- Security disclosures: **security@getpingcrew.com**

## License

MIT — see [LICENSE](./LICENSE).
