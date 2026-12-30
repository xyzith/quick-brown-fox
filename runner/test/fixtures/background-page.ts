/**
 * A page left in the background while tickets and sessions go on changing
 * (FOX-296): its world, the hub's notices, and what the page then holds.
 *
 * The page is really hidden (`phonePage`: its window is minimized), so no
 * animation frame comes and no animation ends; `hiddenProbe` proves it.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import { type Phone, phonePage } from "./half-open.ts";
import {
	type RepoWorld,
	repoDevice,
	repoReady,
	repoRunner,
	repoUnsigned,
	repoWorld,
} from "./repo-world.ts";
import { sleep, waitFor } from "./util.ts";

const REPO = { name: "other-repo", path: "work/other-repo" };

export class BackgroundPage {
	readonly #w: RepoWorld;
	readonly page: Page;
	readonly phone: Phone;
	/** Tickets that go between running and in review. */
	readonly tickets: number[];
	/** A chat that waits for its owner. */
	readonly session: string;
	#started = 0;

	private constructor(
		w: RepoWorld,
		o: { page: Page; phone: Phone },
		tickets: number[],
		session: string,
	) {
		this.#w = w;
		this.page = o.page;
		this.phone = o.phone;
		this.tickets = tickets;
		this.session = session;
	}

	/** A world with 20 tickets, all in review, and one chat; its page shows the Chat tab. */
	static async open() {
		const w = await repoWorld();
		repoUnsigned(w, REPO);
		// No ticket starts by itself.
		await writeFile(
			join(w.paths.stateDir, "settings.json"),
			JSON.stringify({ autoStart: false }),
			{ mode: 0o600 },
		);
		await repoRunner(w);
		const device = await repoDevice(w);
		await waitFor(() => device.isOnline("nova"), "the device sees nova");
		const tickets: number[] = [];
		for (let i = 1; i <= 20; i++) {
			const id = await repoReady(w, `Ticket number ${i}`, REPO.name);
			w.tickets.start(id, randomUUID(), "nova");
			tickets.push(id);
		}
		const { sessionId } = await device.request<
			{ sessionId: string },
			"session.create"
		>("session.create", { cwd: w.home, prompt: "first message" });
		const o = await phonePage(w, w.http);
		await o.page.evaluate('localStorage.setItem("fox.theme", "fox")');
		// The mascot reads the tickets too, but only while she is shown (FOX-318).
		await o.page.evaluate('localStorage.setItem("fox.mascot", "shown")');
		await o.page.reload();
		await o.page
			.locator("fox-session-list button")
			.filter({ hasText: "first message" })
			.waitFor();
		const p = new BackgroundPage(w, o, tickets, sessionId);
		for (const id of tickets) p.#set(id, "review");
		await o.page.evaluate("window.foxSamePage = true");
		return p;
	}

	/** Ticket `id`'s session changes its status; the hub tells the page, as for any change. */
	#set(id: number, status: "running" | "review") {
		this.#w.tickets.sessionOp(id, "s", "status", { status });
		this.#w.relay.ticketChanged(id);
	}

	/** Hidden, and checked to be: no animation frame, no animation's end. */
	async hide() {
		await this.phone.background(false);
		assert.deepEqual(await hiddenProbe(this.page), {
			state: "hidden",
			frames: 0,
			ended: 0,
		});
	}

	/**
	 * `n` notices, one every `gapMs`: by turns a ticket starts, it is handed
	 * in, and the chat's state changed. When it ends no ticket runs and there
	 * are as many tickets and chats as before.
	 */
	async notices(n: number, gapMs: number) {
		assert.equal(n % 3, 0);
		for (let i = 0; i < n; i += 3) {
			const id = this.tickets[this.#started++ % this.tickets.length];
			this.#set(id, "running");
			await sleep(gapMs);
			this.#set(id, "review");
			await sleep(gapMs);
			await this.#w.runner?.broadcast("session.state", {
				sessionId: this.session,
			});
			await sleep(gapMs);
		}
	}

	/** Notices one every `gapMs` until `stop()`, which waits for the last. */
	keepNoticing(gapMs: number) {
		let on = true;
		let sent = 0;
		const done = (async () => {
			while (on) {
				await this.notices(3, gapMs);
				sent += 3;
			}
		})();
		return {
			get sent() {
				return sent;
			},
			stop: () => {
				on = false;
				return done;
			},
		};
	}

	/** A new ticket, told to the page like any other change. */
	async newTicket(title: string) {
		const id = await repoReady(this.#w, title, REPO.name);
		this.#w.relay.ticketChanged(id);
		return id;
	}

	async notReloaded() {
		assert.equal(await this.page.evaluate("window.foxSamePage"), true);
	}

	/** What the page holds after a forced garbage collection. */
	async held() {
		const cdp = await this.page.context().newCDPSession(this.page);
		await cdp.send("HeapProfiler.enable");
		for (let i = 0; i < 3; i++) {
			await cdp.send("HeapProfiler.collectGarbage");
			await sleep(100);
		}
		const { usedSize } = await cdp.send("Runtime.getHeapUsage");
		const { nodes } = await cdp.send("Memory.getDOMCounters");
		await cdp.detach();
		return { heapKB: Math.round(usedSize / 1024), nodes };
	}
}

/** What a hidden page must not do, over a second: draw a frame, or end a CSS animation of 50 ms. */
const PROBE = `(async () => {
	let frames = 0;
	let ended = 0;
	let id = requestAnimationFrame(function count() {
		frames++;
		id = requestAnimationFrame(count);
	});
	const css = new CSSStyleSheet();
	css.replaceSync("@keyframes probe { to { opacity: 0 } } .probe { animation: probe 50ms }");
	document.adoptedStyleSheets.push(css);
	const box = document.createElement("div");
	box.className = "probe";
	box.onanimationend = () => ended++;
	document.body.append(box);
	await new Promise((r) => setTimeout(r, 1000));
	cancelAnimationFrame(id);
	box.remove();
	document.adoptedStyleSheets.pop();
	return { state: document.visibilityState, frames, ended };
})()`;
const hiddenProbe = (page: Page) =>
	page.evaluate(PROBE) as Promise<{
		state: string;
		frames: number;
		ended: number;
	}>;

/** A hub whose every HTTP answer takes `delayMs`, and how many of the page's requests wait at once. */
export class SlowHub {
	#waiting = 0;
	#peak = 0;

	static async start(page: Page, delayMs: number) {
		const hub = new SlowHub();
		await page.route("**/admin/api/**", async (route) => {
			hub.#peak = Math.max(hub.#peak, ++hub.#waiting);
			await sleep(delayMs);
			hub.#waiting--;
			// The page may be gone by now.
			await route.continue().catch(() => {});
		});
		return hub;
	}

	/** The most requests that waited at once while `f` ran, begun once none waits. */
	async peakOver(f: () => Promise<unknown>) {
		await this.#settled();
		this.#peak = 0;
		await f();
		return this.#peak;
	}

	/** Until no request has waited for half a second. */
	async #settled() {
		await waitFor(
			async () => {
				if (this.#waiting) return false;
				await sleep(500);
				return this.#waiting === 0;
			},
			"the page's requests are answered",
			60_000,
		);
	}
}
