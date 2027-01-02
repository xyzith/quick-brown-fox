import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunnerId, SessionHistory } from "@fox/shared";
import type { Page, WebSocketRoute } from "playwright";
import type { DeviceClient } from "../../src/devtools/device.ts";
import { MuteLink } from "./half-open.ts";
import {
	type RrWorld,
	rrDevice,
	rrPage,
	rrPath,
	rrRunner,
	rrTab,
	rrWorld,
} from "./repo-runners.ts";
import { shText } from "./sandbox.ts";
import { sleep, waitFor } from "./util.ts";

const QUIET_MS = 1500;

interface HeldTurn {
	end(): Promise<void>;
}

export class UpdatesWorld {
	readonly w: RrWorld;
	readonly device: DeviceClient;
	readonly #links: Map<RunnerId, MuteLink>;
	#gates = 0;

	private constructor(
		w: RrWorld,
		device: DeviceClient,
		links: Map<RunnerId, MuteLink>,
	) {
		this.w = w;
		this.device = device;
		this.#links = links;
	}

	static async start(...runners: RunnerId[]) {
		const w = await rrWorld();
		const links = new Map<RunnerId, MuteLink>();
		for (const id of runners) {
			const link = await MuteLink.start(w);
			links.set(id, link);
			await rrRunner(w, id, {
				hubUrl: `${link.http.replace(/^http:/, "ws:")}/runner/ws`,
			});
		}
		return new UpdatesWorld(w, await rrDevice(w), links);
	}

	cwd = (on: RunnerId) => join(this.w.homes[on], rrPath("fox"));

	async chatPage(): Promise<Page> {
		const { page } = await rrPage(this.w);
		await rrTab(page, "Chat");
		await page.locator("fox-session-list").waitFor();
		return page;
	}

	listReads = () =>
		Object.fromEntries([...this.#links].map(([id, l]) => [id, l.listReads]));

	async settledReads() {
		let last = "";
		let since = 0;
		await waitFor(() => {
			const now = JSON.stringify(this.listReads());
			if (now !== last) {
				last = now;
				since = performance.now();
			}
			return performance.now() - since > QUIET_MS;
		}, "the page has stopped reading the list");
		return this.listReads();
	}

	async readsAfterQuiet() {
		await sleep(QUIET_MS);
		return this.listReads();
	}

	async #events(on: RunnerId, sessionId: string) {
		const h = await this.device.request<SessionHistory, "session.history">(
			"session.history",
			{ sessionId, fromSeq: 0 },
			on,
		);
		return h.events.map((e) => e.event as { type?: string });
	}

	async #turnsEnded(on: RunnerId, id: string) {
		return (await this.#events(on, id)).filter((e) => e.type === "result")
			.length;
	}

	async newChat(on: RunnerId, prompt: string): Promise<string> {
		const { sessionId } = await this.device.request<
			{ sessionId: string },
			"session.create"
		>("session.create", { cwd: this.cwd(on), prompt }, on);
		await waitFor(
			async () => (await this.#turnsEnded(on, sessionId)) === 1,
			`the first turn of "${prompt}" is over`,
		);
		return sessionId;
	}

	send = (on: RunnerId, sessionId: string, text: string) =>
		this.device.request("session.send", { sessionId, text }, on);

	async holdTurn(on: RunnerId, sessionId: string): Promise<HeldTurn> {
		const before = await this.#turnsEnded(on, sessionId);
		const gate = join(this.w.dir, `gate-${++this.#gates}`);
		// Bounded, so a failed test leaves no script behind.
		const script = `for i in $(seq 900); do [ -e '${gate}' ] && exit; sleep 0.1; done`;
		await this.send(on, sessionId, shText(script));
		return {
			end: async () => {
				await writeFile(gate, "");
				await waitFor(
					async () => (await this.#turnsEnded(on, sessionId)) > before,
					"the held turn is over",
				);
			},
		};
	}
}

export class PageGate {
	#down = false;
	readonly #open = new Set<[WebSocketRoute, WebSocketRoute]>();

	/** Reloads the page: only sockets opened from then on are routed. */
	static async on(page: Page) {
		const gate = new PageGate();
		await page.routeWebSocket(/\/admin\/ws$/, (ws) => {
			if (gate.#down) return void ws.close();
			gate.#open.add([ws, ws.connectToServer()]);
		});
		await page.reload();
		await page.locator("fox-session-list").waitFor();
		return gate;
	}

	async down() {
		this.#down = true;
		for (const [page, hub] of this.#open) {
			await hub.close();
			await page.close();
		}
		this.#open.clear();
	}

	up() {
		this.#down = false;
	}
}
