/**
 * FOX-259 helpers: a chat page whose read the test cuts off. The page's
 * socket to the hub runs through a proxy (`PageLink`) that can hold one read
 * back, so the test knows it was sent and has no answer when the runner is
 * killed or the socket cut. The chat is an ended session (`endedChat`): no
 * live event tells the page of lines added to its log, only a read does.
 */
import assert from "node:assert/strict";
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page, WebSocketRoute } from "playwright";
import { agentTab } from "./agents.ts";
import { endedChat } from "./chat-time.ts";
import { ChatWindow, type Notes, startLine } from "./chat-window.ts";
import { killableRunner } from "./edit-ask.ts";
import {
	type RepoWorld,
	repoPage,
	repoRunner,
	repoWorld,
} from "./repo-world.ts";
import { sleep, waitFor } from "./util.ts";

const STEP = 10_000;
/** The owner's limit: what a cut read was for shows this soon after the connection is back. */
const BACK_MS = 5000;
/** The longest a read waits for its answer (`DeviceConn.command`), and some. */
const READ_TIMEOUT_MS = 31_000;

type ReadType = "session.history" | "session.list";
type ReadBody = { before?: unknown };

/** One read the page sent and the proxy keeps. */
class HeldRead {
	readonly matches: (type: string, body: ReadBody) => boolean;
	/** performance.now() when the page sent it. */
	sentAt?: number;
	id?: string;
	answered = false;
	pass = () => {};

	constructor(type: ReadType, wanted: (body: ReadBody) => boolean) {
		this.matches = (t, b) => t === type && wanted(b);
	}

	get sent() {
		return this.sentAt !== undefined;
	}

	/** The page sent it and got no answer. */
	pending(when: string) {
		assert.ok(this.sent, `the page sent the read ${when}`);
		assert.equal(this.answered, false, `the read has no answer ${when}`);
	}
}

/** The page's socket to the hub, through the test. */
class PageLink {
	#page?: WebSocketRoute;
	#hub?: WebSocketRoute;
	#held?: HeldRead;
	#pongs = 0;
	/** Sockets the page has opened. */
	opened = 0;
	/** What the hub last told the page's present socket about nova. */
	online = false;

	async on(page: Page) {
		await page.routeWebSocket(/\/admin\/ws$/, (ws) => {
			const hub = ws.connectToServer();
			this.#page = ws;
			this.#hub = hub;
			this.opened++;
			this.online = false;
			ws.onMessage((m) => this.#fromPage(String(m), () => hub.send(m)));
			hub.onMessage((m) => {
				this.#fromHub(String(m));
				ws.send(m);
			});
		});
	}

	/** Holds back the page's next read of `type` that is `wanted`. */
	holdNext(type: ReadType, wanted: (body: ReadBody) => boolean) {
		this.#held = new HeldRead(type, wanted);
		return this.#held;
	}

	#fromPage(raw: string, pass: () => void) {
		const { env } = JSON.parse(raw) as {
			env?: { id: string; type: string; body: ReadBody };
		};
		const h = this.#held;
		if (!env || !h || h.sent || !h.matches(env.type, env.body)) return pass();
		h.sentAt = performance.now();
		h.id = env.id;
		h.pass = pass;
	}

	#fromHub(raw: string) {
		const f = JSON.parse(raw) as {
			t: string;
			re?: string;
			runners?: { id: string; online: boolean }[];
			env?: { type: string; body: { re?: string } };
		};
		if (f.t === "pong") this.#pongs++;
		if (f.t === "runner")
			this.online =
				f.runners?.some((r) => r.id === "nova" && r.online) ?? false;
		const re = f.t === "cmd.error" ? f.re : f.env?.body.re;
		if (re && re === this.#held?.id) this.#held.answered = true;
	}

