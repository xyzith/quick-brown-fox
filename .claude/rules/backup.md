---
paths:
  - "deploy/**"
---

# hub.db backup

FOX-42. The hub's SQLite file (all tickets, the runner pairing table) is `~/.local/state/fox/hub.db` on the hub host (`FOX_DB` overrides it, relative to `hub/`; the backup unit runs there too), WAL mode.

- Daily snapshot: user units `fox-backup.timer` (`OnCalendar=daily`, `Persistent=true`) → `fox-backup.service` (oneshot) → `node deploy/backup-db.mjs` (plain node, `node:sqlite` `VACUUM INTO`, consistent while the hub writes; never `cp`). Writes `~/.local/state/fox/backup/hub-YYYY-MM-DD.db` (that directory even with `FOX_DB` set; local date, temp file + rename, 0600; a second run that day replaces it) and keeps the newest 7 by name. A run waits up to 10 min for NTP (the host may have no RTC: a catch-up run at boot), else it fails and writes nothing. `deploy/deploy.sh` fills in the placeholders of both units, installs them in `~/.config/systemd/user/` and `enable --now`s the timer on every deploy (a failure is only a warning; linger off refuses the whole deploy, FOX-315).
- Copy back: `deploy/deploy.sh` ends (EXIT trap, so also when the deploy fails) with `deploy/fetch-backup.sh [host]` (default `$DEPLOY_HOST`): scp the host's newest snapshot to `~/backup/fox-hub/` on the deploying machine (newest 7 kept). No host, no snapshot, host unreachable or scp failing → a warning, the deploy still succeeds; a newest snapshot more than 2 days old is copied with a warning (the timer stopped working).
- Before hub migrations (FOX-76, `.claude/rules/migrations.md`): when a one-time migration is pending the hub runs `node deploy/backup-db.mjs --before <first pending id>` itself at start, which writes `hub-YYYY-MM-DD-before-<id>.db` instead (the same directory and way, its own newest 7 kept; never replaced by the daily run, not copied back by `fetch-backup.sh`).
- Restore: by hand, nothing restores itself; the steps are in `~/AGENTS.md`. A repo with Deploy on whose settings were saved after that snapshot needs one Save again: its runner refuses the older ones (Deploy on in `.claude/rules/protocol.md`).
