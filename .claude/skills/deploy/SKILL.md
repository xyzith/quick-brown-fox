---
name: deploy
description: Deploy the hub to its host with deploy/deploy.sh. Only once the owner says so; pushing main to fox-sync comes first.
---

# Deploy

Pushing rules: AGENTS.md 「Working here」. The hub.db backup it installs: `.claude/rules/backup.md`.

1. Deploy with `deploy/deploy.sh` (refuses a dirty tree; `--dry` shows what the hub host runs).
2. The host's checkout (a clone with remote `fox-sync`) fetches the commit from `fox-sync` itself, so push `main` there first (驗收 does); a commit `fox-sync` lacks is refused.
3. The host comes from `DEPLOY_HOST` (env: Quick Brown Fox's deploy script in the Repos tab sets it, FOX-128; or the optional `~/.config/fox/deploy.env`, which `deploy.sh` sources; `FOX_DEPLOY_ENV` names another file). Two more settings go the same way when the host's layout differs: `DEPLOY_DIR`, the hub's checkout there (default `workspace/fox`), and `DEPLOY_NODE_BIN`, the dir with its Node 22 `node` and `npm` (default nvm's 22.23.4, else the `node` on PATH); both absolute or relative to the host's home.
4. It fills in the placeholders of `deploy/fox.service` and `deploy/fox-backup.service` (the checkout, the Node dir), installs them every time as systemd user units of the ssh user (`~/.config/systemd/user/`), restarts the hub with `systemctl --user`, and copies the newest snapshot back (see hub.db backup).
5. The hub's config lives on its host in `~/.config/fox.env` (from `hub/.env.example`, chmod 600), not in the repo.
6. No sudo (FOX-315). Linger must be on for that user (`sudo loginctl enable-linger $USER`, once, by the owner); off, the deploy is refused. A host that still has the old system unit `/etc/systemd/system/fox.service` loses it in its next deploy, just before the user unit starts, so two hubs never open the same hub.db; that needs passwordless sudo once. Without it the deploy is refused before it changes anything and prints the commands to run by hand. Hub log: `journalctl --user -u fox` on the host.
