/**
 * FOX-276 helpers: a chat page and a runner whose links to the hub go half
 * open. `HalfOpenLink` is a TCP proxy in front of the hub: `halfOpen()` makes
 * the connections open now swallow all bytes, both ways and for good, while
 * neither end hears of it, not even when the other end closes; connections
 * made later work; `speed` makes it slow. `MuteLink` passes everything between a runner and the hub
 * but, once told to, the reads of the session list. `phonePage` is a page the
 * test can put in the background, stopped or not. Nothing here changes the
 * page, the hub or the runner; their timings are the real ones.
 */
import assert from "node:assert/strict";
import { appendFile, readFile } from "node:fs/promises";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import type { CDPSession, Page, WebSocket as PageSocket } from "playwright";
import WebSocket, { type RawData, WebSocketServer } from "ws";
import { controlSocket } from "../../src/paths.ts";
import { ownerHeaders } from "./access.ts";
import { agentTab } from "./agents.ts";
import { INSTALL_HINT, pairInPage } from "./browser.ts";
import { endedChat } from "./chat-time.ts";
import { ChatWindow, type Notes, startLine } from "./chat-window.ts";
import {
	type RepoWorld,
	repoPage,
	repoRunner,
	repoWorld,
} from "./repo-world.ts";
import { sleep, waitFor } from "./util.ts";

const STEP = 10_000;
const HOST = "127.0.0.1";
export const NO_ANSWER = /no answer to/;
const RECONNECTING = "Reconnecting…";

const now = () => performance.timeOrigin + performance.now();

// ---- links ----

type LinkedWorld = Pick<RepoWorld, "http" | "close">;

/** Runs `end` before the world closes, so nothing waits on a dead link. */
function beforeClose(w: LinkedWorld, end: () => unknown) {
	const { close } = w;
	w.close = async () => {
		await end();
		await close();
	};
}

/** A TCP proxy to the hub whose open connections can go half open. */
export class HalfOpenLink {
	http = "";
	/** Connections made so far. */
	made = 0;
	/** Bytes the hub never got, and bytes it sent for nothing. */
	readonly swallowed = { toHub: 0, fromHub: 0 };
	/** Bytes a second each way lets through; unset: all of them. */
	readonly speed: { toHub?: number; fromHub?: number } = {};
	readonly #live = new Set<{ dead: boolean }>();
	readonly #sockets = new Set<Socket>();

	static async start(w: RepoWorld) {
		const link = new HalfOpenLink();
		const port = Number(new URL(w.http).port);
		// allowHalfOpen: one end's FIN is not answered unless we pass it on.
		const server = createServer({ allowHalfOpen: true }, (client) =>
			link.#join(client, connect({ port, host: HOST, allowHalfOpen: true })),
		);
		await new Promise<void>((r) => server.listen(0, HOST, r));
		link.http = `http://${HOST}:${(server.address() as AddressInfo).port}`;
		beforeClose(w, () => {
			server.close();
			for (const s of link.#sockets) s.destroy();
		});
		return link;
	}

	#join(client: Socket, hub: Socket) {
		const pair = { dead: false };
		this.made++;
		this.#live.add(pair);
		const pass = (from: Socket, to: Socket, way: "toHub" | "fromHub") => {
			this.#sockets.add(from);
			from.on("data", (d: Buffer) => {
				if (pair.dead) this.swallowed[way] += d.length;
				else to.write(d);
				const speed = this.speed[way];
				if (!speed) return;
				from.pause();
				setTimeout(() => from.resume(), (d.length / speed) * 1000);
			});
			from.on("end", () => {
				if (!pair.dead) to.end();
			});
			from.on("error", () => {});
			from.on("close", () => {
				this.#sockets.delete(from);
				this.#live.delete(pair);
				if (!pair.dead) to.destroy();
			});
		};
		pass(client, hub, "toHub");
		pass(hub, client, "fromHub");
	}

