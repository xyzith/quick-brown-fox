/**
 * FOX-88 end to end: the web UI speaks English, with the owner's terms
 * (the ticket's 用語表), in headless Chromium (fixtures/browser.ts). One hub
 * with the ticket store, a daily store with one record and the web build, a
 * NOVA runner with the fake claude (auto-start off), a DeviceClient to set
 * sessions up, and one page paired with the runner. Everything the tests
 * put in (ticket titles, specs, prompts, the fake claude's replies) is
 * English, so any CJK text on a screen is the UI's own.
 */

import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import {
	type DailyPart,
	generateSigningKey,
	type Repo,
	type SessionHistory,
	type SigningKey,
	signAuthorization,
	type TicketStatus,
} from "@fox/shared";
import type { Locator, Page } from "playwright";
import { loadConfig } from "../../hub/src/config.ts";
import { DailyStore } from "../../hub/src/daily.ts";
import type { Relay } from "../../hub/src/relay.ts";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import { CJK } from "../../hub/test/cjk-strings.ts";
import type { DeviceClient } from "../src/devtools/device.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, OWNER, ownerHeaders, TEAM } from "./fixtures/access.ts";
import {
	type AdminPage,
	buildWeb,
	closeBrowser,
	launchBrowser,
	openAdmin,
	pairInPage,
	runnerDetails,
	webDirs,
} from "./fixtures/browser.ts";
import { connectDevice, startHub, type TestHub } from "./fixtures/hub.ts";
import { FAKE_CLAUDE } from "./fixtures/session-env.ts";
import {
	button,
	STATUS_TAG,
	ticketDetail,
	ticketForm,
	ticketHead,
	ticketList,
	ticketNew,
	ticketRow,
	ticketsTab,
	ticketToast,
} from "./fixtures/tickets-ui.ts";
import { git, gitRepo, sleep, waitFor } from "./fixtures/util.ts";

const runnerHeaders = async () => ({
	"Cf-Access-Jwt-Assertion": await jwt(
		{ common_name: "fox.access" },
		"aud-runner",
	),
});

/** The owner's terms (the ticket's 用語表). */
const STATUS_TERM: Record<TicketStatus, string> = {
	draft: "Draft",
	ready: "Approved",
	running: "Running",
	blocked: "Blocked",
	review: "In review",
	done: "Done",
	cancelled: "Cancelled",
};

let tmp: string;
let repo: string;
let setupRepo: string;
let http: string;
let base: string;
let tickets: TicketStore;
let runnerStore: RunnerStore;
let relay: Relay;
let server: TestHub["server"] | undefined;
let made: TestHub["made"] | undefined;
let runner: Runner | undefined;
let device: DeviceClient | undefined;
let admin: (AdminPage & { refreshHeaders(): Promise<void> }) | undefined;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;
let paths: RunnerPaths;

/** A git repo at `dir` with a `fox-sync` remote (a bare clone), so the runner's self-check is clean. */
async function syncedRepo(dir: string, files?: Record<string, string>) {
	gitRepo(dir, files);
	const bare = `${dir}.git`;
	git(tmp, "clone", "-q", "--bare", dir, bare);
	git(dir, "remote", "add", "fox-sync", bare);
	return dir;
}

