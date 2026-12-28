/**
 * FOX-195 end to end: once the owner approves or cancels the last draft a
 * planner made, the planner closes by itself (its claude ends, the list
 * says Ended, nothing is archived). One hub, NOVA runner (fake claude,
 * auto-start off: an approved ticket stays ready) and listed repo clone
 * (`repo-world.ts`), a DeviceClient and a paired page in headless Chromium,
 * shared by the tests (each uses its own sessions and tickets).
 *
 * The owner's approve, cancel, back to draft and the message that resumes a
 * planner are clicks on the page, so whatever the page sends is what is
 * tested. Fake claude runs no commands: a session's `ticket draft create` is
 * run here with the env of its init line (`runnerCli`).
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { SessionHistory } from "@fox/shared";
import type { Page } from "playwright";
import type { DeviceClient } from "../src/devtools/device.ts";
import { closeBrowser } from "./fixtures/browser.ts";
import { processAlive } from "./fixtures/cancel-cleanup.ts";
import { sessionListed } from "./fixtures/idle-close.ts";
import {
	type RepoWorld,
	repoAdded,
	repoDevice,
	repoPage,
	repoRunner,
	repoSetup,
	repoTeardown,
	repoTicket,
	repoWorld,
} from "./fixtures/repo-world.ts";
import { button, openTicket, ticketDetail } from "./fixtures/tickets-ui.ts";
import { runnerCli, sleep, waitFor } from "./fixtures/util.ts";

const APP = { name: "demo-app", path: "work/demo-app" };
const STEP = 10_000;
const SHORT = { timeout: STEP };
/** How long a session must stay open to count as not closed. */
const STAYS_MS = 2500;
/** A turn long enough to approve in on a loaded machine. */
const LONG_TURN = "SLEEP 8000";

type Env = Record<string, string>;
interface Init {
	pid: number;
	resumed: boolean;
	session_id: string;
	foxEnv: Env;
}
interface World {
	w: RepoWorld;
	d: DeviceClient;
	page: Page;
	clone: string;
}

before(async () => {
	await repoSetup("fox-e2e-planner-close-", { web: true });
});
after(async () => {
	await repoTeardown();
	await closeBrowser();
});

async function makeWorld(): Promise<World> {
	const w = await repoWorld({ clone: [APP.path] });
	await repoAdded(w, { ...APP, url: w.up });
	await writeFile(
		join(w.paths.stateDir, "settings.json"),
		JSON.stringify({ autoStart: false }),
		{ mode: 0o600 },
	);
	await repoRunner(w);
	const d = await repoDevice(w);
	await waitFor(() => d.isOnline("nova"), "device sees the runner");
	return { w, d, clone: join(w.home, APP.path), page: await repoPage(w) };
}
let shared: Promise<World> | undefined;
/** The world every test shares, made by the first. */
const world = () => {
	shared ??= makeWorld();
	return shared;
};

// Sessions, as the device sees them

const eventsOf = async (d: DeviceClient, sid: string) =>
	(
		await d.request<SessionHistory, "session.history">("session.history", {
			sessionId: sid,
			fromSeq: 0,
		})
	).events.map((e) => e.event as Record<string, unknown>);

const resultsOf = async (d: DeviceClient, sid: string) =>
	(await eventsOf(d, sid)).filter((e) => e.type === "result");

/** The init line of session `sid`'s latest turn. */
const lastInit = async (d: DeviceClient, sid: string) =>
	(await eventsOf(d, sid)).findLast(
		(e) => e.type === "system" && e.subtype === "init",
	) as unknown as Init;

/** Session `sid` has had `n` turns, all ended. */
const turnsEnded = (d: DeviceClient, sid: string, n: number) =>
	waitFor(
		async () =>
			(await resultsOf(d, sid)).length >= n &&
			(await sessionListed(d, "nova", sid))?.busy === false,
		`${n} turns of ${sid} ended`,
		STEP * 2,
	);

