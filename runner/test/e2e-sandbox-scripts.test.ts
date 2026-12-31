/**
 * FOX-316 end to end: `.fox/test-unit` and `.fox/test-e2e` of a ticket's
 * branch, run by the runner, read no ssh key and write nothing in the home
 * outside the worktree, while their work in the worktree and the reported
 * result are as always (AC4). World and helpers: fixtures/sandbox.ts.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { cp, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, before, test } from "node:test";
import {
	finishDevice,
	finishSetup,
	finishTicket,
} from "./fixtures/finish-world.ts";
import {
	sandboxRunner,
	sandboxTeardown,
	sandboxWorld,
	shIn,
	shOutside,
	shTicket,
} from "./fixtures/sandbox.ts";
import { putFile } from "./fixtures/util.ts";

before(() => finishSetup("s-"));
afterEach(sandboxTeardown);

const E2E_FILE = "fake.e2e.ts";
const KEY = "made-up-ssh-key-content";

/**
 * Works in the worktree, and tries the ssh key and the home (the home also
 * when only listing its files). The job's worktree is gone afterwards, so
 * what came of it is the name of a failing test, as long as `probe.on` is
 * there; without that file every test passes.
 */
const suite = (kind: string) => `#!/usr/bin/env bash
if [[ \${1:-} == --list ]]; then
	echo x > "$HOME/from-${kind}-list.txt"
	echo ${E2E_FILE}
	exit 0
fi
echo x > "$HOME/from-${kind}.txt"
home=$?
key=$(cat "$HOME/.ssh/id_ed25519")
ssh=$?
mkdir -p build && echo built > build/out.txt
echo "TAP version 13"
echo "ok 1 - ${kind} builds"
if [[ -e probe.on ]]; then
	echo "not ok 2 - work=$(cat build/out.txt) home=$home ssh=$ssh key=\${key//$'\n'/ }."
	printf '1..2\n# pass 1\n# fail 1\n'
	exit 1
fi
echo "ok 2 - ${kind} runs"
printf '1..2\n# pass 2\n# fail 0\n'
`;

const seed = async (work: string) => {
	await putFile(join(work, ".fox/test-unit"), suite("unit"), 0o755);
	await putFile(join(work, ".fox/test-e2e"), suite("e2e"), 0o755);
	await putFile(join(work, E2E_FILE), "");
	await putFile(join(work, "probe.on"), "");
};

for (const { kind, args } of [
	{ kind: "unit", args: "unit" },
	{ kind: "e2e", args: `e2e --file ${E2E_FILE}` },
] as const)
	test(`.fox/test-${kind} of a ticket's branch cannot read ~/.ssh or write the home; its work in the worktree and its result are reported [FOX-316 AC4]`, async () => {
		const w = await sandboxWorld({ seed });
		const written = [`from-${kind}.txt`, `from-${kind}-list.txt`].map((f) =>
			join(w.home, f),
		);

		const outside = join(w.dir, "outside");
		await cp(w.clone, outside, { recursive: true });
		const control = await shOutside(
			w,
			`.fox/test-${kind} --list; .fox/test-${kind}`,
			outside,
		);
		assert.match(control.out, /work=built home=0 ssh=0 key=/);
		assert.ok(control.out.includes(KEY), "outside, the script reads the key");
		for (const f of written) {
			assert.ok(existsSync(f), `outside, the script writes ${f}`);
			await rm(f);
		}

		await sandboxRunner(w);
		const d = await finishDevice(w);
		const t = await shTicket(w, `Run the ${kind} tests`, "git log -1");
		const run = `"$FOX_RUNNER_BIN" ticket test ${args}`;
		const probed = await shIn(w, d, t.sid, run, 60_000);
		const told = finishTicket(w, t.id).tests[kind];
		assert.equal(told?.pass, 1, `its result is reported: ${probed.out}`);
		assert.equal(told?.fail, 1);
		assert.match(probed.out, /work=built home=\d+ ssh=\d+ key=/, "it ran");

		const passing = await shIn(w, d, t.sid, `rm probe.on; ${run}`, 60_000);
		const ok = finishTicket(w, t.id).tests[kind];
		assert.equal(ok?.pass, 2, `a passing result is reported: ${passing.out}`);
		assert.equal(ok?.fail, 0);
		assert.equal(ok?.ok, true);

		assert.ok(!probed.out.includes(KEY), "the script must not read the key");
		assert.match(probed.out, /ssh=[1-9]/, "reading the key fails");
		for (const f of written)
			assert.ok(!existsSync(f), `the script must not write ${f}`);
		assert.match(probed.out, /home=[1-9]/, "writing the home fails");
	});
