<p align="center">English | <a href="README.zh-TW.md">繁體中文</a></p>

<p align="center">
  <img src="hub/web/assets/app-any-512.png" width="160" alt="Quick Brown Fox logo: a character with brown hair, fox ears and one amber eye showing">
</p>

<h1 align="center">Quick Brown Fox</h1>

<p align="center">A self-hosted ticket system for coding agents.</p>

<p align="center">
  <img src=".github/ticket-detail.png" alt="A ticket's page in Quick Brown Fox, in the Fox theme: warm browns over a picture of an autumn forest. The ticket Shopping list is in review: its three acceptance criteria are each marked Passing, the unit and end-to-end tests have no failures, and the Accept (merge + deploy) button waits for the owner. The mascot Brom Fox, a young woman with fox ears and a fox tail, stands on one leg below the ticket list, typing on a laptop.">
</p>

<p align="center"><em>A finished ticket: each acceptance criterion shows its test result, and the owner presses Accept to merge and deploy the work.</em></p>

You write a ticket with acceptance criteria; a runner on one of your own machines works on it in a git worktree with the `claude` CLI: end-to-end tests first, then the code, then a review. You read the result on a web page, on a desktop or a phone, and press Accept, which squashes the work onto the repo's base branch, pushes it and runs that repo's deploy script. The same page chats with the sessions, shows each account's quota, and runs a daily full test.

It is a personal project for one owner (several people can be let in, but there are no roles: everyone who gets in is an owner). There is no support promise.

## How it fits together

```
browser ──HTTPS──> Cloudflare (Access + Tunnel) ──> hub (127.0.0.1:3010)
                                                      ^
runner (any machine) ──WebSocket, through Cloudflare──┘
   └─ claude sessions, git worktrees, tests, deploy scripts
```

| Part | Runs on | What it does |
|---|---|---|
| `hub/` | one always-on machine | Serves the page, stores tickets in SQLite, relays between browsers and runners. It never executes commands itself. |
| `runner/` | one or more machines | Dials the hub and runs the sessions. Carries out only commands signed by a browser paired with it. |
| `shared/` | both | Protocol types and signing code. |

A runner may share the hub's machine. Runners open no port: they connect out to the hub.

## Requirements

- Linux with systemd, on the hub's machine and on every runner's.
- Node 22 with npm on each of them. The defaults expect nvm's 22.23.4; another Node 22 is a setting (below).
- git, and a git remote all these machines can reach, such as a GitHub repo holding your own copy of this one. Runners push finished work to the remotes of the repos they work on, so their key needs write access there.
- bubblewrap on each runner's machine (`sudo apt install bubblewrap`), allowed to create user namespaces as a normal user. Ticket sessions and the repos' `.fox/` scripts run in its sandbox. Without it a runner takes no tickets and runs no tests or weekly check, and its line in the Tickets tab says why (some systems, such as Ubuntu 24.04 with its default AppArmor settings, block those namespaces until you allow them for `bwrap`). The same line says so when an entry of `~/.claude`, such as `settings.json`, is a symlink: a session could replace the link, so the runner needs the real file or directory there.
- The `claude` CLI on each runner's machine, with a Claude account. (The `grok` CLI is optional, for Grok agents.)
- A domain on Cloudflare, with a Cloudflare Tunnel to the hub's machine. Cloudflare Access is required: the hub accepts only requests carrying a valid Access token, and there is no other login.
- For the page, the latest Chrome. Other browsers are not supported.

## Install the hub

### 1. Cloudflare

In Zero Trust, create three Access applications (self-hosted) **before** you add the tunnel's route, so the host name is never open to the public:

| Application | Policy |
|---|---|
| `fox.example.com` | Allow, your email |
| `fox.example.com/admin` | Allow, your email; session duration 24 hours |
| `fox.example.com/runner` | Service Auth, one service token shared by all your runners |

Make the global session longer than 24 hours (one month, for example), so that the page can renew its login by itself, and set the `/admin` application's cookie SameSite attribute to None for the same reason. Then route `fox.example.com` in the tunnel to `http://localhost:3010`. Keep the service token's Client ID and Client Secret for the runners.

### 2. Checkout and settings

On the hub's machine, as the user the hub will run as. The remote must be named `fox-sync`:

```bash
git clone -o fox-sync <git url of your copy> ~/workspace/fox
cd ~/workspace/fox
npm ci
mkdir -p ~/.config
cp hub/.env.example ~/.config/fox.env
chmod 600 ~/.config/fox.env
```

Fill in `~/.config/fox.env`:

| Variable | Value |
|---|---|
| `ACCESS_TEAM_DOMAIN` | `https://<your team>.cloudflareaccess.com` |
| `ACCESS_AUD_HUB`, `ACCESS_AUD_ADMIN`, `ACCESS_AUD_RUNNER` | the Application Audience (AUD) tag of each of the three applications |
| `OWNER_EMAILS` | who may use it, comma-separated |
| `HOST`, `PORT` | leave them at `127.0.0.1` and `3010`; the hub refuses to start on an address that is not loopback |

### 3. Deploy