/** A session on the clone, its first turn ended. */
async function session(
	{ d, clone }: World,
	prompt: string,
	extra: { planner?: true } = {},
) {
	const { sessionId: sid } = await d.request<
		{ sessionId: string },
		"session.create"
	>("session.create", { cwd: clone, prompt, ...extra });
	await turnsEnded(d, sid, 1);
	const { pid, foxEnv: env } = await lastInit(d, sid);
	return { sid, pid, env };
}
const planner = (x: World, prompt: string) =>
	session(x, prompt, { planner: true });

/** Sends `text` to `sid`; resolves once that turn runs. */
async function sendTurn(d: DeviceClient, sid: string, text: string) {
	const sent = await d.command("session.send", { sessionId: sid, text });
	assert.equal(sent.ok, true, sent.error ?? "");
	await waitFor(
		async () => (await sessionListed(d, "nova", sid))?.busy === true,
		"the turn runs",
		STEP,
	);
}

/** The planner ends by itself: Ended (no claude attached), not archived. */
async function endsByItself(d: DeviceClient, sid: string, pid: number) {
	await waitFor(
		async () => (await sessionListed(d, "nova", sid))?.running === false,
		`planner ${sid} closed by itself`,
		STEP,
	);
	const s = await sessionListed(d, "nova", sid);
	assert.ok(!s?.archived, "closed, not archived");
	await waitFor(() => !processAlive(pid), "its claude process ended", STEP);
}

/** For STAYS_MS the session keeps its claude `pid` and stays idle. */
async function staysIdle(d: DeviceClient, sid: string, pid: number) {
	const from = performance.now();
	do {
		const s = await sessionListed(d, "nova", sid);
		assert.equal(s?.running, true, "still open");
		assert.equal(s?.busy, false, "idle");
		assert.ok(processAlive(pid), "the same claude process is alive");
		await sleep(100);
	} while (performance.now() - from < STAYS_MS);
}

// Tickets

/** `ticket draft create` as the session's Bash runs it; the new id. */
async function draftCreate(env: Env, title: string) {
	const r = await runnerCli(env, [
		...["ticket", "draft", "create", "--title", title],
		...["--story", "As the owner I want a navy blue lamp."],
		...["--criterion", "Given the lamp, When I look, Then it is blue"],
	]);
	assert.equal(r.code, 0, r.stderr || r.stdout);
	return (JSON.parse(r.stdout) as { id: number }).id;
}

const becomes = (w: RepoWorld, id: number, status: string) =>
	waitFor(
		() => repoTicket(w, id).status === status,
		`FOX-${id} ${status}`,
		STEP,
	);

/** The owner opens ticket `id` and clicks Approve. */
async function approve({ w, page }: World, id: number) {
	await openTicket(page, id);
	await button(ticketDetail(page), "Approve").click(SHORT);
	await becomes(w, id, "ready");
	assert.equal(repoTicket(w, id).authorization?.body.ticket, id, "signed");
}

/** The owner opens ticket `id`, clicks Cancel ticket and confirms. */
async function cancel({ w, page }: World, id: number) {
	await openTicket(page, id);
	await button(ticketDetail(page), "Cancel ticket").click(SHORT);
	await button(ticketDetail(page), "Confirm cancel").click(SHORT);
	await becomes(w, id, "cancelled");
}

// The Chat tab

const chatOf = (page: Page) => page.locator("fox-app main > fox-chat");
const paneOf = (page: Page) => chatOf(page).locator("section.pane.chat");

/** The conversation list shows session `sid` with the state tag `label`. */
async function rowSays(page: Page, sid: string, label: string) {
	await page
		.locator("nav.tabs")
		.getByRole("button", { name: "Chat", exact: true })
		.click(SHORT);
	await chatOf(page)
		.locator(`nav.sessions button.session[data-session="${sid}"]`)
		.locator("fox-tag", { hasText: new RegExp(`^\\s*${label}\\s*$`) })
		.waitFor(SHORT);
}

/** Opens the ended session `sid`; its earlier reply `said` shows. */
async function openEnded(page: Page, sid: string, said: string) {
	await page.goto(`/admin#/chat/${sid}`);
	await paneOf(page)
		.locator(".msg.assistant", { hasText: said })
		.first()
		.waitFor(SHORT);
	await button(paneOf(page), "Resume").waitFor(SHORT);
}

