/**
 * FOX-132 end to end: a draft whose story still has a 「未決問題」 heading
 * cannot be approved. One hub, a NOVA runner with the fake claude (auto-start
 * off: an approved ticket stays ready), a DeviceClient (the owner's paired
 * device: planners, signing) and the Tickets tab in headless Chromium.
 *
 * The wording is the feature's own; these tests only want "open questions"
 * in the API's error and in the reason the ticket page shows.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import {
	generateSigningKey,
	type Repo,
	signAuthorization,
	type Ticket,
} from "@fox/shared";
import type { Page } from "playwright";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import type { DeviceClient } from "../src/devtools/device.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, ownerHeaders } from "./fixtures/access.ts";
import { buildWeb, closeBrowser, webDirs } from "./fixtures/browser.ts";
import {
	connectDevice,
	sessionInit,
	startHub,
	type TestHub,
} from "./fixtures/hub.ts";
import { FAKE_CLAUDE } from "./fixtures/session-env.ts";
import {
	button,
	openTicket,
	pairedPage,
	ticketDetail,
	ticketHead,
} from "./fixtures/tickets-ui.ts";
import {
	gitRepo,
	runnerCli,
	sleep,
	waitFor,
	withSync,
} from "./fixtures/util.ts";

const REASON = /open questions/i;
const SHORT = { timeout: 5000 };

let tmp: string;
let repo: string;
let tickets: TicketStore;
let hub: TestHub | undefined;
let runner: Runner | undefined;
let device: DeviceClient | undefined;
let deviceKey: Awaited<ReturnType<typeof generateSigningKey>>;
let paths: RunnerPaths;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-open-questions-"));
	repo = withSync(gitRepo(join(tmp, "repo")));
	const repos: Repo[] = [{ name: repo, path: repo }];
	tickets = new TicketStore(join(tmp, "hub.db"), undefined, repos);
	const runners = new RunnerStore(":memory:");
	web = await webDirs();
	const built = buildWeb(web);
	hub = await startHub({ web, tickets, runners, repos, log: () => {} });

	paths = { configDir: join(tmp, "config"), stateDir: join(tmp, "state") };
	await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
	await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
	await writeFile(
		join(paths.stateDir, "settings.json"),
		JSON.stringify({ autoStart: false }),
		{ mode: 0o600 },
	);
	deviceKey = await generateSigningKey();
	await writeFile(
		join(paths.configDir, "devices.json"),
		JSON.stringify([
			{ kid: deviceKey.kid, pub: deviceKey.pub, name: "cli", pairedAt: "x" },
		]),
		{ mode: 0o600 },
	);
	const runnerKey = await loadOrCreateRunnerKey(paths.configDir);
	runners.add(runnerKey.pub, "NOVA", "nova");
	runner = new Runner({
		paths,
		hubUrl: `${hub.base}/runner/ws`,
		hubHeaders: async () => ({
			"Cf-Access-Jwt-Assertion": await jwt(
				{ common_name: "runner.access" },
				"aud-runner",
			),
		}),
		claude: { bin: process.execPath, prefixArgs: [FAKE_CLAUDE] },
		log: () => {},
		slashProbeTimeoutMs: 1500,
		selfCheckIntervalMs: 60_000,
	});
	await runner.start();
	device = await connectDevice(hub.base, deviceKey, runnerKey.pub);
	await built;
});

after(async () => {
	await closeBrowser();
	device?.close();
	await runner?.stop();
	hub?.made.close();
	hub?.server.close();
	if (tmp) await rm(tmp, { recursive: true, force: true, maxRetries: 5 });
	if (web) await rm(web.distDir, { recursive: true, force: true });
});

const page = pairedPage(
	() => hub?.http ?? "",
	ownerHeaders,
	() => controlSocket(paths),
);

/** A browser test on the paired page: no console or page errors after it. */
const btest = (name: string, fn: (p: Page) => Promise<void>) =>
	test(name, async () => {
		const a = await page();
		a.errors.length = 0;
		await fn(a.page);
		await sleep(100);
		assert.deepEqual(a.errors, []);
	});

const dev = () => device as DeviceClient;
const must = (id: number) => tickets.get(id) as Ticket;

/** A story ending in `heading` and one undecided item under it. */
const undecided = (heading: string) =>
	`As the owner I want a blue lamp.\n\n${heading}\n- Which blue?`;

/** A hand-made draft with `story`; its id. */
const draft = (title: string, story: string) =>
	tickets.create(
		{
			title,
			repo,
			story,
			acceptance: ["Given the lamp, When I look, Then it is blue"],
			weight: "light",
		},
		"user",
	).id;