const part = (pass: number, fail: number, failed: string[]): DailyPart => ({
	pass,
	fail,
	skip: 1,
	ok: fail === 0,
	failed,
	tail: fail ? "not ok 1 - a failing test" : "ok 1 - fine",
});

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-english-"));
	repo = await syncedRepo(join(tmp, "repo"));
	// Its worktree setup takes a while: a worktree session stays 「setting up」.
	setupRepo = await syncedRepo(join(tmp, "slow"), {
		"a.txt": "a\n",
		".fox/worktree-setup": "sleep 20\n",
	});
	await chmod(join(setupRepo, ".fox/worktree-setup"), 0o755);
	const repos: Repo[] = [
		{ name: repo, path: repo },
		{ name: setupRepo, path: setupRepo },
	];
	const config = loadConfig({
		OWNER_EMAILS: OWNER,
		ACCESS_TEAM_DOMAIN: TEAM,
		ACCESS_AUD_HUB: "aud-hub",
		ACCESS_AUD_ADMIN: "aud-admin",
		ACCESS_AUD_RUNNER: "aud-runner",
	});
	runnerStore = new RunnerStore(join(tmp, "hub.db"));
	tickets = new TicketStore(join(tmp, "tickets.db"), undefined, repos);
	const daily = new DailyStore(":memory:");
	daily.add(
		{
			repo,
			commit: "a".repeat(40),
			unit: part(3, 0, []),
			e2e: part(2, 1, ["a failing test"]),
			at: new Date().toISOString(),
		},
		"nova",
	);
	web = await webDirs();
	const built = buildWeb(web);
	const hub = await startHub({
		config,
		web,
		runners: runnerStore,
		tickets,
		daily,
		repos,
		log: () => {},
	});
	server = hub.server;
	made = hub.made;
	relay = hub.relay;
	({ http, base } = hub);

	paths = { configDir: join(tmp, "config"), stateDir: join(tmp, "state") };
	await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
	await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
	await writeFile(
		join(paths.stateDir, "settings.json"),
		JSON.stringify({ autoStart: false }),
		{ mode: 0o600 },
	);
	const deviceKey: SigningKey = await generateSigningKey();
	await writeFile(
		join(paths.configDir, "devices.json"),
		JSON.stringify([
			{ kid: deviceKey.kid, pub: deviceKey.pub, name: "cli", pairedAt: "x" },
		]),
		{ mode: 0o600 },
	);
	const runnerKey = await loadOrCreateRunnerKey(paths.configDir);
	runnerStore.add(runnerKey.pub, "NOVA", "nova");
	runner = new Runner({
		paths,
		hubUrl: `${base}/runner/ws`,
		hubHeaders: runnerHeaders,
		claude: { bin: process.execPath, prefixArgs: [FAKE_CLAUDE] },
		log: () => {},
		selfCheckIntervalMs: 60_000,
	});
	await runner.start();
	device = await connectDevice(base, deviceKey, runnerKey.pub);
	await built;
	await launchBrowser().catch(() => {});
	try {
		admin = await openAdmin(http, ownerHeaders);
		await pairInPage(admin.page, controlSocket(paths), "Playwright FOX-88");
		await admin.page.locator("nav.tabs").waitFor({ state: "visible" });
		// An English name that is not there fails in seconds, not 30.
		admin.page.setDefaultTimeout(5_000);
	} catch {
		// Each test fails on its own (launchBrowser says why).
	}
});

after(async () => {
	await admin?.context.close();
	await closeBrowser();
	device?.close();
	await runner?.stop();
	made?.close();
	server?.close();
	if (tmp) await rm(tmp, { recursive: true, force: true, maxRetries: 3 });
	if (web) await rm(web.distDir, { recursive: true, force: true });
});

/** A browser test: without Chromium it fails with the install command. */
const btest = (name: string, fn: (page: Page) => Promise<void>) =>
	test(name, async () => {
		await launchBrowser();
		assert.ok(admin, "the page paired in before()");
		await admin.refreshHeaders();
		await fn(admin.page);
		await sleep(100);
		assert.deepEqual(admin.errors, []);
	});

const dev = () => device as DeviceClient;

// ---- reading a screen ----

/**
 * The CJK text a screen shows: visible text nodes and the placeholder,
 * title and aria-label of visible elements under `selector`, shadow roots
 * included. A string, not a function: tsx would wrap a function's inner
 * arrows in its __name helper.
 */
const cjkShown = (page: Page, selector: string): Promise<string[]> =>
	page.evaluate(`(() => {
		const re = new RegExp(${JSON.stringify(CJK.source)}, "u");
		const found = new Set();
		const visit = (root) => {
			const w = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
			for (let n = w.nextNode(); n; n = w.nextNode()) {
				if (n.nodeType === Node.TEXT_NODE) {
					const p = n.parentElement;
					if (p && !p.closest("style, script") && re.test(n.data) && p.checkVisibility())
						found.add(n.data.trim());
					continue;
				}
				for (const a of ["placeholder", "title", "aria-label"]) {
					const v = n.getAttribute(a);
					if (v && re.test(v) && n.checkVisibility()) found.add("[" + a + "] " + v);
				}
				if (n.shadowRoot) visit(n.shadowRoot);
			}
		};
		for (const s of document.querySelectorAll(${JSON.stringify(selector)})) {
			visit(s);
		}
		return [...found];
	})()`);

/** The screen under `selector` shows no CJK text. */
async function english(page: Page, selector: string, what: string) {
	const found = await cjkShown(page, selector);
	assert.deepEqual(found, [], `${what} shows CJK text: ${found.join(" | ")}`);
}

