/**
 * FOX-44 end to end: the owner's runner order (Runner tab, kept in the
 * hub), browser commands routed by it (a new session to the first runner
 * online, a session's own commands to the runner it is on, a clear error
 * when none can take it), planners on the Rho (any session there since
 * FOX-59, see e2e-uniform), and the NOVA / Rho mark on every session. One hub with both slots, a NOVA and a Rho runner (fake
 * claude; the Rho's devices.json copied from NOVA), a DeviceClient and one
 * page in headless Chromium, paired with NOVA in `before`.
 *
 * The page's repo picker shows the hub's list (/admin/api/repos); hub and
 * runners share one made-up list of absolute temp dirs (the same on both
 * runners).
 */

import assert from "node:assert/strict";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	type Repo,
	type RunnerId,
	type SigningKey,
	signEnvelope,
} from "@fox/shared";
import type { Page } from "playwright";
import WebSocket from "ws";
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
	dragGrip,
	webDirs,
} from "./fixtures/browser.ts";
import { startHub, type TestHub } from "./fixtures/hub.ts";
import { namedRepos } from "./fixtures/repos.ts";
import { pairedPage } from "./fixtures/tickets-ui.ts";
import { runnerCli, waitFor } from "./fixtures/util.ts";

const named = namedRepos();
const REPOS = named.repos;

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const FOX = REPOS.find((r) => r.name === "fox") as Repo;
const _OTHER = REPOS.find((r) => r.name === "other-repo") as Repo;

let tmp: string;
let http: string;
let server: TestHub["server"];
let made: TestHub["made"];
let tickets: TicketStore;
const runners = new RunnerStore(":memory:");
let deviceKey: SigningKey;
let device: DeviceClient;
let novaPaths: RunnerPaths;
let rhoPaths: RunnerPaths;
let novaCwd: string;
let repos: Repo[];
let nova: Runner | undefined;
let rho: Runner | undefined;
let web: Awaited<ReturnType<typeof webDirs>>;

function makeRunner(role: RunnerId) {
	return new Runner({
		paths: role === "rho" ? rhoPaths : novaPaths,
		repos,
		hubUrl: `${http.replace(/^http:/, "ws:")}/runner/ws`,
		hubHeaders: async () => ({
			"Cf-Access-Jwt-Assertion": await jwt(
				{ common_name: "fox" },
				"aud-runner",
			),
		}),
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: () => {},
		replacedDelayMs: 500,
	});
}
async function novaUp() {
	if (nova) return nova;
	nova = makeRunner("nova");
	await nova.start();
	await waitFor(() => device.isOnline("nova"), "browser sees NOVA online");
	return nova;
}
async function novaDown() {
	if (!nova) return;
	await nova.stop();
	nova = undefined;
	await waitFor(() => !device.isOnline("nova"), "browser sees NOVA offline");
}
async function rhoUp() {
	if (rho) return rho;
	rho = makeRunner("rho");
	await rho.start();
	await waitFor(
		() => device.runner("rho")?.online,
		"browser sees the Rho online",
	);
	return rho;
}
async function rhoDown() {
	if (!rho) return;
	await rho.stop();
	rho = undefined;
	await waitFor(
		() => device.runner("rho")?.online === false,
		"browser sees Rho offline",
	);
}

/** Session ids a runner holds (a dir is made before claude spawns). */
const sessionsOn = async (p: RunnerPaths) =>
	readdir(join(p.stateDir, "sessions")).catch(() => [] as string[]);

/** The first line of a session's out.jsonl (the fake claude's init). */
async function initOf(p: RunnerPaths, sid: string) {
	return waitFor(async () => {
		const out = await readFile(
			join(p.stateDir, "sessions", sid, "out.jsonl"),
			"utf8",
		).catch(() => "");
		if (!out) return undefined;
		return JSON.parse(out.split("\n")[0]) as {
			argv: string[];
			foxEnv: Record<string, string>;
		};
	}, `init line of ${sid}`);
}

