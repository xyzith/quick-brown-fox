---
name: deploy
description: Deploy the hub to its host with deploy/deploy.sh. Only once the owner says so; pushing main to fox-sync comes first.
---

# Deploy

Pushing rules: AGENTS.md 「Working here」. The hub.db backup it installs: `.claude/rules/backup.md`.

1. Deploy with `deploy/deploy.sh` (refuses a dirty tree; `--dry` shows what the hub host runs).
2. The host's checkout (a clone with remote `fox-sync`) fetches the commit from `fox-sync` itself, so push `main` there first (驗收 does); a commit `fox-sync` lacks is refused.
3. The host comes from `DEPLOY_HOST` (env: Quick Brown Fox's deploy script in the Repos tab sets it, FOX-128; or the optional `~/.config/fox/deploy.env`, which `deploy.sh` sources; `FOX_DEPLOY_ENV` names another file). Two more settings go the same way when the host's layout differs: `DEPLOY_DIR`, the hub's checkout there (default `workspace/fox`), and `DEPLOY_NODE_BIN`, the dir with its Node 22 `node` and `npm` (default nvm's 22.23.4, else the `node` on PATH); both absolute or relative to the host's home.
4. It fills in the placeholders of `deploy/fox.service` and `deploy/fox-backup.service` (the ssh user, its home, the checkout, the Node dir), installs the first when the result changes and the hub.db backup units every time, and copies the newest snapshot back (see hub.db backup).
5. The hub's config lives on its host in `~/.config/fox.env` (from `hub/.env.example`, chmod 600), not in the repo.
