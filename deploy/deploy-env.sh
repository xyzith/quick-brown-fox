# Sourced by deploy/deploy.sh: the machine settings that are not in the
# repo, from the environment (FOX-128: Quick Brown Fox's deploy script in the Repos
# tab sets them, `DEPLOY_HOST=… deploy/deploy.sh`) or, optionally,
# ${FOX_DEPLOY_ENV:-~/.config/fox/deploy.env} (bash, sourced; only
# when DEPLOY_HOST is not set already, so the script's own value wins):
#   DEPLOY_HOST   ssh host of the hub (required); `local` (or any name for
#                 this machine) on the hub's host itself: no ssh (FOX-68)
#   DEPLOY_DIR    the hub's checkout on that host, absolute or relative to its
#                 home; default workspace/fox
#   DEPLOY_NODE_BIN  the dir with that host's Node 22 `node` and `npm`, absolute
#                 or relative to its home; default ~/.nvm/versions/node/v22.23.4/bin
#                 if it is there, else where `node` on that host's PATH is
conf=${FOX_DEPLOY_ENV:-$HOME/.config/fox/deploy.env}
# shellcheck source=/dev/null
[[ -z "${DEPLOY_HOST:-}" && -f "$conf" ]] && source "$conf"
: "${DEPLOY_HOST:?set DEPLOY_HOST (ssh host of the hub, or local) in $conf}"
: "${DEPLOY_DIR:=workspace/fox}"
# `auto`: deploy.sh finds it on the host (ssh would drop an empty argument).
: "${DEPLOY_NODE_BIN:=auto}"
export DEPLOY_HOST DEPLOY_DIR DEPLOY_NODE_BIN
