#!/usr/bin/env bash
# Copy the hub host's newest hub.db snapshot to this machine (FOX-42). The last step of
# deploy/deploy.sh. Never fails: any problem is a warning and exit 0, so a
# deploy that got this far stays a success.
#
#   deploy/fetch-backup.sh [host]    ssh host, default $DEPLOY_HOST
#   remote dir            ~/.local/state/fox/backup on that host
#   local dir             ~/backup/fox-hub (keeps the newest 7 by name)
set -uo pipefail

host=${1:-${DEPLOY_HOST:-}}
remote=.local/state/fox/backup
dest=$HOME/backup/fox-hub
keep=7
snapshot='^hub-[0-9]{4}-[0-9]{2}-[0-9]{2}\.db$'

warn() {
  echo "warning: hub.db backup not copied to this machine: $*" >&2
  exit 0
}
[[ -n "$host" ]] || warn "no host (pass one, or set DEPLOY_HOST)"

latest=$(ssh -o BatchMode=yes -o ConnectTimeout=10 "$host" "ls -1 $remote 2>/dev/null" | grep -E "$snapshot" | sort | tail -n 1)
[[ -n "$latest" ]] || warn "no snapshot in $host:~/$remote (or $host unreachable)"
# Copied all the same, but a timer that stopped working must not go unseen.
day=${latest:4:10}
if (( $(date -d "$day" +%s) < $(date -d "$(date +%F) -2 days" +%s) )); then
  echo "warning: the hub's newest hub.db snapshot is from $day; check: ssh $host systemctl --user status fox-backup" >&2
fi

umask 077
mkdir -p "$dest" || warn "cannot create $dest"
# A cut-off transfer must not become the newest copy and push out a good one.
tmp="$dest/.hub.tmp"
if ! scp -q -o BatchMode=yes -o ConnectTimeout=10 "$host:$remote/$latest" "$tmp"; then
  rm -f "$tmp"
  warn "scp of $host:~/$remote/$latest failed"
fi
mv -f "$tmp" "$dest/$latest" || { rm -f "$tmp"; warn "cannot write $dest/$latest"; }

# Never the one just copied, even if this machine holds 7 with later dates.
ls -1 "$dest" | grep -E "$snapshot" | sort | head -n -"$keep" | while read -r f; do
  [[ "$f" == "$latest" ]] || rm -f "$dest/$f"
done
echo "hub.db backup: $dest/$latest"