/** The owner's move of ticket `id` to ready, signed over its spec as stored now. */
async function postReady(id: number) {
	const res = await fetch(`${hub?.http}/admin/api/tickets/${id}/status`, {
		method: "POST",
		headers: {
			...(await ownerHeaders()),
			"X-Fox": "1",
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			to: "ready",
			authorization: await signAuthorization(deviceKey, must(id)),
		}),
	});
	const { error } = (await res.json()) as { error?: unknown };
	return { status: res.status, error: String(error ?? "") };
}

const approve = (p: Page) => button(ticketDetail(p), "Approve");
const reason = (p: Page) => ticketDetail(p).getByText(REASON);

/** The open page shows Approve off, with the reason in sight. */
async function assertHeld(p: Page) {
	await approve(p).waitFor(SHORT);
	assert.equal(await approve(p).isDisabled(), true, "Approve is disabled");
	await reason(p).first().waitFor(SHORT);
}

/** Clicks Approve on the open page; resolves once the hub has `id` ready. */
async function approveOnPage(p: Page, id: number) {
	await approve(p).click(SHORT);
	await waitFor(() => must(id).status === "ready", `FOX-${id} ready`, 5000);
	assert.equal(must(id).authorization?.body.ticket, id, "a signed grant");
	await button(ticketDetail(p), "Start").waitFor(SHORT);
}

describe("a draft with open questions cannot be approved (FOX-132)", () => {
	for (const [what, story] of [
		["## 未決問題", undecided("## 未決問題")],
		["未決問題：", undecided("未決問題：")],
		["bare 未決問題", undecided("未決問題")],
		["indented ### 未決問題:", undecided("  ### 未決問題:  ")],
		[
			"## 未決問題 with another section after it",
			`${undecided("## 未決問題")}\n\n## Out of scope\n- The switch`,
		],
	])
		test(`API move to ready, signed, of a draft whose story has ${what}: refused for its open questions, still a draft [FOX-132 AC1]`, async () => {
			const id = draft("Lamp by API", story);
			const r = await postReady(id);
			assert.equal(must(id).status, "draft", "still a draft");
			assert.ok(r.status >= 400 && r.status < 500, `HTTP ${r.status}`);
			assert.match(r.error, REASON);
			assert.equal(must(id).authorization, undefined, "no grant kept");
		});

	btest(
		"the ticket page of a draft with a 未決問題 section: Approve is disabled and the reason shows [FOX-132 AC2]",
		async (p) => {
			const id = draft("Lamp on the page", undecided("## 未決問題"));
			await openTicket(p, id);
			await assertHeld(p);
			assert.equal(must(id).status, "draft");
		},
	);

	btest(
		"the planner drops the 未決問題 section with ticket draft update: the open page's Approve turns on by itself, and a click makes the ticket ready [FOX-132 AC3]",
		async (p) => {
			const ack = await dev().command(
				"session.create",
				{ cwd: repo, prompt: "Plan a lamp", planner: true },
				10_000,
			);
			assert.equal(ack.ok, true, ack.error ?? "");
			const { sessionId } = ack.result as { sessionId: string };
			const env = (await sessionInit(dev(), sessionId)).foxEnv;
			const made = await runnerCli(env, [
				"ticket",
				"draft",
				"create",
				"--title",
				"Lamp being planned",
				"--story",
				undecided("## 未決問題"),
				"--criterion",
				"Given the lamp, When I look, Then it is blue",
			]);
			assert.equal(made.code, 0, made.stderr || made.stdout);
			const { id } = JSON.parse(made.stdout) as { id: number };

			await openTicket(p, id);
			await assertHeld(p);

			const story = "As the owner I want a navy blue lamp.";
			const updated = await runnerCli(env, [
				"ticket",
				"draft",
				"update",
				String(id),
				"--story",
				story,
			]);
			assert.equal(updated.code, 0, updated.stderr || updated.stdout);
			assert.equal(must(id).story, story);

			// No reload and no click: the page follows the hub's push.
			await ticketDetail(p).getByText(story).waitFor(SHORT);
			await waitFor(() => approve(p).isEnabled(), "Approve turns on", 5000);
			assert.equal(await reason(p).count(), 0, "the reason is gone");
			await ticketHead(p, id).waitFor(SHORT);
			await approveOnPage(p, id);
		},
	);

	for (const [what, story] of [
		["no 未決問題 at all", "As the owner I want a green lamp."],
		[
			"未決問題 only inside sentences",
			"As the owner I want a list of 未決問題 on each page.\n\n未決問題 are shown in red.\n- 未決問題：shown first",
		],
	])
		btest(
			`a draft whose story has ${what}: Approve on the page makes it ready as before [FOX-132 AC4]`,
			async (p) => {
				const id = draft("Green lamp", story);
				await openTicket(p, id);
				assert.equal(await approve(p).isEnabled(), true);
				assert.equal(await reason(p).count(), 0, "no reason shown");
				await approveOnPage(p, id);
			},
		);
});
