import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
	appendFile,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ART_PLUGIN } from "../src/manager.ts";
import {
	addCost,
	autoAnswer,
	childEnv,
	foldTokens,
	foldTurn,
	modelTokens,
	responseContext,
	SessionManager,
	summarizeInput,
} from "../src/sessions.ts";
import { emptyHomeSandbox } from "./fixtures/box.ts";
import { tk } from "./fixtures/usage.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);

let tmp: string;
let sm: SessionManager;

/** Every event of session `id`, page by page from the start. */
async function readAll(id: string) {
	const all: { seq: number; event: unknown }[] = [];
	for (;;) {
		const h = await sm.history(id, all.length);
		all.push(...h.events);
		if (!h.more) return all;
	}
}
const live: { id: string; seq: number; event: { type: string } }[] = [];
const exits: string[] = [];

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-sessions-"));
	sm = new SessionManager(
		tmp,
		{ bin: process.execPath, prefixArgs: [FAKE] },
		{
			event: (id, seq, event) =>
				live.push({ id, seq, event: event as { type: string } }),
			exit: (id) => exits.push(id),
		},
		{ maxLineBytes: 3200, historyBytes: 4000, sandbox: emptyHomeSandbox() },
	);
});

after(async () => {
	await sm.closeAll();
	await rm(tmp, { recursive: true, force: true });
});

/** Waits up to 30s for `pred`: a busy machine may be slow to answer (FOX-125). */
const until = (pred: () => boolean) => waitFor(pred, "condition", 30_000);
const results = (id: string) =>
	live.filter((e) => e.id === id && e.event.type === "result").length;

describe("SessionManager", () => {
	let id: string;

	test("user messages are replayed into the stream", async () => {
		id = await sm.create(tmp, "first question here");
		await until(() => results(id) === 1);
		const types = live.filter((e) => e.id === id).map((e) => e.event.type);
		assert.deepEqual(types, ["system", "user", "assistant", "result"]);
	});

	test("claude runs in bypass mode with git push denied", () => {
		const init = live.find((e) => e.id === id)?.event as unknown as {
			permissionMode: string;
			argv: string[];
		};
		assert.equal(init.permissionMode, "bypassPermissions");
		const i = init.argv.indexOf("--disallowedTools");
		assert.deepEqual(init.argv.slice(i + 1, i + 3), [
			"Bash(git push)",
			"Bash(git push *)",
		]);
	});

	test("claude runs every tool in the foreground: no background tasks, no Monitor", () => {
		const init = live.find((e) => e.id === id)?.event as unknown as {
			argv: string[];
			claudeEnv: Record<string, string>;
		};
		const i = init.argv.indexOf("--disallowedTools");
		assert.ok(init.argv.slice(i + 1).includes("Monitor"));
		assert.deepEqual(init.claudeEnv, {
			CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
			BASH_DEFAULT_TIMEOUT_MS: "1800000",
			BASH_MAX_TIMEOUT_MS: "1800000",
		});
	});

	test("info says about one session what the list says", async () => {
		const listed = (await sm.list()).find((s) => s.sessionId === id);
		assert.ok(listed);
		assert.deepEqual(await sm.info(id), listed);
		assert.equal(await sm.info(crypto.randomUUID()), undefined);
	});

	test("list shows the session with a title, newest first", async () => {
		const other = await sm.create(tmp, `second ${"long ".repeat(30)}`);
		await until(() => results(other) === 1);
		const list = await sm.list();
		assert.deepEqual(
			list.map((s) => s.sessionId),
			[other, id],
		);
		assert.equal(list[1].title, "first question here");
		assert.equal(list[1].cwd, tmp);
		assert.equal(list[1].running, true);
		assert.ok(list[0].title.length <= 80);
	});

	test("a session is called by the title it was created with, whole; the first message stays (FOX-234)", async () => {
		const title = `FOX-3: ${"long ".repeat(30)}end`;
		const named = await sm.create(tmp, "the first message", {
			title,
			ticket: 3,
		});
		await until(() => results(named) === 1);
		const list = await sm.list();
		const info = list.find((s) => s.sessionId === named);
		assert.equal(info?.title, title);
		assert.equal(info?.ticket, 3);
		assert.equal(list.find((s) => s.sessionId === id)?.ticket, undefined);
	});

	test("history returns what was streamed, from any seq", async () => {
		const h = await sm.history(id, 0);
		assert.deepEqual(
			h.events.map((e) => e.seq),
			[0, 1, 2, 3],
		);
		assert.deepEqual(
			h.events.map((e) => e.event),
			live.filter((e) => e.id === id).map((e) => e.event),
		);
		assert.equal(h.nextSeq, 4);
		assert.equal(h.more, false);
		const tail = await sm.history(id, 2);
		assert.deepEqual(
			tail.events.map((e) => e.seq),
			[2, 3],
		);
	});

	test("an oversized line is replaced by a marker, live and in history", async () => {
		await sm.send(id, "BIG 5000");
		await until(() => results(id) === 2);
		const big = live.filter((e) => e.id === id && e.event.type === "truncated");
		assert.equal(big.length, 1);
		assert.equal(
			(big[0].event as unknown as { originalType: string }).originalType,
			"assistant",
		);
		const h = await sm.history(id, big[0].seq);
		assert.deepEqual(h.events[0].event, big[0].event);
	});

	test("history pages by bytes", async () => {
		for (let i = 0; i < 6; i++)
			await sm.send(id, `filler message number ${i} ${"y".repeat(200)}`);
		await until(() => results(id) === 8);
		const all: number[] = [];
		let from = 0;
		let pages = 0;
		for (;;) {
			const h = await sm.history(id, from);
			pages++;
			all.push(...h.events.map((e) => e.seq));
			if (!h.more) break;
			assert.ok(h.events.length > 0, "a page always makes progress");
			from = h.nextSeq;
		}
		assert.ok(pages > 1);
		assert.deepEqual(all, [...Array(all.length).keys()]);
		assert.equal(all.length, live.filter((e) => e.id === id).length);
	});

	test("history backwards: the newest page first, then each one before it, no gap and no overlap (FOX-240)", async () => {
		const all = (await readAll(id)).map((e) => e.event);
		const got: { seq: number; event: unknown }[] = [];
		let pages = 0;
		for (let before: number | "end" = "end"; ; ) {
			const h = await sm.historyBefore(id, before);
			if (before === "end") {
				assert.equal(h.nextSeq, all.length);
				assert.deepEqual(h.open, { busy: false, asks: [] });
			} else {
				assert.equal(h.nextSeq, before);
				assert.equal(h.open, undefined);
			}
			assert.ok(h.events.length > 0, "a page always makes progress");
			assert.ok(JSON.stringify(h.events).length < 6000, "about a page");
			got.unshift(...h.events);
			pages++;
			if (!h.more) break;
			before = h.events[0].seq;
		}
		assert.ok(pages > 1);
		assert.deepEqual(
			got.map((e) => e.seq),
			[...all.keys()],
		);
		assert.deepEqual(
			got.map((e) => e.event),
			all,
		);
	});

	test("history backwards never begins between a compact boundary and its summary (FOX-240)", async () => {
		const out = join(tmp, "sessions", id, "out.jsonl");
		const was = await readFile(out);
		const pad = "z".repeat(1200);
		const lines = [
			{ type: "assistant", pad },
			{ type: "system", subtype: "compact_boundary" },
			{ type: "system", subtype: "status" },
			{ type: "user", isSynthetic: true, pad },
			{ type: "assistant", pad },
			{ type: "assistant", pad: "" },
		];
		// The last three just fill a page (4000), so it would begin at the summary.
		const size = JSON.stringify(lines.slice(3)).length - 4;
		lines[5].pad = "z".repeat(3990 - size);
		try {
			await writeFile(out, lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
			const h = await sm.historyBefore(id, "end");
			assert.deepEqual(
				h.events.map((e) => e.seq),
				[4, 5],
			);
			const older = await sm.historyBefore(id, 4);
			assert.deepEqual(
				older.events.map((e) => e.seq),
				[0, 1, 2, 3],
			);
		} finally {
			await writeFile(out, was);
		}
	});

	test("the newest page says that a turn runs and what an older line asks (FOX-240)", async () => {
		const sid = await sm.create(tmp, "ASK");
		const out = join(tmp, "sessions", sid, "out.jsonl");
		const mine = () => live.filter((e) => e.id === sid);
		await until(() => mine().some((e) => e.event.type === "control_request"));
		const ask = mine().find((e) => e.event.type === "control_request");
		const count = mine().length + 8;
		await appendFile(
			out,
			`${JSON.stringify({ type: "tool_progress", pad: "p".repeat(900) })}\n`.repeat(
				8,
			),
		);
		await until(() => mine().length === count);
		const h = await sm.historyBefore(sid, "end");
		assert.ok(ask && h.events[0].seq > ask.seq);
		assert.deepEqual(h.open, {
			busy: true,
			asks: [{ seq: ask.seq, event: ask.event }],
		});
		await sm.interrupt(sid);
		await until(() => mine().some((e) => e.event.type === "result"));
		await sm.close(sid);
		assert.deepEqual((await sm.historyBefore(sid, "end")).open, {
			busy: false,
			asks: [],
		});
	});

	test("unknown session: history throws", async () => {
		await assert.rejects(
			sm.history("00000000-0000-4000-8000-000000000000", 0),
			/no such session/,
		);
	});

	test("create in a missing dir throws and lists no session", async () => {
		const count = (await sm.list()).length;
		await assert.rejects(
			sm.create(join(tmp, "nowhere"), "hi"),
			/not a directory: .*nowhere/,
		);
		assert.equal((await sm.list()).length, count);
	});

	test("history before out.jsonl exists is empty; other read errors still throw", async () => {
		const out = join(tmp, "sessions", id, "out.jsonl");
		const aside = `${out}.aside`;
		await rename(out, aside);
		try {
			assert.deepEqual(await sm.history(id, 0), {
				sessionId: id,
				events: [],
				nextSeq: 0,
				more: false,
			});
			assert.equal((await sm.history(id, 7)).nextSeq, 7);
			assert.deepEqual(await sm.historyBefore(id, "end"), {
				sessionId: id,
				events: [],
				nextSeq: 0,
				more: false,
				open: { busy: false, asks: [] },
			});
			// Not a file without permissions: root (the cloud's daily test) reads it.
			await mkdir(out);
			await assert.rejects(sm.history(id, 0), { code: "EISDIR" });
		} finally {
			await rm(out, { recursive: true, force: true });
			await rename(aside, out);
		}
	});

	test("after exit: listed as not running, history still readable", async () => {
		await sm.close(id);
		await until(() => exits.includes(id));
		const s = (await sm.list()).find((x) => x.sessionId === id);
		assert.equal(s?.running, false);
		assert.ok((await readAll(id)).length > 4);
	});

	test("send after a restart resumes the session; seq continues", async () => {
		let before = 0;
		for (let more = true; more; ) {
			const h = await sm.history(id, before);
			before = h.nextSeq;
			more = h.more;
		}
		const { sm: sm2, live: live2 } = manager();
		try {
			await sm2.send(id, "after restart");
			await until(() => live2.some((e) => e.event.type === "result"));
			assert.deepEqual(
				live2.map((e) => e.seq),
				[...Array(live2.length).keys()].map((i) => before + i),
			);
			const init = live2[0].event as unknown as { resumed?: boolean };
			assert.equal(live2[0].event.type, "system");
			assert.equal(
				init.resumed,
				true,
				"spawned with --resume, not --session-id",
			);
			assert.equal(
				(await sm2.list()).find((x) => x.sessionId === id)?.running,
				true,
			);
			const h = await sm2.history(id, before);
			assert.deepEqual(
				h.events.map((e) => e.event),
				live2.map((e) => e.event),
			);
		} finally {
			await sm2.closeAll();
		}
	});

	test("two sends at once start one process", async () => {
		const { sm: sm3, live: live3 } = manager();
		try {
			await Promise.all([sm3.send(id, "one"), sm3.send(id, "two")]);
			await until(
				() => live3.filter((e) => e.event.type === "result").length === 2,
			);
			const inits = live3
				.map((e) => e.event as { subtype?: string; pid?: number })
				.filter((e) => e.subtype === "init");
			assert.equal(inits.length, 2, "one init per turn");
			assert.equal(new Set(inits.map((e) => e.pid)).size, 1);
		} finally {
			await sm3.closeAll();
		}
	});

	test("send to an unknown session throws", async () => {
		await assert.rejects(
			sm.send("00000000-0000-4000-8000-000000000000", "hi"),
			/no such session/,
		);
	});

	test("every claude process is announced with its session's cost so far: 0 for a new one (FOX-196)", async () => {
		const seen: [string, number][] = [];
		const evs: { type?: string; total_cost_usd?: number }[] = [];
		const m = () =>
			new SessionManager(
				tmp,
				{ bin: process.execPath, prefixArgs: [FAKE] },
				{
					spawned: (s, cost) => seen.push([s, cost]),
					event: (_id, _seq, e) => evs.push(e as (typeof evs)[number]),
					exit: () => {},
				},
				{ sandbox: emptyHomeSandbox() },
			);
		const results = () => evs.filter((e) => e.type === "result");
		const m1 = m();
		const s = await m1.create(tmp, "spend something");
		await until(() => results().length === 1);
		await m1.closeAll();
		assert.deepEqual(seen, [[s, 0]]);
		const m2 = m();
		try {
			await m2.send(s, "again");
			await until(() => results().length === 2);
			assert.deepEqual(seen[1], [s, results()[0].total_cost_usd]);
		} finally {
			await m2.closeAll();
		}
	});

	test("a claude left from a runner that died: its session is busy, and resume is refused", async () => {
		const sid = crypto.randomUUID();
		// Stands in for a claude left over from a runner that died: its argv has the id.
		const old = spawn(process.execPath, [
			"-e",
			"setTimeout(() => {}, 10000)",
			sid,
		]);
		await new Promise((r) => old.once("spawn", r));
		try {
			await fakeSession(sid, old.pid, '{"type":"system"}\n');
			const { sm: sm4 } = manager();
			await assert.rejects(sm4.send(sid, "hi"), /still running/);
			const listed = (await sm4.list()).find((s) => s.sessionId === sid);
			assert.deepEqual([listed?.running, listed?.busy], [true, true]);
			assert.equal((await sm4.inspect(sid))[0].state, "busy");
		} finally {
			old.kill();
		}
	});

	test("a pid reused by another process does not block resume", async () => {
		const sid = crypto.randomUUID();
		await fakeSession(sid, process.pid, '{"type":"system"}\n');
		const { sm: sm5, live: live5 } = manager();
		try {
			await sm5.send(sid, "hi");
			await until(() => live5.some((e) => e.event.type === "result"));
		} finally {
			await sm5.closeAll();
		}
	});

	test("a half-written last line is closed off before resuming", async () => {
		const sid = crypto.randomUUID();
		await fakeSession(sid, undefined, '{"type":"system"}\n{"type":"assis');
		const { sm: sm6, live: live6 } = manager();
		try {
			await sm6.send(sid, "hi");
			await until(() => live6.some((e) => e.event.type === "result"));
			assert.equal(live6[0].seq, 2);
			const h = await sm6.history(sid, 0);
			assert.deepEqual(
				h.events.map((e) => (e.event as { type: string }).type),
				["system", "raw", ...live6.map((e) => e.event.type)],
			);
		} finally {
			await sm6.closeAll();
		}
	});
});

/** A second SessionManager on the same state dir: the runner after a restart. */
function manager(maxLineBytes = 3200) {
	const events: { id: string; seq: number; event: { type: string } }[] = [];
	const m = new SessionManager(
		tmp,
		{ bin: process.execPath, prefixArgs: [FAKE] },
		{
			event: (id, seq, event) =>
				events.push({ id, seq, event: event as { type: string } }),
			exit: () => {},
		},
		{ maxLineBytes, historyBytes: 4000, sandbox: emptyHomeSandbox() },
	);
	return { sm: m, live: events };
}

async function fakeSession(id: string, pid: number | undefined, out: string) {
	const dir = join(tmp, "sessions", id);
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "out.jsonl"), "");
	await appendFile(join(dir, "out.jsonl"), out);
	await writeFile(
		join(dir, "meta.json"),
		JSON.stringify({
			id,
			cwd: tmp,
			pid,
			createdAt: new Date().toISOString(),
			title: "t",
		}),
	);
}

