/**
 * FOX-105 end to end: the Runner tab as one card per runner role (online,
 * pairing code, max concurrent tickets, auto-start, the claude login with
 * its refresh-token expiry, 「Log in」 from the page), the login in the
 * runner's self-check and the scheduler, the signed `runner.login` command,
 * and the 「Add runner」 panel. Each test starts its own hub (hub.db file)
 * with a NOVA and a Rho runner, each with its own home, clone and claude
 * config dir (CLAUDE_CONFIG_DIR for fake claude's `auth status` / `auth
 * login`, see fixtures/fake-claude.mjs). The page is paired with NOVA; the
 * login flows run on NOVA.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type Ack,
	DeviceConn,
	dateTimeText,
	generateSigningKey,
	type Repo,
	type RunnerId,
	type SigningKey,
	signAuthorization,
	type Ticket,
} from "@fox/shared";
import type { Locator, Page } from "playwright";
import WebSocket from "ws";
import type { Relay } from "../../hub/src/relay.ts";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import { DeviceClient } from "../src/devtools/device.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, ownerHeaders } from "./fixtures/access.ts";
import {
	buildWeb,
	closeBrowser,
	openAdmin,
	pairInPage,
	runnerDetails,
	webDirs,
} from "./fixtures/browser.ts";
import { startHub } from "./fixtures/hub.ts";
import {
	button,
	reloadTickets,
	runnerRows,
	ticketList,
} from "./fixtures/tickets-ui.ts";
import { git, sleep, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const DAY = 86_400_000;
const REL = "work/fox";

/** The Runner options this ticket adds (FOX-105). */
type CardRunnerOptions = Partial<ConstructorParameters<typeof Runner>[0]> & {
	claudeConfigDir?: string;
	loginTimeoutMs?: number;
};

/** `f` stays true for `ms` (the scheduler ticks every 100ms). */
async function keepsTrue(
	f: () => boolean | Promise<boolean>,
	what: string,
	ms = 800,
) {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(20))
		assert.ok(await f(), what);
}

const runnerHeaders = async () => ({
	"Cf-Access-Jwt-Assertion": await jwt(
		{ common_name: "runner.access" },
		"aud-runner",
	),
});

let tmp: string;
let up: string;
const repos: Repo[] = [{ name: "fox", path: REL }];
let deviceKey: SigningKey;
let web: Awaited<ReturnType<typeof webDirs>>;

interface World {
	dir: string;
	http: string;
	relay: Relay;
	tickets: TicketStore;
	runners: RunnerStore;
	paths: Record<RunnerId, RunnerPaths>;
	homes: Record<RunnerId, string>;
	/** Each runner's claude config dir (its .credentials.json). */
	claudeDirs: Record<RunnerId, string>;
	live: Partial<Record<RunnerId, Runner>>;
	device?: DeviceClient;
	close(): Promise<void>;
}
let world: World | undefined;
let n = 0;

/** A claude login in `dir` as the CLI stores it (refreshTokenExpiresAt in ms, or none). */
async function writeCreds(
	dir: string,
	o: { plan?: string; expiresAt?: number } = {},
) {
	await writeFile(
		join(dir, ".credentials.json"),
		JSON.stringify({
			claudeAiOauth: {
				accessToken: "fake-access",
				refreshToken: "fake-refresh",
				expiresAt: Date.now() + 8 * 3_600_000,
				...(o.expiresAt !== undefined && {
					refreshTokenExpiresAt: o.expiresAt,
				}),
				subscriptionType: o.plan ?? "max",
			},
		}),
		{ mode: 0o600 },
	);
}
const credsOf = (w: World, role: RunnerId) =>
	readFile(join(w.claudeDirs[role], ".credentials.json"), "utf8").catch(
		() => "",
	);
/** Login flows fake claude started in that runner's config dir. */
const loginStarts = async (w: World, role: RunnerId) =>
	(
		await readFile(join(w.claudeDirs[role], ".fake-login-log"), "utf8").catch(
			() => "",
		)
	)
		.split("\n")
		.filter(Boolean).length;

/** What the card shows for a refresh token expiring at `ms`. */
const until = (ms: number) => dateTimeText(new Date(ms).toISOString());