/** Loads /admin at `hash` (a fresh load: lists and details read anew). */
async function go(page: Page, hash: string) {
	await page.goto(`/admin${hash}`);
	await page.locator("nav.tabs").waitFor({ state: "visible" });
}

/** A tab in the tab bar, by its English name. */
const tab = (page: Page, name: string) =>
	page.locator("nav.tabs").getByRole("button", { name, exact: true });

// ---- tickets ----

/** A draft with an English spec; its id. */
const make = (title: string) =>
	tickets.create(
		{
			title,
			repo,
			story: `As the owner I want ${title}.`,
			acceptance: [`Given ${title}, When I look, Then it is there`],
		},
		"user",
	).id;

/** Ticket `n` moved to `to` through the store; the hub pushes the hint. */
async function moveTo(n: number, to: TicketStatus, branch?: string) {
	if (to === "ready") {
		const t = tickets.get(n);
		assert.ok(t);
		const auth = await signAuthorization(await generateSigningKey(), t);
		tickets.setStatusByUser(n, "ready", undefined, auth);
	} else if (to === "running") {
		tickets.sessionOp(n, `s-${n}`, "status", { status: "running" });
	} else if (to === "review") {
		tickets.sessionOp(n, `s-${n}`, "status", {
			status: "review",
			...(branch && { branch, head: "b".repeat(40) }),
		});
	} else if (to === "blocked") {
		tickets.sessionOp(n, `s-${n}`, "blocker", {
			where: "the build",
			need: "an answer",
		});
	} else tickets.setStatusByUser(n, to);
	relay.ticketChanged(n);
}

/** A ticket in status `st` (through the moves a real one makes). */
async function inStatus(title: string, st: TicketStatus, branch?: string) {
	const n = make(title);
	const path: Record<TicketStatus, TicketStatus[]> = {
		draft: [],
		ready: ["ready"],
		running: ["ready", "running"],
		blocked: ["ready", "running", "blocked"],
		review: ["ready", "running", "review"],
		done: ["ready", "running", "review", "done"],
		cancelled: ["cancelled"],
	};
	for (const to of path[st]) await moveTo(n, to, branch);
	return n;
}

/** Opens ticket `n`'s detail by its route. */
async function openDetail(page: Page, n: number) {
	await go(page, `#/tickets/FOX-${n}`);
	await ticketHead(page, n).waitFor();
}

/** The status tag in the detail's head. */
const detailTag = (page: Page) =>
	ticketDetail(page).locator(`.chat-head .sub > ${STATUS_TAG}`).first();
/** The status tag in a list row. */
const rowTag = (page: Page, n: number) =>
	ticketRow(page, n)
		.locator("span.sub")
		.first()
		.locator(`> ${STATUS_TAG}`)
		.first();

/** Each name is a visible button in `scope` (exact text). */
async function buttons(scope: Locator, names: string[]) {
	const missing: string[] = [];
	for (const name of names)
		if (
			!(await button(scope, name)
				.first()
				.waitFor()
				.then(() => true)
				.catch(() => false))
		)
			missing.push(name);
	assert.deepEqual(missing, [], "buttons by their English names");
}

const ids: Partial<Record<TicketStatus, number>> = {};

