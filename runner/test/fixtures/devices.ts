import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import {
	type CommandBodies,
	type CommandType,
	type DeviceListBody,
	type DeviceListState,
	type DevicesFrame,
	deviceListDigest,
	generateSigningKey,
	isDeviceList,
	isEnvelope,
	type PairingCommand,
	type RunnerId,
	type RunnerPin,
	type SigningKey,
	signEnvelope,
} from "@fox/shared";
import type { BrowserContext, Page } from "playwright";
import WebSocket, { type RawData, WebSocketServer } from "ws";
import { DeviceClient } from "../../src/devtools/device.ts";
import { pair } from "../../src/pair-cli.ts";
import { controlSocket } from "../../src/paths.ts";
import { loadOrCreateRunnerKey } from "../../src/store.ts";
import { ownerHeaders } from "./access.ts";
import { openAdmin, pairInPage, runnerDetails } from "./browser.ts";
import {
	type RrWorld,
	rrDeviceKey,
	rrPath,
	rrTab,
	rrTeardown,
} from "./repo-runners.ts";
import { breakFile, sleep, waitFor } from "./util.ts";

const UI_MS = 4000;
const SPREAD_MS = 5000;
const HOST = "127.0.0.1";

const UI = {
	section: "fox-devices",
	device: "[data-device]",
	waiting: "[data-join]",
	code: ".code",
	joinCard: "fox-join",
	joinName: "Device name",
	join: "Request to join",
	codesMatch: "The codes match",
	approve: "Approve",
	create: "Create shared list",
	addFromRunners: "Add from the runners",
	createConfirm: "Create list",
	remove: "Remove",
	removeConfirm: "Remove device",
} as const;

type SignedCommand = Exclude<CommandType, PairingCommand>;
export interface CommandAnswer {
	ok: boolean;
	error?: string;
	result?: unknown;
}

export interface TestBrowser {
	name: string;
	pub: string;
	kid: string;
	ask<K extends SignedCommand>(
		runner: RunnerId,
		type: K,
		body: CommandBodies[K],
	): Promise<CommandAnswer>;
}
export interface PageBrowser extends TestBrowser {
	page: Page;
}

let open: { contexts: BrowserContext[]; closers: (() => void)[] } = {
	contexts: [],
	closers: [],
};

export async function devicesTeardown() {
	const { contexts, closers } = open;
	open = { contexts: [], closers: [] };
	for (const c of contexts) {
		for (const page of c.pages())
			await page.unrouteAll({ behavior: "ignoreErrors" });
		await c.close();
	}
	for (const c of closers) c();
	await rrTeardown();
}

/** A string, not a function: tsx rewrites import() inside a function. */
const inPage = <T>(page: Page, body: string): Promise<T> =>
	page.evaluate(`(async () => {
		const app = document.querySelector('script[src$="/hub/web/src/app.js"]').src;
		const keys = await import(new URL("./keystore.js", app).href);
		const shared = await import(new URL("../../../shared/src/index.js", app).href);
		${body}
	})()`);

const askInPage = (
	page: Page,
	runner: RunnerId,
	type: string,
	body: unknown,
): Promise<CommandAnswer> =>
	inPage(
		page,
		`const { pins } = await keys.loadPins();
		const conn = new shared.DeviceConn(await keys.loadOrCreateDeviceKey(), pins);
		const ws = new WebSocket(location.origin.replace(/^http/, "ws") + "/admin/ws");
		ws.onmessage = (m) => void conn.receive(m.data);
		await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error("no socket")); });
		conn.attach((d) => ws.send(d));
		try {
			const id = ${JSON.stringify(runner)};
			await Promise.race([
				conn.waitOnline(id),
				new Promise((_, no) => setTimeout(() => no(new Error(id + " is not online")), 10000)),
			]);
			const a = await conn.command(${JSON.stringify(type)}, ${JSON.stringify(body)}, 10000, id);
			return { ok: a.ok, error: a.error, result: a.result };
		} finally { ws.close(); }`,
	);

