/**
 * Application-level keepalive for the hub sockets. Cloudflare drops idle
 * WebSockets (close 1006), and a half-open socket never reports itself, so
 * each client pings the hub and gives up on a link that stays silent.
 * Browsers cannot send WebSocket ping frames, hence JSON frames.
 */
export interface KeepaliveOptions {
	/** How often to ping. */
	intervalMs: number;
	/**
	 * Declare the link dead when nothing has come back this long after the
	 * first unanswered ping. Counted from the ping, not the last frame, so a
	 * throttled background tab (timers once a minute) is not judged dead.
	 */
	deadMs: number;
	ping: () => void;
	/** Called once; close the socket here and let the reconnect logic run. */
	dead: () => void;
}

/** The page's: well under Cloudflare's 100 s idle cut (its reads check the link themselves). */
export const PING_MS = 25_000;
export const DEAD_MS = 60_000;

/** A runner's (FOX-276): a half-open link is noticed 12 to 16 s after it went dead. */
export const RUNNER_PING_MS = 4_000;
export const RUNNER_DEAD_MS = 12_000;

export class Keepalive {
	readonly #o: KeepaliveOptions;
	#timer?: ReturnType<typeof setInterval>;
	/** When the oldest ping still waiting for any frame was sent. */
	#waiting?: number;

	constructor(o: KeepaliveOptions) {
		this.#o = o;
	}

	start() {
		this.stop();
		this.#waiting = undefined;
		this.#timer = setInterval(() => this.#tick(), this.#o.intervalMs);
	}

	stop() {
		clearInterval(this.#timer);
		this.#timer = undefined;
	}

	/** Any frame from the hub counts as a sign of life. */
	seen() {
		this.#waiting = undefined;
	}

	#tick() {
		const now = Date.now();
		if (this.#waiting !== undefined && now - this.#waiting >= this.#o.deadMs) {
			this.stop();
			this.#o.dead();
			return;
		}
		this.#waiting ??= now;
		this.#o.ping();
	}
}