`deploy/deploy.sh` installs the systemd user unit `fox.service` and a daily database snapshot, builds the page and starts the hub. It needs no `sudo`; only `enable-linger` does, once.

```bash
sudo loginctl enable-linger $USER   # once: runs the hub from boot, without a login
DEPLOY_HOST=local deploy/deploy.sh
```

Later versions go out the same way: push `main` to `fox-sync`, then run the script from a clean checkout of that commit. It can also run on another machine and reach the hub's over ssh. Its settings come from the environment, or from `~/.config/fox/deploy.env` when `DEPLOY_HOST` is not set:

| Variable | Meaning | Default |
|---|---|---|
| `DEPLOY_HOST` | ssh host of the hub's machine, or `local` on that machine itself | required |
| `DEPLOY_DIR` | the hub's checkout there, absolute or relative to the home directory | `workspace/fox` |
| `DEPLOY_NODE_BIN` | the directory with Node 22's `node` and `npm` there | nvm's 22.23.4 if installed, else the `node` on `PATH` |

An install from before the hub was a user unit still has the system unit `/etc/systemd/system/fox.service`. The next deploy stops and removes it before it starts the user unit, and needs passwordless `sudo` for that one time. Without it the deploy stops before it changes anything and prints the commands to run by hand.

`journalctl --user -u fox` has the hub's log. The database is `~/.local/state/fox/hub.db`; its snapshots are in `backup/` next to it.

## Install a runner

On each machine that should run sessions, as the user they should run as:

1. Get a checkout. On the hub's machine use the hub's; elsewhere:

   ```bash
   git clone -o fox-sync <git url of your copy> ~/workspace/fox
   cd ~/workspace/fox && npm ci
   ```

2. Create `~/.config/fox-runner/env` with mode 600:

   ```bash
   HUB_URL=wss://fox.example.com/runner/ws
   CF_ACCESS_CLIENT_ID=<the service token's Client ID>
   CF_ACCESS_CLIENT_SECRET=<its Client Secret>
   ```

3. Install the user unit and start it:

   ```bash
   mkdir -p ~/.config/systemd/user
   ln -s ~/workspace/fox/runner/deploy/fox-runner.service ~/.config/systemd/user/
   systemctl --user daemon-reload
   systemctl --user enable --now fox-runner
   sudo loginctl enable-linger $USER
   ```

   If the checkout, Node or `claude` is somewhere else, add a drop-in instead of editing the unit; the header of `runner/deploy/fox-runner.service` shows it, and how to run a second runner on one machine.

4. Open `https://fox.example.com/admin`, Runner tab. The runner waits under "Add runner": compare the pairing code with the one in `journalctl --user -u fox-runner`, name it and approve it.
5. Pair the browser with it from its card: that shows a code to type at `fox-runner pair` in the runner's terminal. The browser makes a signing key that never leaves it; the runner obeys only paired browsers.
6. On the same card add an agent and log it in to your Claude account.

After that a runner updates itself: when the hub is on a newer commit, it follows once it is idle.

## Add a browser or another runner

All runners share one list of paired browsers, so each new browser or runner is paired only once.

1. Create the list once: in a browser that is paired with every runner, open the Runner tab and press "Create shared list" under Devices. It shows the devices of all runners; check that you know each one before you confirm. Any other browser you paired before then needs "Add from the runners" pressed in it once, at the same place.
2. A new browser: open `/admin` in it and press "Request to join". It shows a 16-character code. In a browser on the list, the Runner tab shows the same request under Devices: only if the code is exactly the same, press Approve there and "The codes match" in the new browser. Every runner then takes its commands.
3. A new runner: approve it as above and pair it with any one browser on the list. The others come along.

A runner that is offline catches up when it reconnects.

## Add a repo

In the Repos tab press Add repo and give a name, the Git URL and a path; runners clone it when they first need it. The repo needs the scripts `.fox/test-unit` and `.fox/test-e2e`: see [`runner/prompts/ticket/onboarding.md`](runner/prompts/ticket/onboarding.md).

If Accept should deploy something, write the Deploy script on the repo's page. It runs on the runner the ticket ran on. When only one machine can deploy the repo, pick its runner in Deploy on: every Accept then has that runner deploy the newest base branch, whichever runner did the ticket. If that runner is offline, the work is still merged and pushed and the ticket stays in review; press Accept again once it is online.

### Run a repo's tests in the Claude cloud (optional)

A repo's daily full test and its tickets' end-to-end tests can run in a Claude cloud task instead of on a runner. One task serves every repo.

1. On claude.ai make a cloud task with an API trigger. Give it every repo you want to test there and your copy of this one, which has the script, and paste [`.claude/scripts/cloud/daily-test/prompt.txt`](.claude/scripts/cloud/daily-test/prompt.txt) as its prompt. The Claude GitHub App needs access to those repos and the task must be allowed to push `claude/` branches.
2. In the task's cloud environment set `BASH_DEFAULT_TIMEOUT_MS=7200000` and allow the hosts the repos' setup downloads from. This repo needs `cdn.playwright.dev` and `playwright.download.prss.microsoft.com`.
3. On at least one runner add the trigger to `~/.config/fox-runner/env` and restart the runner. The token stays on that machine; the hub never sees it.

   ```bash
   DAILY_CLOUD_URL=<the trigger's URL>
   DAILY_CLOUD_TOKEN=<its token>
   ```