export async function newBrowser(
	w: RrWorld,
	name: string,
): Promise<PageBrowser> {
	const { context, page } = await openAdmin(w.http, ownerHeaders);
	open.contexts.push(context);
	page.setDefaultTimeout(UI_MS);
	await page.locator("fox-app main fox-pair").waitFor();
	const { pub, kid } = await inPage<{ pub: string; kid: string }>(
		page,
		"const { pub, kid } = await keys.loadOrCreateDeviceKey(); return { pub, kid };",
	);
	return {
		name,
		pub,
		kid,
		page,
		ask: (runner, type, body) => askInPage(page, runner, type, body),
	};
}

/** As if this page had paired with these runners, all online, itself. */
export const markPaired = (b: PageBrowser, runners?: RunnerId[]) =>
	markPins(b, { via: "pairing" }, runners);

/** The same, before pins noted where their key came from. */
export const markPairedLongAgo = (b: PageBrowser) => markPins(b, {});

async function markPins(
	b: PageBrowser,
	origin: Pick<RunnerPin, "via">,
	runners: RunnerId[] = ["nova", "rho"],
) {
	await inPage(
		b.page,
		`let pins = [];
		while (!${JSON.stringify(runners)}.every((id) => pins.some((p) => p.id === id))) {
			await new Promise((ok) => setTimeout(ok, 50));
			({ pins } = await keys.loadPins());
		}
		await keys.savePins(pins.map(({ via, ...pin }) => ({ ...pin, ...${JSON.stringify(origin)} })));
		await keys.savePaired();`,
	);
	await b.page.reload();
	await b.page.locator("nav.tabs").waitFor({ state: "visible" });
}

export async function standIn(
	w: RrWorld,
	name: string,
	key?: SigningKey,
): Promise<TestBrowser> {
	const k = key ?? (await generateSigningKey());
	const d = await DeviceClient.connect(
		`${w.http.replace(/^http:/, "ws:")}/admin/ws`,
		await ownerHeaders(),
		k,
	);
	open.closers.push(() => d.close());
	return {
		name,
		pub: k.pub,
		kid: k.kid,
		ask: async (runner, type, body) => {
			await waitFor(() => d.isOnline(runner), `${name} sees ${runner} online`);
			const { ok, error, result } = await d.command(type, body, 10_000, runner);
			return { ok, error, result };
		},
	};
}

export const signerStandIn = (w: RrWorld, name: string) =>
	standIn(w, name, rrDeviceKey());

const savedDevices = (browsers: TestBrowser[]) =>
	browsers.map(({ kid, pub, name }) => ({
		kid,
		pub,
		name,
		pairedAt: "2026-01-01T00:00:00.000Z",
	}));
const writeDevices = (w: RrWorld, id: RunnerId, saved: unknown) =>
	writeFile(devicesFile(w, id), JSON.stringify(saved), { mode: 0o600 });

export const pairedBefore = (
	w: RrWorld,
	id: RunnerId,
	browsers: TestBrowser[],
) => writeDevices(w, id, savedDevices(browsers));

/** Runner `id`, once started, says it follows this version, with these devices on it. */
export const claimsList = (
	w: RrWorld,
	id: RunnerId,
	{ version, digest }: Pick<DeviceListState, "version" | "digest">,
	browsers: TestBrowser[],
) => writeDevices(w, id, { version, digest, devices: savedDevices(browsers) });

const devicesFile = (w: RrWorld, id: RunnerId) =>
	join(w.paths[id].configDir, "devices.json");

export const devicesText = (w: RrWorld, id: RunnerId) =>
	readFile(devicesFile(w, id), "utf8");

export const hasSharedList = (w: RrWorld, id: RunnerId) =>
	waitFor(
		async () => JSON.parse(await devicesText(w, id)).version === 1,
		`${id} has the shared list`,
	);

