/**
 * FOX-165 end to end: a runner card's modal Details dialog keeps a typed,
 * unsaved value when the runner goes offline. One hub (hub.db file) with a
 * NOVA and a Rho runner online, each with its own home, clone and claude
 * config dir. The page is paired with NOVA.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	type Repo,
	type RunnerId,
	type SigningKey,
} from "@fox/shared";
import type { Locator, Page } from "playwright";
import type { Relay } from "../../hub/src/relay.ts";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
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
import { startHub, type TestHub } from "./fixtures/hub.ts";
import { git, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const DAY = 86_400_000;
const REL = "work/fox";
const LIVE = ["nova", "rho"] as const;

let tmp: string;
const repos: Repo[] = [{ name: "fox", path: REL }];
let deviceKey: SigningKey;
let web: Awaited<ReturnType<typeof webDirs>>;
let hub: TestHub;
let relay: Relay;
let runners: RunnerStore;
const paths = {} as Record<RunnerId, RunnerPaths>;
const homes = {} as Record<RunnerId, string>;
const claudeDirs = {} as Record<RunnerId, string>;
const live: Partial<Record<RunnerId, Runner>> = {};
let page: Page;

const runnerHeaders = async () => ({
	"Cf-Access-Jwt-Assertion": await jwt(
		{ common_name: "runner.access" },
		"aud-runner",
	),
});

async function upRunner(role: RunnerId) {
	const r = new Runner({
		paths: paths[role],
		repos,
		home: homes[role],
		hubUrl: `${hub.http.replace(/^http:/, "ws:")}/runner/ws`,
		hubHeaders: runnerHeaders,
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: (m) => {
			if (process.env.FOX_E2E_LOG) console.error(`[${role}] ${m}`);
		},
		selfCheckIntervalMs: 150,
		claudeConfigDir: claudeDirs[role],
	} as ConstructorParameters<typeof Runner>[0]);
	await r.start();
	live[role] = r;
	await waitFor(
		() => relay.runnerState(role).autoStart !== undefined,
		`${role} online and reported`,
	);
}

async function downRunner(role: RunnerId) {
	await live[role]?.stop();
	delete live[role];
	await waitFor(() => !relay.runnerState(role).online, `${role} offline`);
}

const openTab = (p: Page, name: string) =>
	p.locator("nav.tabs").getByRole("button", { name, exact: true }).click();
const pane = (p: Page) => p.locator("fox-app main > fox-runners");
const cardOf = (p: Page, role: RunnerId) =>
	pane(p).locator(`article.runner-card[data-runner="${role}"]`);
async function cardsTab(p: Page) {
	await openTab(p, "Runners");
	for (const r of LIVE) await cardOf(p, r).waitFor({ timeout: 5000 });
}
/** How many elements `l` matches are visible. */
const visibleCount = (l: Locator) =>
	l.evaluateAll((els) => els.filter((e) => e.checkVisibility()).length);
const textOf = async (l: Locator) =>
	((await l.textContent()) ?? "").replace(/\s+/g, " ").trim();

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-card-dialog-"));
	const up = join(tmp, "up");
	await mkdir(up, { recursive: true });
	git(up, "init", "-q", "-b", "main");
	git(up, "config", "user.email", "t@example.invalid");
	git(up, "config", "user.name", "t");
	await writeFile(join(up, "a.txt"), "a\n");
	git(up, "add", ".");
	git(up, "commit", "-qm", "init");
	deviceKey = await generateSigningKey();
	web = await webDirs();
	await buildWeb(web);
	runners = new RunnerStore(join(tmp, "hub.db"));
	for (const role of LIVE) {
		const p = {
			configDir: join(tmp, `${role}-config`),
			stateDir: join(tmp, role),
		};
		paths[role] = p;
		await mkdir(p.configDir, { recursive: true, mode: 0o700 });
		await mkdir(p.stateDir, { recursive: true, mode: 0o700 });
		const name = role === "nova" ? "NOVA" : "Rho";
		runners.add((await loadOrCreateRunnerKey(p.configDir)).pub, name, role);
	}
	for (const role of LIVE) {
		homes[role] = join(tmp, `${role}-home`);
		claudeDirs[role] = join(tmp, `${role}-claude`);
		await mkdir(claudeDirs[role], { recursive: true, mode: 0o700 });
		await writeFile(
			join(paths[role].configDir, "devices.json"),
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
		await writeFile(
			join(claudeDirs[role], ".credentials.json"),
			JSON.stringify({
				claudeAiOauth: {
					accessToken: "fake-access",
					refreshToken: "fake-refresh",
					expiresAt: Date.now() + 8 * 3_600_000,
					refreshTokenExpiresAt: Date.now() + 30 * DAY,
					subscriptionType: "max",
				},
			}),
			{ mode: 0o600 },
		);
		const clone = join(homes[role], REL);
		await mkdir(join(homes[role], "work"), { recursive: true });
		execFileSync("git", ["clone", "-q", "-o", "fox-sync", up, clone]);
	}
	runners.setLimits({ nova: 3, rho: 1 });
	const tickets = new TicketStore(join(tmp, "hub.db"), undefined, repos);
	hub = await startHub({ web, tickets, runners, repos, scheduleMs: 100 });
	relay = hub.relay;
	for (const role of LIVE) await upRunner(role);
	const a = await openAdmin(hub.http, ownerHeaders);
	page = a.page;
	await pairInPage(page, controlSocket(paths.nova), "Playwright", "nova");
	await page.locator("nav.tabs").waitFor({ state: "visible" });
});

after(async () => {
	for (const r of Object.values(live)) await r?.stop();
	hub?.made.close();
	hub?.server.close();
	await closeBrowser();
	if (!process.env.FOX_KEEP) await rm(tmp, { recursive: true, force: true });
	await rm(web.distDir, { recursive: true, force: true });
});

describe("Runner cards with a Details dialog (FOX-165)", () => {
	test("with the dialog open and an unsaved Max concurrent tickets, the Rho going offline shows on the card and the dialog, and the box keeps its value [FOX-165 AC3]", async () => {
		await page.setViewportSize({ width: 1400, height: 900 });
		await cardsTab(page);
		const d = await runnerDetails(cardOf(page, "rho"));
		const box = d.locator("input[name=limit]");
		await box.fill("5");
		assert.equal(
			await visibleCount(
				d.getByRole("button", { name: "Pair with this browser" }),
			),
			1,
			"pairable while online",
		);
		try {
			await downRunner("rho");
			await waitFor(
				async () =>
					(await textOf(cardOf(page, "rho").locator(".runner-online"))) ===
					"offline",
				"the card says offline",
				5000,
			);
			await waitFor(
				async () =>
					(await visibleCount(
						d.getByRole("button", { name: "Pair with this browser" }),
					)) === 0,
				"the dialog follows: no pairing with an offline runner",
				5000,
			);
			assert.match(await textOf(d), /offline/, "the dialog says offline");
			assert.equal(await d.isVisible(), true, "the dialog stays open");
			assert.equal(await box.inputValue(), "5", "the typed value stays");
		} finally {
			await page.keyboard.press("Escape");
			if (!live.rho) await upRunner("rho");
		}
	});
});