/**
 * A hub on `<dir>/hub.db` with NOVA and Rho paired (names "NOVA", "Rho").
 * Both claude config dirs start logged in (max, 30 days) unless `creds`
 * says otherwise for a role (`null`: no login at all).
 */
async function cardWorld(
	o: {
		order?: RunnerId[];
		creds?: Partial<
			Record<RunnerId, { plan?: string; expiresAt?: number } | null>
		>;
	} = {},
): Promise<World> {
	const dir = join(tmp, `w${++n}`);
	const paths = {
		nova: { configDir: join(dir, "nova-config"), stateDir: join(dir, "nova") },
		rho: { configDir: join(dir, "rho-config"), stateDir: join(dir, "rho") },
	};
	const homes = { nova: join(dir, "nova-home"), rho: join(dir, "rho-home") };
	const claudeDirs = {
		nova: join(dir, "nova-claude"),
		rho: join(dir, "rho-claude"),
	};
	const runners = new RunnerStore(join(dir, "hub.db"));
	for (const role of ["nova", "rho"] as const) {
		const p = paths[role];
		await mkdir(p.configDir, { recursive: true, mode: 0o700 });
		await mkdir(p.stateDir, { recursive: true, mode: 0o700 });
		await mkdir(claudeDirs[role], { recursive: true, mode: 0o700 });
		await writeFile(
			join(p.configDir, "devices.json"),
			JSON.stringify([
				{
					kid: deviceKey.kid,
					pub: deviceKey.pub,
					name: "phone",
					pairedAt: "x",
				},
			]),
			{ mode: 0o600 },
		);
		runners.add(
			(await loadOrCreateRunnerKey(p.configDir)).pub,
			role === "rho" ? "Rho" : "NOVA",
			role,
		);
		const c = o.creds?.[role];
		if (c !== null)
			await writeCreds(
				claudeDirs[role],
				c ?? { expiresAt: Date.now() + 30 * DAY },
			);
		const clone = join(homes[role], REL);
		await mkdir(join(homes[role], "work"), { recursive: true });
		execFileSync("git", ["clone", "-q", "-o", "fox-sync", up, clone]);
		git(clone, "config", "user.email", "t@example.invalid");
		git(clone, "config", "user.name", "t");
	}
	if (o.order) runners.setOrder(o.order);
	// The limits these tests were written with (before FOX-106 a fresh
	// hub.db got NOVA 3 and the Rho 1).
	runners.setLimits({ nova: 3, rho: 1 });
	const tickets = new TicketStore(join(dir, "hub.db"), undefined, repos);
	const hub = await startHub({ web, tickets, runners, repos, scheduleMs: 100 });
	const w: World = {
		dir,
		http: hub.http,
		relay: hub.relay,
		tickets,
		runners,
		paths,
		homes,
		claudeDirs,
		live: {},
		close: async () => {
			w.device?.close();
			for (const r of Object.values(w.live)) await r?.stop();
			w.live = {};
			hub.made.close();
			hub.server.close();
		},
	};
	world = w;
	return w;
}

function cardRunner(w: World, role: RunnerId, o: CardRunnerOptions = {}) {
	return new Runner({
		paths: w.paths[role],
		repos,
		home: w.homes[role],
		hubUrl: `${w.http.replace(/^http:/, "ws:")}/runner/ws`,
		hubHeaders: runnerHeaders,
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: (m) => {
			if (process.env.FOX_E2E_LOG) console.error(`[${role}] ${m}`);
		},
		selfCheckIntervalMs: 150,
		claudeConfigDir: w.claudeDirs[role],
		...o,
	} as ConstructorParameters<typeof Runner>[0]);
}

/** Starts that runner and waits until it holds its slot and reported. */
async function bringUp(w: World, role: RunnerId, o: CardRunnerOptions = {}) {
	const r = cardRunner(w, role, o);
	await r.start();
	w.live[role] = r;
	await waitFor(
		() => w.relay.runnerState(role).autoStart !== undefined,
		`${role} online and reported`,
	);
	return r;
}

async function takeDown(w: World, role: RunnerId) {
	await w.live[role]?.stop();
	delete w.live[role];
	await waitFor(() => !w.relay.runnerState(role).online, `${role} offline`);
}