export const breakDevicesFile = (w: RrWorld, id: RunnerId) =>
	breakFile(devicesFile(w, id));

export const devicesWriteFailed = (w: RrWorld, id: RunnerId) =>
	waitFor(
		() => w.logs[id].some((l) => /EISDIR|ENOTEMPTY/.test(l)),
		`${id} logs that devices.json could not be written`,
		SPREAD_MS,
	);

export async function assertAccepts(id: RunnerId, b: TestBrowser) {
	const end = performance.now() + SPREAD_MS;
	let a = await b.ask(id, "session.list", {});
	while (!a.ok && performance.now() < end) {
		await sleep(100);
		a = await b.ask(id, "session.list", {});
	}
	assert.ok(a.ok, `${id} accepts ${b.name}'s command: ${a.error}`);
}

export async function assertRefuses(
	id: RunnerId,
	b: TestBrowser,
	{ withinMs = SPREAD_MS, holdMs = 500 } = {},
) {
	const end = performance.now() + withinMs;
	let a = await b.ask(id, "session.list", {});
	while (a.ok && performance.now() < end) {
		await sleep(100);
		a = await b.ask(id, "session.list", {});
	}
	const held = performance.now() + holdMs;
	do {
		assert.deepEqual(
			{ ok: a.ok, error: a.error },
			{ ok: false, error: "unknown-key" },
			`${id} refuses ${b.name}'s command`,
		);
		await sleep(100);
		a = await b.ask(id, "session.list", {});
	} while (performance.now() < held);
}

export const assertStillRefuses = (id: RunnerId, b: TestBrowser) =>
	assertRefuses(id, b, { withinMs: 0, holdMs: 1000 });

export async function approveLab(w: RrWorld): Promise<RunnerId> {
	const id = "lab";
	w.paths[id] = {
		configDir: join(w.dir, "lab-config"),
		stateDir: join(w.dir, "lab"),
	};
	w.homes[id] = join(w.dir, "lab-home");
	w.logs[id] = [];
	await mkdir(w.paths[id].configDir, { recursive: true, mode: 0o700 });
	await mkdir(w.paths[id].stateDir, { recursive: true, mode: 0o700 });
	await mkdir(join(w.homes[id], "work"), { recursive: true });
	const { pub } = await loadOrCreateRunnerKey(w.paths[id].configDir);
	w.runners.add(pub, "Lab", id);
	return id;
}

export async function pairOnCard(w: RrWorld, b: PageBrowser, id: RunnerId) {
	await rrTab(b.page, "Runners");
	const card = b.page.locator(`article.runner-card[data-runner="${id}"]`);
	const details = await runnerDetails(card);
	await details.getByRole("button", { name: "Pair with this browser" }).click();
	const late = Promise.withResolvers<never>();
	const timer = setTimeout(
		() => late.reject(new Error(`pairing ${b.name} with ${id} did not end`)),
		15_000,
	);
	try {
		await Promise.race([
			pairInPage(b.page, controlSocket(w.paths[id]), b.name),
			late.promise,
		]);
	} finally {
		clearTimeout(timer);
	}
}

export async function pairAtTerminals(
	w: RrWorld,
	b: PageBrowser,
	[first, ...rest]: RunnerId[],
) {
	await pairInPage(b.page, controlSocket(w.paths[first]), b.name, first);
	await joined(b);
	for (const id of rest) await pairOnCard(w, b, id);
}

export async function pairClient(
	d: DeviceClient,
	name: string,
	id: RunnerId,
	socket: string,
) {
	const open = Promise.withResolvers<void>();
	const shown = Promise.withResolvers<string>();
	const cli = pair(socket, {
		ask: () => shown.promise,
		say: (l) => l.startsWith("Runner") && open.resolve(),
	});
	await open.promise;
	const { code, done } = await d.pair(name, id);
	shown.resolve(code);
	assert.ok(await cli, `${name} paired with ${id}`);
	await done;
}