4. In the Tests tab turn on "Claude cloud" in the repo's row. The same table shows where each repo's tests run now.

While no runner with the trigger is online, the tests run on a runner as usual. A cloud run that fails to start or gives no result is reported as an error and is not repeated on a runner. A task can be started 30 times an hour. What a repo needs on a new machine is installed by its `.fox/worktree-setup`.

## Security model and its limits

What protects it:

- The hub listens on loopback only and checks the Access token of every request itself (signature, issuer, audience, expiry), then the email against `OWNER_EMAILS`.
- The service token only lets a runner knock. Which runner it is comes from its own key, which you approve by hand.
- Commands to a runner are signed by a paired browser and checked by the runner. The hub only passes them on: it cannot make up or change one.
- The list of paired browsers is signed too, by a browser already on it, and each version names the one before it. A runner takes only a newer version signed by a device it already trusts. The hub stores and passes on the list but cannot add, remove or replace a device, or bring a removed one back with an old version. Being logged in through Access does not pair a browser.
- The code you compare when a browser joins covers its key and the list. If the hub swaps either, the codes differ.
- A repo's deploy script and its Deploy on runner are signed the same way. The runner that deploys checks that signature itself, that it names this runner when Deploy on is set, and, when another runner asks it to deploy, that the commit is already on the base branch.
- Ticket sessions, the weekly check's session and the repos' `.fox/` scripts run in a [bubblewrap](https://github.com/containers/bubblewrap) sandbox. Nobody watches these while they work.
  - They can write their own git worktree, a temporary directory, the package caches (`~/.npm`, `~/.cache` except Playwright's browsers, and `registry` and `git` in `~/.cargo`) and the agent CLI's own state. In the repo's `.git` they can commit, but not change `config` or `hooks`. The rest of the home directory is read-only, the agent CLI's global settings included. The weekly check cannot write the repo at all.
  - They do not see `~/.ssh`, the `gh` login, the hub's and the runner's settings, keys and pairing data, the tickets' database and its snapshots, or other Claude accounts' config directories named `~/.claude-…`. The `.fox/` scripts see no Claude login and no `~/.claude.json` at all.
  - They cannot use `sudo` or the systemd user bus, nor reach a process outside the sandbox.
  - If the sandbox cannot be created, nothing runs; there is no fallback without it.
  - When you change the agent CLI's settings (such as `~/.claude/settings.json`) while a ticket session runs, the runner stops that session and resumes it in a new sandbox.
  - Another Claude account on the same runner gets copies of the settings, skills and plugins in `~/.claude`. Change them there: a change made in a chat of that account lasts only until its next session starts.

What it does not protect against:

- **What you start yourself in the page runs with the full permissions of the runner's user account**: chats, planners and other conversations have no sandbox and no permission prompts, and can read, change and delete whatever that account can, its ssh keys and logins included. Use a dedicated account or machine if that is too much.
- **The deploy script runs outside the sandbox too**, after you press Accept, with the account's full permissions. It is the one you signed in the Repos tab, but it usually runs code from the repo, the accepted ticket's included.
- The sandbox does not limit the network, and a sandboxed session can read the agent CLI's own login, the repo and every file in the home directory not named above. A session that is led astray can still send those somewhere.
- What sandboxed work leaves in the package caches is used by later runs, and by you if you use the same caches.
- Sessions are told not to `git push`, and the plain command is denied. That is a speed bump, not a wall.
- A session reads the repo, web pages and tool output, and text in them can try to steer it. Only add repos you trust, and read the changes before you press Accept.
- The hub also serves the page whose code does the signing. Someone who takes over the hub or its Cloudflare account can serve a changed page, and that page could sign commands the next time you open it.
- A runner chosen in Deploy on does not check that you pressed Accept. Someone who takes over the hub can make it deploy the newest base branch again, but not another script, an older version or work you have not accepted. It also refuses repo settings older than ones it has already seen.
- The hub sees what it relays: tickets are stored there and session content passes through it, readable by anyone who controls its machine. Cloudflare terminates TLS, so the traffic is readable to Cloudflare too.
- A paired browser holds the power to run commands. Whoever controls that browser profile, and your Access login, controls your runners. It can also add other devices to the list, which every runner then obeys, those it was never paired with itself included.
- To cut a browser off, press Remove at its entry under Devices in the Runner tab. A runner that is offline still trusts it until it reconnects. The repo settings, Weekly check settings and ticket approvals it signed stop being valid; the dialog lists them, and you save or approve them again.

## Development

```bash
npm ci
npm test
npm run typecheck
npx biome check
```

The end-to-end tests are run by `.fox/test-e2e` (`--list` names them, file arguments pick some); the browser ones need Chromium, installed with `cd runner && npx playwright install chromium`. The rules for working on the code are in [`AGENTS.md`](AGENTS.md) and `.claude/`, partly in Chinese.

## License

[MIT](LICENSE)
