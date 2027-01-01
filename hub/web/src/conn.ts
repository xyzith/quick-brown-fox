import {
	type Ack,
	type CmdTarget,
	type CommandBodies,
	type CommandType,
	DEAD_MS,
	DeviceConn,
	type DeviceConnOptions,
	isRead,
	Keepalive,
	type PairingCommand,
	PING_MS,
	type ReadType,
	type RunnerId,
	type RunnerPin,
	type SigningKey,
} from "../../../shared/src/index.ts";

/** A link checked while nothing at all comes in for this long is dead (FOX-276). */
const SILENT_MS = 5_000;
/** The longest a check waits for a big answer on a slow link. */
const MAX_PATIENCE_MS = 30_000;
/** A poor phone uplink, bytes per ms: what is sent may keep an answer back this long. */
const SLOW_UPLINK = 25;

/**
 * setTimeout that runs only while the page is visible: hiding the page stops
 * it, and it starts over once the page is back. Returns what clears it.
 */
function visibleTimeout(fn: () => void, ms: number): () => void {
	const ac = new AbortController();
	let t: ReturnType<typeof setTimeout> | undefined;
	const clear = () => {
		clearTimeout(t);
		ac.abort();
	};
	const run = () => {
		clearTimeout(t);
		if (document.visibilityState !== "visible") return;
		t = setTimeout(() => {
			clear();
			fn();
		}, ms);
	};
	document.addEventListener("visibilitychange", run, { signal: ac.signal });
	run();
	return clear;
}

/**
 * DeviceConn over the page's own WebSocket to /admin/ws, reconnecting.
 * Access cookies ride along on the upgrade; nothing else authenticates here.
 * A half-open socket never reports itself, so a read, and the page coming
 * back to the foreground, check it (FOX-276).
 */
export class BrowserConn extends DeviceConn {
	#ws?: WebSocket;
	#delay = 1000;
	/** The wait before the next connect. */
	#retry?: ReturnType<typeof setTimeout>;
	/** Gives the current socket up and connects again at once. */
	#giveUp?: () => void;
	/** Stops the check of the link that is running. */
	#checked?: () => void;
	/** The reads that wait for their answer. */
	#reading: ReadType[] = [];
	/**
	 * How long a check waits for each read: doubled by each link given up on
	 * it, until one is answered, so a slow link still gets a big answer through.
	 */
	#patience = new Map<ReadType, number>();
	/** performance.now() when a slow link has sent all it was given. */
	#sentBy = 0;
	/** Consecutive failed connects; many in a row usually means the Access session expired. */
	failures = 0;
	onFailures?: (n: number) => void;

	/** The runners usable now, as one string that changes when one comes or goes. */
	get usableIds(): string {
		return this.runners
			.filter((r) => this.usable(r.id))
			.map((r) => r.id)
			.join();
	}

	constructor(key: SigningKey, pins?: RunnerPin[], o?: DeviceConnOptions) {
		super(key, pins, o);
		document.addEventListener("visibilitychange", () => {
			if (document.visibilityState !== "visible") return;
			if (this.#ws) this.#check();
			else if (this.#retry !== undefined) this.start();
		});
	}

	/**
	 * Called as each command or pairing request starts, connected or not
	 * (the page renews its Access login on the owner's commands, #53).
	 */
	onCommand?: () => void;

	override command<K extends Exclude<CommandType, PairingCommand>>(
		type: K,
		body: CommandBodies[K],
		timeoutMs?: number,
		target?: CmdTarget,
	): Promise<Ack> {
		this.onCommand?.();
		return super.command(type, body, timeoutMs, target);
	}

	override pair(name: string, runner: RunnerId, signal?: AbortSignal) {
		this.onCommand?.();
		return super.pair(name, runner, signal);
	}

	/** A read checks the link for as long as it waits. */
	override async read<T, K extends ReadType>(
		type: K,
		body: CommandBodies[K],
		to: RunnerId,
		timeoutMs?: number,
	): Promise<T> {
		const check = () => {
			if (this.connected) this.#check();
		};
		this.#reading.push(type);
		check();
		const t = setInterval(check, SILENT_MS);
		try {
			const r = await super.read<T, K>(type, body, to, timeoutMs);
			this.#patience.delete(type);
			return r;
		} finally {
			clearInterval(t);
			this.#reading.splice(this.#reading.indexOf(type), 1);
		}
	}

	/** The time a read waits does not count while the page is in the background. */
	protected override timer(type: CommandType, ms: number, late: () => void) {
		return isRead(type)
			? visibleTimeout(late, ms)
			: super.timer(type, ms, late);
	}

	/** Asks the hub for a sign of life; none in time: the link is dead. */
	#check() {
		if (this.connected) this.#ws?.send(JSON.stringify({ t: "ping" }));
		const patience = (type: ReadType) => this.#patience.get(type) ?? SILENT_MS;
		const uploading = Math.max(0, this.#sentBy - performance.now());
		this.#checked ??= visibleTimeout(
			() => {
				for (const type of new Set(this.#reading))
					this.#patience.set(
						type,
						Math.min(patience(type) * 2, MAX_PATIENCE_MS),
					);
				this.#giveUp?.();
			},
			Math.max(SILENT_MS, ...this.#reading.map(patience)) + uploading,
		);
	}

	#checkOver() {
		this.#checked?.();
		this.#checked = undefined;
	}

	/** The socket to the hub is open. */
	get connected(): boolean {
		return this.#ws?.readyState === WebSocket.OPEN;
	}

	start() {
		clearTimeout(this.#retry);
		this.#retry = undefined;
		const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/admin/ws`;
		const ws = new WebSocket(url);
		this.#ws = ws;
		let opened = false;
		// close() on a dead link can wait a long time for the handshake;
		// reconnect now and ignore whatever this socket does later.
		const giveUp = () => {
			alive.stop();
			ws.close();
			if (this.#lost(ws, opened)) this.start();
		};
		this.#giveUp = giveUp;
		const alive = new Keepalive({
			intervalMs: PING_MS,
			deadMs: DEAD_MS,
			ping: () => {
				if (ws.readyState === WebSocket.OPEN)
					ws.send(JSON.stringify({ t: "ping" }));
			},
			dead: giveUp,
		});
		ws.onmessage = (e) => {
			if (this.#ws !== ws) return;
			alive.seen();
			this.#checkOver();
			if (typeof e.data === "string") void this.receive(e.data);
		};
		ws.onopen = () => {
			opened = true;
			this.#checkOver();
			alive.start();
			this.failures = 0;
			this.#delay = 1000;
			this.#sentBy = 0;
			this.attach((d) => {
				this.#sentBy =
					Math.max(this.#sentBy, performance.now()) + d.length / SLOW_UPLINK;
				ws.send(d);
			});
		};
		ws.onclose = () => {
			alive.stop();
			if (!this.#lost(ws, opened)) return;
			this.#retry = setTimeout(() => this.start(), this.#delay);
			this.#delay = Math.min(this.#delay * 2, 10_000);
		};
	}

	/** `ws` is gone; false when it was not the current one any more. */
	#lost(ws: WebSocket, opened: boolean): boolean {
		if (this.#ws !== ws) return false;
		this.#ws = undefined;
		this.#checkOver();
		this.attach(undefined);
		if (!opened) this.onFailures?.(++this.failures);
		return true;
	}
}
