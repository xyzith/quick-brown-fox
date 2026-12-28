/**
 * FOX-186: a `ticket test e2e --file` run killed at its limit
 * (TICKET_TEST_TIMEOUT_MS, 28 min) keeps the counts of what had finished and
 * names the files that had not. Since FOX-191 a ticket has no full e2e run,
 * so no longer limit for one either. Scaled limit (Runner option
 * `ticketTestTimeoutMs`); one ticket session on a finish world, first with
 * `fox-sync` (the hub's test queue), then with that remote removed (run in
 * the worktree itself).
 *
 * The fake `.fox/test-e2e` prints what node's TAP reporter prints (the
 * `# pass` / `# fail` summary only at the very end) plus a
 * `# file done <path>` line per finished file; the third of its four files
 * takes `slow.txt` seconds.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { TICKET_TEST_TIMEOUT_MS } from "../src/ticket-run.ts";
import {
	type FinishWorld,
	finishReady,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { runningOn, sessionInitLine, worktreeOf } from "./fixtures/reassign.ts";
import { childTestEnv, git, run, runnerCli, waitFor } from "./fixtures/util.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");

/** Scaled 28 min. */
const FILE_LIMIT = 2_000;
/** Seconds of the slow file: past the limit. */
const FOREVER = 120;

const FILES = ["alpha", "beta", "slow", "last"].map(
	(f) => `runner/test/e2e-${f}.test.ts`,
);
const [ALPHA, BETA, SLOW, LAST] = FILES;

/** alpha: a suite of two passing tests; beta: one pass, one failure; slow, last: one pass each. */
const SCRIPT = `#!/usr/bin/env bash
if [[ \${1:-} == --list ]]; then printf '%s\\n' ${FILES.join(" ")}; exit 0; fi
n=0; pass=0; fail=0
echo "TAP version 13"
one() {
	n=$((n + 1))
	if [[ $1 == ok ]]; then pass=$((pass + 1)); else fail=$((fail + 1)); fi
	printf '# Subtest: %s\\n%s %d - %s\\n  ---\\n  duration_ms: 1\\n  type: '"'test'"'\\n  ...\\n' "$2" "$1" $n "$2"
}
for f in "$@"; do
	case $f in
	*alpha*)
		n=$((n + 1)); pass=$((pass + 2))
		cat <<TAP
# Subtest: alpha suite
    # Subtest: alpha one
    ok 1 - alpha one
      ---
      duration_ms: 1
      type: 'test'
      ...
    # Subtest: alpha two
    ok 2 - alpha two
      ---
      duration_ms: 1
      type: 'test'
      ...
    1..2
ok $n - alpha suite
  ---
  duration_ms: 2
  type: 'suite'
  ...
TAP
		;;
	*beta*) one ok "beta one"; one "not ok" "beta two" ;;
	*slow*) sleep "$(cat slow.txt)"; one ok "slow one" ;;
	*last*) one ok "last one" ;;
	esac
	echo "# file done $f"
done
echo "1..$n"
echo "# tests $((pass + fail))"
echo "# pass $pass"
echo "# fail $fail"
((fail == 0))
`;

/** A recorded e2e run with what FOX-186 adds. */
interface Run {
	pass: number;
	fail: number;
	ok: boolean;
	timedOut?: boolean;
	unfinished?: string[];
	files?: string[];
}

let w: FinishWorld;
let id: number;
let env: Record<string, string>;
let wt: string;

before(async () => {
	await finishSetup("fox-fox186-limit-");
	w = await finishWorld({
		seed: async (work) => {
			await mkdir(join(work, ".fox"), { recursive: true });
			await mkdir(join(work, "runner/test"), { recursive: true });
			await writeFile(join(work, ".fox/test-e2e"), SCRIPT);
			await writeFile(join(work, "slow.txt"), "0\n");
			for (const f of FILES) await writeFile(join(work, f), "\n");
		},
	});
	await finishRunner(w, "nova", {
		ticketTestTimeoutMs: FILE_LIMIT,
		testWaitMs: 60_000,
	} as Parameters<typeof finishRunner>[2]);
	id = await finishReady(w, "FOX-186 limits");
	const sid = await runningOn(w, id, "nova");
	env = (await sessionInitLine(w, "nova", sid)).foxEnv;
	wt = worktreeOf(w, "nova", sid);
	await waitFor(() => existsSync(join(wt, "slow.txt")), "the worktree");
});
after(finishTeardown);

