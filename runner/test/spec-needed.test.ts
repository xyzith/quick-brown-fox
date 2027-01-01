import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { SessionManager } from "../src/sessions.ts";
import { emptyHomeSandbox } from "./fixtures/box.ts";

let tmp = "";
after(() => rm(tmp, { recursive: true, force: true }));

test("specNeeded: the spec goes again only once it changed or the session was compacted since it had it (FOX-291)", async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-spec-needed-"));
	const id = "00000000-0000-4000-8000-000000000001";
	const dir = join(tmp, "sessions", id);
	const out = join(dir, "out.jsonl");
	const meta = { id, cwd: tmp, createdAt: new Date(0).toISOString() };
	const write = (more: object) =>
		writeFile(join(dir, "meta.json"), JSON.stringify({ ...meta, ...more }));
	const line = (e: unknown) => appendFile(out, `${JSON.stringify(e)}\n`);
	await mkdir(dir, { recursive: true });
	await line({ type: "system", subtype: "init" });
	const sm = new SessionManager(
		tmp,
		() => ({ bin: "false" }),
		{
			event: () => {},
			exit: () => {},
		},
		{ sandbox: emptyHomeSandbox() },
	);
	const why = async (hash: string) => (await sm.specNeeded(id, hash))?.why;

	// Its setup was interrupted: no output, and the start says so itself.
	await rm(out);
	await write({ setupPending: true });
	assert.equal(await why("a"), undefined);
	await assert.rejects(
		sm.send(id, "hi"),
		/worktree setup was interrupted.*close it and start a new session/,
	);
	// A ticket's: closing it would leave the ticket running with nobody on it.
	const first = join(dir, "first-message.json");
	await writeFile(first, JSON.stringify({ prompt: "the ticket" }));
	await assert.rejects(
		sm.send(id, "hi"),
		/worktree setup was interrupted.*sets it up again by itself.*do not close it/,
	);
	await rm(first);
	await line({ type: "system", subtype: "init" });

	// A session from before the spec it had was kept.
	await write({});
	assert.equal(await why("a"), "lost");

	await write({ spec: { hash: "a", at: 0 } });
	assert.equal(await why("a"), undefined);
	assert.equal(await why("b"), "changed");

	// The words inside a tool result are no compaction.
	await line({ type: "user", message: { content: "compact_boundary" } });
	assert.equal(await why("a"), undefined);

	await line({ type: "system", subtype: "compact_boundary" });
	const need = await sm.specNeeded(id, "a");
	assert.equal(need?.why, "lost");
	await sm.specSent(id, { hash: "a", at: need?.at ?? 0 });
	assert.equal(await why("a"), undefined);
	await line({ type: "system", subtype: "compact_boundary" });
	assert.equal(await why("a"), "lost");
});
