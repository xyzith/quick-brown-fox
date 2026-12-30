#!/usr/bin/env bash
# One repo's tests in a Claude cloud session (FOX-278, FOX-322):
#   run.sh <repo> <commit> <branch> [file…]
# Run from the directory that holds the session's clones (shallow ones, their
# only remote `origin`); <repo> is the clone's name in it. Checks <commit> out
# with the whole history, prepares it with the repo's own .fox/worktree-setup
# (FOX_CLOUD=1: what a new machine lacks is installed there, never here) and
# runs, by the kind of <branch>:
#   claude/daily-<id>   .fox/test-unit and .fox/test-e2e in full (no files)
#   claude/test-<id>    .fox/test-e2e with only the named files
# then pushes a new branch <branch> holding only
#   unit.tap unit.exit e2e.tap e2e.exit   each suite's whole output, exit code
#                                         (124: stopped at the time limit)
#   setup.log                             instead, when preparing failed
# The runner that started the task reads and deletes it
# (runner/src/daily-cloud.ts). prompt.txt beside this file is the task's prompt.
set -uo pipefail

# Runs in a subshell of its own, so its `set -e` ends only the preparation.
prepare() {
	set -e
	local commit=$1 depth=()
	if [[ $(git rev-parse --is-shallow-repository) == true ]]; then
		depth=(--unshallow)
	fi
	# A ticket's snapshot is on a ref of its own, on no branch.
	git fetch "${depth[@]}" origin '+refs/heads/*:refs/remotes/origin/*' \
		'+refs/fox/test/*:refs/fox/test/*'
	git checkout --detach "$commit"
	if [[ -f .fox/worktree-setup ]]; then
		FOX_MAIN_REPO=$PWD FOX_WORKTREE=$PWD FOX_BRANCH='' FOX_BASE=$commit \
			FOX_CLOUD=1 bash .fox/worktree-setup
	fi
}

# Commits the files of $1 as a branch without history and pushes it as $2.
publish() {
	local dir=$1 branch=$2 f blob tree commit wait
	tree=$(
		cd "$dir" || exit
		for f in *; do
			blob=$(git --git-dir="$gitdir" hash-object -w "$f") || exit
			printf '100644 blob %s\t%s\n' "$blob" "$f"
		done | git --git-dir="$gitdir" mktree
	) || return
	commit=$(
		GIT_AUTHOR_NAME=cloud-test GIT_AUTHOR_EMAIL=cloud-test@example.invalid \
			GIT_COMMITTER_NAME=cloud-test GIT_COMMITTER_EMAIL=cloud-test@example.invalid \
			git commit-tree "$tree" -m "Test result"
	) || return
	for wait in 0 10 60; do
		sleep "$wait"
		git push origin "$commit:refs/heads/$branch" && return
	done
	return 1
}

usage() {
	echo "$1" >&2
	echo "usage: run.sh <repo> <40-hex commit> claude/daily-<id>" >&2
	echo "       run.sh <repo> <40-hex commit> claude/test-<id> <file>…" >&2
	return 2
}

# A function, read whole before it runs: the checkout may replace this file.
main() {
	local repo=${1:-} commit=${2:-} branch=${3:-} out kind f left code
	# Seconds from the script's start, setup included: before the runner, which
	# waits 120 minutes from the trigger, gives up on the result.
	local limit=$((105 * 60))
	local kinds=(unit e2e)
	shift $(($# < 3 ? $# : 3))
	[[ $repo =~ ^[A-Za-z0-9_][A-Za-z0-9._-]*$ ]] || { usage "bad repo name"; return; }
	[[ $commit =~ ^[0-9a-f]{40}$ ]] || { usage "bad commit"; return; }
	[[ $branch =~ ^claude/(daily|test)-[0-9a-z-]+$ ]] || { usage "bad branch"; return; }
	for f in "$@"; do
		if [[ -z $f || $f == [-/]* || $f == *[[:cntrl:]]* || /$f/ == */../* ]]; then
			usage "bad file name"
			return
		fi
	done
	if [[ $branch == claude/test-* ]]; then
		(($#)) || { usage "a ticket's run needs its files"; return; }
		kinds=(e2e)
	elif (($#)); then
		usage "a daily run takes no files"
		return
	fi
	if [[ ! -e $repo/.git ]]; then
		echo "no clone of $repo in $PWD" >&2
		return 2
	fi
	cd -- "$repo" || return
	gitdir=$(git rev-parse --absolute-git-dir)
	# The cloud's shell has no USER, which some tests read.
	export USER=${USER:-$(id -un)}
	out=$(mktemp -d)
	# Not inside an `if`: that would switch off the subshell's `set -e`.
	(prepare "$commit") >"$out/setup.log" 2>&1 </dev/null
	if (($? != 0)); then
		tail -n 40 "$out/setup.log"
	else
		rm "$out/setup.log"
		for kind in "${kinds[@]}"; do
			# A suite that hangs must still leave its result.
			left=$((limit - SECONDS))
			timeout -k 10 $((left > 0 ? left : 1)) bash ".fox/test-$kind" "$@" \
				>"$out/$kind.tap" 2>&1 </dev/null
			code=$?
			if ((SECONDS >= limit && (code == 124 || code == 137))); then
				code=124
				echo "# stopped: the time limit of the whole run" >>"$out/$kind.tap"
			fi
			echo "$code" >"$out/$kind.exit"
			echo "$kind: exit $(<"$out/$kind.exit")"
		done
	fi
	if publish "$out" "$branch"; then
		echo "Result pushed to $branch"
	else
		echo "The result could not be pushed to $branch"
		return 1
	fi
}

main "$@"
exit
