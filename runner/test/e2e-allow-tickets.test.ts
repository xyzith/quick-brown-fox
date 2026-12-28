/**
 * FOX-145: a plain chat session the owner allows, by a signed command from a
 * paired browser, to draft tickets. Each test its own hub, runner (fake
 * claude) and listed repo clone as the session's cwd (`repo-world.ts`), a
 * DeviceClient and, for the UI parts, a paired page in headless Chromium.
 * Fake claude runs no commands: what the session's Bash would run in a turn
 * is run here with the env from that turn's init line (`runnerCli`).
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import {
	type Ack,
	generateSigningKey,
	type SessionHistory,
	type SessionInfo,
	signEnvelope,
} from "@fox/shared";
import type { Page } from "playwright";
import WebSocket from "ws";
import { DeviceClient } from "../src/devtools/device.ts";
import * as managerModule from "../src/manager.ts";
import { RUNNER_BIN } from "../src/manager.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { ownerHeaders } from "./fixtures/access.ts";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	type RepoWorld,
	repoAdded,
	repoDevice,
	repoPage,
	repoReady,
	repoRunner,
	repoSetup,
	repoTeardown,
	repoWorld,
} from "./fixtures/repo-world.ts";
import {
	button,
	openTicket,
	ticketDetail,
	ticketList,
} from "./fixtures/tickets-ui.ts";
import { runnerCli, sleep, waitFor } from "./fixtures/util.ts";

const APP = { name: "demo-app", path: "work/demo-app" };
const ALLOW = "session.allowTickets";
const ALLOW_BUTTON = "Allow tickets";
/** The draft's link back to its session in the 工單 tab (ticket-detail.ts). */
const CONTINUE = "Continue planning";
const STEP = 10_000;

type Env = Record<string, string>;
interface Init {
	type: string;
	subtype?: string;
	argv: string[];
	cwd: string;
	pid: number;
	resumed: boolean;
	foxEnv: Env;
}

/** The fixed message the grant sends (runner/src/manager.ts). */
const allowText = () => {
	const t = (managerModule as Record<string, unknown>).ALLOW_TICKETS_TEXT;
	assert.equal(typeof t, "string", "manager.ts exports ALLOW_TICKETS_TEXT");
	assert.ok((t as string).trim(), "ALLOW_TICKETS_TEXT is not empty");
	return t as string;
};

before(async () => {
	await repoSetup("fox-e2e-allow-tickets-", { web: true });
});
afterEach(repoTeardown);
after(async () => {
	await closeBrowser();
});

/** One listed repo with a clone, the runner, the device (and a paired page). */
async function allowWorld(o: { page?: boolean } = {}) {
	const w = await repoWorld({ clone: [APP.path] });
	await repoAdded(w, { ...APP, url: w.up });
	await repoRunner(w);
	const page = o.page ? await repoPage(w) : undefined;
	const d = await repoDevice(w);
	await waitFor(() => d.isOnline("nova"), "device sees the runner");
	return { w, d, page, clone: join(w.home, APP.path) };
}

const historyOf = async (d: DeviceClient, sessionId: string) =>
	(
		await d.request<SessionHistory, "session.history">("session.history", {
			sessionId,
			fromSeq: 0,
		})
	).events.map((e) => e.event as Record<string, unknown>);

const initsOf = async (d: DeviceClient, sid: string) =>
	(await historyOf(d, sid)).filter(
		(e) => e.type === "system" && e.subtype === "init",
	) as unknown as Init[];

/** The owner's messages (replays not counted twice), as text. */
const userTexts = async (d: DeviceClient, sid: string) =>
	(await historyOf(d, sid))
		.filter(
			(e) =>
				e.type === "user" &&
				!e.isReplay &&
				!JSON.stringify(e).includes('"tool_result"'),
		)
		.map((e) => {
			const c = (e.message as { content: string | { text?: string }[] })
				.content;
			return typeof c === "string" ? c : c.map((x) => x.text ?? "").join("");
		});

const resultsOf = async (d: DeviceClient, sid: string) =>
	(await historyOf(d, sid)).filter((e) => e.type === "result");

const listedSession = async (d: DeviceClient, sid: string) =>
	(
		await d.request<{ sessions: SessionInfo[] }, "session.list">(
			"session.list",
			{},
		)
	).sessions.find((s) => s.sessionId === sid);