/**
 * The owner opens the ended planner on the page and sends `text`; resolves
 * once that turn, its `n`th, ended with its reply. Its new claude's pid.
 */
async function resumeOnPage(
	{ d, page }: World,
	p: { sid: string; pid: number },
	said: string,
	text: string,
	n: number,
) {
	await openEnded(page, p.sid, said);
	await paneOf(page).locator(".composer textarea").fill(text);
	await button(paneOf(page), "Resume").click(SHORT);
	await turnsEnded(d, p.sid, n);
	const init = await lastInit(d, p.sid);
	assert.equal(init.session_id, p.sid, "the same session");
	assert.equal(init.resumed, true, "resumed");
	assert.notEqual(init.pid, p.pid, "a new claude process");
	assert.equal((await resultsOf(d, p.sid)).at(-1)?.result, `echo: ${text}`);
	return init.pid;
}

describe("a planner closes once its last draft is approved or cancelled (FOX-195)", () => {
	test("the owner approves an idle planner's only draft: the conversation list says Ended, not archived, its claude process is gone and its transcript still opens [FOX-195 AC1]", async () => {
		const x = await world();
		const p = await planner(x, "Plan the approved lamp");
		const id = await draftCreate(p.env, "Approved lamp");
		assert.ok(processAlive(p.pid), "open before the approval");
		await approve(x, id);
		await endsByItself(x.d, p.sid, p.pid);
		await rowSays(x.page, p.sid, "Ended");
		await openEnded(x.page, p.sid, "echo: Plan the approved lamp");
		assert.equal(repoTicket(x.w, id).status, "ready", "still approved");
	});

	test("the owner cancels an idle planner's only draft: the planner is Ended [FOX-195 AC2]", async () => {
		const x = await world();
		const p = await planner(x, "Plan the cancelled lamp");
		const id = await draftCreate(p.env, "Cancelled lamp");
		await cancel(x, id);
		await endsByItself(x.d, p.sid, p.pid);
		await rowSays(x.page, p.sid, "Ended");
	});

	test("an idle planner with two drafts: open after the first is approved, Ended after the second is [FOX-195 AC3]", async () => {
		const x = await world();
		const p = await planner(x, "Plan two lamps");
		const first = await draftCreate(p.env, "First lamp");
		const second = await draftCreate(p.env, "Second lamp");
		await approve(x, first);
		await staysIdle(x.d, p.sid, p.pid);
		await approve(x, second);
		await endsByItself(x.d, p.sid, p.pid);
	});

	test("the owner approves the only draft while the planner runs a turn: that turn ends normally with its reply, not interrupted, then the planner is Ended [FOX-195 AC4]", async () => {
		const x = await world();
		const p = await planner(x, "Plan a lamp mid-turn");
		const id = await draftCreate(p.env, "Mid-turn lamp");
		await sendTurn(x.d, p.sid, LONG_TURN);
		await approve(x, id);
		assert.equal(
			(await resultsOf(x.d, p.sid)).length,
			1,
			"approved while the turn still ran",
		);
		await waitFor(
			async () => (await resultsOf(x.d, p.sid)).length === 2,
			"the turn ended with a result",
			STEP * 2,
		);
		const last = (await resultsOf(x.d, p.sid)).at(-1);
		assert.equal(last?.subtype, "success", "not interrupted");
		assert.equal(last?.result, `echo: ${LONG_TURN}`);
		await endsByItself(x.d, p.sid, p.pid);
		const events = await eventsOf(x.d, p.sid);
		assert.doesNotMatch(JSON.stringify(events), /Request interrupted/);
	});

	test("a turn running at the approval makes another draft before it ends: the planner stays open after it, and is Ended once that draft is approved too [FOX-195 AC4]", async () => {
		const x = await world();
		const p = await planner(x, "Plan a lamp and one more");
		const id = await draftCreate(p.env, "Lamp before one more");
		await sendTurn(x.d, p.sid, LONG_TURN);
		await approve(x, id);
		const more = await draftCreate(p.env, "One more lamp");
		assert.equal(
			(await resultsOf(x.d, p.sid)).length,
			1,
			"approved and drafted while the turn still ran",
		);
		await turnsEnded(x.d, p.sid, 2);
		await staysIdle(x.d, p.sid, p.pid);
		await approve(x, more);
		await endsByItself(x.d, p.sid, p.pid);
	});

	test("a message sent mid-turn still waits when the turn running at the approval ends: the planner is not closed under it, its turn runs on the same claude, and the planner is Ended after it [FOX-195 AC4]", async () => {
		const x = await world();
		const p = await planner(x, "Plan a lamp with a message queued");
		const id = await draftCreate(p.env, "Lamp with a message queued");
		await sendTurn(x.d, p.sid, "SLEEP 5000");
		// LAG: claude says only 3s later that it began on it.
		const text = "LAG 3000 ASK";
		const sent = await x.d.command("session.send", {
			sessionId: p.sid,
			text,
			uuid: crypto.randomUUID(),
		});
		assert.equal(sent.ok, true, sent.error ?? "");
		await approve(x, id);
		assert.equal((await resultsOf(x.d, p.sid)).length, 1, "mid-turn");
		// Its question can be answered: stdin was not closed.
		const s = await waitFor(
			async () => {
				const l = await sessionListed(x.d, "nova", p.sid);
				return l?.askId ? l : undefined;
			},
			"the queued message's turn asks",
			STEP * 2,
		);
		const ask = (await eventsOf(x.d, p.sid)).findLast(
			(e) => e.type === "control_request",
		) as unknown as {
			request: { input: { questions: { question: string }[] } };
		};
		const [q] = ask.request.input.questions;
		const answered = await x.d.command("session.answer", {
			sessionId: p.sid,
			requestId: s?.askId as string,
			decision: "allow",
			answers: { [q?.question as string]: "blue" },
		});
		assert.equal(answered.ok, true, answered.error ?? "");
		await waitFor(
			async () => (await resultsOf(x.d, p.sid)).length === 3,
			"the queued message's turn ended",
			STEP,
		);
		await endsByItself(x.d, p.sid, p.pid);
	});

	test("the owner opens a planner closed by the approval and sends a message: the same session is resumed, replies and stays Idle [FOX-195 AC5]", async () => {
		const x = await world();
		const prompt = "Plan a lamp to talk about again";
		const p = await planner(x, prompt);
		const id = await draftCreate(p.env, "Lamp talked about again");
		await approve(x, id);
		await endsByItself(x.d, p.sid, p.pid);
		const pid = await resumeOnPage(x, p, `echo: ${prompt}`, "Why blue?", 2);
		await staysIdle(x.d, p.sid, pid);
		await rowSays(x.page, p.sid, "Idle");
		assert.equal(repoTicket(x.w, id).status, "ready", "still approved");
	});

	test("an approved ticket sent back to draft, its planner resumed and the draft approved again: the planner is Ended again [FOX-195 AC5]", async () => {
		const x = await world();
		const prompt = "Plan a lamp approved twice";
		const p = await planner(x, prompt);
		const id = await draftCreate(p.env, "Lamp approved twice");
		await approve(x, id);
		await endsByItself(x.d, p.sid, p.pid);
		await openTicket(x.page, id);
		await button(ticketDetail(x.page), "Back to draft").click(SHORT);
		await becomes(x.w, id, "draft");
		const pid = await resumeOnPage(x, p, `echo: ${prompt}`, "Make it red", 2);
		await staysIdle(x.d, p.sid, pid);
		await approve(x, id);
		await endsByItself(x.d, p.sid, pid);
	});

	test("a plain chat with Allow tickets whose only draft is approved stays open and Idle [FOX-195 AC6]", async () => {
		const x = await world();
		const { sid } = await session(x, "Talk about a lamp");
		const ack = await x.d.command(
			"session.allowTickets",
			{ sessionId: sid },
			30_000,
			"nova",
		);
		assert.equal(ack.ok, true, ack.error ?? "");
		await turnsEnded(x.d, sid, 2);
		// The grant restarted claude: its new init line has the token.
		const { pid, foxEnv } = await lastInit(x.d, sid);
		const id = await draftCreate(foxEnv, "Lamp from a chat");
		await approve(x, id);
		await staysIdle(x.d, sid, pid);
		await rowSays(x.page, sid, "Idle");
	});
});