/** `ticket test e2e …` with the slow file taking `secs`: the answer and the run the hub recorded. */
async function e2e(secs: number, ...args: string[]) {
	await writeFile(join(wt, "slow.txt"), `${secs}\n`);
	const r = await runnerCli(env, ["ticket", "test", "e2e", ...args]);
	assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
	return {
		answer: JSON.parse(r.stdout) as Run & { job?: string },
		record: finishTicket(w, id).tests.e2e as Run | undefined,
	};
}

for (const [where, queued] of [
	["through the hub's test queue", true],
	["in the worktree of a repo without fox-sync", false],
] as const)
	describe(`ticket test e2e ${where}`, () => {
		before(() => {
			if (!queued) git(w.clones.nova, "remote", "remove", "fox-sync");
		});

		test(`${where}: a --file run past the limit is killed at it and marked timedOut [FOX-186 AC2]`, async () => {
			const { answer, record } = await e2e(FOREVER, "--file", SLOW);
			assert.equal(answer.timedOut, true, "the answer says timedOut");
			assert.deepEqual(record?.files, [SLOW]);
			assert.equal(record?.timedOut, true, "the record says timedOut");
			assert.deepEqual([record?.pass, record?.fail], [0, 0]);
			assert.deepEqual(record?.unfinished, [SLOW]);
		});

		test(`${where}: a run of several files killed at the limit keeps the pass / fail of the finished files, says timedOut and lists the unfinished files [FOX-186 AC3]`, async () => {
			const { answer, record } = await e2e(
				FOREVER,
				...FILES.flatMap((f) => ["--file", f]),
			);
			for (const [name, r] of [
				["answer", answer],
				["record", record],
			] as const) {
				assert.ok(r, `${name}: a run`);
				assert.equal(r.ok, false, `${name}: not ok`);
				assert.deepEqual(
					{
						pass: r.pass,
						fail: r.fail,
						timedOut: r.timedOut,
						unfinished: r.unfinished,
					},
					{ pass: 3, fail: 1, timedOut: true, unfinished: [SLOW, LAST] },
					`${name} (finished: ${ALPHA}, ${BETA})`,
				);
			}
		});
	});

test("the real limit of a ticket's test run, --file e2e and unit: 28 min [FOX-186 AC2]", () => {
	assert.equal(TICKET_TEST_TIMEOUT_MS, 28 * 60_000);
});

test("the repo's own .fox/test-e2e prints `# file done <path>` as each file finishes, a failing file too [FOX-186 AC3]", async () => {
	const tmp = await mkdtemp(join(tmpdir(), "fox-fox186-script-"));
	try {
		// The whole folder: the script may use files next to it.
		await cp(join(ROOT, ".fox"), join(tmp, ".fox"), {
			recursive: true,
		});
		await symlink(join(ROOT, "node_modules"), join(tmp, "node_modules"));
		const bodies: Record<string, string> = {
			"hub/test/one.e2e.ts":
				'test("case one", () => { throw new Error("x"); });',
			"runner/test/e2e-two.test.ts": 'test("case two", () => {});',
		};
		for (const [f, body] of Object.entries(bodies)) {
			await mkdir(join(tmp, dirname(f)), { recursive: true });
			await writeFile(
				join(tmp, f),
				`import { test } from "node:test";\n${body}\n`,
			);
		}
		const sh = (...args: string[]) =>
			run("bash", [".fox/test-e2e", ...args], {
				cwd: tmp,
				env: childTestEnv(),
			});
		const listed = (await sh("--list")).stdout.split("\n").filter(Boolean);
		assert.deepEqual([...listed].sort(), Object.keys(bodies).sort());
		const { code, stdout } = await sh();
		assert.notEqual(code, 0, "a failing file still fails the script");
		assert.match(stdout, /^# pass 1$/m);
		assert.match(stdout, /^# fail 1$/m);
		const done = [...stdout.matchAll(/^# file done (.+)$/gm)];
		assert.deepEqual(done.map((m) => m[1]).sort(), [...listed].sort(), stdout);
		// Said as each file ends, not all at the end of the run.
		const results = [...stdout.matchAll(/^(?:not )?ok \d+ - case \w+$/gm)];
		assert.equal(results.length, 2, stdout);
		assert.ok(
			results[0].index < done[0].index && done[0].index < results[1].index,
			`the first file's line comes before the second file's result:\n${stdout}`,
		);
	} finally {
		await rm(tmp, { recursive: true, force: true });
	}
});
