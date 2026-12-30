/**
 * FOX-129 end to end: an 驗收 a stale page sends to a runner that did not
 * run the ticket is refused there, and the refusal names the right runner.
 * A hub (hub.db file) with two runners seeded by key (ids derived from the
 * key, as a real approval makes them), each with its own home, config and
 * state dir and a clone of one bare `fox-sync`, running fake claude. The
 * device (`DeviceClient`, key in every runner's devices.json) sets things
 * up; the page is left stale (the ticket is changed behind its back).
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	type Repo,
	type RunnerId,
	type SigningKey,
	signAuthorization,
	type Ticket,
} from "@fox/shared";
import type { Page } from "playwright";
import type { Relay } from "../../hub/src/relay.ts";
import { RunnerStore, runnerIdOf } from "../../hub/src/runners.ts";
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
	webDirs,
} from "./fixtures/browser.ts";
import { startHub } from "./fixtures/hub.ts";
import { button, openTicket, ticketDetail } from "./fixtures/tickets-ui.ts";
import { git, gitRepo, tamperTicket, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const REL = "work/fox";
const HEX12 = /[0-9a-f]{12}/;

const runnerHeaders = async () => ({
	"Cf-Access-Jwt-Assertion": await jwt(
		{ common_name: "runner.access" },
		"aud-runner",
	),
});

let tmp: string;
const repos: Repo[] = [{ name: "fox", path: REL }];
let deviceKey: SigningKey;
let web: Awaited<ReturnType<typeof webDirs>>;

interface ToastWorld {
	dir: string;
	up: string;
	http: string;
	relay: Relay;
	tickets: TicketStore;
	runners: RunnerStore;
	paths: Record<string, RunnerPaths>;
	homes: Record<string, string>;
	ids: Record<string, RunnerId>;
	live: Record<string, Runner>;
	device?: DeviceClient;
	close(): Promise<void>;
}
let world: ToastWorld | undefined;
let n = 0;

const pubOfLabel = async (w: ToastWorld, label: string) =>
	(await loadOrCreateRunnerKey(w.paths[label].configDir)).pub;

/** A hub on `<dir>/hub.db` with NOVA and Lab approved, ids from their keys. */
async function toastWorld(): Promise<ToastWorld> {
	const dir = join(tmp, `w${++n}`);
	await mkdir(dir, { recursive: true });
	const work = gitRepo(join(dir, "seed"));
	const up = join(dir, "up.git");
	execFileSync("git", ["clone", "-q", "--bare", work, up]);
	let tick = 0;
	const runners = new RunnerStore(join(dir, "hub.db"), () =>
		new Date(Date.UTC(2026, 0, 1) + tick++ * 1000).toISOString(),
	);
	const tickets = new TicketStore(join(dir, "hub.db"), undefined, repos);
	const w = {
		dir,
		up,
		tickets,
		runners,
		paths: {},
		homes: {},
		ids: {},
		live: {},
	} as unknown as ToastWorld;
	for (const [label, name] of [
		["nova", "NOVA"],
		["lab", "Lab"],
	]) {
		const p = {
			configDir: join(dir, `${label}-config`),
			stateDir: join(dir, label),
		};
		await mkdir(p.configDir, { recursive: true, mode: 0o700 });
		await mkdir(p.stateDir, { recursive: true, mode: 0o700 });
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
		w.paths[label] = p;
		const home = join(dir, `${label}-home`);
		const clone = join(home, REL);
		await mkdir(join(home, "work"), { recursive: true });
		execFileSync("git", ["clone", "-q", "-o", "fox-sync", up, clone]);
		git(clone, "config", "user.email", "t@example.invalid");
		git(clone, "config", "user.name", "t");
		w.homes[label] = home;
		const pub = await pubOfLabel(w, label);
		const id = runnerIdOf(pub);
		runners.add(pub, name, id);
		w.ids[label] = id;
	}
	const hub = await startHub({
		web,
		tickets,
		runners,
		repos,
		scheduleMs: 100,
		offlineGraceMs: 0,
	});
	w.http = hub.http;
	w.relay = hub.relay;
	w.close = async () => {
		w.device?.close();
		for (const r of Object.values(w.live)) await r.stop();
		w.live = {};
		hub.made.close();
		hub.server.close();
	};
	world = w;
	return w;
}

const stateOf = (w: ToastWorld, id: RunnerId) =>
	(
		w.relay.runnerState as unknown as (id: string) => {
			online: boolean;
			autoStart?: boolean;
		}
	)(id);

