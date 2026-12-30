#!/usr/bin/env bash
# Deploy the committed HEAD to the hub host and restart Quick Brown Fox.
#
#   deploy/deploy.sh          deploy HEAD
#   deploy/deploy.sh --dry    show what the hub host runs now, change nothing
#
# Machine settings are not in the repo: see deploy/deploy-env.sh
# (DEPLOY_HOST, DEPLOY_DIR and DEPLOY_NODE_BIN, from the environment or
# ~/.config/fox/deploy.env).
# Any runner may run it (FOX-68). DEPLOY_HOST naming this machine (`local`,
# localhost, its host name, or an ssh alias that resolves to one of those or
# to one of its addresses) runs the host's part right here, with no ssh.
#
# Only committed code goes out: a dirty tree is refused. Code reaches the
# host one way only: its checkout fetches its own remote fox-sync (the repo's
# canonical copy) and moves to the same commit, so `git log -1` there says
# what is running and that commit is on fox-sync. Push HEAD to fox-sync first
# (驗收 does); a commit fox-sync does not have, or fox-sync out of reach, fails
# the deploy with the old version still running. Nothing is pushed to the host.
# The hub (deploy/fox.service) and its daily hub.db snapshot
# (fox-backup.{service,timer}) are systemd user units of the host's ssh user,
# installed every time with their placeholders (checkout, node dir) filled in.
# No sudo, but linger must be on (once: sudo loginctl enable-linger $USER), or
# the hub would stop with the last login; off, the deploy is refused.
# Up to FOX-315 the hub was a system unit. A host that still has it loses it in
# its next deploy, right before the user unit starts, so the two never share
# hub.db. That one time needs passwordless sudo; without it the deploy is
# refused before it changes anything, with the commands to run by hand.
# The host's newest snapshot is copied back to this machine's
# ~/backup/fox-hub at the end, even when the deploy fails (a failure
# there is only a warning; on the host itself there is nothing to copy).
set -euo pipefail

# shellcheck source=deploy/deploy-env.sh
source "$(dirname "${BASH_SOURCE[0]}")/deploy-env.sh"
HOST=$DEPLOY_HOST

# Whether $1 names this machine (see the header).
is_local() {
  local h=${1,,} me real
  case "$h" in local | localhost | 127.0.0.1 | ::1) return 0 ;; esac
  for me in "$(hostname)" "$(hostname -f 2>/dev/null)"; do
    [[ -n "$me" && "$h" == "${me,,}" ]] && return 0
  done
  command -v ssh >/dev/null || return 1
  # An alias only when it reaches this machine's own sshd straight: a port
  # forward or a proxy (a tunnel) to "localhost" is another machine.
  local conf
  conf=$(ssh -G "$1" 2>/dev/null) || return 1
  awk '$1 == "port" && $2 != 22 { bad = 1 } $1 == "proxycommand" || $1 == "proxyjump" { bad = 1 } END { exit !bad }' <<<"$conf" && return 1
  real=$(awk '$1 == "hostname" { print $2; exit }' <<<"$conf")
  real=${real,,}
  [[ -z "$real" || "$real" == "$h" ]] && return 1
  case "$real" in localhost | 127.* | ::1) return 0 ;; esac
  for me in "$(hostname)" "$(hostname -f 2>/dev/null)" $(hostname -I 2>/dev/null); do
    [[ -n "$me" && "$real" == "${me,,}" ]] && return 0
  done
  return 1
}
local_host=0
is_local "$HOST" && local_host=1
# The host's part (a script on stdin, with its args): here, or over ssh.
on_host() {
  if (( local_host )); then
    (cd ~ && bash -s -- "$@")
  else
    ssh -o BatchMode=yes "$HOST" bash -s -- "$@"
  fi
}
# On the hub host, absolute or relative to its home.
REPO=$DEPLOY_DIR
ENV_FILE=.config/fox.env
SERVICE=fox
NODE_BIN=$DEPLOY_NODE_BIN

dry=0
[[ "${1:-}" == "--dry" ]] && dry=1

cd "$(git rev-parse --show-toplevel)"
if [[ -n "$(git status --porcelain)" ]]; then
  echo "refused: working tree is not clean. Commit first." >&2
  git status --short >&2
  exit 1
fi
sha=$(git rev-parse HEAD)
echo "deploying $(git log -1 --format='%h %s') to $HOST$( (( local_host )) && echo ' (this machine, no ssh)')"

if (( dry )); then
  on_host "$REPO" "$SERVICE" <<'DRY'
cd "$1" 2>/dev/null && git log -1 --format='running: %h %s' || echo 'not deployed yet'
if systemctl is-active -q "$2"; then
  echo 'active (the old system unit; the next deploy replaces it)'
else
  systemctl --user is-active "$2" || true
fi
DRY
  echo "dry run: nothing changed"
  exit 0
fi

# Whatever happens below, end by copying the host's newest hub.db snapshot
# here (on the host itself the snapshots are already here).
if (( ! local_host )); then
  trap 'deploy/fetch-backup.sh "$HOST" || echo "warning: hub.db backup not copied to this machine" >&2' EXIT