describe("questions (can_use_tool)", () => {
	type Ev = { id: string; seq: number; event: Record<string, unknown> };
	const request = (evs: Ev[]) =>
		evs.find((e) => e.event.type === "control_request")?.event as
			| { request_id: string }
			| undefined;
	const resultText = (evs: Ev[]) =>
		evs.filter((e) => e.event.type === "result").map((e) => e.event.result);

	test("an answer goes back to claude; send is refused while it waits", async () => {
		const { sm: q, live: evs } = manager();
		try {
			const sid = await q.create(tmp, "ASK");
			const all = evs as unknown as Ev[];
			await until(() => Boolean(request(all)));
			assert.equal(
				(await q.list()).find((s) => s.sessionId === sid)?.waiting,
				true,
			);
			await assert.rejects(q.send(sid, "hello?"), /waiting for an answer/);
			await assert.rejects(
				q.answer({ sessionId: sid, requestId: "nope", decision: "allow" }),
				/no pending question/,
			);
			await q.answer({
				sessionId: sid,
				requestId: request(all)?.request_id ?? "",
				decision: "allow",
				answers: { "Which color?": "Blue" },
			});
			await until(() => resultText(all).length === 1);
			assert.deepEqual(resultText(all), ["Blue"]);
			assert.equal(
				(await q.list()).find((s) => s.sessionId === sid)?.waiting,
				false,
			);
			// Answered once; a second answer to the same request is refused.
			await assert.rejects(
				q.answer({
					sessionId: sid,
					requestId: request(all)?.request_id ?? "",
					decision: "allow",
				}),
				/no pending question/,
			);
		} finally {
			await q.closeAll();
		}
	});

	test("list gives askId while a question waits and doneAt from the last result, kept in meta.json (FOX-8)", async () => {
		const { sm: q, live: evs } = manager();
		try {
			const sid = await q.create(tmp, "ASK");
			const all = evs as unknown as Ev[];
			await until(() => Boolean(request(all)));
			const asked = (await q.list()).find((s) => s.sessionId === sid);
			assert.equal(asked?.askId, request(all)?.request_id);
			assert.equal(asked?.doneAt, undefined, "no result yet");
			await q.answer({
				sessionId: sid,
				requestId: request(all)?.request_id ?? "",
				decision: "deny",
			});
			await until(() => resultText(all).length === 1);
			const done = (await q.list()).find((s) => s.sessionId === sid);
			assert.equal(done?.askId, undefined);
			assert.ok(done?.doneAt && !Number.isNaN(Date.parse(done.doneAt)));
			await q.closeAll();
			const meta = JSON.parse(
				await readFile(join(tmp, "sessions", sid, "meta.json"), "utf8"),
			);
			assert.equal(meta.doneAt, done?.doneAt);
			const after = (await q.list()).find((s) => s.sessionId === sid);
			assert.equal(after?.running, false);
			assert.equal(
				after?.doneAt,
				done?.doneAt,
				"from meta.json once claude is gone",
			);
		} finally {
			await q.closeAll();
		}
	});

	test("a result claude wrote while no runner tailed it gives doneAt from out.jsonl's mtime, saved to meta.json (FOX-8)", async () => {
		const { sm: q } = manager();
		const sid = crypto.randomUUID();
		const dir = join(tmp, "sessions", sid);
		await mkdir(dir, { recursive: true });
		await writeFile(
			join(dir, "meta.json"),
			JSON.stringify({
				id: sid,
				cwd: tmp,
				createdAt: new Date().toISOString(),
				title: "orphan",
				doneAt: "2020-01-01T00:00:00.000Z",
				doneSize: 0,
			}),
		);
		const out = join(dir, "out.jsonl");
		await writeFile(out, '{"type":"assistant"}\n{"type":"result"}\n');
		const when = new Date("2026-01-02T03:04:05.000Z");
		await utimes(out, when, when);
		const got = (await q.list()).find((s) => s.sessionId === sid);
		assert.equal(got?.doneAt, when.toISOString());
		const meta = JSON.parse(await readFile(join(dir, "meta.json"), "utf8"));
		assert.equal(meta.doneAt, when.toISOString());
		// A size it already saw as tailed: nothing to do.
		await writeFile(
			join(dir, "meta.json"),
			JSON.stringify({ ...meta, doneSize: (await stat(out)).size }),
		);
		await utimes(out, new Date(), new Date());
		assert.equal(
			(await q.list()).find((s) => s.sessionId === sid)?.doneAt,
			when.toISOString(),
		);
		// A final result line bigger than one 64 KiB read still counts.
		await appendFile(
			out,
			`${JSON.stringify({ type: "result", result: "z".repeat(200_000) })}\n`,
		);
		const big = new Date("2026-01-03T00:00:00.000Z");
		await utimes(out, big, big);
		assert.equal(
			(await q.list()).find((s) => s.sessionId === sid)?.doneAt,
			big.toISOString(),
		);
		const m2 = JSON.parse(await readFile(join(dir, "meta.json"), "utf8"));
		// Not ending in a result: meta's doneAt stands.
		await appendFile(out, '{"type":"user"}\n');
		const later = new Date("2026-02-01T00:00:00.000Z");
		await utimes(out, later, later);
		assert.equal(
			(await q.list()).find((s) => s.sessionId === sid)?.doneAt,
			m2.doneAt,
		);
	});

	test("a session from before FOX-8 (no doneSize) gets its doneSize but no doneAt from old turns", async () => {
		const { sm: q } = manager();
		const sid = crypto.randomUUID();
		const dir = join(tmp, "sessions", sid);
		await mkdir(dir, { recursive: true });
		const metaFile = join(dir, "meta.json");
		await writeFile(
			metaFile,
			JSON.stringify({
				id: sid,
				cwd: tmp,
				createdAt: new Date().toISOString(),
				title: "legacy",
			}),
		);
		const out = join(dir, "out.jsonl");
		await writeFile(out, '{"type":"result"}\n');
		assert.equal(
			(await q.list()).find((s) => s.sessionId === sid)?.doneAt,
			undefined,
		);
		const meta = JSON.parse(await readFile(metaFile, "utf8"));
		assert.equal(meta.doneSize, (await stat(out)).size);
		assert.equal(meta.doneAt, undefined);
	});

	test("deny tells claude the user declined", async () => {
		const { sm: q, live: evs } = manager();
		try {
			const sid = await q.create(tmp, "ASK");
			const all = evs as unknown as Ev[];
			await until(() => Boolean(request(all)));
			await q.answer({
				sessionId: sid,
				requestId: request(all)?.request_id ?? "",
				decision: "deny",
				message: "not now",
			});
			await until(() => resultText(all).length === 1);
			assert.deepEqual(resultText(all), ["denied"]);
		} finally {
			await q.closeAll();
		}
	});

	test("ticket and worker sessions answer their own prompts; owner chats still ask", async () => {
		const { sm: q, live: evs } = manager();
		const all = evs as unknown as Ev[];
		const results = (sid: string) =>
			all
				.filter((e) => e.id === sid && e.event.type === "result")
				.map((e) => String(e.event.result));
		try {
			const t = await q.create(tmp, "BASH python3 - <<'EOF'", { ticket: 7 });
			await until(() => results(t).length === 1);
			assert.deepEqual(results(t), ["ran"]);

			await q.send(t, "BASH cd x && git push origin main");
			await until(() => results(t).length === 2);
			assert.match(results(t)[1], /^denied: git push is not allowed/);

			await q.send(t, "ASK");
			await until(() => results(t).length === 3);
			assert.equal(results(t)[2], "denied");

			// A plain session: the owner is there, the prompt waits for them.
			const own = await q.create(tmp, "BASH python3 - <<'EOF'");
			await until(() =>
				all.some((e) => e.id === own && e.event.type === "control_request"),
			);
			await new Promise((r) => setTimeout(r, 100));
			assert.equal(
				(await q.list()).find((s) => s.sessionId === own)?.waiting,
				true,
			);
		} finally {
			await q.closeAll();
		}
	});

	test("only a ticket's own session compacts against a 200k window (FOX-115)", async () => {
		// The init line carries argv, a ticket's prompt included: past the default cap.
		const { sm: q, live: evs } = manager(200_000);
		const all = evs as unknown as Ev[];
		const envOf = (sid: string) => {
			const init = all.find((e) => e.id === sid && e.event.type === "system")
				?.event as unknown as { claudeEnv: Record<string, string> } | undefined;
			assert.ok(init, `init line of ${sid}`);
			return init.claudeEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
		};
		try {
			const t = await q.create(tmp, "hi", { ticket: 7 });
			const plain = await q.create(tmp, "hi");
			const worker = await q.create(tmp, "hi", { ticket: 7, parent: t });
			await until(() => resultText(all).length === 3);
			assert.equal(envOf(t), "200000");
			assert.equal(envOf(plain), undefined);
			assert.equal(envOf(worker), undefined);
		} finally {
			await q.closeAll();
		}
	});

	test("an art ticket's images are files in its art dir; other tickets' are not (FOX-217)", async () => {
		const { sm: q, live: evs } = manager();
		const all = evs as unknown as Ev[];
		const img = (text: string, type: string) => ({
			mediaType: `image/${type}` as "image/png",
			data: Buffer.from(text).toString("base64"),
		});
		const images = [img("one", "png"), img("two", "jpeg")];
		const o = { ticket: 7, images };
		try {
			const art = await q.create(tmp, "hi", { ...o, kind: "art" });
			const feature = await q.create(tmp, "hi", { ...o, kind: "feature" });
			await until(() => resultText(all).length === 2);
			const dir = join(q.artDir(art), "reference");
			assert.equal(await readFile(join(dir, "1.png"), "utf8"), "one");
			assert.equal(await readFile(join(dir, "2.jpeg"), "utf8"), "two");
			assert.equal(existsSync(join(q.artDir(feature), "reference")), false);
			// A come-back: the images the ticket has now; the session's own file stays.
			await writeFile(join(dir, "subject.png"), "cut out");
			await q.saveReferences(art, [img("three", "jpeg")]);
			assert.deepEqual((await readdir(dir)).sort(), ["1.jpeg", "subject.png"]);
			assert.equal(await readFile(join(dir, "1.jpeg"), "utf8"), "three");
			// A link the session made there is dropped, not followed (FOX-316).
			const elsewhere = await mkdtemp(join(tmp, "elsewhere-"));
			await writeFile(join(elsewhere, "1.png"), "the owner's");
			await rm(dir, { recursive: true });
			await symlink(elsewhere, dir);
			await q.saveReferences(art, [img("four", "png")]);
			assert.equal(
				await readFile(join(elsewhere, "1.png"), "utf8"),
				"the owner's",
			);
			assert.equal(await readFile(join(dir, "1.png"), "utf8"), "four");
		} finally {
			await q.closeAll();
		}
	});

	test("a ticket session's prompt names the ticket's repo, not its clone's directory (FOX-133)", async () => {
		const { sm: q, live: evs } = manager(200_000);
		const all = evs as unknown as Ev[];
		try {
			const id = await q.create(tmp, "hi", { ticket: 7, repo: "other-repo" });
			await until(() => resultText(all).length === 1);
			const init = all.find((e) => e.event.type === "system")
				?.event as unknown as { argv: string[] } | undefined;
			assert.ok(init);
			const prompt = init.argv[init.argv.indexOf("--append-system-prompt") + 1];
			assert.match(prompt ?? "", /The repo you work on is other-repo:/);
			// Come back: the repo is kept, and is what the new start says.
			await q.setAuthorization(id, "a2", "light", "feature", "renamed");
			const meta = await readFile(
				join(tmp, "sessions", id, "meta.json"),
				"utf8",
			);
			assert.equal(JSON.parse(meta).repo, "renamed");
		} finally {
			await q.closeAll();
		}
	});

	test("unfinished: a turn claude starts by itself (no message) counts, and so do its background tasks", async () => {
		const { sm: q, live: evs } = manager();
		try {
			await q.create(tmp, "SELF 300");
			await until(() => resultText(evs as unknown as Ev[]).length === 1);
			assert.equal(q.unfinished(), 0, "between turns");
			// The self-started turn: init, 300ms, result.
			await until(() => q.unfinished() > 0);
			assert.equal(resultText(evs as unknown as Ev[]).length, 1);
			await until(() => resultText(evs as unknown as Ev[]).length === 2);
			assert.equal(q.unfinished(), 0);

			await q.create(tmp, "BG 300");
			await until(() => resultText(evs as unknown as Ev[]).length === 3);
			assert.equal(q.unfinished(), 1, "a background task still runs");
			await until(() => resultText(evs as unknown as Ev[]).length === 4);
			assert.equal(q.unfinished(), 0);
		} finally {
			await q.closeAll();
		}
	});

	test("a turn claude starts by itself sends a state hint, so the list shows it busy (FOX-8)", async () => {
		const log: string[] = [];
		const q = new SessionManager(
			tmp,
			{ bin: process.execPath, prefixArgs: [FAKE] },
			{
				event: (_id, _seq, e) => {
					if ((e as { type?: string }).type === "result") log.push("result");
				},
				exit: () => {},
				state: () => log.push("state"),
			},
			{ sandbox: emptyHomeSandbox() },
		);
		try {
			const sid = await q.create(tmp, "SELF 300");
			await until(() => log.filter((l) => l === "result").length === 2);
			// After the first result: its hint, then the self-started turn's.
			const afterFirst = log.slice(log.indexOf("result") + 1);
			const hintsBetween = afterFirst.slice(0, afterFirst.indexOf("result"));
			assert.ok(
				hintsBetween.filter((l) => l === "state").length >= 2,
				`the first result's hint and the started turn's: ${log.join(",")}`,
			);
			assert.equal(
				(await q.list()).find((s) => s.sessionId === sid)?.busy,
				false,
			);
		} finally {
			await q.closeAll();
		}
	});

	test("unfinished: counts a turn in flight until it ended", async () => {
		const { sm: q, live: evs } = manager();
		try {
			await q.create(tmp, "SLEEP 400");
			assert.equal(q.unfinished(), 1);
			await until(() => resultText(evs as unknown as Ev[]).length === 1);
			assert.equal(q.unfinished(), 0);
		} finally {
			await q.closeAll();
		}
	});

	test("closeIdle ends an idle claude only; a send at once after it resumes the same session (FOX-173)", async () => {
		const { sm: q, live: evs } = manager();
		try {
			const sid = await q.create(tmp, "SLEEP 300");
			assert.equal(await q.closeIdle(sid), false, "left running mid-turn");
			await until(() => evs.some((e) => e.event.type === "result"));
			const closing = q.closeIdle(sid);
			await q.send(sid, "after close");
			assert.equal(await closing, true);
			await until(
				() => evs.filter((e) => e.event.type === "result").length === 2,
			);
			const inits = evs
				.map((e) => e.event as { subtype?: string; resumed?: boolean })
				.filter((e) => e.subtype === "init");
			assert.equal(inits.length, 2);
			assert.equal(inits[1].resumed, true, "the send resumed it");
			assert.equal(
				await q.closeIdle("00000000-0000-4000-8000-000000000000"),
				false,
			);
		} finally {
			await q.closeAll();
		}
	});

	test("autoAnswer: managers and workers are told what to do instead of asking", () => {
		const ask = { toolName: "AskUserQuestion", input: {} };
		assert.match(autoAnswer(ask, "manager").message ?? "", /ticket decision/);
		assert.match(
			autoAnswer(ask, "worker").message ?? "",
			/your manager reads it/,
		);
		assert.match(autoAnswer(ask, "weekly").message ?? "", /Open questions/);
		assert.deepEqual(
			autoAnswer(
				{ toolName: "Bash", input: { command: "rm -rf dist" } },
				"worker",
			),
			{ decision: "allow" },
		);
		assert.equal(
			autoAnswer(
				{ toolName: "Bash", input: { command: "git -C r push" } },
				"manager",
			).decision,
			"deny",
		);
	});

	test("answer to a session with no claude attached is refused", async () => {
		const { sm: q } = manager();
		await assert.rejects(
			q.answer({ sessionId: id0(), requestId: "r", decision: "allow" }),
			/not running/,
		);
	});
});