describe("the page and the tab bar (FOX-88)", () => {
	btest(
		"the paired page and an unpaired one both load as <html lang=en> [FOX-88 AC5]",
		async (page) => {
			await go(page, "#/chat");
			assert.equal(
				await page.evaluate(() => document.documentElement.lang),
				"en",
			);
			const other = await openAdmin(http, ownerHeaders);
			try {
				await other.page.locator("fox-pair").waitFor();
				assert.equal(
					await other.page.evaluate(() => document.documentElement.lang),
					"en",
				);
			} finally {
				await other.context.close();
			}
		},
	);

	btest(
		"the tab bar is Chat, Tickets, Runners, Daily tests, each found by its English name; the header shows no CJK text [FOX-88 AC2] [FOX-88 AC3]",
		async (page) => {
			await go(page, "#/chat");
			const names = await page
				.locator("nav.tabs")
				.getByRole("button")
				.evaluateAll((l) => l.map((b) => b.ariaLabel));
			assert.deepEqual(names, [
				"Chat",
				"Tickets",
				"Runners",
				"Daily tests",
				"Usage",
				"Repos",
				"Concepts",
			]);
			await tab(page, "Tickets").click();
			await ticketList(page).waitFor();
			await tab(page, "Runners").click();
			await page.locator("fox-app main > fox-runners").waitFor();
			await tab(page, "Daily tests").click();
			await page.locator("fox-app main > fox-daily").waitFor();
			await tab(page, "Chat").click();
			await page.locator("fox-app main > fox-chat").waitFor();
			await english(page, "fox-app header", "the header");
		},
	);

	btest(
		"an unpaired page: the pairing card is English, its button is Pair [FOX-88 AC2] [FOX-88 AC3]",
		async () => {
			const other = await openAdmin(http, ownerHeaders);
			try {
				const p = other.page;
				p.setDefaultTimeout(5_000);
				await p.locator("fox-pair").waitFor();
				await english(p, "body", "the pairing page");
				await p
					.locator("fox-pair")
					.getByRole("button", { name: "Pair", exact: true })
					.waitFor();
			} finally {
				await other.context.close();
			}
		},
	);
});

describe("the Tickets tab in English (FOX-88)", () => {
	before(async () => {
		for (const st of Object.keys(STATUS_TERM) as TicketStatus[])
			ids[st] = await inStatus(`status ${st}`, st);
	});

	btest(
		"the ticket list: status tags Draft, Approved, Running, Blocked, In review; + New ticket; no CJK text [FOX-88 AC2] [FOX-88 AC3]",
		async (page) => {
			await go(page, "#/tickets");
			await ticketList(page).waitFor();
			for (const st of [
				"draft",
				"ready",
				"running",
				"blocked",
				"review",
			] as TicketStatus[]) {
				const n = ids[st] as number;
				await ticketRow(page, n).waitFor();
				assert.equal(
					(await rowTag(page, n).textContent())?.trim(),
					STATUS_TERM[st],
					`${st} row tag`,
				);
			}
			await english(page, "fox-app main > fox-tickets", "the ticket list");
			await ticketsTab(page)
				.getByRole("button", { name: "+ New ticket", exact: true })
				.waitFor();
		},
	);

	btest(
		"a ticket's detail in each status: its tag says Draft / Approved / Running / Blocked / In review / Done / Cancelled, and the detail shows no CJK text [FOX-88 AC2] [FOX-88 AC3]",
		async (page) => {
			const wrong: string[] = [];
			const cjk: string[] = [];
			for (const st of Object.keys(STATUS_TERM) as TicketStatus[]) {
				await openDetail(page, ids[st] as number);
				const shown = (await detailTag(page).textContent())?.trim();
				if (shown !== STATUS_TERM[st])
					wrong.push(`${st}: ${shown} (want ${STATUS_TERM[st]})`);
				for (const t of await cjkShown(page, "fox-app main > fox-tickets"))
					cjk.push(`${st}: ${t}`);
			}
			assert.deepEqual(wrong, [], "status tags by the owner's terms");
			assert.deepEqual(cjk, [], "no CJK text in a detail");
		},
	);

	btest(
		"the status moves by the owner's terms: Edit, Approve, Cancel ticket (draft); Back to draft, Start (approved); Unblock (blocked); Accept (merge + deploy), Send back (in review with a hand-in); Mark done (in review) [FOX-88 AC2] [FOX-88 AC3]",
		async (page) => {
			const d = ticketDetail(page);
			await openDetail(page, ids.draft as number);
			await buttons(d, ["Edit", "Approve", "Cancel ticket"]);
			await openDetail(page, ids.ready as number);
			await buttons(d, ["Back to draft", "Start", "Cancel ticket"]);
			await openDetail(page, ids.blocked as number);
			await buttons(d, ["Unblock"]);
			await openDetail(page, ids.review as number);
			await buttons(d, ["Mark done", "Send back"]);
			const handedIn = await inStatus("handed in", "review", "fox/handed-in");
			await openDetail(page, handedIn);
			await buttons(d, ["Accept (merge + deploy)", "Send back"]);
			await english(page, "fox-app main > fox-tickets", "a handed-in ticket");
		},
	);

	btest(
		"a running ticket with a decision, follow-ups and e2e results: Acceptance criteria with Passing / Failing / Not run, Decisions with Override, Follow-ups tagged Pre-existing / Unfinished with Make draft, Depends on, Priority; no CJK text [FOX-88 AC2] [FOX-88 AC3]",
		async (page) => {
			const n = tickets.create(
				{
					title: "full detail",
					repo,
					story: "As the owner I want every section.",
					acceptance: [
						"Given one, When run, Then it passes",
						"Given two, When run, Then it fails",
						"Given three, When run, Then it is not run",
					],
				},
				"user",
			).id;
			await moveTo(n, "ready");
			await moveTo(n, "running");
			const s = `s-${n}`;
			tickets.sessionOp(n, s, "decision", {
				what: "use plan A",
				why: "the spec is silent",
			});
			tickets.sessionOp(n, s, "followup", {
				title: "an old bug",
				note: "seen on the way",
				kind: "existing",
			});
			tickets.sessionOp(n, s, "followup", {
				title: "a missing part",
				note: "left for later",
				kind: "unfinished",
			});
			tickets.sessionOp(n, s, "test", {
				kind: "e2e",
				pass: 1,
				fail: 1,
				ok: false,
				criteria: { AC1: "passing", AC2: "failing" },
			});
			relay.ticketChanged(n);
			await openDetail(page, n);
			const d = ticketDetail(page);
			const text = ((await d.textContent()) ?? "").replace(/\s+/g, " ");
			const missing = [
				"Acceptance criteria",
				"Passing",
				"Failing",
				"Not run",
				"Decisions",
				"Follow-ups",
				"Pre-existing",
				"Unfinished",
				"Depends on",
				"Priority",
			].filter((w) => !text.includes(w));
			assert.deepEqual(missing, [], "the owner's terms in the detail");
			await buttons(d, ["Override", "Make draft", "Cancel ticket"]);
			await english(page, "fox-app main > fox-tickets", "the full detail");
		},
	);

	btest(
		"the draft editor (Edit → Save) and + New ticket (Start planning) are English [FOX-88 AC2] [FOX-88 AC3]",
		async (page) => {
			await openDetail(page, ids.draft as number);
			await button(ticketDetail(page), "Edit").click();
			await ticketForm(page).locator('input[name="title"]').waitFor();
			await buttons(ticketForm(page), ["Save"]);
			await english(page, "fox-app main > fox-tickets", "the draft editor");
			await go(page, "#/tickets");
			await ticketsTab(page)
				.getByRole("button", { name: "+ New ticket", exact: true })
				.click();
			await ticketNew(page).waitFor();
			await buttons(ticketNew(page), ["Start planning"]);
			await english(page, "fox-app main > fox-tickets", "the new ticket form");
		},
	);
});

