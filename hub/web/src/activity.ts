import {
	durationText,
	type SessionActivity,
} from "../../../shared/src/index.ts";
import { showText } from "./dom.ts";

/** 思考中 / 正在跑 Bash（等 3 個） / 回覆中. */
export function activityLabel(a: SessionActivity): string {
	if (a.kind === "thinking") return "Thinking";
	if (a.kind === "replying") return "Replying";
	const n = a.tools ?? 1;
	return `Running ${a.tool || "a tool"}${n > 1 ? ` (+${n - 1} more)` : ""}`;
}

/** 「背景任務（N）」, or "" for none. */
export function backgroundLabel(n: number | undefined): string {
	return n ? `Background tasks (${n})` : "";
}

/** Silence is said from here on; a running tool writes a line every 30 s. */
const QUIET_MS = 60_000;

/**
 * <fox-activity>: what claude is doing and for how long (FOX-9). The
 * chat calls `show` with each session list; the start comes from the
 * runner's elapsedMs (this device's clock is never compared with the
 * runner's), and the element counts on by itself. After a minute without
 * any output it adds for how long (FOX-219), counted the same way from the
 * newest line: `heard` when it came live, else the activity's `quiet`.
 */
export class FoxActivity extends HTMLElement {
	#activity?: SessionActivity;
	/** The stretch the start belongs to; kept while hidden (a question). */
	#anchored?: number;
	/** performance.now() at which that stretch began. */
	#start = 0;
	/** The newest output line known, and its performance.now(). */
	#heard = { seq: -1, at: 0 };
	/** The chat has no line newer than #heard: its silence is known. */
	#quietKnown = false;
	#timer?: ReturnType<typeof setInterval>;

	/**
	 * `listAt`: performance.now() when the list carrying `a` arrived. Every
	 * list is late by its trip over the wire, never early, so within one
	 * stretch the earliest start is the best one, and the seconds never step back.
	 * `lastSeq` is the newest line the chat has; undefined while lines may be
	 * missing (the runner is out of reach): then no silence is claimed.
	 */
	show(
		a: SessionActivity | undefined,
		listAt: number,
		lastSeq: number | undefined,
	) {
		if (a) {
			const start = listAt - a.elapsedMs;
			if (a.stretch !== this.#anchored) {
				this.#anchored = a.stretch;
				this.#start = start;
			} else this.#start = Math.min(this.#start, start);
			if (a.quiet) this.heard(a.quiet.seq, listAt - a.quiet.ms);
		}
		this.#quietKnown = this.#heard.seq === lastSeq;
		this.#activity = a;
		this.#tick();
		this.#sync();
	}

	/** Output line `seq` came at `at` (performance.now()); the earliest word of it wins. */
	heard(seq: number, at: number) {
		if (seq > this.#heard.seq) this.#heard = { seq, at };
		else if (seq === this.#heard.seq)
			this.#heard.at = Math.min(this.#heard.at, at);
	}

	connectedCallback() {
		this.#sync();
	}
	disconnectedCallback() {
		this.#sync();
	}

	/** A timer only while shown and on the page. */
	#sync() {
		const want = Boolean(this.#activity && this.isConnected);
		if (want && !this.#timer)
			this.#timer = setInterval(() => this.#tick(), 1000);
		if (!want && this.#timer) {
			clearInterval(this.#timer);
			this.#timer = undefined;
		}
	}

	#tick() {
		const a = this.#activity;
		if (!a) return showText(this, "");
		const now = performance.now();
		const quietMs = this.#quietKnown ? now - this.#heard.at : 0;
		showText(
			this,
			[
				activityLabel(a),
				durationText(now - this.#start),
				quietMs >= QUIET_MS && `no output for ${durationText(quietMs)}`,
			]
				.filter(Boolean)
				.join(" · "),
		);
	}
}

customElements.define("fox-activity", FoxActivity);

declare global {
	interface HTMLElementTagNameMap {
		"fox-activity": FoxActivity;
	}
}