function id0() {
	return "00000000-0000-4000-8000-000000000000";
}

describe("worktree sessions and close", () => {
	const git = (cwd: string, ...args: string[]) =>
		execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
	let repo: string;
	before(async () => {
		repo = join(tmp, "wt-repo");
		await mkdir(join(repo, "pkg"), { recursive: true });
		git(tmp, "init", "-q", "-b", "main", repo);
		git(repo, "config", "user.email", "t@example.invalid");
		git(repo, "config", "user.name", "t");
		await writeFile(join(repo, "pkg", "a.txt"), "a\n");
		git(repo, "add", ".");
		git(repo, "commit", "-qm", "init");
	});
	const initCwd = (evs: { id: string; event: unknown }[], id: string) =>
		(
			evs.find(
				(e) => e.id === id && (e.event as { type: string }).type === "system",
			)?.event as { cwd: string } | undefined
		)?.cwd;
	const resultsOf = (evs: { id: string; event: unknown }[], id: string) =>
		evs.filter(
			(e) => e.id === id && (e.event as { type: string }).type === "result",
		).length;

	test("create runs claude in a new worktree; close removes it when clean", async () => {
		const { sm: m, live: evs } = manager();
		try {
			const id = await m.create(join(repo, "pkg"), "hi", { worktree: {} });
			await until(() => resultsOf(evs, id) === 1);
			const wtPath = join(tmp, "worktrees", id);
			assert.equal(initCwd(evs, id), join(wtPath, "pkg"));
			const [info] = (await m.list()).filter((s) => s.sessionId === id);
			assert.deepEqual(info.worktree, {
				branch: `fox/${id.slice(0, 8)}`,
				base: "main",
				path: wtPath,
				removed: false,
			});
			assert.deepEqual(await m.close(id), {
				sessionId: id,
				worktree: { removed: true },
			});
			assert.ok(!existsSync(wtPath));
			const [after] = (await m.list()).filter((s) => s.sessionId === id);
			assert.equal(after.running, false);
			assert.equal(after.worktree?.removed, true);
			await assert.rejects(m.send(id, "again"), /worktree was removed/);
		} finally {
			await m.closeAll();
		}
	});

	test("leftOf: a ticket's session is left until discarded and archived (FOX-102)", async () => {
		const { sm: m, live: evs } = manager();
		try {
			const id = await m.create(repo, "hi", { worktree: {}, ticket: 41 });
			await until(() => resultsOf(evs, id) === 1);
			assert.equal(await m.leftOf(41), true);
			assert.equal(await m.leftOf(42), false, "another ticket");
			await m.discard(id);
			// A resume still queued for it fails: nothing to mark (FOX-370).
			assert.equal(await m.markStopped(id, "gone", true), undefined);
			assert.equal(await m.leftOf(41), true, "not archived yet");
			await m.setArchived(id, new Date().toISOString());
			assert.equal(await m.leftOf(41), false);
		} finally {
			await m.closeAll();
		}
	});

	test("slash commands of a sandboxed session are read in the clone, a chat's in its cwd (FOX-316)", async () => {
		const { sm: m, live: evs } = manager();
		try {
			const ticket = await m.create(repo, "hi", { worktree: {}, ticket: 41 });
			const chat = await m.create(repo, "hi", { worktree: {} });
			await until(() => resultsOf(evs, ticket) === 1);
			await until(() => resultsOf(evs, chat) === 1);
			assert.equal(await m.commandsDir(ticket), repo);
			assert.equal(await m.commandsDir(chat), await m.cwdOf(chat));
			assert.notEqual(await m.commandsDir(chat), repo);
			assert.equal(await m.commandsDir("../x"), undefined);
		} finally {
			await m.closeAll();
		}
	});

	test("resume goes back into the worktree; dirty work keeps it", async () => {
		const first = manager();
		const id = await first.sm.create(repo, "hi", { worktree: {} });
		await until(() => resultsOf(first.live, id) === 1);
		await first.sm.closeAll();
		const wtPath = join(tmp, "worktrees", id);
		await writeFile(join(wtPath, "wip.txt"), "wip\n");

		const second = manager();
		try {
			await second.sm.send(id, "back");
			await until(() => resultsOf(second.live, id) === 1);
			assert.equal(initCwd(second.live, id), wtPath);
			const r = await second.sm.close(id);
			assert.equal(r.worktree?.removed, false);
			assert.match(r.worktree?.reason ?? "", /uncommitted/);
			assert.ok(existsSync(wtPath));
		} finally {
			await second.sm.closeAll();
		}
	});

	test("close is refused mid-turn; a plain session just stops", async () => {
		const { sm: m, live: evs } = manager();
		try {
			const id = await m.create(tmp, "SLEEP 400");
			await assert.rejects(m.close(id), /mid-turn/);
			await until(() => resultsOf(evs, id) === 1);
			assert.deepEqual(await m.close(id), { sessionId: id });
			assert.equal(m.has(id), false);
			await assert.rejects(m.close(crypto.randomUUID()), /no such session/);
		} finally {
			await m.closeAll();
		}
	});

	test("inspect lists a manager's workers first, with what closing would leave", async () => {
		const { sm: m, live: evs } = manager(100_000);
		try {
			const mgr = await m.create(repo, "plan", { manager: true });
			const w = await m.create(repo, "work", { worktree: {}, parent: mgr });
			await until(() => resultsOf(evs, w) === 1 && resultsOf(evs, mgr) === 1);
			const wtPath = join(tmp, "worktrees", w);
			await writeFile(join(wtPath, "n.txt"), "n\n");
			git(wtPath, "add", ".");
			git(wtPath, "commit", "-qm", "n");
			await writeFile(join(wtPath, "wip.txt"), "w\n");
			const items = await m.inspect(mgr);
			assert.deepEqual(
				items.map((i) => [i.sessionId, i.state]),
				[
					[w, "idle"],
					[mgr, "idle"],
				],
			);
			assert.deepEqual(items[0].worktree, {
				branch: `fox/${w.slice(0, 8)}`,
				base: "main",
				removed: false,
				dirty: ["?? wip.txt"],
				ahead: 1,
			});
			assert.equal(items[1].manager, true);
			assert.equal(items[0].parent, mgr);
			const everything = (await m.inspect()).map((i) => i.sessionId);
			assert.ok(everything.indexOf(w) < everything.indexOf(mgr));
			await assert.rejects(m.inspect(crypto.randomUUID()), /no such session/);
		} finally {
			await m.closeAll();
		}
	});

	test("what the owner typed for a manual Start stays with its ticket session", async () => {
		const o = { ticket: 7, authorization: "a", startText: "typed" };
		const id = await sm.create(tmp, "hi", o);
		assert.deepEqual(await sm.authorizedTicketSession(id), o);
	});

	test("claude that did not open after the setup is not opened in the middle of a second setup", async () => {
		const r = join(tmp, "setup-again-repo");
		await mkdir(join(r, ".fox"), { recursive: true });
		git(tmp, "init", "-q", "-b", "main", r);
		git(r, "config", "user.email", "t@example.invalid");
		git(r, "config", "user.name", "t");
		await writeFile(join(r, ".fox", "worktree-setup"), "sleep 0.5\n");
		git(r, "add", ".");
		git(r, "commit", "-qm", "init");
		let broken = true;
		let again: (() => Promise<boolean>) | undefined;
		const users: string[] = [];
		const m = new SessionManager(
			tmp,
			() => {
				if (broken) throw new Error("claude is broken");
				return { bin: process.execPath, prefixArgs: [FAKE] };
			},
			{
				event: (id, _seq, event) => {
					if ((event as { type: string }).type === "user") users.push(id);
				},
				exit: () => {},
				notOpened: (_id, _reason, a) => {
					again = a;
				},
			},
			{ sandbox: emptyHomeSandbox() },
		);
		try {
			const id = await m.create(r, "go", { worktree: {} });
			// Kept for ticket sessions only.
			await writeFile(
				join(tmp, "sessions", id, "first-message.json"),
				JSON.stringify({ prompt: "go" }),
			);
			await waitFor(() => again !== undefined, "claude did not open");
			broken = false;
			await m.setUpAgain(id);
			assert.equal(await again?.(), false);
			assert.deepEqual(users, [], "the setup still runs");
			assert.equal(m.state(id), "busy");
			assert.equal(await m.waitIdle(id, 10_000), "idle");
			assert.deepEqual(users, [id], "started once, after the setup");
			assert.equal(await again?.(), false, "it has started");
		} finally {
			await m.closeAll();
		}
	});

	test("a repo's worktree setup runs before claude; send waits for it", async () => {
		const r = join(tmp, "setup-repo");
		await mkdir(join(r, ".fox"), { recursive: true });
		git(tmp, "init", "-q", "-b", "main", r);
		git(r, "config", "user.email", "t@example.invalid");
		git(r, "config", "user.name", "t");
		await writeFile(
			join(r, ".fox", "worktree-setup"),
			'sleep 0.3\necho "$FOX_MAIN_REPO $FOX_BRANCH $FOX_BASE" > .setup-ran\necho "token=$FOX_SESSION_TOKEN" >> .setup-ran\n[ -f fail ] && exit 3\nexit 0\n',
		);
		await writeFile(join(r, ".gitignore"), ".setup-ran\n");
		git(r, "add", ".");
		git(r, "commit", "-qm", "init");
		const { sm: m, live: evs } = manager(100_000);
		try {
			const id = await m.create(r, "go", { worktree: {} });
			const wtPath = join(tmp, "worktrees", id);
			const [info] = (await m.list()).filter((x) => x.sessionId === id);
			assert.equal(info.setup, true);
			assert.equal(info.running, true);
			assert.equal(m.state(id), "busy");
			await assert.rejects(m.send(id, "early"), /worktree-setup/);
			await assert.rejects(m.close(id), /worktree-setup/);
			assert.equal(await m.waitIdle(id, 10_000), "idle");
			assert.equal(
				await readFile(join(wtPath, ".setup-ran"), "utf8"),
				`${r} fox/${id.slice(0, 8)} main\ntoken=\n`,
			);
			const first = evs.find((e) => e.id === id && e.event.type === "user")
				?.event as unknown as { message: { content: { text: string }[] } };
			assert.equal(first.message.content[0].text, "go");
			const [after] = (await m.list()).filter((x) => x.sessionId === id);
			assert.equal(after.setup, undefined);

			// A failing script still starts claude, and tells it.
			git(r, "commit", "-q", "--allow-empty", "-m", "x");
			await writeFile(join(r, "fail"), "");
			git(r, "add", "fail");
			git(r, "commit", "-qm", "fail");
			const bad = await m.create(r, "go", { worktree: {} });
			assert.equal(await m.waitIdle(bad, 10_000), "idle");
			type UserEv = { message: { content: { text: string }[] } };
			const badFirst = evs.find((e) => e.id === bad && e.event.type === "user");
			assert.ok(badFirst);
			const note = (badFirst.event as unknown as UserEv).message.content[0]
				.text;
			assert.match(
				note,
				/^\[fox\] The worktree setup script .* failed \(exit 3\)\. Log: .*setup\.log/,
			);
			assert.match(note, /\n\ngo$/);

			// A / command goes alone (claude expands it only then); the note
			// follows as its own turn, and the session stays busy across both.
			const slash = await m.create(r, "/foo bar", { worktree: {} });
			assert.equal(await m.waitIdle(slash, 10_000), "idle");
			const texts = evs
				.filter((e) => e.id === slash && e.event.type === "user")
				.map((e) => (e.event as unknown as UserEv).message.content);
			assert.equal(texts.length, 2);
			assert.deepEqual(
				texts[0].map((c) => c.text),
				["/foo bar"],
			);
			assert.match(
				texts[1][0].text,
				/^\[fox\] The worktree setup script .* failed \(exit 3\)\. Log: .*setup\.log.*needs it\.$/,
			);
			assert.equal(
				evs.filter((e) => e.id === slash && e.event.type === "result").length,
				2,
			);

			// Interrupting the command's turn drops the note: the owner
			// stopped it, so no turn of ours starts after it.
			const stopped = await m.create(r, "/foo\nSLEEP 5000", {
				worktree: {},
			});
			await waitFor(
				() => evs.some((e) => e.id === stopped && e.event.type === "user"),
				"command read",
			);
			assert.equal(await m.interrupt(stopped), true);
			assert.equal(await m.waitIdle(stopped, 10_000), "idle");
			await sleep(300);
			assert.ok(
				!evs.some(
					(e) =>
						e.id === stopped &&
						e.event.type === "user" &&
						JSON.stringify(e.event).includes("[fox]"),
				),
			);
		} finally {
			await m.closeAll();
		}
	});

	test("a worktree outside a git repo fails before anything starts", async () => {
		const plain = join(tmp, "not-a-repo");
		await mkdir(plain, { recursive: true });
		const { sm: m } = manager();
		const before = (await m.list()).length;
		await assert.rejects(
			m.create(plain, "hi", { worktree: {} }),
			/not a git repo/,
		);
		assert.equal((await m.list()).length, before);
	});
});

