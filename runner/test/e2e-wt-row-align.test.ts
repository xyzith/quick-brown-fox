/**
 * FOX-94 end to end: in the ticket detail's `.wt-row` rows the controls
 * line up at desktop width. The 開工 row (補充指示 input, 開工於 select in
 * its <fox-field>, 開工 button) and the 前提工單 row (input in its
 * <fox-field>, 更新前提 button) share their top and bottom edges, and the
 * 「等 FOX-N 完成」 hint is vertically centred on 開工. One hub with the
 * ticket store and web build, a NOVA runner with the fake claude
 * (auto-start off), one page paired with it; tickets are put in place
 * through the TicketStore and the 工單 tab reloaded.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	type Repo,
	type SigningKey,
	signAuthorization,
} from "@fox/shared";
import type { Locator, Page } from "playwright";
import { loadConfig } from "../../hub/src/config.ts";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, OWNER, ownerHeaders, TEAM } from "./fixtures/access.ts";
import { buildWeb, closeBrowser, webDirs } from "./fixtures/browser.ts";
import { startHub, type TestHub } from "./fixtures/hub.ts";
import {
	button,
	ticketDetail as detail,
	openTicket,
	pairedPage,
	type TicketsPage,
} from "./fixtures/tickets-ui.ts";
import { gitRepo, sleep } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);

let tmp: string;
let repo: string;
let tickets: TicketStore;
let server: TestHub["server"] | undefined;
let made: TestHub["made"] | undefined;
let runner: Runner | undefined;
let http: string;
let paths: RunnerPaths;
let admin: TicketsPage | undefined;
const adminPage = pairedPage(
	() => http,
	ownerHeaders,
	() => controlSocket(paths),
);
let web: Awaited<ReturnType<typeof webDirs>> | undefined;

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-wt-row-align-"));
	repo = await gitRepo(join(tmp, "repo"));
	const repos: Repo[] = [{ name: repo, path: repo }];
	const config = loadConfig({
		OWNER_EMAILS: OWNER,
		ACCESS_TEAM_DOMAIN: TEAM,
		ACCESS_AUD_HUB: "aud-hub",
		ACCESS_AUD_ADMIN: "aud-admin",
		ACCESS_AUD_RUNNER: "aud-runner",
	});
	const runnerStore = new RunnerStore(join(tmp, "hub.db"));
	tickets = new TicketStore(join(tmp, "tickets.db"), undefined, repos);
	web = await webDirs();
	const built = buildWeb(web);
	const hub = await startHub({
		config,
		web,
		runners: runnerStore,
		tickets,
		repos,
		log: () => {},
	});
	server = hub.server;
	made = hub.made;
	http = hub.http;

	paths = {
		configDir: join(tmp, "config"),
		stateDir: join(tmp, "state"),
	};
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
		hubUrl: `${hub.base}/runner/ws`,
		hubHeaders: async () => ({
			"Cf-Access-Jwt-Assertion": await jwt(
				{ common_name: "fox.access" },
				"aud-runner",
			),
		}),
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: () => {},
		selfCheckIntervalMs: 60_000,
	});
	await runner.start();
	await built;
});

after(async () => {
	await admin?.context.close();
	await closeBrowser();
	await runner?.stop();
	made?.close();
	server?.close();
	if (tmp) await rm(tmp, { recursive: true, force: true });
	if (web) await rm(web.distDir, { recursive: true, force: true });
});

/** A browser test at desktop width: without Chromium it fails with the install command. */
const btest = (name: string, fn: (page: Page) => Promise<void>) =>
	test(name, async () => {
		admin = await adminPage();
		admin.page.setDefaultTimeout(10_000);
		admin.errors.length = 0;
		await admin.page.setViewportSize({ width: 1280, height: 800 });
		await fn(admin.page);
		await sleep(100);
		assert.deepEqual(admin.errors, []);
	});

// ---- tickets ----

const draft = (title: string) =>
	tickets.create(
		{
			title,
			repo,
			story: `身為擁有者，我想要${title}。`,
			acceptance: [`Given ${title}, When 看, Then 有`],
		},
		"user",
	).id;

