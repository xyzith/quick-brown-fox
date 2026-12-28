import {
	type HubToRunnerFrame,
	Keepalive,
	type Pong,
	parseHubToRunnerFrame,
	RUNNER_DEAD_MS,
	RUNNER_PING_MS,
	type RunnerFrame,
} from "@fox/shared";
import WebSocket from "ws";

export interface HubClientOptions {
	url: string;
	/** Sent on every (re)connect: the Access service token headers in production. */
	headers: () => Record<string, string> | Promise<Record<string, string>>;
	/** Called after each connect; send hello here. */
	onOpen: () => void;
	onFrame: (f: Exclude<HubToRunnerFrame, Pong>) => void;
	log?: (msg: string) => void;
	/** Wait after being replaced by another runner (close 4000). Default 60s. */
	replacedDelayMs?: number;
	/** First wait before a redial, doubled up to 30s; reset on connect. Default 1000ms. */
	retryMs?: number;
	/** Keepalive timing; see shared/keepalive.ts. */
	pingMs?: number;
	deadMs?: number;
}

/** Keeps one WebSocket to the hub open, reconnecting with backoff. A runner never listens; it dials out. */
export class HubClient {
	readonly #o: HubClientOptions;
	#ws?: WebSocket;
	#stopped = false;
	#delay: number;
	#timer?: NodeJS.Timeout;

	constructor(o: HubClientOptions) {
		this.#o = o;
		this.#delay = o.retryMs ?? 1000;
	}

	get connected(): boolean {
		return this.#ws?.readyState === WebSocket.OPEN;
	}

	start() {
		this.#stopped = false;
		void this.#connect();
	}

	stop() {
		this.#stopped = true;
		clearTimeout(this.#timer);
		this.#ws?.close(1000, "runner stopping");
	}

	send(f: RunnerFrame) {
		if (this.connected) this.#ws?.send(JSON.stringify(f));
	}

	async #connect() {
		const log = this.#o.log ?? (() => {});
		let headers: Record<string, string>;
		try {
			headers = await this.#o.headers();
		} catch (e) {
			log(`hub: headers failed: ${(e as Error).message}`);
			return this.#retry(30_000);
		}
		if (this.#stopped) return;
		const ws = new WebSocket(this.#o.url, {
			headers,
			handshakeTimeout: 15_000,
		});
		this.#ws = ws;
		const alive = new Keepalive({
			intervalMs: this.#o.pingMs ?? RUNNER_PING_MS,
			deadMs: this.#o.deadMs ?? RUNNER_DEAD_MS,
			ping: () => {
				if (ws.readyState === WebSocket.OPEN)
					ws.send(JSON.stringify({ t: "ping" }));
			},
			dead: () => {
				log("hub: no answer to pings, reconnecting");
				// terminate(): a half-open socket would never finish a close handshake.
				ws.terminate();
			},
		});
		ws.on("open", () => {
			this.#delay = this.#o.retryMs ?? 1000;
			log(`hub: connected ${this.#o.url}`);
			alive.start();
			this.#o.onOpen();
		});
		ws.on("message", (data, isBinary) => {
			alive.seen();
			if (isBinary) return;
			const f = parseHubToRunnerFrame(data.toString("utf8"));
			if (f && f.t !== "pong") this.#o.onFrame(f);
		});
		ws.on("unexpected-response", (_req, res) => {
			log(`hub: refused with HTTP ${res.statusCode}`);
		});
		ws.on("error", (e) => log(`hub: ${e.message}`));
		ws.on("close", (code, reason) => {
			alive.stop();
			if (this.#ws !== ws) return;
			this.#ws = undefined;
			if (this.#stopped) return;
			log(`hub: closed ${code} ${reason.toString()}`);
			// 4000 = another runner took over; do not fight it every second.
			this.#retry(
				code === 4000 ? (this.#o.replacedDelayMs ?? 60_000) : undefined,
			);
		});
	}

	#retry(delay?: number) {
		if (this.#stopped) return;
		const d = delay ?? this.#delay;
		this.#delay = Math.min(this.#delay * 2, 30_000);
		this.#timer = setTimeout(() => void this.#connect(), d);
	}
}