async function setOrder(order: RunnerId[]) {
	const r = await fetch(`${http}/admin/api/runners/order`, {
		method: "PUT",
		headers: {
			...(await ownerHeaders()),
			"X-Fox": "1",
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ order }),
	});
	assert.equal(r.status, 200, await r.text());
	// The browsers have the hub's new pick (the test's device stands in for the page).
	const first = order.find((id) =>
		id === "nova" ? device.isOnline("nova") : device.runner("rho")?.online,
	);
	if (first) await waitFor(() => device.pick === first, `pick ${first}`);
}
async function getOrder(): Promise<RunnerId[]> {
	const r = await fetch(`${http}/admin/api/runners`, {
		headers: await ownerHeaders(),
	});
	return ((await r.json()) as { order: RunnerId[] }).order;
}

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-fallback-"));
	novaCwd = join(tmp, "nova-work");
	await mkdir(novaCwd, { recursive: true });
	// Absolute entries: the same dir for both runners.
	repos = REPOS;
	tickets = new TicketStore(join(tmp, "hub.db"), undefined, repos);
	web = await webDirs();
	await buildWeb(web);
	const hub = await startHub({
		web,
		tickets,
		runners,
		repos,
		scheduleMs: 60_000,
	});
	server = hub.server;
	made = hub.made;
	http = hub.http;

	deviceKey = await generateSigningKey();
	novaPaths = {
		configDir: join(tmp, "nova-config"),
		stateDir: join(tmp, "nova-state"),
	};
	rhoPaths = {
		configDir: join(tmp, "rho-config"),
		stateDir: join(tmp, "rho-state"),
	};
	for (const p of [novaPaths, rhoPaths]) {
		await mkdir(p.configDir, { recursive: true, mode: 0o700 });
		await mkdir(p.stateDir, { recursive: true, mode: 0o700 });
	}
	runners.add(
		(await loadOrCreateRunnerKey(novaPaths.configDir)).pub,
		"NOVA",
		"nova",
	);
	runners.add(
		(await loadOrCreateRunnerKey(rhoPaths.configDir)).pub,
		"Rho",
		"rho",
	);
	const n = makeRunner("nova");
	nova = n;
	await n.start();
	// The page pairs with NOVA (its devices.json gets the page's key too).
	await page();
	// The test's own device, as if paired too; then the owner copies
	// devices.json to the Rho.
	const devices = JSON.parse(
		await readFile(join(novaPaths.configDir, "devices.json"), "utf8").catch(
			() => "[]",
		),
	) as unknown[];
	devices.push({
		kid: deviceKey.kid,
		pub: deviceKey.pub,
		name: "test",
		pairedAt: "x",
	});
	for (const p of [novaPaths, rhoPaths])
		await writeFile(
			join(p.configDir, "devices.json"),
			JSON.stringify(devices),
			{
				mode: 0o600,
			},
		);
	await n.stop();
	nova = undefined;
	device = await DeviceClient.connect(
		`${http.replace(/^http:/, "ws:")}/admin/ws`,
		await ownerHeaders(),
		deviceKey,
		[{ id: "nova", pub: n.pub }],
	);
	await novaUp();
	await rhoUp();
	// The page re-reads its runner list once both are up.
	const p = await page();
	await p.reload();
	await p.locator("nav.tabs").waitFor({ state: "visible" });
});

after(() => named.remove());
after(async () => {
	await closeBrowser();
	device?.close();
	await nova?.stop();
	await rho?.stop();
	made?.close();
	server?.close();
	await rm(tmp, { recursive: true, force: true });
	if (web) await rm(web.distDir, { recursive: true, force: true });
});

const paired = pairedPage(
	() => http,
	ownerHeaders,
	() => controlSocket(novaPaths),
);
const page = async () => (await paired()).page;

const chat = (p: Page) => p.locator("fox-app main > fox-chat");
const pane = (p: Page) => chat(p).locator("section.pane.chat");
const row = (p: Page, id: string) =>
	chat(p).locator(`button.session[data-session="${id}"]`);