	/** Every connection open now is dead from here on, and nobody is told. */
	halfOpen() {
		assert.ok(this.#live.size > 0, "a connection is open to go half open");
		for (const p of this.#live) p.dead = true;
	}
}

/** A WebSocket proxy between a runner and the hub that can keep back the reads of the session list. */
export class MuteLink {
	http = "";
	mute = false;
	/** Reads of the list the runner never saw. */
	kept = 0;
	listReads = 0;

	static async start(w: LinkedWorld) {
		const link = new MuteLink();
		const server = new WebSocketServer({ port: 0, host: HOST });
		await new Promise((r) => server.once("listening", r));
		server.on("connection", (runner, req) => {
			const jwt = req.headers["cf-access-jwt-assertion"];
			const hub = new WebSocket(
				`${w.http.replace(/^http:/, "ws:")}${req.url}`,
				{ headers: { "Cf-Access-Jwt-Assertion": String(jwt) } },
			);
			const open = new Promise((r) => hub.once("open", r));
			runner.on("message", (m: RawData) => {
				void open.then(() => hub.send(String(m)));
			});
			hub.on("message", (m: RawData) => {
				const f = JSON.parse(String(m)) as { env?: { type?: string } };
				const list = f.env?.type === "session.list";
				if (list) link.listReads++;
				if (link.mute && list) link.kept++;
				else runner.send(String(m));
			});
			hub.on("error", () => {});
			runner.on("error", () => {});
			runner.on("close", () => hub.terminate());
			hub.on("close", () => runner.terminate());
		});
		link.http = `http://${HOST}:${(server.address() as AddressInfo).port}`;
		beforeClose(w, () => {
			for (const s of server.clients) s.terminate();
			server.close();
		});
		return link;
	}
}

// ---- the page ----

/**
 * Notes what the toasts show whenever that changes, with the time: every
 * visible <fox-toast>, wherever it is. A string: see GATE in chat-window.ts.
 */
const WATCH_TOASTS = `(() => {
	const roots = [document];
	const log = (window.foxToastLog = []);
	let last = "[]";
	const look = () => {
		const shown = roots
			.flatMap((r) => [...r.querySelectorAll("fox-toast")])
			.filter((t) => t.checkVisibility())
			.map((t) => t.shadowRoot?.querySelector(".text")?.textContent ?? "")
			.filter(Boolean);
		const s = JSON.stringify(shown);
		if (s === last) return;
		last = s;
		log.push({ at: performance.timeOrigin + performance.now(), shown });
	};
	const watch = (r) =>
		new MutationObserver(look).observe(r, {
			subtree: true, childList: true, characterData: true, attributes: true,
		});
	watch(document);
	const attach = Element.prototype.attachShadow;
	Element.prototype.attachShadow = function (o) {
		const r = attach.call(this, o);
		roots.push(r);
		watch(r);
		return r;
	};
})()`;

/** What the toasts showed from a moment on. */
interface ToastChange {
	at: number;
	shown: string[];
}

/** A paired page, seen from outside: its sockets, its list reads and its toasts. */
export class WatchedPage {
	readonly page: Page;
	readonly chat: ChatWindow;
	/** The sockets to the hub the page opened, in order. */
	readonly sockets: PageSocket[] = [];
	/** When it sent each read of the session list. */
	readonly listReads: number[] = [];

	private constructor(page: Page) {
		this.page = page;
		this.chat = new ChatWindow(page);
		page.on("websocket", (ws) => {
			if (!ws.url().endsWith("/admin/ws")) return;
			this.sockets.push(ws);
			ws.on("framesent", ({ payload }) => {
				const f = JSON.parse(String(payload)) as { env?: { type?: string } };
				if (f.env?.type === "session.list") this.listReads.push(now());
			});
		});
	}

	/** `page` with session `id`'s chat open and nothing on its toasts. */
	static async open(page: Page, id: string) {
		await page.addInitScript(WATCH_TOASTS);
		const p = new WatchedPage(page);
		await p.chat.open(id);
		await page.evaluate("window.foxSamePage = true");
		assert.deepEqual(await p.toasts(), [], "no toast to begin with");
		assert.equal(p.socket.isClosed(), false, "the page is connected");
		return p;
	}

	/** The socket the page uses now. */
	get socket() {
		const s = this.sockets.at(-1);
		assert.ok(s, "the page opened a socket");
		return s;
	}

	/** Every change of what the toasts show since the page loaded. */
	toasts = () =>
		this.page.evaluate("window.foxToastLog") as Promise<ToastChange[]>;

	/** The owner presses the Chat tab he is on; resolves with the time the page sent its read of the list. */
	async readList(): Promise<number> {
		const n = this.listReads.length;
		await agentTab(this.page, "Chat");
		await waitFor(
			() => this.listReads.length > n,
			"the page sends a read of the session list",
			STEP,
		);
		return this.listReads[n];
	}

	/** The row of the session titled `title` in the list. */
	row = (title: string) =>
		this.page.locator("fox-session-list button").filter({ hasText: title });

	/** The toasts' changes as text, times in ms after `from`. */
	async toastText(from: number) {
		const log = (await this.toasts()).map(
			(t) => `+${Math.round(t.at - from)} ms ${JSON.stringify(t.shown)}`,
		);
		return `toasts: ${log.join(", ") || "none"}`;
	}

	/** No toast has said that a read got no answer. */
	async noReadError(from: number) {
		const bad = (await this.toasts()).some((t) =>
			t.shown.some((s) => NO_ANSWER.test(s)),
		);
		assert.ok(
			!bad,
			`a read error came up; ${await this.toastText(from)}; the page opened ${this.sockets.length} socket(s)`,
		);
	}

	/** "Reconnecting…" was on a toast after `from` and no toast is left. */
	async reconnectingCameAndWent(from: number) {
		await waitFor(
			async () => (await this.toasts()).at(-1)?.shown.length === 0,
			"the toast is gone once connected",
			3000,
		).catch(() => {});
		const log = await this.toasts();
		const text = await this.toastText(from);
		assert.ok(
			log.some((t) => t.shown.some((s) => s.includes(RECONNECTING))),
			`"${RECONNECTING}" shows while the page reconnects; ${text}`,
		);
		assert.deepEqual(log.at(-1)?.shown, [], `it goes by itself; ${text}`);
	}

	async notReloaded() {
		assert.equal(
			await this.page.evaluate("window.foxSamePage"),
			true,
			"the page was not reloaded",
		);
	}
}

/** Polls until `done` or `ms` after `from` (a `now()` time); how long it took, undefined if never. */
export async function within(
	from: number,
	ms: number,
	done: () => Promise<boolean>,
): Promise<number | undefined> {
	for (;;) {
		if (await done()) return now() - from;
		if (now() - from > ms) return undefined;
		await sleep(50);
	}
}

// ---- background and foreground ----

/** A free port on loopback. */
async function freePort(): Promise<number> {
	const s = createServer();
	await new Promise<void>((r) => s.listen(0, HOST, r));
	const { port } = s.address() as AddressInfo;
	await new Promise((r) => s.close(r));
	return port;
}

/**
 * A paired page the test can really put in the background. Playwright turns
 * focus emulation on in its own pages, which keeps them visible whatever
 * happens, so this Chromium is driven over its debugging port with
 * `noDefaults`.
 */
export async function phonePage(w: RepoWorld, http: string) {
	const { chromium } = await import("playwright");
	const port = await freePort();
	const server = await chromium
		.launchServer({ args: [`--remote-debugging-port=${port}`] })
		.catch((e: Error) => {
			throw new Error(`${INSTALL_HINT}\n${e.message}`);
		});
	beforeClose(w, () => server.kill());
	const browser = await chromium.connectOverCDP(`http://${HOST}:${port}`, {
		noDefaults: true,
	});
	const context = browser.contexts()[0];
	await context.setExtraHTTPHeaders(await ownerHeaders());
	const page = await context.newPage();
	// Chromium's own context takes no baseURL.
	const goto = page.goto.bind(page);
	page.goto = (url, o) => goto(new URL(url, http).href, o);
	await page.goto("/admin");
	await pairInPage(page, controlSocket(w.paths), "Phone");
	await page.locator("nav.tabs").waitFor({ state: "visible" });
	const { pid } = server.process();
	assert.ok(pid);
	return {
		page,
		phone: new Phone(page, await context.newCDPSession(page), pid),
	};
}

/** `pid` and every process below it. */
async function processTree(pid: number): Promise<number[]> {
	const kids = await readFile(`/proc/${pid}/task/${pid}/children`, "utf8");
	const below = await Promise.all(
		kids.trim().split(/\s+/).filter(Boolean).map(Number).map(processTree),
	);
	return [pid, ...below.flat()];
}

/** Counts the page's timers and notes its lifecycle events. */
const WATCH_LIFE = `(() => {
	window.foxLife = { ticks: 0, events: [] };
	setInterval(() => window.foxLife.ticks++, 200);
	for (const e of ["visibilitychange", "freeze", "resume"])
		document.addEventListener(e, () =>
			window.foxLife.events.push(e + " " + document.visibilityState));
})()`;

/**
 * Moves a `phonePage` between background and foreground. Not with CDP's
 * Page.setWebLifecycleState "frozen": Chromium itself closes the page's
 * WebSocket when it resumes such a page, so the link is not half open then.
 */
export class Phone {
	readonly #page: Page;
	readonly #cdp: CDPSession;
	readonly #pid: number;
	#stopped: number[] = [];

	constructor(page: Page, cdp: CDPSession, pid: number) {
		this.#page = page;
		this.#cdp = cdp;
		this.#pid = pid;
	}

	#life = () =>
		this.#page.evaluate(
			"({ ...window.foxLife, state: document.visibilityState })",
		) as Promise<{ ticks: number; events: string[]; state: string }>;

	async #window(windowState: "minimized" | "normal") {
		const { windowId } = await this.#cdp.send("Browser.getWindowForTarget");
		await this.#cdp.send("Browser.setWindowBounds", {
			windowId,
			bounds: { windowState },
		});
		const state = windowState === "normal" ? "visible" : "hidden";
		await waitFor(
			async () => (await this.#life()).state === state,
			`the page is ${state}`,
			STEP,
		);
	}

	/**
	 * Hides the page by minimizing its window. `stopped`: the whole browser is
	 * stopped too (SIGSTOP), as a phone's system stops an app in the
	 * background: no code runs and the page is told nothing.
	 */
	async background(stopped: boolean) {
		await this.#page.evaluate(WATCH_LIFE);
		assert.equal((await this.#life()).state, "visible");
		await this.#window("minimized");
		assert.deepEqual((await this.#life()).events, ["visibilitychange hidden"]);
		if (stopped) {
			this.#stopped = await processTree(this.#pid);
			for (const p of this.#stopped) process.kill(p, "SIGSTOP");
			await waitFor(
				async () => {
					const stats = await Promise.all(
						this.#stopped.map((p) => readFile(`/proc/${p}/stat`, "utf8")),
					);
					return stats.every((s) => /\) [TZ] /.test(s));
				},
				"the browser is stopped",
				STEP,
			);
			return;
		}
		const { ticks } = await this.#life();
		await sleep(3000);
		assert.ok((await this.#life()).ticks > ticks, "its timers go on");
	}

	/** Shows the page again (a stopped browser goes on first); when, as a `now()` time. */
	async foreground(): Promise<number> {
		const at = now();
		for (const p of this.#stopped) process.kill(p, "SIGCONT");
		this.#stopped = [];
		await this.#window("normal");
		assert.deepEqual((await this.#life()).events, [
			"visibilitychange hidden",
			"visibilitychange visible",
		]);
		return at;
	}
}

// ---- the world ----

export interface HalfOpenChat {
	w: RepoWorld;
	/** The title and labels of the chat that is open. */
	title: string;
	p: WatchedPage;
	/** Adds lines to the chat's log: only a read tells the page of them. */
	writes(notes: Notes): Promise<void>;
}

/** A world with an ended chat of `notes`; `run` starts its runner and gives its page. */
export async function halfOpenChat(
	notes: Notes,
	run: (w: RepoWorld) => Promise<Page>,
): Promise<HalfOpenChat> {
	const w = await repoWorld();
	const page = await run(w);
	const title = "Chat on a bad link";
	const id = await newEndedChat(w, title, notes);
	const p = await WatchedPage.open(page, id);
	assert.deepEqual(await p.chat.labels(), notes.labels, "the chat is open");
	assert.equal(await p.row(title).count(), 1, "the chat is in the list");
	return {
		w,
		title,
		p,
		writes: ({ lines }) =>
			appendFile(
				join(w.paths.stateDir, "sessions", id, "out.jsonl"),
				lines
					.map((l) => `${JSON.stringify({ session_id: id, ...l })}\n`)
					.join(""),
			),
	};
}

/** An ended chat on the world's runner. */
export const newEndedChat = (w: RepoWorld, title: string, notes: Notes) =>
	endedChat(w.paths.stateDir, w.home, title, [startLine, ...notes.lines]);

/** The world's runner, its link to the hub going through `http`. */
export async function runnerOver(w: RepoWorld, http: string) {
	w.runner = await repoRunner({ ...w, http });
}

/** A paired page of the world, its link to the hub going through `http`. */
export const pageOver = (w: RepoWorld, http: string) =>
	repoPage({ ...w, http });
