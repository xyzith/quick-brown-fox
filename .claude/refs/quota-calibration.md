# Quota calibration

From AGENTS.md's 「Protocol and runner (M2)」 section; rarely needed.

- Quota calibration (`runner/src/quota-log.ts`): rate_limit_event has no timestamp, so the runner appends each utilization change with its own clock to `stateDir/quota-log.jsonl` (0600). `fox-runner quota report [--backfill] [--projects DIR]…` joins it with the per-message token usage in `~/.claude/projects` and prints, per 5-hour window, tokens spent against utilization reached, and weighted tokens per 1% split peak (weekdays 05–11 Pacific) / off-peak. `--backfill` recovers points from old `out.jsonl` via the preceding assistant message's transcript time. Only usage claude logs on this machine is counted.
