/**
 * The page's Cloudflare Access login (FOX-53). Access alone handles the
 * login; the hub only tells the page when its JWT was issued and expires
 * (GET /admin/api/session). When the owner uses the page (an /admin/api call
 * or a command over /admin/ws, while the browser says a person just acted)
 * and the JWT is over 5 minutes old, the page loads /admin/renew in a hidden
 * iframe: on the way there Access re-issues an expired app token from the
 * global session, without the IdP. Then it reads the session again.
 * A session read Access answers with 401 (or a redirect to its login)
 * means the login is gone: `expired`, and the page shows 「登入已過期」.
 * It never navigates the page itself. Idle pages renew nothing.
 */
import { api, apiHooks, withTimeout } from "./api.ts";
import type { BrowserConn } from "./conn.ts";
import { el } from "./dom.ts";

/** A JWT older than this is renewed on the next action. */
const RENEW_AFTER_S = 5 * 60;
/** After a renewal try, the next waits this long (Access re-issues only expired tokens). */
const RETRY_MS = RENEW_AFTER_S * 1000;
const FRAME_TIMEOUT_MS = 20_000;

/** /admin/renew in a hidden iframe; resolves when it loaded (or gave up), and removes it. */
function renewFrame(): Promise<void> {
	return new Promise((done) => {
		const f = el("iframe", {
			hidden: true,
			title: "Access",
			src: `/admin/renew?t=${Date.now()}`,
		});
		const end = () => {
			clearTimeout(timer);
			f.remove();
			done();
		};
		const timer = setTimeout(end, FRAME_TIMEOUT_MS);
		f.addEventListener("load", end, { once: true });
		document.body.append(f);
	});
}

/** The hub's GET /admin/api/session, without the apiHooks (it is not an owner action). */
const readSession = api("/admin/api/session", {
	quiet: true,
	// Access may answer a dead login with a redirect to its login (status 0 here).
	redirect: "manual",
});
/** A session read that has not answered by then says nothing. */
const READ_TIMEOUT_MS = 15_000;
/** An owner's API call waits at most this long for a renewal. */
const HOLD_MS = 40_000;

export class AccessSession {
	/** Access no longer accepts this page's login. */
	expired = false;
	/** Called when `expired` changes. */
	onChange?: () => void;
	/** The JWT's iat and exp on the hub's clock (s), and that clock's lead over ours (ms). */
	#iat?: number;
	#exp?: number;
	#skewMs = 0;
	#lastTry = Number.NEGATIVE_INFINITY;
	#renewing?: Promise<void>;
	#reading?: Promise<void>;
	/** Bumped by each renewal: a read started before it says nothing about now. */
	#generation = 0;

	/**
	 * Listens to every api() call and every command `conn` starts, and reads the
	 * session now; while `expired`, again on any sign the login works again
	 * (the socket back up, an answer but 401). <fox-app> calls `check()` when
	 * the socket keeps failing to connect (Access refuses the upgrade once
	 * the login is gone).
	 */
	watch(conn: BrowserConn) {
		apiHooks.sent = () => this.used();
		apiHooks.answered = (status) => {
			if (status === 401) void this.recheck();
			else if (this.expired) void this.check();
		};
		conn.onCommand = () => void this.used();
		let up = false;
		conn.onStatus(() => {
			const was = up;
			up = conn.connected;
			if (up && !was && this.expired) void this.check();
		});
		void this.check();
	}

	/** Reads the session (one read at a time); a 401 sets `expired`. */
	check(): Promise<void> {
		this.#reading ??= this.#read().finally(() => {
			this.#reading = undefined;
		});
		return this.#reading;
	}

	async #read() {
		const generation = this.#generation;
		const sentAt = Date.now();
		let expired: boolean;
		try {
			const j = await withTimeout(
				readSession<{
					iat?: unknown;
					exp?: unknown;
					now?: unknown;
				}>("GET"),
				READ_TIMEOUT_MS,
			);
			if (generation !== this.#generation) return;
			if (typeof j.iat === "number") this.#iat = j.iat;
			if (typeof j.exp === "number") this.#exp = j.exp;
			if (typeof j.now === "number") this.#skewMs = j.now * 1000 - sentAt;
			expired = false;
		} catch (e) {
			// Only Access's 401 (api() asks for it) or its redirect to the login
			// (status 0) means the login is gone; offline, a down hub, a timeout
			// or a 403 say nothing.
			const status = (e as { status?: number }).status;
			if (status !== 401 && status !== 0) return;
			if (generation !== this.#generation) return;
			expired = true;
		}
		if (this.expired === expired) return;
		this.expired = expired;
		this.onChange?.();
	}

	/**
	 * Something went out (an API call, a command): if a person sent it and
	 * the JWT is over RENEW_AFTER_S old, renew in the background. Returns
	 * the renewal when the JWT has already expired, so an API call waits for
	 * it instead of going out with the dead cookie.
	 */
	used(): Promise<void> | undefined {
		const now = Date.now();
		const expAt = this.#expAt();
		const late = expAt !== undefined && now >= expAt;
		if (this.#renewing) return late ? this.#hold() : undefined;
		if (!navigator.userActivation?.isActive) return;
		if (this.#iat === undefined && !this.expired) {
			void this.check(); // the first read failed: nothing to judge by yet
			return;
		}
		// A try before exp did nothing (Access re-issues only expired tokens):
		// once exp has passed, the throttle does not hold the one that counts.
		const freshTry = late && this.#lastTry < (expAt ?? 0);
		if (!freshTry && now - this.#lastTry < RETRY_MS) return;
		const age = (now + this.#skewMs) / 1000 - (this.#iat ?? 0);
		if (!this.expired && age < RENEW_AFTER_S) return;
		this.#lastTry = now;
		this.#renewing = this.#renew().finally(() => {
			this.#renewing = undefined;
		});
		return late ? this.#hold() : undefined;
	}

	/** The renewal under way, for an API call to wait on, but never past HOLD_MS. */
	#hold() {
		return withTimeout(this.#renewing ?? Promise.resolve(), HOLD_MS).catch(
			() => {},
		);
	}

	/** When the JWT expires, on our clock (ms). */
	#expAt() {
		return this.#exp === undefined
			? undefined
			: this.#exp * 1000 - this.#skewMs;
	}

	async #renew() {
		await renewFrame();
		this.#generation++; // reads still under way began with the old cookie
		await this.#reading;
		await this.check();
	}

	/** Something was refused (a 401, a socket Access turned away): read the session, after any renewal under way. */
	async recheck() {
		await this.#renewing;
		await this.check();
	}
}