// ---- chat ----

const chat = (page: Page) => page.locator("fox-app main > fox-chat");
const pane = (page: Page) => chat(page).locator("section.pane.chat");
const row = (page: Page, id: string) =>
	chat(page).locator(`button.session[data-session="${id}"]`);
/** A session row's state tag (the runner's tag comes first). */
const stateTag = (page: Page, id: string) =>
	row(page, id).locator(".sub > fox-tag").nth(1);

const history = async (sessionId: string) =>
	(
		await dev().request<SessionHistory, "session.history">("session.history", {
			sessionId,
			fromSeq: 0,
		})
	).events.map((e) => e.event as Record<string, unknown>);
/** A session by the device; its id. */
async function create(
	prompt: string,
	o: { cwd?: string; worktree?: boolean } = {},
) {
	const { sessionId } = await dev().request<
		{ sessionId: string },
		"session.create"
	>("session.create", {
		cwd: o.cwd ?? repo,
		prompt,
		...(o.worktree && { worktree: {} }),
	});
	return sessionId;
}
const until = (id: string, type: string) =>
	waitFor(
		async () => (await history(id)).some((e) => e.type === type),
		`${id}: ${type}`,
	);

describe("the Chat tab in English (FOX-88)", () => {
	const s: Record<string, string> = {};
	before(async () => {
		if (!device) return;
		s.idle = await create("an idle chat");
		await until(s.idle, "result");
		s.busy = await create("SLEEP 60000");
		s.ask = await create("ASK");
		await until(s.ask, "control_request");
		s.ended = await create("an ended chat");
		await until(s.ended, "result");
		// The list may still count the turn for a moment after its result.
		await waitFor(
			() =>
				dev()
					.request("session.close", { sessionId: s.ended })
					.then(
						() => true,
						() => false,
					),
			"the ended chat closed",
		);
		s.setup = await create("a slow setup", {
			cwd: setupRepo,
			worktree: true,
		});
	});

	btest(
		"the session list: state tags Setting up, Needs answer, Running, Idle, Ended; New chat, Close all…, Archive all…; no CJK text [FOX-88 AC2] [FOX-88 AC3]",
		async (page) => {
			await go(page, "#/chat");
			const want: Record<string, string> = {
				setup: "Setting up",
				ask: "Needs answer",
				busy: "Running",
				idle: "Idle",
				ended: "Ended",
			};
			const wrong: string[] = [];
			for (const [k, term] of Object.entries(want)) {
				await row(page, s[k]).waitFor();
				const shown = (await stateTag(page, s[k]).textContent())?.trim();
				if (shown !== term) wrong.push(`${k}: ${shown} (want ${term})`);
			}
			assert.deepEqual(wrong, [], "session state tags by the owner's terms");
			const list = chat(page);
			await list
				.getByRole("button", { name: "+ New chat", exact: true })
				.waitFor();
			await list
				.getByRole("button", { name: "Close all…", exact: true })
				.waitFor();
			await list
				.getByRole("button", { name: "Archive all…", exact: true })
				.waitFor();
			await english(page, "fox-app main > fox-chat", "the session list");
		},
	);

	btest(
		"an open chat: Send and Archive; a turn in flight shows Interrupt, a message claude has not read Withdraw; no CJK text [FOX-88 AC2] [FOX-88 AC3]",
		async (page) => {
			await go(page, `#/chat/${s.idle}`);
			await pane(page).waitFor();
			await pane(page).getByText("echo: an idle chat").waitFor();
			await buttons(pane(page), ["Send"]);
			await english(page, "fox-app main > fox-chat", "an idle chat");
			// Only an ended session can be archived.
			await go(page, `#/chat/${s.ended}`);
			await pane(page).waitFor();
			await buttons(pane(page), ["Archive"]);
			await go(page, `#/chat/${s.busy}`);
			await pane(page).waitFor();
			await buttons(pane(page), ["Interrupt"]);
			await pane(page).locator(".composer textarea").fill("a queued note");
			await button(pane(page), "Send").click();
			await pane(page)
				.locator(".msg.user.pending")
				.getByRole("button", { name: "Withdraw", exact: true })
				.waitFor();
			await english(page, "fox-app main > fox-chat", "a busy chat");
			await go(page, `#/chat/${s.ask}`);
			await pane(page).getByText("Which color?").first().waitFor();
			await english(page, "fox-app main > fox-chat", "a chat with a question");
		},
	);

	btest(
		"the new chat form is English [FOX-88 AC2] [FOX-88 AC3]",
		async (page) => {
			await go(page, "#/chat");
			await chat(page)
				.getByRole("button", { name: "+ New chat", exact: true })
				.click();
			await chat(page).locator('textarea[name="prompt"]').waitFor();
			await english(page, "fox-app main > fox-chat", "the new chat form");
		},
	);
});

