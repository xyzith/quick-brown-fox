import { chmod, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import {
	type DeviceList,
	type Envelope,
	importPublicKey,
	keyId,
	PAIR_TIMEOUT_MS,
	pairCode,
	pairCodeMatches,
	parseCommandBody,
	Verifier,
} from "@fox/shared";
import { controlSocket } from "../paths.ts";
import type { Runner } from "../runner.ts";

/** Wrong codes allowed per pairing window before it closes. */
const PAIR_ATTEMPTS = 3;

interface PendingPair {
	conn: string;
	pub: string;
	kid: string;
	name: string;
	code: string;
	list?: DeviceList;
	/** Runs out PAIR_TIMEOUT_MS after the request came. */
	timer: NodeJS.Timeout;
}

/** A `fox-runner pair` process on the control socket. */
interface PairWindow {
	sock: Socket;
	pending?: PendingPair;
	attempts: number;
}

/** Control socket lines (newline-delimited JSON), runner → pair CLI. */
export type ControlOut =
	| { t: "waiting"; runnerKid: string }
	| { t: "request"; name: string; kid: string }
	| { t: "paired"; name: string; kid: string }
	| { t: "wrong"; left: number }
	| { t: "closed"; reason: string }
	| { t: "worker.result"; ok: boolean; result?: unknown; error?: string };
/** Pair / worker CLI → runner. */
export type ControlIn =
	| { t: "pair" }
	| { t: "code"; code: string }
	| { t: "worker"; token: string; op: WorkerOp; args: Record<string, unknown> }
	| { t: "ticket"; token: string; op: string; args: Record<string, unknown> };

export type WorkerOp = "create" | "list" | "send" | "wait" | "read" | "close";

/** The control socket: `fox-runner pair` (pairing a browser) and the sessions' `worker` / `ticket` CLI. */
export class Control {
	readonly #r: Runner;

	constructor(r: Runner) {
		this.#r = r;
	}

	#servers: Server[] = [];
	#pair?: PairWindow;
	/** Pairing: the key is the one being offered, so it is looked up from the request itself. */
	#verifier!: Verifier;

	// Pairing request bodies are checked before verify, so this only resolves a key the request carries.
	#offered = new Map<string, string>();
	async #offeredKey(kid: string) {
		const pub = this.#offered.get(kid);
		return pub ? importPublicKey(pub) : undefined;
	}

	async onPairRequest(conn: string, env: Envelope) {
		const parsed = parseCommandBody("pair.request", env.body);
		if (!parsed.ok)
			return this.#r.sendTo(conn, "pair.error", { reason: parsed.error });
		const { pub, name, list } = parsed.body;
		const win = this.#pair;
		if (!win)
			return this.#r.sendTo(conn, "pair.error", {
				reason: "not pairing: run `fox-runner pair` on this runner's machine",
			});

		let kid: string;
		try {
			await importPublicKey(pub);
			kid = await keyId(pub);
		} catch {
			return this.#r.sendTo(conn, "pair.error", { reason: "bad public key" });
		}
		if (env.from !== kid)
			return this.#r.sendTo(conn, "pair.error", {
				reason: "envelope not signed by the offered key",
			});
		this.#offered.set(kid, pub);
		const v = await this.#verifier.verify(env);
		this.#offered.delete(kid);
		if (!v.ok) return this.#r.sendTo(conn, "pair.error", { reason: v.reason });

		const code = await pairCode(pub, this.#r.key.pub);
		// One request per window, checked after the last await so two requests
		// arriving together cannot both pass. Replacing one would leave its
		// browser waiting forever and ask the terminal for two codes at once.
		if (this.#pair !== win)
			return this.#r.sendTo(conn, "pair.error", { reason: "pairing closed" });
		if (win.pending)
			return this.#r.sendTo(conn, "pair.error", {
				reason: "another device is pairing; try again after it finishes",
			});
		// Timed here too: the page may be gone, and its code never changes.
		const timer = setTimeout(() => {
			void this.#r.sendTo(conn, "pair.error", { reason: "timed out" });
			this.#closePair(win, "timed out waiting for the code");
		}, PAIR_TIMEOUT_MS);
		win.pending = { conn, pub, kid, name, code, list, timer };
		this.#controlSend(win, { t: "request", name, kid });
	}

	/** Only the device whose request waits may take it back; anything else is ignored. */
	async onPairCancel(env: Envelope) {
		const win = this.#pair;
		const p = win?.pending;
		if (!win || !p || env.from !== p.kid) return;
		this.#offered.set(p.kid, p.pub);
		const v = await this.#verifier.verify(env);
		this.#offered.delete(p.kid);
		if (v.ok && win.pending === p)
			this.#closePair(win, "cancelled in the browser");
	}

	async #onPairCode(win: PairWindow, typed: string) {
		const p = win.pending;
		if (!p) return;
		if (pairCodeMatches(typed, p.code)) {
			clearTimeout(p.timer);
			this.#r.devicesTaken(await this.#r.devices.add(p.pub, p.name, p.list));
			this.#r.log(`paired device ${p.name} (${p.kid})`);
			await this.#r.sendTo(p.conn, "pair.ok", {
				device: p.kid,
				runnerPub: this.#r.key.pub,
			});
			this.#controlSend(win, { t: "paired", name: p.name, kid: p.kid });
			return this.#closePair(win, "done");
		}
		win.attempts++;
		const left = PAIR_ATTEMPTS - win.attempts;
		if (left > 0) return this.#controlSend(win, { t: "wrong", left });
		await this.#r.sendTo(p.conn, "pair.error", { reason: "wrong code" });
		this.#closePair(win, "too many wrong codes");
	}

	#closePair(win: PairWindow, reason: string) {
		if (this.#pair === win) this.#pair = undefined;
		clearTimeout(win.pending?.timer);
		// A code still on its way pairs nothing.
		win.pending = undefined;
		this.#controlSend(win, { t: "closed", reason });
		win.sock.end();
	}

	/** `notBefore`: pairing requests signed before it (this start) are refused. */
	async listenControl(notBefore: number) {
		this.#verifier = new Verifier({
			lookup: (kid) => this.#offeredKey(kid),
			notBefore,
		});
		await this.#listen(controlSocket(this.#r.o.paths), (sock) =>
			this.#onControl(sock, true),
		);
		// What sandboxed sessions reach: no pairing (FOX-316).
		await this.#listen(
			controlSocket({
				...this.#r.o.paths,
				stateDir: this.#r.sandbox.socketDir,
			}),
			(sock) => this.#onControl(sock, false),
		);
	}

	close() {
		for (const s of this.#servers) s.close();
	}

	async #listen(path: string, on: (sock: Socket) => void) {
		await rm(path, { force: true });
		const server = createServer(on);
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(path, () => resolve());
		});
		await chmod(path, 0o600);
		this.#servers.push(server);
	}

	#onControl(sock: Socket, mayPair: boolean) {
		let buf = "";
		let win: PairWindow | undefined;
		sock.setEncoding("utf8");
		sock.on("error", () => {});
		sock.on("data", (chunk: string) => {
			buf += chunk;
			// Room for a worker prompt (≤100k chars, JSON-escaped).
			if (buf.length > 1_000_000) return sock.destroy();
			for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
				const line = buf.slice(0, nl);
				buf = buf.slice(nl + 1);
				let msg: ControlIn;
				try {
					msg = JSON.parse(line);
				} catch {
					return sock.destroy();
				}
				if (msg.t === "pair" && !win) {
					if (!mayPair) return sock.destroy();
					if (this.#pair)
						this.#closePair(this.#pair, "another pair window opened");
					win = { sock, attempts: 0 };
					this.#pair = win;
					this.#controlSend(win, { t: "waiting", runnerKid: this.#r.key.kid });
				} else if (msg.t === "code" && win && typeof msg.code === "string") {
					void this.#onPairCode(win, msg.code);
				} else if (msg.t === "worker" && !win) {
					void this.#r.workers.onWorker(sock, msg);
					return;
				} else if (msg.t === "ticket" && !win) {
					void this.#r.ticketCli.onTicketCli(sock, msg);
					return;
				}
			}
		});
		sock.on("close", () => {
			if (win) this.#closePair(win, "terminal closed");
		});
	}

	#controlSend(win: PairWindow, m: ControlOut) {
		if (!win.sock.destroyed) win.sock.write(`${JSON.stringify(m)}\n`);
	}
}
