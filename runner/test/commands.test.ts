import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CACHE_MS, SlashCommands } from "../src/commands.ts";
import "./fixtures/claude-dir.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const claude = { bin: process.execPath, prefixArgs: [FAKE] };

function setup() {
	const root = mkdtempSync(join(tmpdir(), "fox-slash-"));
	const state = join(root, "state");
	mkdirSync(state);
	const dir = (name: string, marker?: string) => {
		const d = join(root, name);
		mkdirSync(join(d, ".claude", "commands"), { recursive: true });
		writeFileSync(join(d, ".claude", "commands", `${name}-cmd.md`), "x");
		if (marker) writeFileSync(join(d, marker), "");
		return d;
	};
	return { state, dir };
}

test("probe: initialize only, cached per cwd until CACHE_MS, shared while in flight", async () => {
	const { state, dir } = setup();
	let now = 1_000;
	const s = new SlashCommands(claude, state, { now: () => now });
	const a = dir("a");
	const [x, y] = await Promise.all([s.list(a), s.list(a)]);
	assert.equal(s.spawned, 1);
	assert.deepEqual(x, y);
	assert.equal(x[0].name, "a-cmd");
	now += CACHE_MS - 1;
	await s.list(a);
	assert.equal(s.spawned, 1);
	now += 1;
	await s.list(a);
	assert.equal(s.spawned, 2, "expired after 5 minutes");
});

test("terminal_slash_commands from a session's init are left out (cached lists too) and persisted", async () => {
	const { state, dir } = setup();
	const s = new SlashCommands(claude, state);
	const a = dir("a");
	assert.ok((await s.list(a)).some((c) => c.name === "doctor"));
	s.observe({
		type: "system",
		subtype: "init",
		terminal_slash_commands: ["doctor"],
	});
	const names = (await s.list(a)).map((c) => c.name);
	assert.ok(!names.includes("doctor") && names.includes("color"));
	await new Promise((r) => setTimeout(r, 50));
	const fresh = new SlashCommands(claude, state);
	assert.ok(!(await fresh.list(a)).some((c) => c.name === "doctor"));
});

test("at most 2 probes at once (no queue); failures are not cached", async () => {
	const { state, dir } = setup();
	const s = new SlashCommands(claude, state, { timeoutMs: 400 });
	const h1 = dir("h1", ".fake-slash-hang");
	const h2 = dir("h2", ".fake-slash-hang");
	// Expected from the start: either may time out first.
	const timedOut = [h1, h2].map((h) => assert.rejects(s.list(h), /timed out/));
	// Let both register before the third.
	await new Promise((r) => setTimeout(r, 20));
	await assert.rejects(s.list(dir("c")), /too many/);
	await Promise.all(timedOut);
	const before = s.spawned;
	await assert.rejects(s.list(h1), /timed out/);
	assert.equal(s.spawned, before + 1, "a failure is asked again");
	await assert.rejects(
		s.list(dir("f", ".fake-slash-fail")),
		/exited before answering/,
	);
});

test("no saved list yet (fresh after a restart): taken from the newest session's init line", async () => {
	const { state, dir } = setup();
	const sess = join(state, "sessions", "00000000-0000-4000-8000-000000000001");
	mkdirSync(sess, { recursive: true });
	writeFileSync(
		join(sess, "out.jsonl"),
		`${JSON.stringify({ type: "system", subtype: "init", terminal_slash_commands: ["doctor", "color"] })}\n`,
	);
	const names = (await new SlashCommands(claude, state).list(dir("a"))).map(
		(c) => c.name,
	);
	assert.ok(names.includes("compact"));
	assert.ok(
		!names.includes("doctor") && !names.includes("color"),
		names.join(),
	);
});