/** Session `sid`'s field `ticketAccess` in session.list. */
const accessOf = async (d: DeviceClient, sid: string) =>
	((await listedSession(d, sid)) as { ticketAccess?: string } | undefined)
		?.ticketAccess;

/** The session's turns so far have all ended (and it has had `n`). */
const turnsEnded = (d: DeviceClient, sid: string, n: number) =>
	waitFor(
		async () =>
			(await resultsOf(d, sid)).length >= n &&
			(await listedSession(d, sid))?.busy === false,
		`${n} turns of ${sid} ended`,
		STEP,
	);

/** A plain session in the clone, its first turn ended; its id. */
async function plainSession(d: DeviceClient, clone: string, prompt: string) {
	const { sessionId } = await d.request<
		{ sessionId: string },
		"session.create"
	>("session.create", { cwd: clone, prompt });
	await turnsEnded(d, sessionId, 1);
	return sessionId;
}

/** The signed allow command, as any device sends it. */
const sendAllow = (d: DeviceClient, sessionId: string) =>
	(
		d.command as unknown as (
			type: string,
			body: unknown,
			timeoutMs?: number,
			to?: string,
		) => Promise<Ack>
	).call(d, ALLOW, { sessionId }, 30_000, "nova");

/**
 * After a grant: the new process's turn (an init with another pid than
 * `oldPid`) has ended; its init line.
 */
async function grantedTurn(d: DeviceClient, sid: string, oldPid: number) {
	const init = await waitFor(
		async () => (await initsOf(d, sid)).find((i) => i.pid !== oldPid),
		`a new claude process for ${sid}`,
		STEP,
	);
	await waitFor(
		async () => (await userTexts(d, sid)).includes(allowText()),
		"the grant's message reached claude",
		STEP,
	);
	await turnsEnded(d, sid, 2);
	return init;
}

/** Allow `sid` through the device; the init line of its new process. */
async function allowBy(d: DeviceClient, sid: string) {
	const oldPid = (await initsOf(d, sid)).at(-1)?.pid ?? -1;
	const ack = await sendAllow(d, sid);
	assert.equal(ack.ok, true, ack.error ?? "");
	return grantedTurn(d, sid, oldPid);
}

const SPEC = [
	"--story",
	"As the owner I want a lamp schedule so that the hall is lit at night.",
	"--criterion",
	"Given the evening, When the sun sets, Then the lamp turns on",
];
/** `ticket draft create` as the session's Bash runs it; the CLI's result. */
const draftCreate = (env: Env, title: string, extra: string[] = []) =>
	runnerCli(env, [
		...["ticket", "draft", "create", "--title", title],
		...SPEC,
		...extra,
	]);
const createdId = (r: {
	code: number | null;
	stdout: string;
	stderr: string;
}) => {
	assert.equal(r.code, 0, r.stderr);
	return (JSON.parse(r.stdout) as { id: number }).id;
};

/** Every ticket with its events: equal before and after = nothing changed. */
const ticketState = (w: RepoWorld) =>
	w.tickets.list().map((t) => ({ t, events: w.tickets.events(t.id) }));

/** Every value given to every --disallowedTools flag. */
function deniedTools(argv: string[]) {
	const out: string[] = [];
	argv.forEach((a, i) => {
		if (a !== "--disallowedTools") return;
		for (const v of argv.slice(i + 1)) {
			if (v.startsWith("--")) break;
			out.push(v);
		}
	});
	return out.sort();
}

const systemPromptOf = (init: Init) =>
	init.argv[init.argv.indexOf("--append-system-prompt") + 1] ?? "";

// The chat page

const chatOf = (page: Page) => page.locator("fox-app main > fox-chat");
const paneOf = (page: Page) => chatOf(page).locator("section.pane.chat");
const allowButton = (page: Page) =>
	paneOf(page).getByRole("button", { name: ALLOW_BUTTON, exact: true });

/** The chat with session `sid` open, its title shown. */
async function showChat(page: Page, d: DeviceClient, sid: string) {
	const title = (await listedSession(d, sid))?.title ?? "";
	await page.goto(`/admin#/chat/${sid}`);
	await paneOf(page)
		.locator(".chat-head strong")
		.filter({ hasText: title.slice(0, 20) })
		.waitFor({ timeout: STEP });
}

