---
paths:
  - "shared/src/tickets.ts"
  - "shared/src/authorization.ts"
  - "shared/src/capacity.ts"
  - "hub/src/tickets.ts"
  - "hub/src/scheduler.ts"
  - "hub/src/start-gate.ts"
  - "hub/src/daily.ts"
  - "shared/src/daily.ts"
  - "runner/src/daily.ts"
  - "hub/web/src/daily.ts"
  - "hub/src/runners.ts"
  - "hub/src/app.ts"
  - "hub/src/relay.ts"
  - "shared/src/device.ts"
  - "runner/src/manager.ts"
  - "runner/src/runner.ts"
  - "runner/src/runner/**"
  - "runner/src/ticket-run.ts"
  - "runner/src/accept.ts"
  - "runner/src/sync.ts"
  - "runner/src/worker-cli.ts"
  - "runner/src/sessions.ts"
  - "runner/src/worktree.ts"
  - "runner/src/store.ts"
  - "runner/src/quota.ts"
  - "hub/web/src/ticket*.ts"
  - "hub/web/src/tickets.ts"
  - "hub/web/src/runner-card.ts"
  - "hub/web/src/runners.ts"
  - ".fox/**"
---

# Protocol and runner (M2): tickets and the scheduler

Planners, tickets, runner order, start authorizations, the scheduler, 驗收, merge checks and the canonical copy.

This page is only an index (FOX-113): the rules are split by topic, each loading only for its own files. Read the one you need when its files are not the ones you touch.

- `.claude/rules/tickets-planner.md`: Planners (drafting with the owner, `ticket list` / `ticket show N`, ticket images).
- `.claude/rules/tickets-flow.md`: Tickets (spec, ids, priority, prerequisites, the ticket session, followups, the review loop, come-backs, `ticket test`, cost and tokens), Ticket kinds, Manual steps.
- `.claude/rules/tickets-scheduler.md`: Runner order, Start authorizations, Scheduler (limits, gates, estimate, pins), Reassign.
- `.claude/rules/tickets-accept.md`: 驗收, Merge check, Canonical copy (`fox-sync`).
- `.claude/rules/tickets-daily.md`: Daily full test, Weekly check.