const bare = (text: string | null) => (text ?? "").replace(/[\s-]/g, "");

export async function requestJoin(b: PageBrowser) {
	const card = b.page.locator(UI.joinCard);
	await card.getByLabel(UI.joinName).fill(b.name);
	await card.getByRole("button", { name: UI.join, exact: true }).click();
}

export const joinCode = async (b: PageBrowser) =>
	bare(await b.page.locator(`${UI.joinCard} ${UI.code}`).textContent());

export const confirmCode = (b: PageBrowser) =>
	b.page
		.locator(UI.joinCard)
		.getByRole("button", { name: UI.codesMatch, exact: true })
		.click();

export const joined = (b: PageBrowser) =>
	b.page.locator("nav.tabs").waitFor({ state: "visible" });

const section = (b: PageBrowser) => b.page.locator(UI.section);
const deviceRow = (b: PageBrowser, name: string) =>
	section(b).locator(UI.device).filter({ hasText: name });
const waitingRow = (b: PageBrowser, name: string) =>
	section(b).locator(UI.waiting).filter({ hasText: name });

export async function openDevices(b: PageBrowser) {
	await rrTab(b.page, "Runners");
	await section(b).waitFor();
}

export async function waitingCode(b: PageBrowser, name: string) {
	await openDevices(b);
	return bare(await waitingRow(b, name).locator(UI.code).textContent());
}

export async function approveJoin(b: PageBrowser, name: string) {
	await openDevices(b);
	await waitingRow(b, name)
		.getByRole("button", { name: UI.approve, exact: true })
		.click();
	await deviceRow(b, name).waitFor();
}

export async function assertListed(b: PageBrowser, name: string) {
	await openDevices(b);
	await deviceRow(b, name).waitFor();
}

export async function assertNotListed(b: PageBrowser, name: string) {
	await assertListed(b, b.name);
	await deviceRow(b, name).waitFor({ state: "detached" });
}

const dialog = (b: PageBrowser) => b.page.locator("dialog[open]");
const dialogText = async (b: PageBrowser) =>
	(await dialog(b).textContent()) ?? "";
const pressInDialog = async (b: PageBrowser, name: string) => {
	await dialog(b).getByRole("button", { name, exact: true }).click();
	await dialog(b).waitFor({ state: "detached" });
};

export async function openCreateList(b: PageBrowser, names: string[]) {
	await openDevices(b);
	await section(b)
		.getByRole("button", { name: UI.create, exact: true })
		.click();
	for (const n of names) await dialog(b).getByText(n).first().waitFor();
	return dialogText(b);
}
export const confirmCreateList = (b: PageBrowser) =>
	pressInDialog(b, UI.createConfirm);

export async function createSharedList(b: PageBrowser, devices: TestBrowser[]) {
	const names = devices.map((d) => d.name);
	await openCreateList(b, names);
	await confirmCreateList(b);
	for (const n of names) await assertListed(b, n);
}

/** What the page read from the runners, whether or not it lets the owner sign. */
export async function openSurvey(
	b: PageBrowser,
	button: "create" | "addFromRunners",
) {
	await openDevices(b);
	await section(b)
		.getByRole("button", { name: UI[button], exact: true })
		.click();
	await dialog(b).getByRole("heading").first().waitFor();
	return {
		lines: await dialog(b)
			.locator("ul")
			.first()
			.locator("li")
			.allTextContents(),
		buttons: await dialog(b).getByRole("button").allTextContents(),
		text: await dialogText(b),
	};
}
export const closeSurvey = (b: PageBrowser) => pressInDialog(b, "Close");

/** What the dialog says: the devices it will add, and everything else. */
export async function openAddFromRunners(b: PageBrowser) {
	await openDevices(b);
	await section(b)
		.getByRole("button", { name: UI.addFromRunners, exact: true })
		.click();
	await dialog(b).locator("ul").first().getByText(b.name).waitFor();
	return dialog(b).evaluate((d) => {
		const rest = d.cloneNode(true) as Element;
		rest.querySelector("ul")?.remove();
		return {
			adds: [...(d.querySelector("ul")?.children ?? [])].map(
				(li) => li.textContent ?? "",
			),
			rest: rest.textContent ?? "",
		};
	});
}