/** A ticket moved to ready by a signed approval (no ranOn: 開工於 shows). */
async function ready(title: string, dependsOn: number[] = []) {
	const id = draft(title);
	if (dependsOn.length) tickets.setDependsOn(id, dependsOn, "user");
	const t = tickets.get(id);
	assert.ok(t);
	tickets.setStatusByUser(
		id,
		"ready",
		undefined,
		await signAuthorization(await generateSigningKey(), t),
	);
	return id;
}

// ---- measuring ----

type Box = { top: number; bottom: number; height: number; center: number };
const r1 = (n: number) => Math.round(n * 10) / 10;
/**
 * An element's box, or with `text` the box of its text (a Range over it),
 * not its maybe stretched box.
 */
const box = (l: Locator, text = false): Promise<Box> =>
	l.evaluate((e, text) => {
		let r = e.getBoundingClientRect();
		if (text) {
			const range = document.createRange();
			range.selectNodeContents(e);
			r = range.getBoundingClientRect();
		}
		return {
			top: r.top,
			bottom: r.bottom,
			height: r.height,
			center: r.top + r.height / 2,
		};
	}, text);
const show = (b: Box) =>
	`top ${r1(b.top)} bottom ${r1(b.bottom)} height ${r1(b.height)} center ${r1(b.center)}`;

/** Every pair of `boxes` has top and bottom within 1px of each other. */
function sameEdges(boxes: Record<string, Box>) {
	const names = Object.keys(boxes);
	const all = names.map((n) => `${n}: ${show(boxes[n])}`).join("; ");
	for (let i = 0; i < names.length; i++)
		for (let j = i + 1; j < names.length; j++) {
			const a = boxes[names[i]];
			const b = boxes[names[j]];
			const dt = Math.abs(a.top - b.top);
			const db = Math.abs(a.bottom - b.bottom);
			assert.ok(
				dt <= 1 && db <= 1,
				`${names[i]} vs ${names[j]}: top diff ${r1(dt)}, bottom diff ${r1(db)} (want ≤ 1); ${all}`,
			);
		}
}

const startRow = (page: Page) =>
	detail(page)
		.locator("div.wt-row")
		.filter({ has: page.locator('input[name="extra"]') });
/** The start row's 開工 (its accessible name may carry an icon's label). */
const startButton = (row: Locator) =>
	row.locator('button.primary[type="submit"]', { hasText: "Start" });

// ---- tests ----

btest(
	"start row controls share top and bottom edges [FOX-94 AC1]",
	async (page) => {
		const id = await ready("開工列對齊");
		await openTicket(page, id);
		const row = startRow(page);
		const go = startButton(row);
		const extra = row.locator('input[name="extra"]');
		const picker = row.getByLabel("Start on");
		await go.waitFor();
		await extra.waitFor();
		await picker.waitFor();
		assert.equal(
			await picker.evaluate((e) => e.tagName.toLowerCase()),
			"select",
			"開工於 is a select",
		);
		sameEdges({
			開工: await box(go),
			補充指示: await box(extra),
			開工於: await box(picker),
		});
	},
);

btest(
	"depends row button lines up with its input [FOX-94 AC2]",
	async (page) => {
		const id = draft("前提列對齊");
		await openTicket(page, id);
		const save = button(detail(page), "Update");
		const input = detail(page).getByLabel("Depends on");
		await save.waitFor();
		await input.waitFor();
		assert.equal(
			await input.evaluate((e) => (e as HTMLInputElement).name),
			"depends",
			"前提工單 is the depends input",
		);
		sameEdges({ 更新前提: await box(save), 前提工單: await box(input) });
	},
);

btest(
	"waiting hint is centered on the start button [FOX-94 AC3]",
	async (page) => {
		const dep = draft("還沒做完的前提");
		const id = await ready("等前提的工單", [dep]);
		await openTicket(page, id);
		const row = startRow(page);
		const go = startButton(row);
		await go.waitFor();
		assert.equal(await go.isDisabled(), true, "開工 is off while waiting");
		const hint = row
			.locator("span", { hasText: `Waiting for FOX-${dep} to be done` })
			.last();
		await hint.waitFor();
		const g = await box(go);
		const h = await box(hint, true);
		const dc = Math.abs(g.center - h.center);
		assert.ok(
			dc <= 2,
			`hint vs 開工: center diff ${r1(dc)} (want ≤ 2); 開工: ${show(g)}; hint text: ${show(h)}; hint box: ${show(await box(hint))}`,
		);
	},
);