/** A raw /admin/ws socket that sends `env` as a command; the runner's answer. */
async function rawCommand(w: RepoWorld, env: unknown) {
	const raw = new WebSocket(`${w.http.replace(/^http:/, "ws:")}/admin/ws`, {
		headers: await ownerHeaders(),
	});
	await new Promise((r) => raw.once("open", r));
	const id = (env as { id: string }).id;
	try {
		return await new Promise<{ ok: boolean; error?: string }>(
			(resolve, reject) => {
				const t = setTimeout(() => reject(new Error("no answer")), STEP);
				raw.on("message", (data) => {
					const f = JSON.parse(data.toString());
					const done = (a: { ok: boolean; error?: string }) => {
						clearTimeout(t);
						resolve(a);
					};
					if (f.t === "cmd.error" && f.re === id)
						done({ ok: false, error: f.error });
					if (f.t === "evt" && f.env.type === "ack" && f.env.body.re === id)
						done(f.env.body);
				});
				raw.send(JSON.stringify({ t: "cmd", env, to: "nova" }));
			},
		);
	} finally {
		raw.close();
	}
}

describe("a plain session allowed to draft tickets (FOX-145)", () => {
	test("Allow tickets on an idle plain session's chat page: a signed grant and the fixed message; that turn's draft create succeeds in the session's repo, created by session:<id>, shows in the 工單 tab, its Continue planning opens this session; the button is gone [FOX-145 AC1]", async () => {
		const { w, d, page, clone } = await allowWorld({ page: true });
		const p = page as Page;
		const sid = await plainSession(d, clone, "about a hall lamp");
		assert.equal(await accessOf(d, sid), "available");
		const oldPid = (await initsOf(d, sid)).at(-1)?.pid ?? -1;
		await showChat(p, d, sid);
		const b = allowButton(p);
		await b.waitFor({ timeout: STEP });
		assert.equal(await b.isEnabled(), true, "enabled while idle");
		await b.click();
		const init = await grantedTurn(d, sid, oldPid);
		assert.equal(init.resumed, true, "the same session, resumed");
		assert.ok(init.foxEnv.FOX_SESSION_TOKEN, "a session token");
		assert.ok(init.foxEnv.FOX_RUNNER_BIN, "the runner CLI");
		assert.equal(await accessOf(d, sid), "granted");

		// What the session's Bash runs in that turn: no --repo given.
		const id = createdId(await draftCreate(init.foxEnv, "Hall lamp"));
		const t = w.tickets.get(id);
		assert.equal(t?.status, "draft");
		assert.equal(t?.title, "Hall lamp");
		assert.equal(t?.repo, APP.name, "the session's repo by default");
		assert.equal(w.tickets.events(id)[0].by, `session:${sid}`);

		await showChat(p, d, sid);
		await waitFor(
			async () => (await allowButton(p).count()) === 0,
			"the Allow tickets button is gone",
			STEP,
		);
		await openTicket(p, id);
		await ticketList(p).waitFor();
		const talk = button(ticketDetail(p), CONTINUE);
		assert.equal(await talk.count(), 1);
		await talk.click();
		await chatOf(p)
			.locator(`button.session.active[data-session="${sid}"]`)
			.waitFor({ timeout: STEP });
	});

	test("Allow tickets is disabled while a turn is in flight and enabled once it ends; a grant sent mid-turn is refused [FOX-145 AC1]", async () => {
		const { d, page, clone } = await allowWorld({ page: true });
		const p = page as Page;
		const sid = await plainSession(d, clone, "busy talk");
		await showChat(p, d, sid);
		await allowButton(p).waitFor({ timeout: STEP });
		const sent = await d.command("session.send", {
			sessionId: sid,
			text: "SLEEP 4000",
		});
		assert.equal(sent.ok, true, sent.error ?? "");
		await waitFor(
			async () => (await listedSession(d, sid))?.busy === true,
			"the turn runs",
			STEP,
		);
		await waitFor(
			async () => await allowButton(p).isDisabled(),
			"disabled mid-turn",
			STEP,
		);
		const ack = await sendAllow(d, sid);
		assert.equal(ack.ok, false, "refused mid-turn");
		assert.ok(ack.error, "says why");
		await turnsEnded(d, sid, 2);
		await waitFor(
			async () => await allowButton(p).isEnabled(),
			"enabled once idle",
			STEP,
		);
		assert.equal(await accessOf(d, sid), "available");
	});

	test("a plain session never allowed: ticket draft create from it, with no token or a made-up one, is refused and creates nothing [FOX-145 AC2]", async () => {
		const { w, d, clone } = await allowWorld();
		const sid = await plainSession(d, clone, "just chatting");
		assert.equal(await accessOf(d, sid), "available");
		const init = (await initsOf(d, sid)).at(-1) as Init;
		assert.equal(init.foxEnv.FOX_SESSION_TOKEN, undefined);
		const before = ticketState(w);
		const base: Env = {
			...init.foxEnv,
			FOX_RUNNER_BIN: init.foxEnv.FOX_RUNNER_BIN ?? RUNNER_BIN,
			FOX_SESSION_ID: sid,
			FOX_RUNNER_STATE: w.paths.stateDir,
		};
		for (const env of [base, { ...base, FOX_SESSION_TOKEN: "made-up-token" }]) {
			const r = await draftCreate(env, "Sneaky", ["--repo", APP.name]);
			assert.notEqual(r.code, 0, "refused");
			assert.ok(r.stderr.trim(), "says why");
			assert.deepEqual(ticketState(w), before, "no draft");
		}
	});

	test("an unsigned, foreign-signed or edited allow command is refused by the runner; the session stays unallowed (no new process, token or message), and a properly signed one then works [FOX-145 AC3]", async () => {
		const { w, d, clone } = await allowWorld();
		const sid = await plainSession(d, clone, "forgery test");
		const other = await plainSession(d, clone, "another chat");
		const pid = (await initsOf(d, sid)).at(-1)?.pid;
		const unsigned = {
			v: 1,
			id: crypto.randomUUID(),
			ts: Date.now(),
			from: d.key.kid,
			type: ALLOW,
			body: { sessionId: sid },
			sig: "AAAA",
		};
		const stranger = await generateSigningKey();
		const foreign = await signEnvelope(stranger, ALLOW, { sessionId: sid });
		const forOther = await signEnvelope(d.key, ALLOW, { sessionId: other });
		const edited = { ...forOther, body: { sessionId: sid } };
		for (const [what, env] of [
			["unsigned", unsigned],
			["foreign key", foreign],
			["edited", edited],
		] as const) {
			const a = await rawCommand(w, env);
			assert.equal(a.ok, false, `${what} refused`);
			assert.ok(a.error, `${what}: says why`);
		}
		// A stranger device on the hub, its own signature.
		const strangerDevice = await DeviceClient.connect(
			`${w.http.replace(/^http:/, "ws:")}/admin/ws`,
			await ownerHeaders(),
			stranger,
			[
				{
					id: "nova",
					pub: (await loadOrCreateRunnerKey(w.paths.configDir)).pub,
				},
			],
		);
		try {
			await waitFor(() => strangerDevice.isOnline("nova"), "stranger online");
			const a = await sendAllow(strangerDevice, sid);
			assert.equal(a.ok, false, "a stranger device is refused");
		} finally {
			strangerDevice.close();
		}
		await sleep(500);
		const inits = await initsOf(d, sid);
		assert.ok(
			inits.every((i) => i.pid === pid),
			"no new claude process",
		);
		assert.ok(
			inits.every((i) => !i.foxEnv.FOX_SESSION_TOKEN),
			"no token",
		);
		assert.equal((await userTexts(d, sid)).length, 1, "no message sent");
		assert.equal(await accessOf(d, sid), "available", "still unallowed");
		assert.equal(await accessOf(d, other), "available");
		// The device's own signature: allowed.
		const init = await allowBy(d, sid);
		assert.ok(init.foxEnv.FOX_SESSION_TOKEN);
		assert.equal(await accessOf(d, sid), "granted");
	});

	test("an allowed session keeps its grant when its claude process ended and it is resumed, and after a runner restart: it updates its own draft, never a planner's [FOX-145 AC4]", async () => {
		const { w, d, clone } = await allowWorld();
		const sid = await plainSession(d, clone, "resume test");
		const first = await allowBy(d, sid);
		const own = createdId(await draftCreate(first.foxEnv, "Own draft"));
		// Another session's draft: a planner's.
		const { sessionId: planner } = await d.request<
			{ sessionId: string },
			"session.create"
		>("session.create", { cwd: clone, prompt: "plan", planner: true });
		await turnsEnded(d, planner, 1);
		const plannerEnv = ((await initsOf(d, planner)).at(-1) as Init).foxEnv;
		const theirs = createdId(await draftCreate(plannerEnv, "Planner draft"));

		/** A message that resumes the session; the init of that turn. */
		const resumeWith = async (text: string) => {
			const pids = new Set((await initsOf(d, sid)).map((i) => i.pid));
			const n = (await resultsOf(d, sid)).length;
			const sent = await d.command("session.send", { sessionId: sid, text });
			assert.equal(sent.ok, true, sent.error ?? "");
			const init = await waitFor(
				async () => (await initsOf(d, sid)).find((i) => !pids.has(i.pid)),
				`a resumed claude for ${sid}`,
				STEP,
			);
			await turnsEnded(d, sid, n + 1);
			return init;
		};
		const updates = async (env: Env, title: string) => {
			const theirsBefore = w.tickets.get(theirs);
			const r = await runnerCli(env, [
				...["ticket", "draft", "update", `FOX-${own}`, "--title", title],
			]);
			assert.equal(r.code, 0, r.stderr);
			assert.equal(w.tickets.get(own)?.title, title);
			const no = await runnerCli(env, [
				...["ticket", "draft", "update", `FOX-${theirs}`, "--title", "taken"],
			]);
			assert.notEqual(no.code, 0, "another session's draft is refused");
			assert.ok(no.stderr.trim(), "says why");
			assert.deepEqual(w.tickets.get(theirs), theirsBefore);
		};

		// Its claude process ends; a message resumes it.
		process.kill(first.pid, "SIGTERM");
		await waitFor(
			async () => (await listedSession(d, sid))?.running === false,
			"claude ended",
			STEP,
		);
		const resumed = await resumeWith("go on");
		assert.ok(resumed.foxEnv.FOX_SESSION_TOKEN, "token after resume");
		assert.match(systemPromptOf(resumed), /ticket draft create/);
		await updates(resumed.foxEnv, "Own draft, resumed");
		assert.equal(await accessOf(d, sid), "granted");

		// The runner restarts.
		await w.runner?.stop();
		await waitFor(() => !d.isOnline("nova"), "device sees the runner go");
		await repoRunner(w);
		await waitFor(() => d.isOnline("nova"), "device sees the runner back");
		assert.equal(await accessOf(d, sid), "granted", "granted after restart");
		const restarted = await resumeWith("and on");
		assert.ok(restarted.foxEnv.FOX_SESSION_TOKEN, "token after the restart");
		await updates(restarted.foxEnv, "Own draft, after restart");
	});

	test("an allowed session's system prompt has the planners' drafting rules, and ticket list / ticket show N work from it [FOX-145 AC5]", async () => {
		const { w, d, clone } = await allowWorld();
		const sid = await plainSession(d, clone, "prompt test");
		const plain = (await initsOf(d, sid)).at(-1) as Init;
		assert.doesNotMatch(systemPromptOf(plain), /ticket draft create/);
		const other = w.tickets.create(
			{
				title: "Earlier lamp ticket",
				repo: APP.name,
				story: "As the owner I want an earlier lamp.",
				acceptance: ["it works"],
			},
			"user",
		).id;
		const init = await allowBy(d, sid);
		const prompt = systemPromptOf(init);
		assert.match(prompt, /ticket draft create/);
		assert.match(prompt, /Given\/When\/Then/);
		assert.match(prompt, /Open questions/);
		assert.match(prompt, /Do not over-design/);
		assert.match(prompt, /dependsOn/);
		assert.match(prompt, /Prerequisite: FOX-N done/);

		const own = createdId(await draftCreate(init.foxEnv, "Prompt draft"));
		const list = await runnerCli(init.foxEnv, ["ticket", "list"]);
		assert.equal(list.code, 0, list.stderr);
		const rows = JSON.parse(list.stdout) as { id: string; title: string }[];
		for (const id of [own, other])
			assert.ok(
				rows.some((r) => r.id === `FOX-${id}`),
				`FOX-${id} listed: ${list.stdout}`,
			);
		const show = await runnerCli(init.foxEnv, [
			"ticket",
			"show",
			String(other),
		]);
		assert.equal(show.code, 0, show.stderr);
		const shown = JSON.parse(show.stdout) as { ticket: { title: string } };
		assert.equal(shown.ticket.title, "Earlier lamp ticket");
	});

	test("planner, manager, worker, ticket, concept and deploy script sessions: no Allow tickets on their chat page, no ticketAccess, and the runner refuses a signed grant for each; a plain session has the button [FOX-145 AC6]", async () => {
		const { w, d, page, clone } = await allowWorld({ page: true });
		const p = page as Page;
		const plain = await plainSession(d, clone, "plain control");
		assert.equal(await accessOf(d, plain), "available");
		await showChat(p, d, plain);
		await allowButton(p).waitFor({ timeout: STEP });

		const create = async (body: Record<string, unknown>) => {
			const { sessionId } = await d.request<
				{ sessionId: string },
				"session.create"
			>("session.create", body as never);
			await turnsEnded(d, sessionId, 1);
			return sessionId;
		};
		const kinds: Record<string, string> = {
			planner: await create({ cwd: clone, prompt: "plan", planner: true }),
			manager: await create({ cwd: clone, prompt: "lead", manager: true }),
			concept: await create({ cwd: APP.path, prompt: "idea", concept: {} }),
			"deploy script": await create({
				cwd: clone,
				prompt: "deploy",
				deployScript: true,
			}),
		};
		const mgrEnv = ((await initsOf(d, kinds.manager)).at(-1) as Init).foxEnv;
		const worker = await runnerCli(mgrEnv, ["worker", "create", "w"]);
		assert.equal(worker.code, 0, worker.stderr);
		kinds.worker = (
			JSON.parse(worker.stdout) as { sessionId: string }
		).sessionId;
		await turnsEnded(d, kinds.worker, 1);
		const ticket = await repoReady(w, "Ticket kind", APP.name);
		kinds.ticket = (await waitFor(() => {
			const t = w.tickets.get(ticket);
			return t?.status === "running" && t.sessions.at(-1);
		}, "the ticket session starts")) as string;
		await turnsEnded(d, kinds.ticket, 1);

		for (const [kind, sid] of Object.entries(kinds)) {
			assert.equal(await accessOf(d, sid), undefined, `${kind}: no access`);
			await showChat(p, d, sid);
			await sleep(300);
			assert.equal(await allowButton(p).count(), 0, `${kind}: no button`);
			const before = (await initsOf(d, sid)).length;
			const a = await sendAllow(d, sid);
			assert.equal(a.ok, false, `${kind}: refused`);
			assert.ok(a.error, `${kind}: says why`);
			assert.equal(
				(await userTexts(d, sid)).includes(allowText()),
				false,
				`${kind}: no grant message`,
			);
			assert.equal((await initsOf(d, sid)).length, before, kind);
		}
	});

	test("an allowed session uses Edit and Write in the turn after the grant as before: same cwd, no new denied tools, the tool calls succeed [FOX-145 AC7]", async () => {
		const { d, clone } = await allowWorld();
		const sid = await plainSession(d, clone, "edit test");
		const plain = (await initsOf(d, sid)).at(-1) as Init;
		const init = await allowBy(d, sid);
		assert.equal(init.cwd, plain.cwd, "still in the repo");
		assert.equal(init.cwd, clone);
		assert.deepEqual(deniedTools(init.argv), deniedTools(plain.argv));
		for (const t of ["Edit", "Write", "NotebookEdit"])
			assert.ok(!deniedTools(init.argv).includes(t), `${t} not denied`);
		for (const call of [
			{
				name: "Edit",
				input: {
					file_path: join(clone, "a.txt"),
					old_string: "a",
					new_string: "b",
				},
				result: "The file has been updated.",
			},
			{
				name: "Write",
				input: { file_path: join(clone, "b.txt"), content: "b\n" },
				result: "File created successfully",
			},
		]) {
			const n = (await resultsOf(d, sid)).length;
			const sent = await d.command("session.send", {
				sessionId: sid,
				text: `TOOLJSON ${JSON.stringify(call)}`,
			});
			assert.equal(sent.ok, true, sent.error ?? "");
			await turnsEnded(d, sid, n + 1);
			const pids = new Set((await initsOf(d, sid)).map((i) => i.pid));
			assert.deepEqual([...pids].slice(-1), [init.pid], "same process");
			const results = (await historyOf(d, sid)).filter(
				(e) => e.type === "user" && JSON.stringify(e).includes('"tool_result"'),
			);
			const last = results.at(-1) as {
				message: { content: { is_error?: boolean; content: string }[] };
			};
			assert.equal(last.message.content[0].content, call.result, call.name);
			assert.notEqual(last.message.content[0].is_error, true, call.name);
		}
	});
});