// ---- Runners and Daily tests ----

const runnersTab = (page: Page) => page.locator("fox-app main > fox-runners");
const daily = (page: Page) => page.locator("fox-app main > fox-daily");
/** Its own settings form; the Weekly check section has another (FOX-261). */
const dailyForm = (page: Page) => daily(page).locator(":scope > fox-form");

describe("the Runners and Daily tests tabs in English (FOX-88)", () => {
	btest(
		"Runners: a pending runner with Approve, the paired NOVA with Revoke, the limits with Save; no CJK text [FOX-88 AC2] [FOX-88 AC3]",
		async (page) => {
			const otherPaths = {
				configDir: join(tmp, "config-pending"),
				stateDir: join(tmp, "state-pending"),
			};
			await mkdir(otherPaths.configDir, { recursive: true, mode: 0o700 });
			const pending = new Runner({
				paths: otherPaths,
				hubUrl: `${base}/runner/ws`,
				hubHeaders: runnerHeaders,
				claude: { bin: process.execPath, prefixArgs: [FAKE_CLAUDE] },
				log: () => {},
				selfCheckIntervalMs: 60_000,
			});
			try {
				await pending.start();
				await go(page, "#/runners");
				const pend = runnersTab(page).locator("li.runner.pending");
				await pend.waitFor();
				await buttons(pend, ["Approve"]);
				await english(page, "fox-app main > fox-runners", "the Runners tab");
				// Revoke and the limits are in NOVA's Details dialog (FOX-165).
				const details = await runnerDetails(
					runnersTab(page).locator('article.runner-card[data-runner="nova"]'),
				);
				await buttons(details, ["Revoke", "Save"]);
				await english(page, "fox-app main > fox-runners", "the Details dialog");
			} finally {
				await pending.stop();
			}
		},
	);

	btest(
		"Daily tests: settings, the record with its counts and failed test, Save; no CJK text [FOX-88 AC2]",
		async (page) => {
			await go(page, "#/daily");
			await daily(page)
				.locator("ul.daily-list")
				.getByText("a failing test")
				.first()
				.waitFor();
			await buttons(daily(page), ["Save"]);
			await english(page, "fox-app main > fox-daily", "the Daily tests tab");
		},
	);
});

