import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, before, describe, test } from "node:test";
import { finishSetup } from "./fixtures/finish-world.ts";
import {
	assertSandboxed,
	SANDBOXED_STEPS,
	type SandboxWorld,
	sandboxRunner,
	sandboxTeardown,
	sandboxWorld,
	shTicket,
	stepsOf,
	stepsScript,
} from "./fixtures/sandbox.ts";
import { putFile } from "./fixtures/util.ts";

before(() => finishSetup("sc-"));
afterEach(sandboxTeardown);

async function freshRustWorld(): Promise<SandboxWorld> {
	const w = await sandboxWorld();
	await putFile(join(w.home, ".cargo/bin/cargo"), "#!/bin/sh\n", 0o755);
	assert.deepEqual(await readdir(join(w.home, ".cargo")), ["bin"]);
	await sandboxRunner(w);
	return w;
}

async function ticketSteps(
	w: SandboxWorld,
	title: string,
	steps: Record<string, string>,
) {
	const r = await shTicket(
		w,
		title,
		`export LC_ALL=C\n${stepsScript({ ...SANDBOXED_STEPS, ...steps })}`,
	);
	assertSandboxed(w, r, title);
	return stepsOf(r, steps);
}

describe("cargo's folders in a ticket session's sandbox (FOX-438)", () => {
	test("a ticket session can neither add a file to ~/.cargo/bin nor create ~/.cargo/config.toml [FOX-438 AC2]", async () => {
		const w = await freshRustWorld();
		const got = await ticketSteps(w, "Write the rest of cargo's home", {
			bin: 'echo tampered > "$HOME/.cargo/bin/evil"',
			config: 'echo tampered > "$HOME/.cargo/config.toml"',
		});
		for (const [name, s] of Object.entries(got)) {
			assert.notEqual(s.exit, 0, `${name} must fail`);
			assert.match(s.out, /Read-only file system/, name);
		}
		assert.deepEqual(await readdir(join(w.home, ".cargo/bin")), ["cargo"]);
		assert.ok(!existsSync(join(w.home, ".cargo/config.toml")));
	});
});
