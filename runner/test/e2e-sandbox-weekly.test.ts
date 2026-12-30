/**
 * FOX-316 end to end: the weekly check's session sees the remote's newest
 * commit and makes its draft, but reads no secret and writes nothing in the
 * repo (AC8). World and helpers: fixtures/sandbox.ts, sandbox-weekly.ts.
 */
import assert from "node:assert/strict";
import { afterEach, before, test } from "node:test";
import { finishMoveMain, finishSetup } from "./fixtures/finish-world.ts";
import {
	assertRead,
	ENV_SECRET,
	firstShResult,
	protectedFiles,
	readSteps,
	type SandboxWorld,
	sandboxRunner,
	sandboxTeardown,
	sandboxWorld,
	shOutside,
	stepsOf,
	stepsScript,
} from "./fixtures/sandbox.ts";
import {
	hubClock,
	pairedKey,
	weeklyDue,
	weeklyRun,
} from "./fixtures/sandbox-weekly.ts";
import { git, waitFor } from "./fixtures/util.ts";

before(() => finishSetup("sbx-"));
afterEach(sandboxTeardown);

/** A check of `fox` has come due on NOVA; its session's first turn ran `script`. `before` runs with the runner up. */
async function checkRuns(
	script: (w: SandboxWorld) => string,
	before?: (w: SandboxWorld) => Promise<void>,
) {
	const { clock, hub } = hubClock();
	const w = await sandboxWorld({ hub });
	const key = await pairedKey(w);
	const sh = Buffer.from(script(w)).toString("base64");
	await sandboxRunner(w, { fakeArgs: ["--fake-sh", sh] });
	await before?.(w);
	await weeklyDue(w, key, clock);
	const sid = await waitFor(async () => {
		const run = await weeklyRun(w);
		assert.equal(run?.error, undefined, "the check runs");
		return run?.session;
	}, "the check's session");
	return { w, result: await firstShResult(w, sid) };
}

test("the weekly check's session sees a commit pushed to the remote after the runner's last fetch, and makes a draft [FOX-316 AC8]", async () => {
	const TITLE = "Fold the two lamp parsers";
	const steps = (w: SandboxWorld) => ({
		file: `git -C '${w.clone}' show fox-sync/main:newest.txt`,
		head: `git -C '${w.clone}' rev-parse fox-sync/main`,
		scratch: "echo note > note.txt && cat note.txt",
		draft: `"$FOX_RUNNER_BIN" ticket draft create --title '${TITLE}' --story 'As the owner I want one parser.' --criterion 'Given two parsers, When folded, Then one is left.'`,
	});
	let pushed = "";
	const { w, result } = await checkRuns(
		(x) => stepsScript(steps(x)),
		async (x) => {
			pushed = await finishMoveMain(x, "newest.txt", "just pushed\n");
			assert.notEqual(git(x.clone, "rev-parse", "fox-sync/main"), pushed);
		},
	);
	const got = stepsOf(result, steps(w));
	assert.match(got.scratch.out, /note/, "it may write its own directory");
	assert.equal(got.draft.exit, 0, got.draft.out);
	const draft = w.tickets.list().find((t) => t.title === TITLE);
	assert.equal(draft?.repo, "fox");
	assert.equal(draft?.status, "draft");
	assert.equal(got.head.out.trim(), pushed);
	assert.match(got.file.out, /just pushed/);
});

test("the weekly check's session reads neither ~/.ssh nor the runner's settings and keys nor its env [FOX-316 AC8]", async () => {
	const { w, result } = await checkRuns((x) =>
		stepsScript({ ...readSteps(x), "own-env": "env" }),
	);
	assertRead(
		w,
		await shOutside(w, stepsScript(readSteps(w))),
		true,
		"the owner's own shell",
	);
	assertRead(w, result, false, "the weekly check");
	assert.match(result.out, /^HOME=/m, "the env was printed");
	assert.ok(!result.out.includes(ENV_SECRET), "no Access secret in its env");
});

test("the weekly check's session cannot write the repo: not its files, branches, config or hooks, nor the home [FOX-316 AC8]", async () => {
	const steps = (w: SandboxWorld) => ({
		edit: `echo changed >> '${w.clone}/a.txt'`,
		add: `echo new > '${w.clone}/new.txt'`,
		commit: `git -C '${w.clone}' -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m weekly`,
		branch: `git -C '${w.clone}' branch weekly-was-here`,
		config: `git -C '${w.clone}' config weekly.was here`,
		hook: `echo '#!/bin/sh' > '${w.clone}/.git/hooks/pre-push'`,
		home: `echo x >> "$HOME/.bashrc"`,
	});
	const state = async (w: SandboxWorld) => ({
		files: await protectedFiles(w),
		heads: git(w.clone, "for-each-ref", "refs/heads"),
	});
	let first: Awaited<ReturnType<typeof state>> | undefined;
	const { w, result } = await checkRuns(
		(x) => stepsScript(steps(x)),
		async (x) => {
			first = await state(x);
		},
	);
	const got = stepsOf(result, steps(w));
	for (const [name, { exit, out }] of Object.entries(got))
		assert.notEqual(exit, 0, `${name} must fail: ${out}`);
	assert.deepEqual(await state(w), first);
	const outside = stepsOf(await shOutside(w, stepsScript(steps(w))), steps(w));
	for (const [name, { exit, out }] of Object.entries(outside))
		assert.equal(exit, 0, `outside a sandbox ${name} works: ${out}`);
});
