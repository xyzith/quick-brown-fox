import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { SessionManager } from "../src/sessions.ts";
import { emptyHomeSandbox } from "./fixtures/box.ts";

let tmp = "";
after(() => rm(tmp, { recursive: true, force: true }));

const INIT = { type: "system", subtype: "init" };
const RESULT = { type: "result", subtype: "success" };
const TEXT = { type: "assistant", message: { content: [] } };

test("cutOffTicketSessions: only the ticket's own started session whose last turn has no result, or an error stopped or a message is still to be sent to, and that has not gone on (FOX-185, FOX-357, FOX-370)", async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-cut-off-"));
	let n = 0;
	/** A session on disk as a dead runner left it; returns its id. */
	const session = async (events: unknown[], meta: object = {}, tail = "") => {
		const id = `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
		const dir = join(tmp, "sessions", id);
		await mkdir(dir, { recursive: true });
		await writeFile(
			join(dir, "meta.json"),
			JSON.stringify({
				id,
				cwd: tmp,
				createdAt: new Date(n * 1000).toISOString(),
				ticket: n,
				authorization: `auth-${n}`,
				worktree: { repo: tmp, path: tmp, branch: `fox/${n}`, base: "main" },
				...meta,
			}),
		);
		await writeFile(
			join(dir, "out.jsonl"),
			events.map((e) => `${JSON.stringify(e)}\n`).join("") + tail,
		);
		return id;
	};

	const first = await session([INIT, TEXT]);
	const later = await session([INIT, RESULT, INIT, TEXT], {
		agent: "claude-b",
	});
	const halfLine = await session([INIT, RESULT, INIT], {}, '{"type":"resu');
	const silent = await session([]);
	const newer = await session([INIT], { ticket: 50 });
	const stopped = { reason: "boom", at: new Date(0).toISOString() };
	const failed = await session([INIT, RESULT], { stopped });
	await session([INIT, RESULT], { stopped, continued: true });
	const unsent = await session([INIT, RESULT], { unsent: "go on" });
	await session([INIT, RESULT], { unsent: "go on", continued: true });

	await session([INIT, TEXT, RESULT]);
	// Lines after a result that begin no turn.
	await session([INIT, RESULT, { type: "rate_limit_event" }]);
	await session([INIT], { ticket: undefined });
	await session([INIT], { authorization: undefined });
	await session([INIT], { parent: first });
	await session([INIT], { ticket: 50, createdAt: new Date(0).toISOString() });
	// Killed during worktree setup: claude never started, so no out.jsonl.
	const setup = await session([]);
	await rm(join(tmp, "sessions", setup, "out.jsonl"));

	const sm = new SessionManager(
		tmp,
		() => ({ bin: "false" }),
		{
			event: () => {},
			exit: () => {},
		},
		{ sandbox: emptyHomeSandbox() },
	);
	const got = await sm.cutOffTicketSessions();
	assert.deepEqual([...got].sort(), [
		[first, undefined],
		[later, "claude-b"],
		[halfLine, undefined],
		[silent, undefined],
		[newer, undefined],
		[failed, undefined],
		[unsent, undefined],
	]);
});