const items = (p: Page) => pane(p).locator(".items");
const toast = (p: Page) => chat(p).locator("fox-toast .text");
async function toTab(p: Page, name: string) {
	await p
		.locator("nav.tabs")
		.getByRole("button", { name, exact: true })
		.click();
}
/** 新對話 in the page: repo by name, mode value, first message. */
async function newSession(
	p: Page,
	repo: string,
	mode: "plain" | "manager" | "planner",
	text: string,
) {
	await toTab(p, "Chat");
	await chat(p).getByRole("button", { name: "+ New chat" }).click();
	const form = chat(p).locator("section.pane.new");
	await form.getByLabel("Directory").selectOption({ label: repo });
	await form.getByLabel("Mode").selectOption(mode);
	await form.getByLabel("Prompt").fill(text);
	await form.getByRole("button", { name: "Start" }).click();
}
/** The session whose title is `text`, once the page shows its pane. */
async function openedAs(p: Page, text: string) {
	await pane(p).locator(".chat-head strong", { hasText: text }).waitFor();
	return waitFor(
		() =>
			p.evaluate(() => location.hash.match(/^#\/chat\/(.+)$/)?.[1] ?? false),
		"the session's route",
	);
}
/** The runner names on the Runner tab's cards, in the order shown (FOX-165). */
const orderShown = (p: Page) =>
	p
		.locator("fox-runners article.runner-card > div.runner-head > strong")
		.allTextContents();
const cardOf = (p: Page, id: string) =>
	p.locator(`fox-runners article.runner-card[data-runner="${id}"]`);

const btest = (name: string, fn: (p: Page) => Promise<void>) =>
	test(name, { timeout: 120_000 }, async () => fn(await page()));

describe("runner order and session fallback (FOX-44)", () => {
	btest(
		"Runner tab: NOVA → Rho by default; dragging Rho above NOVA is kept by the hub and shown so after a reload [FOX-44 AC2]",
		async (p) => {
			assert.deepEqual(await getOrder(), ["nova", "rho"], "default order");
			await toTab(p, "Runners");
			await waitFor(
				async () => (await orderShown(p)).join() === "NOVA,Rho",
				"default order shown",
			);
			// Rho's grip, dragged with the mouse onto NOVA's card's top (FOX-165).
			await dragGrip(p, cardOf(p, "rho"), cardOf(p, "nova"));
			await waitFor(
				async () => (await getOrder()).join() === "rho,nova",
				"the hub keeps Rho → NOVA",
			);
			await p.reload();
			await p.locator("nav.tabs").waitFor({ state: "visible" });
			await toTab(p, "Runners");
			await waitFor(
				async () => (await orderShown(p)).join() === "Rho,NOVA",
				"Rho → NOVA after a reload",
			);
			// The keyboard does the same: ↓ on the focused Rho card.
			const rhoRow = cardOf(p, "rho");
			await rhoRow.focus();
			await rhoRow.press("ArrowDown");
			await waitFor(
				async () => (await getOrder()).join() === "nova,rho",
				"the hub keeps NOVA → Rho again",
			);
			assert.equal(
				await rhoRow.evaluate((e) => e === document.activeElement),
				true,
				"the moved card keeps the focus",
			);
		},
	);

	btest(
		"Rho → NOVA with both online: a new planner runs on the Rho; back to NOVA → Rho (NOVA auto-start paused) the next one runs on NOVA [FOX-44 AC4]",
		async (p) => {
			await novaUp();
			await rhoUp();
			await setOrder(["rho", "nova"]);
			await newSession(p, "fox", "planner", "AC4 規劃一");
			const first = await openedAs(p, "AC4 規劃一");
			assert.ok((await sessionsOn(rhoPaths)).includes(first), "on the Rho");
			assert.ok(!(await sessionsOn(novaPaths)).includes(first));
			await items(p)
				.locator(".msg.assistant", { hasText: "echo: AC4 規劃一" })
				.waitFor();

			await setOrder(["nova", "rho"]);
			const off = await device.command(
				"runner.autostart",
				{ on: false },
				undefined,
				"nova",
			);
			assert.equal(off.ok, true, off.error ?? "");
			try {
				await newSession(p, "fox", "planner", "AC4 規劃二");
				const second = await openedAs(p, "AC4 規劃二");
				assert.ok((await sessionsOn(novaPaths)).includes(second), "on NOVA");
				assert.ok(!(await sessionsOn(rhoPaths)).includes(second));
			} finally {
				await device.command(
					"runner.autostart",
					{ on: true },
					undefined,
					"nova",
				);
			}
		},
	);

	let rhoPlanner = "";

	btest(
		"NOVA → Rho, NOVA offline, Rho online: a planner starts on the Rho, talks, answers AskUserQuestion, and its ticket draft create / update reach the hub [FOX-44 AC3]",
		async (p) => {
			await setOrder(["nova", "rho"]);
			await rhoUp();
			await novaDown();
			await newSession(p, "fox", "planner", "AC3 規劃");
			const id = await openedAs(p, "AC3 規劃");
			rhoPlanner = id;
			assert.ok((await sessionsOn(rhoPaths)).includes(id), "on the Rho");
			const init = await initOf(rhoPaths, id);
			// It reads the repo where the list puts it on the Rho.
			assert.equal(init.argv[init.argv.indexOf("--add-dir") + 1], FOX.path);
			await items(p)
				.locator(".msg.assistant", { hasText: "echo: AC3 規劃" })
				.waitFor();

			await pane(p).locator(".composer textarea").fill("第二句");
			await pane(p).getByRole("button", { name: "Send" }).click();
			await items(p)
				.locator(".msg.assistant", { hasText: "echo: 第二句" })
				.waitFor();

			await pane(p).locator(".composer textarea").fill("ASK");
			await pane(p).getByRole("button", { name: "Send" }).click();
			const card = items(p).locator("fox-ask-card");
			await card.waitFor();
			await card.locator('input[value="Blue"]').check();
			await card.getByRole("button", { name: "Send" }).click();
			await card.getByText("Claude asks · Answered").waitFor();
			await items(p).locator(".msg.assistant", { hasText: /Blue$/ }).waitFor();

			const env = init.foxEnv;
			const made = await runnerCli(env, [
				"ticket",
				"draft",
				"create",
				"--title",
				"Rho 上規劃的工單",
				"--story",
				"身為擁有者，我想要在 Rho 上規劃。",
				"--criterion",
				"能用",
			]);
			assert.equal(made.code, 0, made.stderr);
			const draft = tickets.list().find((t) => t.title === "Rho 上規劃的工單");
			assert.ok(draft, "draft in the hub");
			assert.equal(draft.status, "draft");
			assert.equal(draft.repo, "fox", "its repo by name (FOX-59)");
			const upd = await runnerCli(env, [
				"ticket",
				"draft",
				"update",
				String(draft.id),
				"--title",
				"Rho 上規劃的工單（改）",
			]);
			assert.equal(upd.code, 0, upd.stderr);
			assert.equal(tickets.get(draft.id)?.title, "Rho 上規劃的工單（改）");
		},
	);

	btest(
		"the Rho's planner, NOVA back online: a message goes to the Rho and its reply shows; the list has both runners' sessions [FOX-44 AC5]",
		async (p) => {
			assert.ok(rhoPlanner, "the (#44 AC3) planner");
			await rhoUp();
			await novaUp();
			const a = await device.command("session.create", {
				cwd: novaCwd,
				prompt: "AC5 NOVA 對話",
			});
			assert.equal(a.ok, true, a.error ?? "");
			const novaSid = (a.result as { sessionId: string }).sessionId;
			await toTab(p, "Chat");
			await row(p, novaSid).waitFor();
			await row(p, rhoPlanner).waitFor();
			await row(p, rhoPlanner).click();
			await pane(p).locator(".composer textarea").fill("AC5 回來了");
			await pane(p).getByRole("button", { name: "Send" }).click();
			await items(p)
				.locator(".msg.assistant", { hasText: "echo: AC5 回來了" })
				.waitFor();
			const out = await readFile(
				join(rhoPaths.stateDir, "sessions", rhoPlanner, "out.jsonl"),
				"utf8",
			);
			assert.match(out, /echo: AC5 回來了/, "the Rho ran it");
			assert.ok(!(await sessionsOn(novaPaths)).includes(rhoPlanner));
		},
	);

	btest(
		"sessions on NOVA and on the Rho: each list row and the open session say NOVA or Rho [FOX-44 AC6]",
		async (p) => {
			await novaUp();
			await rhoUp();
			await toTab(p, "Chat");
			const onNova = await sessionsOn(novaPaths);
			const onRho = await sessionsOn(rhoPaths);
			assert.ok(onNova.length && onRho.length);
			for (const [ids, label] of [
				[onNova, "NOVA"],
				[onRho, "Rho"],
			] as const)
				for (const id of ids) {
					const r = row(p, id);
					if (!(await r.count())) continue; // archived / hidden by a filter
					assert.equal(
						await r.locator(".sub > fox-tag").first().textContent(),
						label,
						`row ${id}`,
					);
				}
			await row(p, onRho[0]).waitFor();
			await row(p, onRho[0]).click();
			await waitFor(
				async () =>
					(await pane(p).locator(".chat-head > fox-tag").textContent()) ===
					"Rho",
				"open Rho session marked Rho",
			);
			await row(p, onNova[0]).click();
			await waitFor(
				async () =>
					(await pane(p).locator(".chat-head > fox-tag").textContent()) ===
					"NOVA",
				"open NOVA session marked NOVA",
			);
		},
	);

	btest(
		"every runner offline: a new session and a message to an open session both show 「沒有可用的 runner」 at once [FOX-44 AC1]",
		async (p) => {
			await novaUp();
			const a = await device.command("session.create", {
				cwd: novaCwd,
				prompt: "AC1 對話",
			});
			assert.equal(a.ok, true, a.error ?? "");
			const sid = (a.result as { sessionId: string }).sessionId;
			await toTab(p, "Chat");
			await row(p, sid).click();
			await pane(p)
				.locator(".chat-head strong", { hasText: "AC1 對話" })
				.waitFor();
			await novaDown();
			await rhoDown();

			// The protocol: refused by the hub, no 30s timeout.
			const t0 = Date.now();
			const ack = await device.command("session.send", {
				sessionId: sid,
				text: "hi",
			});
			assert.equal(ack.ok, false);
			assert.match(ack.error ?? "", /No runner available/);
			assert.ok(Date.now() - t0 < 3000, "answered at once");

			await pane(p).locator(".composer textarea").fill("AC1 送出");
			await pane(p).getByRole("button", { name: "Send" }).click();
			await toast(p)
				.filter({ hasText: "No runner available" })
				.waitFor({ timeout: 3000 });

			await chat(p).getByRole("button", { name: "+ New chat" }).click();
			const form = chat(p).locator("section.pane.new");
			await form.getByLabel("Prompt").fill("AC1 新對話");
			await form.getByRole("button", { name: "Start" }).click();
			await toast(p)
				.filter({ hasText: "No runner available" })
				.waitFor({ timeout: 3000 });
		},
	);

	test("a signed session.create names its runner: the same envelope delivered to both runners starts one session (#44 review)", async () => {
		await novaUp();
		await rhoUp();
		const env = await signEnvelope(deviceKey, "session.create", {
			cwd: FOX.path,
			prompt: "replayed",
			planner: true,
			runner: "rho",
		});
		const ws = new WebSocket(`${http.replace(/^http:/, "ws:")}/admin/ws`, {
			headers: await ownerHeaders(),
		});
		await new Promise((r, j) => {
			ws.once("open", r);
			ws.once("error", j);
		});
		const acks: { ok: boolean; error?: string }[] = [];
		ws.on("message", (d) => {
			const f = JSON.parse(String(d));
			if (f.t === "evt" && f.env.type === "ack" && f.env.body.re === env.id)
				acks.push(f.env.body);
		});
		const before = [
			(await sessionsOn(novaPaths)).length,
			(await sessionsOn(rhoPaths)).length,
		];
		for (const to of ["rho", "nova"])
			ws.send(JSON.stringify({ t: "cmd", env, to }));
		await waitFor(() => acks.length === 2, "both runners answer");
		ws.close();
		assert.deepEqual(
			acks.map((a) => a.ok).sort(),
			[false, true],
			JSON.stringify(acks),
		);
		assert.match(
			acks.find((a) => !a.ok)?.error ?? "",
			/is for another runner, not this one/, // FOX-126: no runner id
		);
		assert.equal(
			(await sessionsOn(novaPaths)).length,
			before[0],
			"none on NOVA",
		);
		assert.equal(
			(await sessionsOn(rhoPaths)).length,
			before[1] + 1,
			"one on the Rho",
		);
	});
});