export async function openRemove(b: PageBrowser, name: string) {
	await openDevices(b);
	await deviceRow(b, name)
		.getByRole("button", { name: UI.remove, exact: true })
		.click();
	await dialog(b).getByText(name).first().waitFor();
	return dialogText(b);
}
export function assertNamesSigned(said: string, repo: string, ticket: number) {
	assert.ok(said.includes(repo), `the dialog names the repo: ${said}`);
	assert.match(said, new RegExp(`FOX-${ticket}\\b`), "and the ticket");
}
export const confirmRemove = (b: PageBrowser) =>
	pressInDialog(b, UI.removeConfirm);

export async function removeDevice(b: PageBrowser, name: string) {
	await openRemove(b, name);
	await confirmRemove(b);
}

export async function cloneAfresh(
	w: RrWorld,
	b: TestBrowser,
	id: RunnerId,
	repo: string,
) {
	await rm(join(w.homes[id], rrPath(repo)), {
		recursive: true,
		force: true,
		maxRetries: 5,
	});
	return b.ask(id, "repo.lore", { repo });
}

export async function saveRepoAgain(b: PageBrowser, repo: string) {
	await b.page.goto(`/admin#/repos/${repo}`);
	const saved = b.page.waitForResponse(
		(r) =>
			r.request().method() === "PUT" &&
			r.url().endsWith(`/admin/api/repos/${repo}`),
	);
	await b.page
		.locator("fox-app main")
		.getByRole("button", { name: "Save", exact: true })
		.click();
	assert.equal((await saved).status(), 200, `Save of ${repo}`);
}

type Json = Record<string, unknown>;

const parsed = (text: string): unknown => {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
};

export class LyingHub {
	hubUrl = "";
	readonly lists: string[] = [];
	oldSent = 0;
	#old?: string;
	#runner?: WebSocket;
	readonly #member: TestBrowser;

	private constructor(member: TestBrowser) {
		this.#member = member;
	}

