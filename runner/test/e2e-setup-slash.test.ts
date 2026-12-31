/**
 * FOX-100 end to end: a worktree session whose setup script fails or times
 * out, started with a / command as its first message. A SessionManager with
 * the fake claude (which replays every user line it reads into the stream,
 * so the session's events show exactly what claude received), one repo per
 * kind of setup script. The 15 min setup cap is passed with mocked timers.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { outgoingText } from "@fox/shared";
import { SessionManager } from "../src/sessions.ts";
import { emptyHomeSandbox } from "./fixtures/box.ts";
import { gitRepo, sleep, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const SETUP = ".fox/worktree-setup";

type Ev = { id: string; event: Record<string, unknown> };

let tmp: string;
let sm: SessionManager;
const events: Ev[] = [];
/** What state() said at each state hint, with the results seen by then. */
const hints: { id: string; state: string; results: number }[] = [];

let failRepo: string;
let okRepo: string;
let hangRepo: string;

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-setup-slash-"));
	failRepo = gitRepo(join(tmp, "fail-repo"), { [SETUP]: "exit 3\n" });
	okRepo = gitRepo(join(tmp, "ok-repo"), { [SETUP]: "exit 0\n" });
	hangRepo = gitRepo(join(tmp, "hang-repo"), {
		[SETUP]: "echo started > .setup-started\nsleep 60\n",
		".gitignore": ".setup-started\n",
	});
	sm = new SessionManager(
		tmp,
		{ bin: process.execPath, prefixArgs: [FAKE] },
		{
			event: (id, _seq, event) =>
				events.push({ id, event: event as Record<string, unknown> }),
			exit: () => {},
			state: (id) =>
				hints.push({ id, state: sm.state(id), results: results(id) }),
		},
		{ maxLineBytes: 3000, historyBytes: 4000, sandbox: emptyHomeSandbox() },
	);
});

after(async () => {
	mock.timers.reset();
	await sm?.closeAll();
	if (tmp) await rm(tmp, { recursive: true, force: true });
});

const results = (id: string) =>
	events.filter((e) => e.id === id && e.event.type === "result").length;

/** claude's replay of each user line it read (tool results left out). */
const userMessages = (id: string) =>
	events
		.filter(
			(e) =>
				e.id === id &&
				e.event.type === "user" &&
				!JSON.stringify(e.event).includes('"tool_result"'),
		)
		.map((e) => {
			const content = (e.event.message as { content?: unknown })?.content;
			return Array.isArray(content)
				? (content as { type: string; text?: string }[])
				: [{ type: "text", text: String(content) }];
		});

const NOTE = /^\[fox\] The worktree setup script/;

describe("worktree setup failure note and a first / command (FOX-100)", () => {
	test("setup exits non-zero, first message /foo bar: claude's first user message is the command alone; then a second one with the failure note (exit code, setup.log), and the session is idle only after both turns [FOX-100 AC1] [FOX-100 AC2]", async () => {
		const id = await sm.create(failRepo, "/foo bar", { worktree: {} });
		const idle = sm.waitIdle(id, 20_000);
		await waitFor(() => results(id) >= 1, "first result", 20_000);

		// AC1: the command alone, one text block, no note.
		const first = userMessages(id)[0];
		assert.deepEqual(first, [{ type: "text", text: "/foo bar" }]);

		// AC2: a second user message with the note, after the first.
		assert.equal(await idle, "idle");
		assert.equal(results(id), 2, "both turns ran before idle");
		const msgs = userMessages(id);
		assert.equal(msgs.length, 2);
		assert.equal(msgs[1].length, 1);
		const note = msgs[1][0].text ?? "";
		assert.match(note, NOTE);
		assert.match(note, /failed \(exit 3\)/);
		assert.match(
			note,
			new RegExp(`Log: ${join(tmp, "sessions", id, "setup.log")}`),
		);
		assert.doesNotMatch(note, /\/foo bar/);
		// Never idle in between: every state hint before the second result
		// said busy.
		const between = hints.filter((h) => h.id === id && h.results < 2);
		assert.ok(between.length > 0);
		assert.deepEqual(
			between.filter((h) => h.state !== "busy"),
			[],
			"no idle between the command and the note",
		);
		await sleep(300);
		assert.equal(userMessages(id).length, 2, "nothing more sent");
	});

	test("setup times out, first message '  /foo': the first user message is /foo, then another one with the timed out note [FOX-100 AC3]", async () => {
		// The runner takes the prompt through outgoingText like session.create does.
		mock.timers.enable({ apis: ["setTimeout"] });
		let id: string;
		try {
			id = await sm.create(hangRepo, outgoingText("  /foo"), {
				worktree: {},
			});
			const marker = join(tmp, "worktrees", id, ".setup-started");
			const end = Date.now() + 20_000;
			while (!existsSync(marker)) {
				if (Date.now() > end) throw new Error("setup script never started");
				await new Promise((r) => setImmediate(r));
			}
			mock.timers.tick(15 * 60_000 + 1000);
		} finally {
			mock.timers.reset();
		}
		await waitFor(() => results(id) >= 1, "first result", 20_000);
		assert.deepEqual(userMessages(id)[0], [{ type: "text", text: "/foo" }]);
		assert.equal(await sm.waitIdle(id, 20_000), "idle");
		await waitFor(() => results(id) >= 2, "two results", 20_000);
		const msgs = userMessages(id);
		assert.equal(msgs.length, 2);
		assert.match(msgs[1][0].text ?? "", NOTE);
		assert.match(msgs[1][0].text ?? "", /timed out/);
	});

	test("setup exits non-zero, first message go: as before, one user message, the note then \\n\\ngo [FOX-100 AC4]", async () => {
		const id = await sm.create(failRepo, "go", { worktree: {} });
		assert.equal(await sm.waitIdle(id, 20_000), "idle");
		await sleep(300);
		const msgs = userMessages(id);
		assert.equal(msgs.length, 1);
		assert.equal(msgs[0].length, 1);
		const text = msgs[0][0].text ?? "";
		assert.match(text, NOTE);
		assert.match(text, /failed \(exit 3\)/);
		assert.ok(text.endsWith("\n\ngo"), text);
		assert.equal(results(id), 1);
	});

	test("setup succeeds, first message /foo: claude gets only /foo, no note [FOX-100 AC5]", async () => {
		const id = await sm.create(okRepo, "/foo", { worktree: {} });
		assert.equal(await sm.waitIdle(id, 20_000), "idle");
		await sleep(300);
		assert.deepEqual(userMessages(id), [[{ type: "text", text: "/foo" }]]);
		assert.equal(results(id), 1);
	});
});