// ---- form problems ----

/** The toast's text, once it shows something. */
async function toastText(toast: Locator) {
	await toast.waitFor();
	await waitFor(
		async () => ((await toast.textContent()) ?? "").trim() !== "",
		"the toast says something",
	);
	return ((await toast.textContent()) ?? "").trim();
}
/** A form problem in English: no CJK, and matching `like`. */
function englishProblem(text: string, like: RegExp) {
	assert.doesNotMatch(text, CJK, `the problem is English: ${text}`);
	assert.match(text, like, `the problem says what is wrong: ${text}`);
}

describe("form problems in English (FOX-88)", () => {
	/** The draft editor of a fresh draft, by its route and the detail's edit button. */
	async function editor(page: Page) {
		const n = make("form problems");
		await openDetail(page, n);
		await ticketDetail(page)
			.getByRole("button", { name: "Edit", exact: true })
			.click();
		const title = ticketForm(page).locator('input[name="title"]');
		await title.waitFor();
		return title;
	}
	const submitIn = (scope: Locator) =>
		scope.locator('button[type="submit"]').first();

	btest(
		"the draft editor, title emptied: the toast says the title is required, in English [FOX-88 AC4]",
		async (page) => {
			const title = await editor(page);
			await title.fill("");
			await submitIn(ticketForm(page)).click();
			englishProblem(await toastText(ticketToast(page)), /title.*required/i);
		},
	);

	btest(
		"the draft editor, a title under its minimum length: the toast says how long it must be, in English [FOX-88 AC4]",
		async (page) => {
			const title = await editor(page);
			await title.evaluate((e) => {
				(e as HTMLInputElement).minLength = 5;
			});
			await title.fill("ab");
			await submitIn(ticketForm(page)).click();
			englishProblem(await toastText(ticketToast(page)), /title.*\b5\b/i);
		},
	);

	btest(
		"Runners, a limit out of range: the toast gives the range in English [FOX-88 AC4]",
		async (page) => {
			await go(page, "#/runners");
			const limits = runnersTab(page).locator(
				'article.runner-card[data-runner="nova"] fox-form:has(input[name=limit])',
			);
			const nova = limits.locator("input[name=limit]");
			await runnerDetails(
				runnersTab(page).locator('article.runner-card[data-runner="nova"]'),
			);
			await nova.fill("999");
			await submitIn(limits).click();
			englishProblem(
				await toastText(runnersTab(page).locator("fox-toast .text")),
				/\d/,
			);
		},
	);

	btest(
		"Daily tests, the time emptied: the toast says it is required, in English [FOX-88 AC4]",
		async (page) => {
			await go(page, "#/daily");
			const time = dailyForm(page).locator('input[name="time"]');
			await time.waitFor();
			await time.fill("");
			await submitIn(dailyForm(page)).click();
			englishProblem(
				await toastText(daily(page).locator("fox-toast .text")),
				/required/i,
			);
		},
	);

	btest(
		"the new chat form, no first message: the toast says it is required, in English [FOX-88 AC4]",
		async (page) => {
			await go(page, "#/chat");
			await chat(page)
				.locator("button")
				.filter({ hasText: "New chat" })
				.click();
			const prompt = chat(page).locator('textarea[name="prompt"]');
			await prompt.waitFor();
			await prompt.fill("");
			await submitIn(
				chat(page).locator('fox-form:has(textarea[name="prompt"])'),
			).click();
			englishProblem(
				await toastText(chat(page).locator("fox-toast .text")),
				/required/i,
			);
		},
	);
});