fi
on_host "$REPO" "$ENV_FILE" "$SERVICE" "$NODE_BIN" "$sha" <<'REMOTE'
set -euo pipefail
under_home() { case $1 in /*) echo "$1" ;; *) echo "$HOME/$1" ;; esac; }
repo=$(under_home "$1") env_file=$HOME/$2 service=$3 node_bin=$4 sha=$5
nvm_bin=$HOME/.nvm/versions/node/v22.23.4/bin
if [[ "$node_bin" != auto ]]; then
  node_bin=$(under_home "$node_bin")
elif [[ -x "$nvm_bin/node" ]]; then
  node_bin=$nvm_bin
else
  # Links resolved: a version manager's may last only as long as this shell.
  node_bin=$(dirname "$(readlink -f "$(command -v node || echo /none/node)")")
fi
node_version=$("$node_bin/node" --version 2>/dev/null || true)
if [[ "$node_version" != v22.* || ! -x "$node_bin/npm" ]]; then
  echo "refused: no Node 22 with npm in $node_bin (node: ${node_version:-none}); set DEPLOY_NODE_BIN to the dir that has them on the hub host" >&2
  exit 1
fi
export PATH="$node_bin:$PATH"
if ! git -C "$repo" remote get-url fox-sync >/dev/null 2>&1; then
  echo "refused: $repo is no clone with a remote fox-sync (git clone -o fox-sync <canonical url> $repo)" >&2
  exit 1
fi
cd "$repo"
if [[ ! -f "$env_file" ]]; then
  echo "missing $env_file (copy hub/.env.example and fill it in, chmod 600)" >&2
  exit 1
fi
user=$(id -un)
if ! systemctl --user show -P Version >/dev/null; then
  echo "refused: no systemd user manager for $user on the hub host" >&2
  exit 1
fi
if [[ "$(loginctl show-user "$user" -P Linger 2>/dev/null)" != yes ]]; then
  echo "refused: linger is off for $user, so the hub would run only while logged in; run once on the hub host: sudo loginctl enable-linger $user" >&2
  exit 1
fi
# The system unit from before FOX-315. Its removal comes later, but whether
# sudo lets us is settled here, while nothing has changed.
old_unit=/etc/systemd/system/$service.service
old_loaded=$(systemctl show -P FragmentPath "$service.service")
if [[ "$old_loaded" == "$old_unit" ]] &&
  ! { sudo -n systemctl --version && sudo -n rm --version; } >/dev/null 2>&1; then
  cat >&2 <<MANUAL
refused: the hub still runs as the system unit $old_unit, and removing it needs sudo, which asks for a password here. Nothing was changed; still running $(git log -1 --format='%h %s').
Run on the hub host (this stops the hub until the next deploy):
  sudo systemctl disable --now $service.service
  sudo rm -f $old_unit
  sudo systemctl daemon-reload
then run deploy/deploy.sh again by hand (the page is down, so Accept is not available).
MANUAL
  exit 1
fi
if ! GIT_TERMINAL_PROMPT=0 git fetch -q --prune fox-sync; then
  echo "refused: git fetch fox-sync failed on the hub host; still running $(git log -1 --format='%h %s')" >&2
  exit 1
fi
if ! git cat-file -e "$sha^{commit}" 2>/dev/null ||
  [[ -z "$(git branch -r --contains "$sha" 2>/dev/null)" ]]; then
  echo "refused: fox-sync has no $sha (push it there first); still running $(git log -1 --format='%h %s')" >&2
  exit 1
fi
before=$(git rev-parse -q --verify HEAD || echo none)
lock_before=$(sha1sum package-lock.json 2>/dev/null | cut -d' ' -f1 || true)
git checkout -q -f -B main "$sha"
# Drop files that are no longer tracked; ignored files (node_modules) stay.
git clean -q -fd
if [[ ! -d node_modules || "$(sha1sum package-lock.json | cut -d' ' -f1)" != "$lock_before" ]]; then
  echo "npm ci"
  npm ci --no-audit --no-fund
fi
# Front end: tsc → hub/dist/web (ignored by git, rebuilt every deploy).
npm run --silent -w hub build:web
user_units=$HOME/.config/systemd/user
# deploy/$1 with its placeholders filled in.
render() {
  sed -e "s|@REPO@|$repo|g" -e "s|@NODE_BIN@|$node_bin|g" "deploy/$1"
}
# Renamed into place: hosts set up before FOX-281 have a link into the checkout
# there, and writing through it would change the checkout.
install_user_unit() {
  render "$1" >"$user_units/.$1.new" && mv -f "$user_units/.$1.new" "$user_units/$1"
}
mkdir -p "$user_units"
install_user_unit "$service.service"
systemctl --user daemon-reload
# Daily hub.db snapshot. Only warnings: the backup never holds the deploy back.
if ! { install_user_unit fox-backup.service && install_user_unit fox-backup.timer &&
  systemctl --user daemon-reload &&
  systemctl --user enable -q --now fox-backup.timer; }; then
  echo "warning: fox-backup.timer not installed" >&2
fi
if [[ "$old_loaded" == "$old_unit" ]]; then
  echo "removing the old system unit $old_unit"
  sudo -n systemctl disable --now "$service.service"
  sudo -n rm -f "$old_unit"
  sudo -n systemctl daemon-reload
fi
systemctl --user enable -q "$service"
systemctl --user restart "$service"
# The hub runs pending one-time migrations before it listens (FOX-76); one
# that fails exits, and the unit stops being active. Wait for either (up to
# ~30s), so a slow start is not taken for a good one.
port=$(sed -n 's/^PORT=["'"'"']\{0,1\}\([0-9]*\).*/\1/p' "$env_file" | tail -n 1)
for _ in $(seq 30); do
  sleep 1
  systemctl --user is-active -q "$service" || break
  (exec 3<>"/dev/tcp/127.0.0.1/${port:-3010}") 2>/dev/null && break
done
systemctl --user is-active "$service"
echo "was $before, now $(git log -1 --format='%h %s')"
REMOTE
