/**
 * FOX-299: what a repo's tests leave in the temp directory is gone once the
 * runner's run of them ends. A throwaway repo's `.fox/test-*` makes temp
 * files the usual ways, never removes them and notes their paths in a
 * control dir. The shared temp directory is a stand-in (this process's
 * TMPDIR), so the real one plays no part.
 */
import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { runTests } from "../src/ticket-run.ts";
import { emptyHomeSandbox } from "./fixtures/box.ts";
import { gitRepo, waitFor } from "./fixtures/util.ts";

type Kind = "unit" | "e2e";
/** pair: waits for `<kind>.go`, then needs its files still there and makes more. */
type Mode = "pass" | "fail" | "hang" | "pair";

/** Paths one `leak` call of the script notes. */
const LEAKS = 3;

const script = (ctl: string) => `#!/usr/bin/env bash
kind=\${0##*test-}
ctl='${ctl}'
leak() {
	local d f n
	d=$(mktemp -d -t leak-XXXXXX) && echo data >"$d/file" &&
		f=$(mktemp -t leak-XXXXXX) && echo data >"$f" &&
		n=$(node -p 'fs.mkdtempSync(path.join(os.tmpdir(), "leak-"))') &&
		[[ -s $d/file && -s $f && -d $n ]] &&
		printf '%s\\n' "$d/file" "$f" "$n" >>"$ctl/$kind.files"
}
kept() {
	local p
	while read -r p; do [[ -e $p ]] || return 1; done <"$ctl/$kind.files"
}
pass=0 fail=0
check() {
	if "$@"; then pass=$((pass + 1)); echo "ok $((pass + fail)) - $*"
	else fail=$((fail + 1)); echo "not ok $((pass + fail)) - $*"; fi
}
echo "TAP version 13"
check leak
touch "$ctl/$kind.ready"
case $(<"$ctl/mode") in
fail) check false ;;
hang) sleep 300 ;;
pair)
	until [[ -e $ctl/$kind.go ]]; do sleep 0.05; done
	check kept
	check leak
	;;
esac
echo "1..$((pass + fail))"
echo "# pass $pass"
echo "# fail $fail"
((fail == 0))
`;

const realTmp = process.env.TMPDIR;
let root: string;
let ctl: string;
let shared: string;
let repo: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "fox299-"));
	// The script can only write in its own checkout.
	ctl = join(root, "repo", "ctl");
	shared = join(root, "shared");
	mkdirSync(shared);
	repo = gitRepo(join(root, "repo"), {
		".fox/test-unit": script(ctl),
		".fox/test-e2e": script(ctl),
	});
	mkdirSync(ctl);
	process.env.TMPDIR = shared;
});
afterEach(() => {
	if (realTmp === undefined) delete process.env.TMPDIR;
	else process.env.TMPDIR = realTmp;
	rmSync(root, { recursive: true, force: true });
});

const setMode = (mode: Mode) => writeFileSync(join(ctl, "mode"), mode);

/** The runner's run of `.fox/test-<kind>`, the parts of its result that matter here. */
async function runKind(kind: Kind, timeoutMs = 60_000) {
	const r = await runTests(emptyHomeSandbox(), repo, kind, undefined, {
		timeoutMs,
	});
	const { pass, fail, ok, timedOut } = r;
	return { pass, fail, ok, timedOut };
}

/** `kind`'s script noted `leaks` rounds of temp files, and none is left. */
function assertGone(kind: Kind, leaks = 1) {
	const paths = readFileSync(join(ctl, `${kind}.files`), "utf8")
		.trim()
		.split("\n");
	assert.equal(paths.length, leaks * LEAKS, `${kind} wrote its temp files`);
	assert.deepEqual(
		paths.filter((p) => existsSync(p)),
		[],
		`the ${kind} run's temp files are left behind`,
	);
}

const assertSharedClean = () =>
	assert.deepEqual(
		readdirSync(shared, { recursive: true, encoding: "utf8" }).filter((f) =>
			f.includes("leak-"),
		),
		[],
		"test files are left in the shared temp dir",
	);

/** One run of `kind` in `mode` ends with `expected` and leaves no temp file. */
async function assertLeavesNone(
	kind: Kind,
	mode: Mode,
	expected: Awaited<ReturnType<typeof runKind>>,
	timeoutMs?: number,
) {
	setMode(mode);
	assert.deepEqual(await runKind(kind, timeoutMs), expected);
	assertGone(kind);
	assertSharedClean();
}

test("a passing run leaves no temp files in the shared temp dir", () =>
	assertLeavesNone("unit", "pass", {
		pass: 1,
		fail: 0,
		ok: true,
		timedOut: false,
	}));

test("a failing run leaves none either and reports its counts", () =>
	assertLeavesNone("unit", "fail", {
		pass: 1,
		fail: 1,
		ok: false,
		timedOut: false,
	}));

test("a run killed at its time limit leaves none either and is reported timed out", () =>
	assertLeavesNone(
		"unit",
		"hang",
		{ pass: 1, fail: 0, ok: false, timedOut: true },
		5_000,
	));

test("of two runs at once, the first to end takes only its own temp files; the other keeps its files, makes new ones and passes", async () => {
	setMode("pair");
	const go = (kind: Kind) => writeFileSync(join(ctl, `${kind}.go`), "");
	const first = runKind("unit");
	const second = runKind("e2e");
	const passed = { pass: 3, fail: 0, ok: true, timedOut: false };
	try {
		for (const kind of ["unit", "e2e"])
			await waitFor(
				() => existsSync(join(ctl, `${kind}.ready`)),
				`${kind} made its temp files`,
			);
		// e2e waits for its go until unit has ended; its script checks its files then.
		go("unit");
		assert.deepEqual(await first, passed);
		assertGone("unit", 2);
	} finally {
		// Whatever failed above: let both scripts end before the clean-up.
		go("unit");
		go("e2e");
		await Promise.allSettled([first, second]);
	}
	assert.deepEqual(await second, passed);
	assertGone("e2e", 2);
	assertSharedClean();
});