/** The owner's device, NOVA's key pinned (as after pairing). */
async function ownerDevice(w: World, key = deviceKey) {
	const d = await DeviceClient.connect(
		`${w.http.replace(/^http:/, "ws:")}/admin/ws`,
		await ownerHeaders(),
		key,
		[
			{
				id: "nova",
				pub: (await loadOrCreateRunnerKey(w.paths.nova.configDir)).pub,
			},
		],
	);
	if (key === deviceKey) w.device = d;
	return d;
}

/** `runner.login` (FOX-105) from a device; the type is new, hence the cast. */
const loginCommand = (
	d: DeviceConn,
	body: { action: string; code?: string },
	to: RunnerId = "nova",
): Promise<Ack> =>
	(
		d.command as unknown as (
			type: string,
			body: unknown,
			timeoutMs?: number,
			to?: RunnerId,
		) => Promise<Ack>
	).call(d, "runner.login", body, 10_000, to);

/** A ready ticket on the listed repo, approved by the device. */
async function approvedTicket(w: World, title: string): Promise<number> {
	const id = w.tickets.create(
		{
			title,
			repo: "fox",
			story: `身為擁有者，我想要${title}。`,
			acceptance: ["照做"],
		},
		"user",
	).id;
	w.tickets.setStatusByUser(
		id,
		"ready",
		undefined,
		await signAuthorization(deviceKey, w.tickets.get(id) as Ticket),
	);
	return id;
}
const waitsReady = (w: World, id: number) => {
	const t = w.tickets.get(id) as Ticket;
	return t.status === "ready" && t.ranOn === undefined;
};
const startsOn = (w: World, id: number, role: RunnerId) =>
	waitFor(() => {
		const t = w.tickets.get(id) as Ticket;
		return t.status === "running" && t.ranOn === role && t;
	}, `ticket ${id} running on ${role}`);

/** A page on the world's hub, paired with its NOVA runner. */
async function pairedNovaPage(w: World): Promise<Page> {
	const a = await openAdmin(w.http, ownerHeaders);
	await pairInPage(a.page, controlSocket(w.paths.nova), "Playwright", "nova");
	await a.page.locator("nav.tabs").waitFor({ state: "visible" });
	return a.page;
}
const openTab = (page: Page, name: string) =>
	page.locator("nav.tabs").getByRole("button", { name, exact: true }).click();
const runnersPane = (page: Page) => page.locator("fox-app main > fox-runners");
const cardOf = (page: Page, role: RunnerId) =>
	runnersPane(page).locator(`article.runner-card[data-runner="${role}"]`);
/** The Runner tab, with both cards shown. */
async function cardsTab(page: Page) {
	await openTab(page, "Runners");
	await cardOf(page, "nova").waitFor({ timeout: 5000 });
	await cardOf(page, "rho").waitFor({ timeout: 5000 });
}
const textOf = async (l: Locator) =>
	((await l.textContent()) ?? "").replace(/\s+/g, " ").trim();
const showsText = (
	l: Locator,
	want: string | RegExp,
	what: string,
	ms = 5000,
) =>
	waitFor(
		async () => {
			const t = await textOf(l);
			return typeof want === "string" ? t === want : want.test(t);
		},
		what,
		ms,
	).catch(async (e) => {
		throw new Error(
			`${(e as Error).message}; shows ${JSON.stringify(await textOf(l))}`,
		);
	});

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-runner-cards-"));
	up = join(tmp, "up");
	await mkdir(up, { recursive: true });
	git(up, "init", "-q", "-b", "main");
	git(up, "config", "user.email", "t@example.invalid");
	git(up, "config", "user.name", "t");
	await writeFile(join(up, "a.txt"), "a\n");
	git(up, "add", ".");
	git(up, "commit", "-qm", "init");
	git(up, "config", "receive.denyCurrentBranch", "ignore");
	deviceKey = await generateSigningKey();
	web = await webDirs();
	await buildWeb(web);
});

afterEach(async () => {
	await world?.close();
	world = undefined;
});

after(async () => {
	await closeBrowser();
	if (!process.env.FOX_KEEP) await rm(tmp, { recursive: true, force: true });
	await rm(web.distDir, { recursive: true, force: true });
});

