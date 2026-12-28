/**
 * FOX-184 end to end: a planner session (or a plain chat allowed to draft
 * tickets) that is idle shows, in its session list row and above its
 * conversation, whether its draft still has open questions (「未決問題」)
 * or is ready to approve. One hub, NOVA runner (fake claude, auto-start
 * off) and listed repo clone (`repo-world.ts`), a DeviceClient for the
 * sessions and a paired page in headless Chromium, shared by the tests
 * (each uses its own sessions; one world per test ran past the file's
 * time limit on a loaded machine). Fake claude runs
 * no commands: the session's `ticket draft …` is run here with the env of
 * its init line (`runnerCli`).
 *
 * The wording is the feature's own; these tests look for "Open questions"
 * (with the count) and "Ready to approve" anywhere in the row.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import {
	type SessionHistory,
	type SessionInfo,
	signAuthorization,
} from "@fox/shared";
import type { Locator, Page } from "playwright";
import type { DeviceClient } from "../src/devtools/device.ts";
import { closeBrowser } from "./fixtures/browser.ts";
import { sessionInit } from "./fixtures/hub.ts";
import {
	repoAdded,
	repoDevice,
	repoDeviceKey,
	repoPage,
	repoRunner,
	repoSetup,
	repoTeardown,
	repoTicket,
	repoWorld,
} from "./fixtures/repo-world.ts";
import { runnerCli, waitFor } from "./fixtures/util.ts";

const APP = { name: "demo-app", path: "work/demo-app" };
const STEP = 10_000;
const SHORT = { timeout: STEP };
const OPEN = /Open questions/i;
const OPEN_2 = /Open questions\W*2\b/i;
const READY = /Ready to approve/i;

type Env = Record<string, string>;

before(async () => {
	await repoSetup("fox-e2e-planner-status-", { web: true });
});
after(async () => {
	await repoTeardown();
	await closeBrowser();
});

/** One listed repo with a clone, the runner (auto-start off), the device. */
async function makeWorld() {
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
let shared: ReturnType<typeof makeWorld> | undefined;
/** The world every test shares, made by the first. */
const world = () => {
	shared ??= makeWorld();
	return shared;
};

const listed = async (d: DeviceClient, sid: string) =>
	(
		await d.request<{ sessions: SessionInfo[] }, "session.list">(
			"session.list",
			{},
		)
	).sessions.find((s) => s.sessionId === sid);

const results = async (d: DeviceClient, sid: string) =>
	(
		await d.request<SessionHistory, "session.history">("session.history", {
			sessionId: sid,
			fromSeq: 0,
		})
	).events.filter((e) => (e.event as { type?: string }).type === "result")
		.length;

/** Session `sid` has had `n` turns, all ended. */
const idleAfter = (d: DeviceClient, sid: string, n: number) =>
	waitFor(
		async () =>
			(await results(d, sid)) >= n && (await listed(d, sid))?.busy === false,
		`${n} turns of ${sid} ended`,
		STEP,
	);

/** A planner on the clone, its first turn ended; its id and token env. */
async function planner(d: DeviceClient, clone: string) {
	const { sessionId } = await d.request<
		{ sessionId: string },
		"session.create"
	>("session.create", { cwd: clone, prompt: "Plan a lamp", planner: true });
	await idleAfter(d, sessionId, 1);
	const env = (await sessionInit(d, sessionId)).foxEnv as Env;
	return { sid: sessionId, env };
}

/** A story with a 「未決問題」 section holding `n` items. */
const undecided = (n: number) =>
	[
		"As the owner I want a blue lamp.",
		"",
		"## 未決問題",
		...Array.from({ length: n }, (_, i) => `- Question ${i + 1}?`),
	].join("\n");
const SETTLED = "As the owner I want a navy blue lamp.";

/** `ticket draft create` as the session's Bash runs it; the new id. */
async function draftCreate(env: Env, story: string) {
	const r = await runnerCli(env, [
		...["ticket", "draft", "create", "--title", "Blue lamp"],
		...["--story", story],
		...["--criterion", "Given the lamp, When I look, Then it is blue"],
	]);
	assert.equal(r.code, 0, r.stderr || r.stdout);
	return (JSON.parse(r.stdout) as { id: number }).id;
}

/** The chat tab on the paired page, the session's row in sight. */
async function openList(sid: string) {
	const { page } = await world();
	await page.goto("/admin#/chat");
	// A fresh load, as with a page per test: a ticket moved in the store
	// directly (AC4) pushes no hint.
	await page.reload();
	await row(page, sid).waitFor(SHORT);
	return page;
}

const chatOf = (page: Page) => page.locator("fox-app main > fox-chat");
const row = (page: Page, sid: string) =>
	chatOf(page).locator(`nav.sessions button.session[data-session="${sid}"]`);
/** The open session's head and status line above / below the conversation. */
const head = (page: Page) =>
	chatOf(page).locator(
		"section.pane.chat > div.chat-head, section.pane.chat > div.busy",
	);
const stateTag = (r: Locator, label: string) =>
	r.locator("fox-tag", { hasText: new RegExp(`^\\s*${label}\\s*$`) });

/** `loc`'s text comes to match `re` (no reload). */
const shows = (loc: Locator, re: RegExp, what: string) =>
	waitFor(
		async () => re.test((await loc.allInnerTexts()).join(" ")),
		what,
		STEP,
	);

/** Row `r` shows `label` as its state tag and neither planner marker. */
async function plainLabel(r: Locator, label: string) {
	await stateTag(r, label).waitFor(SHORT);
	const text = (await r.textContent()) ?? "";
	assert.doesNotMatch(text, OPEN, "no open-questions marker");
	assert.doesNotMatch(text, READY, "no ready-to-approve marker");
}

describe("planner status in the session list (FOX-184)", () => {
	test('an idle planner whose draft has 2 open questions: its row and the chat head show "Open questions: 2", not Idle [FOX-184 AC1]', async () => {
		const { d, clone } = await world();
		const { sid, env } = await planner(d, clone);
		await draftCreate(env, undecided(2));
		const page = await openList(sid);
		const r = row(page, sid);
		await shows(r, OPEN_2, "the row shows Open questions: 2");
		assert.equal(await stateTag(r, "Idle").count(), 0, "no Idle tag");
		await page.goto(`/admin#/chat/${sid}`);
		await shows(head(page), OPEN_2, "the chat head shows Open questions: 2");
	});

	test('an idle planner whose draft has no 未決問題 section: its row shows "Ready to approve" [FOX-184 AC2]', async () => {
		const { d, clone } = await world();
		const { sid, env } = await planner(d, clone);
		await draftCreate(env, SETTLED);
		const page = await openList(sid);
		const r = row(page, sid);
		await shows(r, READY, "the row shows Ready to approve");
		assert.doesNotMatch((await r.textContent()) ?? "", OPEN);
		assert.equal(await stateTag(r, "Idle").count(), 0, "no Idle tag");
	});

	test("a planner with open questions running a turn shows Running, and with a question waiting shows Needs answer, as today [FOX-184 AC3]", async () => {
		const { d, clone } = await world();
		const { sid, env } = await planner(d, clone);
		await draftCreate(env, undecided(2));
		const page = await openList(sid);
		const r = row(page, sid);

		const slow = await d.command("session.send", {
			sessionId: sid,
			text: "SLEEP 4000",
		});
		assert.equal(slow.ok, true, slow.error ?? "");
		await plainLabel(r, "Running");
		await idleAfter(d, sid, 2);

		const ask = await d.command("session.send", {
			sessionId: sid,
			text: "ASK",
		});
		assert.equal(ask.ok, true, ask.error ?? "");
		await waitFor(
			async () => (await listed(d, sid))?.waiting === true,
			"the question waits",
			STEP,
		);
		await plainLabel(r, "Needs answer");
	});

	for (const [what, move] of [
		["no draft", undefined],
		["its draft approved (ready)", "ready"],
		["its draft cancelled", "cancelled"],
	] as const)
		test(`an idle planner with ${what}: its row shows Idle as today [FOX-184 AC4]`, async () => {
			const { w, d, clone } = await world();
			const { sid, env } = await planner(d, clone);
			if (move) {
				const id = await draftCreate(env, SETTLED);
				w.tickets.setStatusByUser(
					id,
					move,
					undefined,
					move === "ready"
						? await signAuthorization(repoDeviceKey(), repoTicket(w, id))
						: undefined,
				);
				assert.equal(repoTicket(w, id).status, move);
			}
			const page = await openList(sid);
			await plainLabel(row(page, sid), "Idle");
		});

	test("the planner drops the 未決問題 section with ticket draft update: the row turns to Ready to approve without a reload [FOX-184 AC5]", async () => {
		const { w, d, clone } = await world();
		const { sid, env } = await planner(d, clone);
		const id = await draftCreate(env, undecided(2));
		const page = await openList(sid);
		const r = row(page, sid);
		await shows(r, OPEN_2, "the row shows Open questions: 2");

		const up = await runnerCli(env, [
			...["ticket", "draft", "update", String(id), "--story", SETTLED],
		]);
		assert.equal(up.code, 0, up.stderr || up.stdout);
		assert.equal(repoTicket(w, id).story, SETTLED);

		// No reload: the page follows the hub's push.
		await shows(r, READY, "the row turns to Ready to approve");
		assert.doesNotMatch((await r.textContent()) ?? "", OPEN);
	});

	test("a plain chat allowed to draft tickets whose draft has open questions shows the open-questions marker too [FOX-184 AC6]", async () => {
		const { d, clone } = await world();
		const { sessionId: sid } = await d.request<
			{ sessionId: string },
			"session.create"
		>("session.create", { cwd: clone, prompt: "Talk about a lamp" });
		await idleAfter(d, sid, 1);
		const ack = await d.command(
			"session.allowTickets",
			{ sessionId: sid },
			30_000,
			"nova",
		);
		assert.equal(ack.ok, true, ack.error ?? "");
		await idleAfter(d, sid, 2);
		// The grant's process: the last init line carries the session token.
		const env = await waitFor(
			async () =>
				(
					await d.request<SessionHistory, "session.history">(
						"session.history",
						{ sessionId: sid, fromSeq: 0 },
					)
				).events
					.map((e) => e.event as { subtype?: string; foxEnv?: Env })
					.filter((e) => e.subtype === "init")
					.map((e) => e.foxEnv)
					.findLast((e) => e?.FOX_SESSION_TOKEN),
			"the allowed process's env",
			STEP,
		);
		await draftCreate(env, undecided(2));
		const page = await openList(sid);
		await shows(row(page, sid), OPEN_2, "the row shows Open questions: 2");
	});
});