	static async start(w: RrWorld, member: TestBrowser) {
		const link = new LyingHub(member);
		const server = new WebSocketServer({ port: 0, host: HOST });
		await new Promise((r) => server.once("listening", r));
		server.on("connection", (runner, req) => {
			const hub = new WebSocket(
				`${w.http.replace(/^http:/, "ws:")}${req.url}`,
				{
					headers: {
						"Cf-Access-Jwt-Assertion": String(
							req.headers["cf-access-jwt-assertion"],
						),
					},
				},
			);
			link.#runner = runner;
			const up = new Promise((r) => hub.once("open", r));
			runner.on(
				"message",
				(m: RawData) => void up.then(() => hub.send(String(m))),
			);
			hub.on("message", (m: RawData) => link.#fromHub(runner, String(m)));
			hub.on("error", () => {});
			runner.on("error", () => {});
			runner.on("close", () => hub.terminate());
			hub.on("close", () => runner.terminate());
		});
		link.hubUrl = `ws://${HOST}:${(server.address() as AddressInfo).port}/runner/ws`;
		open.closers.push(() => {
			for (const s of server.clients) s.terminate();
			server.close();
		});
		return link;
	}

	#fromHub(runner: WebSocket, raw: string) {
		const f = JSON.parse(raw) as Json;
		if (f.t !== "cmd" && raw.includes(this.#member.pub)) {
			this.lists.push(raw);
			if (this.#old !== undefined) return this.#sendOld(runner);
		}
		runner.send(raw);
		if (this.#old !== undefined && f.t === "auth.state" && f.state === "paired")
			this.#sendOld(runner);
	}

	#sendOld(runner: WebSocket) {
		runner.send(this.#old as string);
		this.oldSent++;
	}

	async lastListWith(device: TestBrowser): Promise<string> {
		const last = () => this.lists.at(-1) ?? "";
		await waitFor(
			() => last().includes(device.pub),
			`the hub sends this runner a shared list with ${device.name}`,
			SPREAD_MS,
		);
		return last();
	}

	onlyKnows(old: string | undefined) {
		this.#old = old;
	}

	send(raw: string) {
		assert.equal(this.#runner?.readyState, WebSocket.OPEN, "runner connected");
		this.#runner?.send(raw);
	}

	cut() {
		this.#runner?.terminate();
	}
}

/** A later answer from the runner means the frames sent before it were read. */
async function arrived(id: RunnerId, b: TestBrowser) {
	await assertAccepts(id, b);
	await sleep(300);
}

export async function sendOldList(
	link: LyingHub,
	old: string,
	to: RunnerId,
	known: TestBrowser,
) {
	link.send(old);
	await arrived(to, known);
}

async function nextWith(
	body: DeviceListBody,
	extra: SigningKey,
): Promise<DeviceListBody> {
	return {
		...body,
		version: body.version + 1,
		prev: await deviceListDigest(body),
		devices: [
			...body.devices,
			{ ...body.devices[0], pub: extra.pub, name: "Stranger" },
		],
	};
}

export async function sendForgedList(
	link: LyingHub,
	how: "signed" | "altered",
	stranger: SigningKey,
	to: RunnerId,
	known: TestBrowser,
) {
	const frame = JSON.parse(await link.lastListWith(known)) as DevicesFrame;
	assert.ok(
		isDeviceList(frame.list),
		"the hub's list frame holds a signed list",
	);
	const { list } = frame;
	const body = await nextWith(list.body, stranger);
	const forged =
		how === "signed"
			? await signEnvelope(stranger, list.type, body)
			: { ...list, body };
	link.send(JSON.stringify({ ...frame, list: forged }));
	await arrived(to, known);
}

async function withKeySwapped(
	x: unknown,
	from: TestBrowser,
	to: SigningKey,
): Promise<unknown> {
	if (typeof x === "string")
		return x.replaceAll(from.pub, to.pub).replaceAll(from.kid, to.kid);
	if (Array.isArray(x))
		return Promise.all(x.map((v) => withKeySwapped(v, from, to)));
	if (typeof x !== "object" || x === null) return x;
	if (isEnvelope(x) && x.from === from.kid)
		return signEnvelope(to, x.type, await withKeySwapped(x.body, from, to), {
			id: x.id,
			ts: x.ts,
		});
	const out: Json = {};
	for (const [k, v] of Object.entries(x))
		out[(await withKeySwapped(k, from, to)) as string] = await withKeySwapped(
			v,
			from,
			to,
		);
	return out;
}

export async function swapKeyFor(
	viewer: PageBrowser,
	victim: TestBrowser,
	to: SigningKey,
) {
	const told = { swapped: 0 };
	const swap = async (text: string) => {
		if (!text.includes(victim.pub) && !text.includes(victim.kid)) return text;
		const data = parsed(text);
		if (data === undefined) return text;
		const changed = JSON.stringify(await withKeySwapped(data, victim, to));
		if (changed.includes(to.pub)) told.swapped++;
		return changed;
	};
	await viewer.page.route(/\/admin\/api\//, async (route) => {
		const response = await route.fetch();
		if (!response.headers()["content-type"]?.includes("json"))
			return route.fulfill({ response });
		await route.fulfill({ response, body: await swap(await response.text()) });
	});
	await viewer.page.routeWebSocket(/\/admin\/ws$/, (ws) => {
		const hub = ws.connectToServer();
		let queue = Promise.resolve();
		hub.onMessage((m) => {
			queue = queue.then(async () => ws.send(await swap(String(m))));
		});
	});
	return told;
}