describe("the Runner tab as one card per runner (FOX-105)", () => {
	test("NOVA and Rho paired and online: one card each with online, pairing code, max concurrent tickets, auto-start, claude login and Log in; no separate limits block; the 工單 tab's lines keep only text [FOX-105 AC1]", async () => {
		const w = await cardWorld();
		await bringUp(w, "nova");
		await bringUp(w, "rho");
		const page = await pairedNovaPage(w);
		await cardsTab(page);
		const paired = (
			(await (
				await fetch(`${w.http}/admin/api/runners`, {
					headers: await ownerHeaders(),
				})
			).json()) as { paired: { id: RunnerId; code: string }[] }
		).paired;
		for (const role of ["nova", "rho"] as const) {
			const card = cardOf(page, role);
			assert.equal(await card.count(), 1, `one ${role} card`);
			await showsText(
				card.locator(".runner-online"),
				"online",
				`${role} online`,
			);
			assert.equal(
				await textOf(card.locator(".runner-code")),
				paired.find((p) => p.id === role)?.code,
				`${role} pairing code`,
			);
			assert.equal(await card.locator("input[name=limit]").count(), 1);
			await showsText(
				card.locator(".agent-login"),
				/^Logged in · max · until /,
				`${role} login`,
			);
			assert.equal(await textOf(card.locator("button.login")), "Log in again");
			assert.equal(await card.locator("button.login").isDisabled(), false);
			await showsText(
				card.locator(".autostart-state"),
				/on/,
				`${role} auto-start`,
			);
			// Its switch is beside it since FOX-262.
			assert.equal(await button(card, "Pause auto-start").count(), 1);
			// The rest is in the card's Details dialog (FOX-165).
			const details = await runnerDetails(card);
			assert.equal(await button(details, "Save").count(), 1);
			assert.equal(await button(details, "Pair with this browser").count(), 1);
			assert.equal(await button(details, "Revoke").count(), 1);
			await page.keyboard.press("Escape");
			await details.waitFor({ state: "hidden" });
		}
		assert.deepEqual(
			await Promise.all(
				["nova", "rho"].map(async (r) => card2Limit(page, r as RunnerId)),
			),
			["3", "1"],
		);
		assert.equal(await page.locator("fox-runner-limits").count(), 0);
		assert.equal(
			await page.getByRole("heading", { name: "Concurrent tickets" }).count(),
			0,
		);
		// FOX-165: the cards are the order; no separate Order list.
		assert.equal(
			await runnersPane(page).locator("fox-runner-order").count(),
			0,
		);
		// Auto-start moved to the card (D1): it pauses NOVA from there (on the
		// card itself, not its Details, since FOX-262).
		const novaCard = cardOf(page, "nova");
		await button(novaCard, "Pause auto-start").click();
		await waitFor(
			() => w.relay.runnerState("nova").autoStart === false,
			"NOVA paused from its card",
		);
		await button(novaCard, "Resume auto-start").waitFor();
		await showsText(
			novaCard.locator(".autostart-state"),
			/paused/,
			"the card says paused",
		);
		await reloadTickets(page);
		await ticketList(page).locator("div.autostart").first().waitFor();
		assert.equal(
			await ticketList(page).locator("div.autostart button").count(),
			0,
			"the 工單 tab's runner lines have no button",
		);
		assert.match(
			(await runnerRows(page)).find((r) => !r.rho)?.text ?? "",
			/NOVA: online · auto-start paused/,
		);
	});

	test("Rho limit 1 → 3 saved on the Rho's card survives a reload with NOVA's unchanged; the Rho starts three ready tickets and the fourth waits [FOX-105 AC2]", async () => {
		const w = await cardWorld({ order: ["rho", "nova"] });
		await bringUp(w, "nova");
		await bringUp(w, "rho");
		const d = await ownerDevice(w);
		await waitFor(
			() => d.isOnline("nova") && d.runner("rho")?.online,
			"both online",
		);
		// NOVA takes nothing: only the Rho's limit decides.
		const ack = await d.command(
			"runner.autostart",
			{ on: false },
			undefined,
			"nova",
		);
		assert.equal(ack.ok, true, ack.error ?? "");
		const page = await pairedNovaPage(w);
		await cardsTab(page);
		assert.equal(await card2Limit(page, "rho"), "1");
		assert.equal(await card2Limit(page, "nova"), "3");
		const rho = await runnerDetails(cardOf(page, "rho"));
		await rho.locator("input[name=limit]").fill("3");
		await button(rho, "Save").click();
		await waitFor(() => w.runners.limits().rho === 3, "stored for the Rho");
		assert.equal(w.runners.limits().nova, 3, "NOVA's unchanged");
		await page.reload();
		await cardsTab(page);
		assert.equal(await card2Limit(page, "rho"), "3");
		assert.equal(await card2Limit(page, "nova"), "3");
		const ids: number[] = [];
		for (const t of ["一", "二", "三", "四"])
			ids.push(await approvedTicket(w, `Rho 第${t}張`));
		await waitFor(
			() =>
				ids.filter((id) => {
					const t = w.tickets.get(id) as Ticket;
					return t.status === "running" && t.ranOn === "rho";
				}).length === 3,
			"three running on the Rho",
		);
		const waiting = ids.filter((id) => waitsReady(w, id));
		assert.equal(waiting.length, 1, "the fourth waits");
		await keepsTrue(() => waitsReady(w, waiting[0]), "the fourth still waits");
	});

	test("a runner logged in with a refresh-token expiry shows Logged in, its plan and that date; one with no expiry shows Logged in and its plan [FOX-105 AC3]", async () => {
		const exp = Date.now() + 20 * DAY;
		const w = await cardWorld({
			creds: { nova: { plan: "max", expiresAt: exp }, rho: { plan: "pro" } },
		});
		await bringUp(w, "nova");
		await bringUp(w, "rho");
		const page = await pairedNovaPage(w);
		await cardsTab(page);
		await showsText(
			cardOf(page, "nova").locator(".agent-login"),
			`Logged in · max · until ${until(exp)}`,
			"NOVA's login with its expiry",
		);
		await showsText(
			cardOf(page, "rho").locator(".agent-login"),
			"Logged in · pro",
			"the Rho's login without expiry",
		);
	});

	test("order NOVA → Rho, NOVA's claude not logged in, the Rho logged in: NOVA's env says not logged in, its card says Not logged in with Log in, its 工單 line says incomplete setup, and a ready ticket starts on the Rho [FOX-105 AC4]", async () => {
		const w = await cardWorld({ creds: { nova: null } });
		await bringUp(w, "nova");
		await bringUp(w, "rho");
		await waitFor(
			() => /not logged in/.test(w.relay.runnerState("nova").env?.claude ?? ""),
			"NOVA's self-check says not logged in",
		);
		const id = await approvedTicket(w, "NOVA 沒登入");
		await startsOn(w, id, "rho");
		const page = await pairedNovaPage(w);
		await cardsTab(page);
		const nova = cardOf(page, "nova");
		await showsText(
			nova.locator(".agent-login"),
			"Not logged in",
			"NOVA not logged in",
		);
		assert.equal(await textOf(nova.locator("button.login")), "Log in");
		await reloadTickets(page);
		await ticketList(page).locator("div.autostart").first().waitFor();
		assert.match(
			(await runnerRows(page)).find((r) => !r.rho)?.text ?? "",
			/NOVA: incomplete setup \(.*not logged in/,
		);
	});

	test("order NOVA → Rho, NOVA's refresh token expired: NOVA's env says expired, its card says Login expired with the date, and a ready ticket starts on the Rho [FOX-105 AC4]", async () => {
		const exp = Date.now() - 2 * DAY;
		const w = await cardWorld({ creds: { nova: { expiresAt: exp } } });
		await bringUp(w, "nova");
		await bringUp(w, "rho");
		await waitFor(
			() => /expired/.test(w.relay.runnerState("nova").env?.claude ?? ""),
			"NOVA's self-check says expired",
		);
		const id = await approvedTicket(w, "NOVA 登入過期");
		await startsOn(w, id, "rho");
		const page = await pairedNovaPage(w);
		await cardsTab(page);
		const nova = cardOf(page, "nova");
		await showsText(
			nova.locator(".agent-login"),
			`Login expired ${until(exp)}`,
			"NOVA's login expired",
		);
		assert.equal(await textOf(nova.locator("button.login")), "Log in");
	});

	test("NOVA not logged in, nothing running: Log in shows the runner's URL and a code box; the right code logs it in without a restart, the card shows the expiry within seconds and NOVA takes tickets again [FOX-105 AC5]", async () => {
		const w = await cardWorld({ creds: { nova: null } });
		const exp = Date.now() + 25 * DAY;
		await writeFile(
			join(w.claudeDirs.nova, ".fake-login-expires"),
			String(exp),
		);
		const runner = await bringUp(w, "nova");
		await waitFor(
			() => /not logged in/.test(w.relay.runnerState("nova").env?.claude ?? ""),
			"NOVA's self-check says not logged in",
		);
		const id = await approvedTicket(w, "登入後開工");
		await keepsTrue(
			() => waitsReady(w, id),
			"NOVA takes nothing while logged out",
		);
		const page = await pairedNovaPage(w);
		await cardsTab(page);
		const nova = cardOf(page, "nova");
		await nova.locator("button.login").click();
		const flow = nova.locator("div.login-flow");
		await flow.waitFor({ timeout: 5000 });
		assert.equal(
			await nova.locator("div.login-confirm").count(),
			0,
			"no confirm with nothing running",
		);
		const url = await flow.locator("a.login-url").getAttribute("href");
		assert.match(
			url ?? "",
			/^https:\/\/claude\.ai\/oauth\/authorize\?fake=\d+$/,
		);
		assert.equal(await loginStarts(w, "nova"), 1);
		await flow.locator("input[name=code]").fill("GOOD#CODE");
		await button(flow, "Submit code").click();
		await showsText(
			nova.locator(".agent-login"),
			`Logged in · max · until ${until(exp)}`,
			"logged in within seconds",
		);
		assert.match(await credsOf(w, "nova"), /fake-refresh/);
		await startsOn(w, id, "nova");
		assert.equal(w.live.nova, runner, "the same runner, not restarted");
		assert.equal(await loginStarts(w, "nova"), 1);
	});

	test("login in progress, a wrong code: the card shows why, the runner keeps its old login and credentials [FOX-105 AC6]", async () => {
		const exp = Date.now() + 10 * DAY;
		const w = await cardWorld({ creds: { nova: { expiresAt: exp } } });
		await bringUp(w, "nova");
		const before = await credsOf(w, "nova");
		const page = await pairedNovaPage(w);
		await cardsTab(page);
		const nova = cardOf(page, "nova");
		await nova.locator("button.login").click();
		const flow = nova.locator("div.login-flow");
		await flow.waitFor({ timeout: 5000 });
		await flow.locator("input[name=code]").fill("WRONG#CODE");
		await button(flow, "Submit code").click();
		await showsText(
			nova.locator(".login-error"),
			/Couldn't log in/,
			"the reason",
		);
		assert.equal(await credsOf(w, "nova"), before, "credentials untouched");
		await showsText(
			nova.locator(".agent-login"),
			`Logged in · max · until ${until(exp)}`,
			"still the old login",
		);
		assert.equal(w.relay.runnerState("nova").env?.claude, undefined);
	});

	test("login in progress, Cancel: the card says Login cancelled, the runner keeps its old login and credentials [FOX-105 AC6]", async () => {
		const exp = Date.now() + 10 * DAY;
		const w = await cardWorld({ creds: { nova: { expiresAt: exp } } });
		await bringUp(w, "nova");
		const before = await credsOf(w, "nova");
		const page = await pairedNovaPage(w);
		await cardsTab(page);
		const nova = cardOf(page, "nova");
		await nova.locator("button.login").click();
		const flow = nova.locator("div.login-flow");
		await flow.waitFor({ timeout: 5000 });
		await button(flow, "Cancel").click();
		await showsText(
			nova.locator(".login-error"),
			/Login cancelled/,
			"the reason",
		);
		assert.equal(await credsOf(w, "nova"), before, "credentials untouched");
		await showsText(
			nova.locator(".agent-login"),
			`Logged in · max · until ${until(exp)}`,
			"still the old login",
		);
	});

	test("login in progress past its time limit: the card says Login timed out, the runner keeps its old login and credentials [FOX-105 AC6]", async () => {
		const exp = Date.now() + 10 * DAY;
		const w = await cardWorld({ creds: { nova: { expiresAt: exp } } });
		await bringUp(w, "nova", { loginTimeoutMs: 1500 });
		const before = await credsOf(w, "nova");
		const page = await pairedNovaPage(w);
		await cardsTab(page);
		const nova = cardOf(page, "nova");
		await nova.locator("button.login").click();
		await nova.locator("div.login-flow").waitFor({ timeout: 5000 });
		await showsText(
			nova.locator(".login-error"),
			/Login timed out/,
			"the reason",
			8000,
		);
		assert.equal(await credsOf(w, "nova"), before, "credentials untouched");
		await showsText(
			nova.locator(".agent-login"),
			`Logged in · max · until ${until(exp)}`,
			"still the old login",
		);
	});

	test("runner.login from an unpaired device or with a bad signature is refused and starts no login; the paired device's starts one and gets the URL [FOX-105 AC7]", async () => {
		const w = await cardWorld({ creds: { nova: null } });
		await bringUp(w, "nova");
		const novaPub = (await loadOrCreateRunnerKey(w.paths.nova.configDir)).pub;
		const stranger = await ownerDevice(w, await generateSigningKey());
		await waitFor(() => stranger.isOnline("nova"), "the stranger sees NOVA");
		const no = await loginCommand(stranger, { action: "start" });
		assert.equal(no.ok, false, "an unpaired key is refused");
		stranger.close();
		// The paired key, its signature broken on the way out.
		const forged = new DeviceConn(deviceKey, [{ id: "nova", pub: novaPub }]);
		const ws = new WebSocket(`${w.http.replace(/^http:/, "ws:")}/admin/ws`, {
			headers: await ownerHeaders(),
		});
		ws.on("message", (m) => void forged.receive(m.toString("utf8")));
		await new Promise((r, j) => {
			ws.once("open", r);
			ws.once("error", j);
		});
		forged.attach((data) => {
			const f = JSON.parse(data) as { t: string; env?: { sig: string } };
			if (f.t === "cmd" && f.env)
				f.env.sig = `${f.env.sig[0] === "A" ? "B" : "A"}${f.env.sig.slice(1)}`;
			ws.send(JSON.stringify(f));
		});
		try {
			await waitFor(() => forged.isOnline("nova"), "the forger sees NOVA");
			const bad = await loginCommand(forged, { action: "start" });
			assert.equal(bad.ok, false, "a bad signature is refused");
		} finally {
			ws.close();
		}
		await sleep(300);
		assert.equal(await loginStarts(w, "nova"), 0, "no login started");
		const d = await ownerDevice(w);
		const ok = await loginCommand(d, { action: "start" });
		assert.equal(ok.ok, true, ok.error ?? "");
		assert.match(
			(ok.result as { url?: string } | undefined)?.url ?? "",
			/^https:\/\/claude\.ai\/oauth\/authorize\?fake=\d+$/,
		);
		assert.equal(await loginStarts(w, "nova"), 1, "the paired device's one");
		await loginCommand(d, { action: "cancel" });
	});

	test("the Rho offline: its card says offline and its last known login, and Log in cannot be pressed [FOX-105 AC8]", async () => {
		const exp = Date.now() + 12 * DAY;
		const w = await cardWorld({ creds: { rho: { expiresAt: exp } } });
		await bringUp(w, "nova");
		await bringUp(w, "rho");
		const page = await pairedNovaPage(w);
		await cardsTab(page);
		const rho = cardOf(page, "rho");
		await showsText(
			rho.locator(".agent-login"),
			`Logged in · max · until ${until(exp)}`,
			"the Rho's login while online",
		);
		await takeDown(w, "rho");
		await showsText(
			rho.locator(".runner-online"),
			"offline",
			"the Rho offline",
		);
		await showsText(
			rho.locator(".agent-login"),
			`Logged in · max · until ${until(exp)} (last known)`,
			"the last known login",
		);
		assert.equal(await rho.locator("button.login").isDisabled(), true);
	});

	test("NOVA with a turn running: Log in again asks first with the number of jobs; Cancel starts nothing, Log in anyway starts the login [FOX-105 AC9]", async () => {
		const w = await cardWorld();
		await bringUp(w, "nova");
		const d = await ownerDevice(w);
		const ack = await d.command(
			"session.create",
			{ cwd: REL, prompt: "SLEEP 20000" },
			undefined,
			"nova",
		);
		assert.equal(ack.ok, true, ack.error ?? "");
		await sleep(500);
		const page = await pairedNovaPage(w);
		await cardsTab(page);
		const nova = cardOf(page, "nova");
		await nova.locator("button.login").click();
		const confirm = nova.locator("div.login-confirm");
		await showsText(
			confirm,
			/1 job running on NOVA/,
			"the confirm with one job",
		);
		await button(confirm, "Cancel").click();
		await sleep(500);
		assert.equal(await nova.locator("div.login-flow").count(), 0, "no flow");
		assert.equal(await loginStarts(w, "nova"), 0, "no login started");
		await nova.locator("button.login").click();
		await button(nova.locator("div.login-confirm"), "Log in anyway").click();
		await nova.locator("div.login-flow a.login-url").waitFor({ timeout: 5000 });
		assert.equal(await loginStarts(w, "nova"), 1, "started after the confirm");
	});

	test("Add runner shows the install steps and the pending list; a new runner shows there with its code and its name prefilled, and once approved it has a card of its own next to the Rho's (FOX-106) [FOX-105 AC10]", async () => {
		const w = await cardWorld();
		await bringUp(w, "nova");
		await bringUp(w, "rho");
		const page = await pairedNovaPage(w);
		await cardsTab(page);
		const pane = runnersPane(page);
		const panel = pane.locator("div.add-runner-panel");
		const add = pane.locator("button.add-runner");
		assert.equal(await textOf(add), "Add runner");
		assert.equal(await panel.getAttribute("hidden"), "", "closed at first");
		await add.click();
		await waitFor(
			async () => (await panel.getAttribute("hidden")) === null,
			"opened",
		);
		assert.ok(
			(await panel.locator("ol.install-steps li").count()) > 0,
			"install steps",
		);
		await add.click();
		await waitFor(
			async () => (await panel.getAttribute("hidden")) !== null,
			"closed",
		);
		const listed = async () =>
			(await (
				await fetch(`${w.http}/admin/api/runners`, {
					headers: await ownerHeaders(),
				})
			).json()) as {
				pending: { name?: string; code: string }[];
				paired: { id: RunnerId; code: string; name: string }[];
			};
		const oldRho = (await listed()).paired.find((p) => p.id === "rho");
		assert.ok(oldRho);
		const spare = {
			configDir: join(w.dir, "spare-config"),
			stateDir: join(w.dir, "spare"),
		};
		await mkdir(spare.configDir, { recursive: true, mode: 0o700 });
		await mkdir(spare.stateDir, { recursive: true, mode: 0o700 });
		const r = cardRunner(w, "rho", { paths: spare, name: "box-two" });
		await r.start();
		try {
			const code = (
				await waitFor(
					async () =>
						(await listed()).pending.find((p) => p.name === "box-two"),
					"box-two pending",
				)
			).code;
			await waitFor(
				async () => (await panel.getAttribute("hidden")) === null,
				"the panel opens by itself for a waiting runner",
				5000,
			);
			const row = panel.locator("li.runner.pending").filter({ hasText: code });
			await row.waitFor({ timeout: 5000 });
			assert.equal(await textOf(row.locator(".runner-code")), code);
			// FOX-106: no role; the name is prefilled, nobody is replaced.
			assert.equal(await row.locator("select").count(), 0);
			assert.equal(
				await row.locator("input[name=name]").inputValue(),
				"box-two",
			);
			await button(row, "Approve").click();
			const box = await waitFor(
				async () => (await listed()).paired.find((p) => p.name === "box-two"),
				"box-two approved",
			);
			await showsText(
				cardOf(page, box.id).locator(".runner-code"),
				code,
				"box-two has a card of its own",
			);
			await showsText(
				cardOf(page, "rho").locator(".runner-code"),
				oldRho.code,
				"the Rho keeps its card",
			);
		} finally {
			await r.stop();
		}
	});
});

/** The max concurrent tickets a card's box shows. */
function card2Limit(page: Page, role: RunnerId) {
	return cardOf(page, role)
		.locator("input[name=limit]")
		.inputValue({ timeout: 5000 });
}