describe("manager sessions", () => {
	type Init = {
		cwd: string;
		argv: string[];
		foxEnv: Record<string, string>;
		claudeEnv?: Record<string, string>;
	};
	const inits = (evs: { id: string; event: unknown }[], id: string) =>
		evs
			.filter(
				(e) => e.id === id && (e.event as { type: string }).type === "system",
			)
			.map((e) => e.event as Init);

	test("runs in a scratch dir with the repo added, edits denied, a token in env", async () => {
		const { sm: m, live: evs } = manager(100_000);
		try {
			const id = await m.create(tmp, "plan", { manager: true });
			await until(() => inits(evs, id).length === 1);
			const [init] = inits(evs, id);
			assert.equal(init.cwd, join(tmp, "managers", id));
			assert.deepEqual(
				init.argv.slice(
					init.argv.indexOf("--add-dir"),
					init.argv.indexOf("--add-dir") + 2,
				),
				["--add-dir", tmp],
			);
			for (const t of ["Edit", "Write", "NotebookEdit"])
				assert.ok(init.argv.includes(t), t);
			assert.ok(init.argv.includes("--append-system-prompt"));
			const env = init.foxEnv;
			assert.equal(env.FOX_SESSION_ID, id);
			assert.equal(env.FOX_RUNNER_STATE, tmp);
			assert.match(env.FOX_RUNNER_BIN, /runner\/bin\/fox-runner$/);
			assert.equal(await m.managerByToken(env.FOX_SESSION_TOKEN), id);
			assert.equal(await m.managerByToken("nope"), undefined);
			assert.equal(await m.repoDirOf(id), tmp);
			const [info] = (await m.list()).filter((s) => s.sessionId === id);
			assert.equal(info.manager, true);
			await assert.rejects(
				m.create(tmp, "x", { manager: true, worktree: {} }),
				/does not run in a worktree/,
			);
		} finally {
			await m.closeAll();
		}
	});

	test("every session gets the art skills, a ticket's after its own phase documents (FOX-327)", async () => {
		const first = manager(100_000);
		const dirs = (argv: string[]) =>
			argv.filter((_, i) => argv[i - 1] === "--plugin-dir");
		const plain = await first.sm.create(tmp, "hi");
		const planner = await first.sm.create(tmp, "plan", { planner: true });
		const ticket = await first.sm.create(tmp, "hi", { ticket: 7 });
		const ids = [plain, planner, ticket];
		try {
			await until(() => ids.every((id) => resultsOf(first.live, id) === 1));
			for (const id of [plain, planner])
				assert.deepEqual(dirs(inits(first.live, id)[0].argv), [ART_PLUGIN]);
			assert.deepEqual(dirs(inits(first.live, ticket)[0].argv), [
				join(tmp, "sessions", ticket, "plugin"),
				ART_PLUGIN,
			]);
		} finally {
			await first.sm.closeAll();
		}
		const second = manager(100_000);
		try {
			await second.sm.send(plain, "again");
			await until(() => inits(second.live, plain).length === 1);
			assert.deepEqual(dirs(inits(second.live, plain)[0].argv), [ART_PLUGIN]);
		} finally {
			await second.sm.closeAll();
		}
	});

	test("a report chat has only web lookup and the ask-owner tool, new and resumed", async () => {
		const only = ({ argv, cwd, foxEnv, claudeEnv }: Init) => {
			const after = (flag: string) => argv[argv.indexOf(flag) + 1];
			assert.equal(after("--tools"), "WebSearch,WebFetch,AskUserQuestion");
			assert.equal(after("--setting-sources"), "user");
			assert.deepEqual(JSON.parse(after("--settings")), {
				disableAllHooks: true,
				permissions: { deny: ["Read"] },
			});
			assert.equal(claudeEnv?.CLAUDE_CODE_DISABLE_ATTACHMENTS, "1");
			assert.ok(argv.includes("--strict-mcp-config"));
			assert.ok(argv.includes("--disable-slash-commands"));
			const denied = argv.slice(argv.indexOf("--disallowedTools") + 1);
			assert.ok(
				denied
					.slice(
						0,
						denied.findIndex((a) => a.startsWith("--")),
					)
					.includes("mcp__*"),
			);
			for (const flag of ["--add-dir", "--plugin-dir", "--mcp-config"])
				assert.ok(!argv.includes(flag), flag);
			assert.deepEqual(foxEnv, {});
			assert.notEqual(cwd, tmp);
			return cwd;
		};
		const first = manager(100_000);
		const id = await first.sm.create("/dev/null", "about it", {
			report: true,
		});
		try {
			await until(() => resultsOf(first.live, id) === 1);
			const cwd = only(inits(first.live, id)[0]);
			assert.deepEqual(await readdir(cwd), []);
			assert.equal((await first.sm.info(id))?.repo, "");
			assert.equal(await first.sm.takesCommands(id), false);
			await assert.rejects(
				first.sm.allowTickets(id, "draft"),
				/only a plain session/,
			);
			await assert.rejects(
				first.sm.create(tmp, "x", { report: true, planner: true }),
				/a report chat has no other role/,
			);
		} finally {
			await first.sm.closeAll();
		}
		const second = manager(100_000);
		try {
			await second.sm.send(id, "again");
			await until(() => inits(second.live, id).length === 1);
			const [init] = inits(second.live, id);
			assert.ok(init.argv.includes("--resume"));
			only(init);
		} finally {
			await second.sm.closeAll();
		}
	});

	test("a report chat is refused on a Grok agent, and nothing is made", async () => {
		const state = join(tmp, "grok-report");
		const m = new SessionManager(
			state,
			{ bin: process.execPath, prefixArgs: [FAKE], kind: "grok" },
			{ event: () => {}, exit: () => {} },
			{ sandbox: emptyHomeSandbox() },
		);
		await assert.rejects(
			m.create("/dev/null", "about it", { report: true }),
			/Grok agent .* only/,
		);
		assert.equal(existsSync(state), false);
	});

	test("the art plugin is one claude can load: its name, and each skill named after its folder (FOX-327)", async () => {
		const { name } = JSON.parse(
			await readFile(join(ART_PLUGIN, ".claude-plugin/plugin.json"), "utf8"),
		);
		assert.equal(name, "fox-art");
		const skills = await readdir(join(ART_PLUGIN, "skills"));
		assert.deepEqual(skills.sort(), ["animation", "technique"]);
		for (const skill of skills) {
			const file = join(ART_PLUGIN, "skills", skill, "SKILL.md");
			assert.match(
				await readFile(file, "utf8"),
				new RegExp(`^---\\nname: ${skill}\\ndescription: .+\\n---\\n`),
			);
		}
	});

	test("a resumed manager gets a new token; the old one stops working", async () => {
		const first = manager(100_000);
		const id = await first.sm.create(tmp, "plan", { manager: true });
		await until(() => resultsOf(first.live, id) === 1);
		const old = inits(first.live, id)[0].foxEnv.FOX_SESSION_TOKEN;
		await first.sm.closeAll();
		const second = manager(100_000);
		try {
			await second.sm.send(id, "again");
			await until(() => inits(second.live, id).length === 1);
			const fresh = inits(second.live, id)[0].foxEnv.FOX_SESSION_TOKEN;
			assert.notEqual(fresh, old);
			assert.equal(await second.sm.managerByToken(old), undefined);
			assert.equal(await second.sm.managerByToken(fresh), id);
		} finally {
			await second.sm.closeAll();
		}
	});

	test("a deploy script session: scratch dir, repo added, edits denied, its repo behind its token; resume keeps it (FOX-131)", async () => {
		const first = manager(100_000);
		const id = await first.sm.create(tmp, "write it", {
			deployScript: "other-repo",
		});
		const check = async (m: ReturnType<typeof manager>) => {
			const [init] = inits(m.live, id);
			assert.equal(init.cwd, join(tmp, "planners", id));
			const at = init.argv.indexOf("--add-dir");
			assert.equal(init.argv[at + 1], tmp);
			for (const t of ["Edit", "Write", "NotebookEdit"])
				assert.ok(init.argv.includes(t), t);
			const prompt = init.argv[init.argv.indexOf("--append-system-prompt") + 1];
			assert.match(prompt, /repo deploy propose/);
			// Copied as it stands, the example must end its heredoc.
			assert.match(prompt, /^DEPLOY_EOF$/m);
			const s = await m.sm.sessionByToken(init.foxEnv.FOX_SESSION_TOKEN);
			assert.equal(s?.deployScript, "other-repo");
			assert.equal(s?.planner, false);
		};
		try {
			await until(() => resultsOf(first.live, id) === 1);
			await check(first);
			const [info] = (await first.sm.list()).filter((x) => x.sessionId === id);
			assert.equal(info.title, "Deploy script: other-repo");
			assert.equal(info.planner, undefined);
			for (const o of [
				{ manager: true },
				{ planner: true },
				{ worktree: {} },
				{ ticket: 1 },
			])
				await assert.rejects(
					first.sm.create(tmp, "x", { deployScript: "other-repo", ...o }),
					/has no other role/,
				);
			await first.sm.closeAll();

			const second = manager(100_000);
			try {
				await second.sm.send(id, "again");
				await until(() => inits(second.live, id).length === 1);
				await check(second);
			} finally {
				await second.sm.closeAll();
			}
		} finally {
			await first.sm.closeAll();
		}
	});

	test("a planner: scratch dir, repo added, edits denied, planning prompt; resume keeps it", async () => {
		const first = manager(100_000);
		const id = await first.sm.create(tmp, "idea", { planner: true });
		try {
			await until(() => resultsOf(first.live, id) === 1);
			const [init] = inits(first.live, id);
			assert.equal(init.cwd, join(tmp, "planners", id));
			const at = init.argv.indexOf("--add-dir");
			assert.deepEqual(init.argv.slice(at, at + 2), ["--add-dir", tmp]);
			for (const t of ["Edit", "Write", "NotebookEdit"])
				assert.ok(init.argv.includes(t), t);
			const prompt = init.argv[init.argv.indexOf("--append-system-prompt") + 1];
			assert.match(prompt, /Quick Brown Fox planner session/);
			assert.match(prompt, /ticket draft create/);
			const env = init.foxEnv;
			assert.equal(env.FOX_SESSION_ID, id);
			assert.equal(env.FOX_TICKET, undefined);
			const s = await first.sm.sessionByToken(env.FOX_SESSION_TOKEN);
			assert.equal(s?.planner, true);
			assert.equal(s?.manager, false);
			assert.equal(
				await first.sm.managerByToken(env.FOX_SESSION_TOKEN),
				undefined,
			);
			assert.equal(await first.sm.repoDirOf(id), tmp);
			const [info] = (await first.sm.list()).filter((x) => x.sessionId === id);
			assert.equal(info.planner, true);
			assert.equal(info.manager, undefined);
			for (const o of [{ manager: true }, { worktree: {} }, { ticket: 1 }])
				await assert.rejects(
					first.sm.create(tmp, "x", { planner: true, ...o }),
					/a planner runs alone/,
				);
			await first.sm.closeAll();

			const second = manager(100_000);
			try {
				await second.sm.send(id, "again");
				await until(() => inits(second.live, id).length === 1);
				const [again] = inits(second.live, id);
				assert.equal(again.cwd, join(tmp, "planners", id));
				assert.ok(again.argv.includes("--add-dir"));
				const fresh = again.foxEnv.FOX_SESSION_TOKEN;
				assert.notEqual(fresh, env.FOX_SESSION_TOKEN);
				assert.equal(
					await second.sm.sessionByToken(env.FOX_SESSION_TOKEN),
					undefined,
				);
				assert.equal((await second.sm.sessionByToken(fresh))?.planner, true);
			} finally {
				await second.sm.closeAll();
			}
		} finally {
			await first.sm.closeAll();
		}
	});

	test("plain sessions get no FOX_ env, even if the runner has some", async () => {
		process.env.FOX_SESSION_TOKEN = "leak";
		const { sm: m, live: evs } = manager(100_000);
		try {
			const id = await m.create(tmp, "hi");
			await until(() => inits(evs, id).length === 1);
			assert.deepEqual(inits(evs, id)[0].foxEnv, {});
		} finally {
			delete process.env.FOX_SESSION_TOKEN;
			await m.closeAll();
		}
	});

	test("waitIdle follows the turn; lastResult reads the transcript", async () => {
		const { sm: m, live: evs } = manager(100_000);
		try {
			const id = await m.create(tmp, "SLEEP 300");
			assert.equal(m.state(id), "busy");
			assert.equal(await m.waitIdle(id, 20), "timeout");
			assert.equal(await m.waitIdle(id, 5000), "idle");
			assert.equal(await m.lastResult(id), "echo: SLEEP 300");
			await m.send(id, "ASK");
			assert.equal(await m.waitIdle(id, 5000), "waiting");
			const [q] = m.pendingQuestions(id);
			assert.equal(q.tool, "AskUserQuestion");
			assert.ok(q.input.length > 0);
			assert.equal(resultsOf(evs, id), 1);
		} finally {
			await m.closeAll();
		}
	});
});

