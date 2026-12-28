#!/usr/bin/env bash
# The daily full test in a Claude cloud session (FOX-278):
#   run.sh <commit> <branch>
# In the session's clone (a shallow one, its only remote `origin`): checks
# <commit> out with the whole history, prepares it, runs .fox/test-unit and
# .fox/test-e2e in full, and pushes a new branch <branch> holding only
#   unit.tap unit.exit e2e.tap e2e.exit   each suite's whole output, exit code
#   setup.log                             instead, when preparing failed
# The runner that started the task reads and deletes it
# (runner/src/daily-cloud.ts). prompt.txt beside this file is the task's prompt.
set -uo pipefail

# Runs in a subshell of its own, so its `set -e` ends only the preparation.
prepare() {
	set -e
	local commit=$1
	if [[ $(git rev-parse --is-shallow-repository) == true ]]; then
		git fetch --unshallow origin
	fi
	git cat-file -e "$commit^{commit}" 2>/dev/null || git fetch origin "$commit"
	git checkout --detach "$commit"
	if [[ -f .fox/worktree-setup ]]; then
		FOX_MAIN_REPO=$PWD FOX_WORKTREE=$PWD FOX_BRANCH='' FOX_BASE=$commit \
			bash .fox/worktree-setup
	fi
	cd runner
	npx playwright install chromium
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
		GIT_AUTHOR_NAME=daily-test GIT_AUTHOR_EMAIL=daily-test@example.invalid \
			GIT_COMMITTER_NAME=daily-test GIT_COMMITTER_EMAIL=daily-test@example.invalid \
			git commit-tree "$tree" -m "Daily test result"
	) || return
	for wait in 0 10 60; do
		sleep "$wait"
		git push origin "$commit:refs/heads/$branch" && return
	done
	return 1
}

# A function, read whole before it runs: the checkout may replace this file.
main() {
	local commit=${1:-} branch=${2:-} out kind
	if [[ ! $commit =~ ^[0-9a-f]{40}$ || ! $branch =~ ^claude/daily-[0-9a-z-]+$ ]]; then
		echo "usage: run.sh <40-hex commit> claude/daily-<id>" >&2
		return 2
	fi
	cd "$(git rev-parse --show-toplevel)" || return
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
		for kind in unit e2e; do
			bash ".fox/test-$kind" >"$out/$kind.tap" 2>&1 </dev/null
			echo $? >"$out/$kind.exit"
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
