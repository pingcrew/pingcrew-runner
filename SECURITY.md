# Security Policy

PingCrew follows a Bring-Your-Own-Subscription (BYOS) security model:

- Source code and AI CLI credentials stay on your own machines inside the PingCrew Runner.
- The Control Plane stores only task metadata, approval decisions, and audit logs—never full repository source files.
- High-risk commands (`git push`, `rm -rf`, migrations, deploys) and sensitive paths require explicit Lark or Slack approval with single-use nonces.

## Reporting a Vulnerability

Please report security issues privately to **security@getpingcrew.com**. Do not open public GitHub issues for undisclosed vulnerabilities. We aim to acknowledge reports within 24 hours.