	/** Hands the held read to the hub; resolves once the hub has taken it. */
	async release(read: HeldRead) {
		const n = this.#pongs;
		read.pass();
		// The hub takes frames in order: its pong comes after the read.
		this.#hub?.send(JSON.stringify({ t: "ping" }));
		await waitFor(() => this.#pongs > n, "the hub took the read", STEP);
	}

	/** The connection breaks, for the page and the hub alike. */
	async cut() {
		await this.#hub?.close();
		await this.#page?.close();
	}
}

interface CutoffChat {
	w: RepoWorld;
	page: Page;
	chat: ChatWindow;
	link: PageLink;
	/** Adds lines to the chat's log. */
	writes(lines: readonly object[]): Promise<void>;
	/** Every message the page's toast was given, cleared or not. */
	toasts(): Promise<string[]>;
	/** The runner's process stops answering, its connection still up. */
	freeze(): Promise<void>;
	/** SIGKILL to the runner's process; resolves once the page knows. */
	kill(): Promise<void>;
}

/** Notes every text the toasts show. A string: see GATE in chat-window.ts. */
const NOTE_TOASTS = `(() => {
	const proto = customElements.get("fox-toast").prototype;
	const message = Object.getOwnPropertyDescriptor(proto, "message");
	window.foxToasts = [];
	Object.defineProperty(proto, "message", {
		...message,
		set(t) {
			if (t) window.foxToasts.push(t);
			message.set.call(this, t);
		},
	});
})()`;

/** A paired page with an ended chat of `notes` open, its runner a process of its own. */
export async function cutoffChat(notes: Notes): Promise<CutoffChat> {
	const w = await repoWorld();
	const proc = await killableRunner(w);
	const page = await repoPage(w);
	const link = new PageLink();
	await link.on(page);
	const id = await endedChat(w.paths.stateDir, w.home, "Cut-off chat", [
		startLine,
		...notes.lines,
	]);
	const chat = new ChatWindow(page);
	await chat.open(id);
	await page.evaluate(NOTE_TOASTS);
	return {
		w,
		page,
		chat,
		link,
		writes: (lines) =>
			appendFile(
				join(w.paths.stateDir, "sessions", id, "out.jsonl"),
				lines
					.map((l) => `${JSON.stringify({ session_id: id, ...l })}\n`)
					.join(""),
			),
		toasts: () => page.evaluate("window.foxToasts") as Promise<string[]>,
		async freeze() {
			proc.kill("SIGSTOP");
			await waitFor(
				async () =>
					/\) T /.test(await readFile(`/proc/${proc.pid}/stat`, "utf8")),
				"the runner's process is stopped",
				STEP,
			);
		},
		async kill() {
			proc.kill("SIGKILL");
			await waitFor(() => !link.online, "the page hears the runner go", STEP);
		},
	};
}

/** The owner presses the Chat tab he is on: the list, then the chat's new messages are read. */
export const reloadChat = (c: CutoffChat) => agentTab(c.page, "Chat");

/** `read` reaches a runner that does not answer; `meanwhile` happens; the runner is killed. */
export async function killMidRead(
	c: CutoffChat,
	read: HeldRead,
	meanwhile = async () => {},
) {
	await waitFor(() => read.sent, "the page sends the read", STEP);
	await c.freeze();
	await c.link.release(read);
	await meanwhile();
	read.pending("when the runner is killed");
	await c.kill();
	read.pending("once the runner is gone");
}

/** A new runner comes online, and the page knows. */
export async function newRunner(c: CutoffChat) {
	await repoRunner(c.w);
	await waitFor(() => c.link.online, "the page hears of the new runner", STEP);
}

/** Within BACK_MS from now the chat shows what `done` wants of its labels. */
export async function showsSoon(
	c: CutoffChat,
	read: HeldRead,
	done: (labels: string[]) => boolean,
	what: string,
) {
	const from = performance.now();
	let shown: string[] = [];
	await waitFor(
		async () => {
			shown = await c.chat.labels();
			return done(shown);
		},
		what,
		BACK_MS,
	).catch(async () => {
		const age = Math.round(performance.now() - (read.sentAt ?? 0));
		assert.fail(
			`${what}: not ${Math.round(performance.now() - from)} ms after the connection was back; ` +
				`the chat shows ${shown.length} items, ${shown[0]} to ${shown.at(-1)}; ` +
				`the cut-off read was sent ${age} ms ago, answered: ${read.answered}; ` +
				`toasts: ${JSON.stringify(await c.toasts())}`,
		);
	});
}

/** No toast came up, also once the cut-off read's own time is over. */
export async function noReadError(c: CutoffChat, read: HeldRead) {
	const left = (read.sentAt ?? 0) + READ_TIMEOUT_MS - performance.now();
	await sleep(Math.max(0, left));
	// A page without its hub link says so (FOX-276): that is no error.
	const errors = (await c.toasts()).filter((t) => t !== "Reconnecting…");
	assert.deepEqual(errors, [], "no error about the cut-off read");
}