describe("summarizeInput", () => {
	test("questions, commands, other inputs; long text is cut", () => {
		assert.equal(
			summarizeInput("AskUserQuestion", {
				questions: [{ question: "A?" }, { question: "B?" }],
			}),
			"A?\nB?",
		);
		assert.equal(summarizeInput("Bash", { command: "ls -la" }), "ls -la");
		assert.equal(
			summarizeInput("Read", { file_path: "/x" }),
			'{"file_path":"/x"}',
		);
		const long = summarizeInput("Bash", { command: "x".repeat(2000) });
		assert.equal(long.length, 601);
		assert.ok(long.endsWith("…"));
	});
});

describe("session cost", () => {
	test("addCost: cumulative values count once; a drop starts a new process", () => {
		const c = { total: 0, last: 0 };
		for (const v of [0.1, 0.3, 0.3, 0.5]) addCost(c, v);
		assert.equal(c.total, 0.5);
		// A process that did not carry the total on starts again from zero.
		addCost(c, 0.25);
		assert.equal(c.total, 0.75);
		for (const v of [undefined, "1", -1, Number.NaN]) addCost(c, v);
		assert.equal(c.total, 0.75);
	});

	test("foldTokens: cumulative counts count once; a drop starts a new process", () => {
		const c = { total: tk(0, 0, 0, 0), last: tk(0, 0, 0, 0) };
		foldTokens(c, tk(1, 10, 100, 5));
		foldTokens(c, tk(2, 20, 300, 9));
		foldTokens(c, undefined);
		assert.deepEqual(c.total, tk(2, 20, 300, 9));
		foldTokens(c, tk(1, 5, 50, 1));
		assert.deepEqual(c.total, tk(3, 25, 350, 10));
		assert.deepEqual(
			modelTokens({
				a: {
					inputTokens: 1,
					cacheCreationInputTokens: 2,
					cacheReadInputTokens: 3,
					outputTokens: 4,
				},
				b: { inputTokens: 10, outputTokens: -1, cacheReadInputTokens: "x" },
			}),
			tk(11, 2, 3, 4),
		);
		assert.equal(modelTokens(undefined), undefined);
		assert.equal(modelTokens({}), undefined);
	});

	test("foldTurn: one turn per main-line message id with a usage; the peak is the largest input + cache write + cache read", () => {
		const s = { ids: new Set<string>(), peakContext: 0 };
		const a = (id: unknown, usage?: object, parent?: string) => ({
			type: "assistant",
			parent_tool_use_id: parent ?? null,
			message: { id, ...(usage && { usage }) },
		});
		const u = (i: number, w: number, r: number) => ({
			input_tokens: i,
			cache_creation_input_tokens: w,
			cache_read_input_tokens: r,
			output_tokens: 7,
		});
		foldTurn(s, a("m1", u(1, 10, 100)));
		foldTurn(s, a("m1", u(1, 10, 100))); // same response, next block
		foldTurn(s, a("m2", u(2, 5, 300)));
		foldTurn(s, a("m3")); // no usage
		foldTurn(s, a(undefined, u(1, 1, 1)));
		foldTurn(s, a("sub", u(0, 0, 9999), "toolu_1")); // a subagent's
		foldTurn(s, null);
		foldTurn(s, {
			type: "assistant",
			message: { id: "syn", model: "<synthetic>", usage: u(0, 0, 0) },
		}); // a usage limit message claude writes itself
		assert.deepEqual([...s.ids], ["m1", "m2"]);
		assert.equal(s.peakContext, 307);
		// An advisor response: the transcript's usage sums its requests.
		const it = (type: string, r: number) => ({ type, ...u(1, 1, r) });
		assert.equal(
			responseContext({
				...u(4, 2, 1000),
				iterations: [
					it("message", 400),
					it("advisor_message", 900),
					it("message", 500),
				],
			}),
			402,
		);
		assert.equal(responseContext(u(1, 2, 3)), 6);
	});

	test("usage and ticketUsage read result events from out.jsonl, per ticket, with roles", async () => {
		const dir = await mkdtemp(join(tmpdir(), "fox-cost-"));
		const m = new SessionManager(
			dir,
			{ bin: process.execPath, prefixArgs: [FAKE] },
			{ event: () => {}, exit: () => {} },
			{ sandbox: emptyHomeSandbox() },
		);
		const ids = [
			"11111111-1111-4111-8111-111111111111",
			"22222222-2222-4222-8222-222222222222",
			"33333333-3333-4333-8333-333333333333",
		];
		const mu = (n: number) => ({
			m: {
				inputTokens: n,
				cacheCreationInputTokens: 10 * n,
				cacheReadInputTokens: 100 * n,
				outputTokens: 2 * n,
			},
		});
		const write = async (
			id: string,
			meta: Record<string, unknown>,
			costs: number[],
		) => {
			await mkdir(join(dir, "sessions", id), { recursive: true });
			await writeFile(
				join(dir, "sessions", id, "meta.json"),
				JSON.stringify({ id, cwd: dir, createdAt: "", title: "", ...meta }),
			);
			await writeFile(
				join(dir, "sessions", id, "out.jsonl"),
				[
					'{"type":"system","subtype":"init"}',
					...costs.map((c, i) =>
						JSON.stringify({
							type: "result",
							total_cost_usd: c,
							modelUsage: mu(i + 1),
						}),
					),
					'{"type":"assistant","total_cost_usd":9}',
					"not json total_cost_usd",
				].join("\n"),
			);
		};
		const tokens = (n: number) => ({
			input: n,
			cacheWrite: 10 * n,
			cacheRead: 100 * n,
			output: 2 * n,
		});
		try {
			await write(ids[0], { ticket: 7, manager: {} }, [0.25, 0.5]);
			await write(ids[1], { ticket: 7, parent: ids[0] }, [0.125, 0.25]);
			await write(ids[2], {}, [4]);
			assert.deepEqual(await m.usage(ids[0]), {
				usd: 0.5,
				tokens: tokens(2),
				turns: 0,
				peakContext: 0,
			});
			const u = await m.ticketUsage(7);
			assert.equal(u.usd, 0.75);
			assert.deepEqual(u.tokens, tokens(4));
			assert.deepEqual(
				u.sessions.map((s) => [s.session, s.role, s.usd]).sort(),
				[
					[ids[0], "manager", 0.5],
					[ids[1], "worker", 0.25],
				],
			);
			assert.deepEqual(await m.ticketUsage(8), {
				usd: 0,
				tokens: tokens(0),
				sessions: [],
			});
			const listed = await m.idsByTicket();
			assert.deepEqual(
				[...listed].map(([t, of]) => [t, of.toSorted()]),
				[[7, [ids[0], ids[1]]]],
			);
			await rm(join(dir, "sessions", ids[1]), { recursive: true });
			assert.deepEqual(
				(await m.ticketUsage(7, listed.get(7))).sessions.map((s) => s.session),
				[ids[0]],
				"one deleted since the list",
			);
			await rm(join(dir, "sessions", ids[0]), { recursive: true });
			assert.equal(await m.leftOf(7, listed.get(7)), false);
			assert.deepEqual(await m.usage("nope"), {
				usd: 0,
				tokens: tokens(0),
				turns: 0,
				peakContext: 0,
			});
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

function resultsOf(evs: { id: string; event: unknown }[], id: string) {
	return evs.filter(
		(e) => e.id === id && (e.event as { type: string }).type === "result",
	).length;
}

describe("封存 marks and the list's repo / lastActivity (FOX-16)", () => {
	test("an archived session lists as archived until something happens in it again", async () => {
		const id = await sm.create(tmp, "to archive");
		await until(() => results(id) === 1);
		await sm.close(id);
		const before = (await sm.list()).find((s) => s.sessionId === id);
		assert.equal(before?.repo, tmp, "no worktree or manager: its cwd");
		assert.equal(
			before?.lastActivity,
			(await stat(join(tmp, "sessions", id, "out.jsonl"))).mtime.toISOString(),
		);
		assert.equal(before?.archived, undefined);
		// Archived at its last activity, set well in the past: the order of the
		// two, and of what follows, must not hang on this clock (FOX-136).
		const past = new Date("2026-01-01T00:00:00Z");
		await utimes(join(tmp, "sessions", id, "out.jsonl"), past, past);
		await sm.setArchived(id, past.toISOString());
		assert.equal(
			(await sm.list()).find((s) => s.sessionId === id)?.archived,
			true,
		);
		// A resume writes to its transcript: it shows again.
		await sm.send(id, "back again");
		await until(() => results(id) === 2);
		// Ended, as the list never shows a running session as archived.
		await sm.close(id);
		const again = (await sm.list()).find((s) => s.sessionId === id);
		assert.equal(again?.archived, undefined);
		await sm.setArchived(id, again?.lastActivity);
		assert.equal(
			(await sm.list()).find((s) => s.sessionId === id)?.archived,
			true,
		);
		await sm.setArchived(id, undefined);
		assert.equal(
			(await sm.list()).find((s) => s.sessionId === id)?.archived,
			undefined,
			"restored",
		);
	});

	test("a mark changes nothing else about the session; a worker takes none (FOX-283)", async () => {
		const id = await sm.create(tmp, "to mark");
		await until(() => results(id) === 1);
		await sm.close(id);
		const listed = async () =>
			(await sm.list()).find((s) => s.sessionId === id);
		await sm.setArchived(id, (await listed())?.lastActivity);
		const before = await listed();
		assert.equal(before?.marked, undefined);
		await sm.setMarked(id, true);
		assert.deepEqual(await listed(), { ...before, marked: true });
		await sm.setMarked(id, false);
		assert.deepEqual(await listed(), before);

		const worker = await sm.create(tmp, "a worker", { parent: id });
		await until(() => results(worker) === 1);
		await sm.close(worker);
		await assert.rejects(sm.setMarked(worker, true), /mark its manager/);
		await assert.rejects(
			sm.setMarked("00000000-0000-4000-8000-000000000000", true),
			/no such session/,
		);
	});
});

describe("a turn stopped by an error (FOX-357)", () => {
	const FAIL = { subtype: "success", is_error: true, result: "boom" };
	const endings = (...e: unknown[]) =>
		`ENDINGS ${Buffer.from(JSON.stringify(e)).toString("base64")}\ngo`;

	test("the stop stays until the next turn; continued until one ends well; both outlive the manager", async () => {
		const id = await sm.create(tmp, endings(FAIL, FAIL, null));
		await until(() => results(id) === 1);
		const first = await sm.markStopped(id, "boom", false);
		assert.equal(first?.continued, false);
		assert.deepEqual(await sm.stopOf(id), first?.stop);
		assert.deepEqual(await manager().sm.stopOf(id), first?.stop);
		const row = (await sm.list()).find((s) => s.sessionId === id);
		assert.deepEqual(row?.stopped, first?.stop);

		await sm.markContinued(id);
		await sm.send(id, "again");
		assert.equal(await sm.stopOf(id), undefined);
		await until(() => results(id) === 2);
		assert.equal((await sm.markStopped(id, "boom", false))?.continued, true);

		await sm.send(id, "again");
		await until(() => results(id) === 3);
		assert.equal(await sm.stopOf(id), undefined);
		assert.equal((await sm.markStopped(id, "x", false))?.continued, false);
	});

	test("closing the session takes the stop off", async () => {
		const id = await sm.create(tmp, endings(FAIL));
		await until(() => results(id) === 1);
		await sm.markStopped(id, "boom", false);
		await sm.close(id);
		assert.equal(await sm.stopOf(id), undefined);
	});

	test("a message that could not be sent is kept over a restart, until the next turn or the close", async () => {
		const id = await sm.create(tmp, endings(null, null));
		await until(() => results(id) === 1);
		assert.equal(await sm.keepUnsent(id, "go on"), true);
		assert.equal(await manager().sm.unsentOf(id), "go on");
		await sm.send(id, "SLEEP 500");
		assert.equal(await sm.unsentOf(id), undefined);
		assert.equal(await sm.keepUnsent(id, "go on"), false);
		await until(() => results(id) === 2);
		assert.equal(await sm.keepUnsent(id, "go on"), true);
		await sm.close(id);
		assert.equal(await sm.unsentOf(id), undefined);
	});

	test("taking the stop off tells the hub and the page once", async () => {
		const told: string[] = [];
		const m = new SessionManager(
			tmp,
			{ bin: process.execPath, prefixArgs: [FAKE] },
			{
				event: (id, seq, event) =>
					live.push({ id, seq, event: event as { type: string } }),
				exit: () => {},
				goesOn: () => told.push("hub"),
				state: (id) => told.push(id),
			},
			{ sandbox: emptyHomeSandbox() },
		);
		const id = await m.create(tmp, endings(FAIL));
		await until(() => results(id) === 1);
		await m.closeIdle(id);
		await m.markStopped(id, "boom", false);
		told.length = 0;
		await m.clearStopped(id);
		await m.clearStopped(id);
		assert.equal(await m.stopOf(id), undefined);
		assert.deepEqual(told, ["hub", id]);
	});

	test("one that went on already or was refused may not continue", async () => {
		const id = await sm.create(tmp, endings(FAIL));
		await until(() => results(id) === 1);
		assert.equal(await sm.mayContinue(id), true);
		await sm.markContinued(id);
		assert.equal(await sm.mayContinue(id), false);

		const refusal = { type: "system", subtype: "model_refusal_no_fallback" };
		const line = Buffer.from(JSON.stringify(refusal)).toString("base64");
		const refused = await sm.create(tmp, `EMIT ${line}\nhello`);
		await until(() => results(refused) === 1);
		assert.equal(await sm.mayContinue(refused), false);
	});

	test("closeAll closes a claude still starting; a send refused after it uses nothing up", async () => {
		const { sm: m } = manager();
		const creating = m.create(tmp, "hello");
		await m.closeAll();
		const id = await creating;
		assert.equal(m.state(id), "exited");
		await assert.rejects(
			m.send(id, "go on", undefined, undefined, { once: true }),
			/the runner is stopping/,
		);
		assert.equal(await m.mayContinue(id), true);
	});

	test("an exit in a turn is cut, but not one the manager caused or one between turns", async () => {
		const cuts = new Map<string, boolean>();
		const m = new SessionManager(
			tmp,
			{ bin: process.execPath, prefixArgs: [FAKE] },
			{
				event: (id, seq, event) =>
					live.push({ id, seq, event: event as { type: string } }),
				exit: (id, _code, _signal, cut) => cuts.set(id, cut),
			},
			{ sandbox: emptyHomeSandbox() },
		);
		const died = await m.create(tmp, endings("exit"));
		await until(() => cuts.has(died));
		assert.equal(cuts.get(died), true);

		const idle = await m.create(tmp, "hello");
		await until(() => results(idle) === 1);
		await m.close(idle);
		await until(() => cuts.has(idle));
		assert.equal(cuts.get(idle), false);

		const busy = await m.create(tmp, "SLEEP 20000");
		await until(() => live.some((e) => e.id === busy));
		await m.closeAll();
		await until(() => cuts.has(busy));
		assert.equal(cuts.get(busy), false);
	});
});

describe("childEnv (FOX-83)", () => {
	test("every claude child runs without telemetry, even when the runner's env says otherwise", () => {
		const was = process.env.DISABLE_TELEMETRY;
		try {
			delete process.env.DISABLE_TELEMETRY;
			assert.equal(childEnv().DISABLE_TELEMETRY, "1");
			process.env.DISABLE_TELEMETRY = "0";
			assert.equal(childEnv().DISABLE_TELEMETRY, "1");
		} finally {
			if (was === undefined) delete process.env.DISABLE_TELEMETRY;
			else process.env.DISABLE_TELEMETRY = was;
		}
	});
});