/** Starts runner `label` and waits until the hub has it online and reported. */
async function upRunnerOf(w: ToastWorld, label: string) {
	const r = new Runner({
		paths: w.paths[label],
		repos,
		home: w.homes[label],
		hubUrl: `${w.http.replace(/^http:/, "ws:")}/runner/ws`,
		hubHeaders: runnerHeaders,
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: (m: string) => {
			if (process.env.FOX_E2E_LOG) console.error(`[${label}] ${m}`);
		},
		selfCheckIntervalMs: 150,
		quotaProbeIdleMs: 3_600_000,
	} as unknown as ConstructorParameters<typeof Runner>[0]);
	await r.start();
	w.live[label] = r;
	const id = w.ids[label];
	await waitFor(
		() => stateOf(w, id).autoStart !== undefined,
		`${label} online and reported`,
	);
	return r;
}

/** The owner's device, NOVA's and Lab's keys pinned. */
async function toastDevice(w: ToastWorld): Promise<DeviceClient> {
	const d = await DeviceClient.connect(
		`${w.http.replace(/^http:/, "ws:")}/admin/ws`,
		await ownerHeaders(),
		deviceKey,
		[
			{ id: w.ids.nova, pub: await pubOfLabel(w, "nova") },
			{ id: w.ids.lab, pub: await pubOfLabel(w, "lab") },
		],
	);
	w.device = d;
	return d;
}

/** The owner pauses runner `label`'s auto-start from the device. */
async function pauseOf(w: ToastWorld, d: DeviceClient, label: string) {
	const id = w.ids[label];
	await waitFor(() => d.isOnline(id), `the device sees ${label} online`);
	const a = await d.command("runner.autostart", { on: false }, undefined, id);
	assert.equal(a.ok, true, a.error ?? "");
	await waitFor(
		() => stateOf(w, id).autoStart === false,
		`${label} auto-start paused`,
	);
}

/** A ready ticket on the listed repo, approved by the device. */
async function approvedTicket(w: ToastWorld, title: string): Promise<number> {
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
const ticketOf = (w: ToastWorld, id: number) => w.tickets.get(id) as Ticket;
const startOn = (w: ToastWorld, id: number, sid: string, on: RunnerId) =>
	(w.tickets.start as (id: number, s: string, on?: string) => Ticket)(
		id,
		sid,
		on,
	);

/** A page on the world's hub, paired with its NOVA runner. */
async function novaPage(w: ToastWorld): Promise<Page> {
	const a = await openAdmin(w.http, ownerHeaders);
	await pairInPage(
		a.page,
		controlSocket(w.paths.nova),
		"Playwright",
		w.ids.nova,
	);
	await a.page.locator("nav.tabs").waitFor({ state: "visible" });
	return a.page;
}

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-runner-names-toast-"));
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

describe("an Accept sent to the wrong runner is refused (FOX-129)", () => {
	test("Accept pressed on a stale page sends it to NOVA while it ran on Lab: the detail's Accept failed note says Lab, no runner id [FOX-129 AC2]", async () => {
		const w = await toastWorld();
		await upRunnerOf(w, "nova");
		await upRunnerOf(w, "lab");
		const d = await toastDevice(w);
		await pauseOf(w, d, "nova");
		await pauseOf(w, d, "lab");
		const id = await approvedTicket(w, "Lab 交付了");
		const head = git(w.up, "rev-parse", "main");
		// Handed in from NOVA first: the page loads it so (Accept goes to NOVA).
		const first = `nova-hand-${id}`;
		startOn(w, id, first, w.ids.nova);
		w.tickets.sessionOp(id, first, "status", {
			status: "review",
			subject: "add the work",
			branch: "fox/hand",
			head,
		});
		const page = await novaPage(w);
		await openTicket(page, id);
		const detail = ticketDetail(page);
		const accept = button(detail, "Accept (merge + deploy)");
		await accept.waitFor({ timeout: 10_000 });
		// Behind the page's back (no hint): the hub now has it as Lab's.
		tamperTicket(join(w.dir, "hub.db"), id, (t) => {
			t.ranOn = w.ids.lab;
		});
		assert.equal(ticketOf(w, id).status, "review");
		assert.equal(ticketOf(w, id).ranOn, w.ids.lab);

		await accept.click();
		// The refusal is the runner's accept event, not the ack (the
		// hub names it, FOX-126); the page shows it in the detail's log.
		const note = detail
			.locator("ul.log li")
			.filter({ hasText: /Accept failed: .*another runner/ });
		await note.first().waitFor({ timeout: 15_000 });
		const said = (await note.first().textContent()) ?? "";
		assert.equal(ticketOf(w, id).status, "review", "NOVA did not accept it");
		assert.match(said, /\bLab\b/, `the note names Lab: ${said}`);
		assert.doesNotMatch(said, HEX12, `no runner id in the note: ${said}`);
	});
});
