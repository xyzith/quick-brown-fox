/**
 * FOX-84's busy buttons as the browser e2e tests see them: how a button
 * looks (aria-busy, disabled, its text, the CSS spinner on `::after`), read
 * in the page right after a click, and ways to keep the request a button
 * sent open: HTTP calls to /admin/api through `page.route`, signed commands
 * on the page's /admin/ws through `page.routeWebSocket` (a pass-through
 * proxy that can hold frames of chosen command types).
 */
import assert from "node:assert/strict";
import type { Locator, Page, Route } from "playwright";

/** A button as the page draws it. */
export interface ButtonLook {
	/** Its aria-busy attribute (null when unset). */
	busy: string | null;
	disabled: boolean;
	hidden: boolean;
	text: string;
	/** The computed `content` and `animation-name` of its ::after. */
	after: string;
	animation: string;
}

declare global {
	interface Window {
		foxLook?: (b: Element) => ButtonLook;
	}
}

const installLook = () => {
	window.foxLook = (b: Element) => {
		const a = getComputedStyle(b, "::after");
		return {
			busy: b.getAttribute("aria-busy"),
			disabled: (b as HTMLButtonElement).disabled,
			hidden: !(b as HTMLElement).checkVisibility(),
			text: b.textContent ?? "",
			after: a.content,
			animation: a.animationName,
		};
	};
};

/** Puts `window.foxLook` in the page, now and after every reload. */
export async function lookHelpers(page: Page) {
	await page.addInitScript(installLook);
	await page.evaluate(installLook);
}

/** How `button` looks now (lookHelpers first). */
export const lookOf = (button: Locator): Promise<ButtonLook> =>
	button.evaluate((b) => (window.foxLook as (b: Element) => ButtonLook)(b));

/**
 * Clicks `button` in the page and reads, in the same task (no waiting),
 * how it looks; or, with `then`, the first element matching that selector
 * after the click (a button the click redraws), null if none.
 */
export const clickAndLook = (
	button: Locator,
	then?: string,
): Promise<ButtonLook | null> =>
	button.evaluate((b, sel) => {
		(b as HTMLElement).click();
		const t = sel ? document.querySelector(sel) : b;
		return t ? (window.foxLook as (b: Element) => ButtonLook)(t) : null;
	}, then);

const spinner = (l: ButtonLook) =>
	l.after !== "none" && l.after !== "normal" && l.animation !== "none";

/** Busy as FOX-84 draws it: aria-busy, disabled, a spinning ::after, its text kept and shown. */
export function assertBusy(l: ButtonLook | null, text: string | RegExp) {
	assert.ok(l, "the button is on the page");
	assert.equal(l.busy, "true", `aria-busy="true" on 「${l.text}」`);
	assert.equal(l.disabled, true, `「${l.text}」 disabled while busy`);
	assert.equal(l.hidden, false, `「${l.text}」 still shown while busy`);
	if (typeof text === "string") assert.equal(l.text, text, "its text stays");
	else assert.match(l.text, text, "its text stays");
	assert.ok(
		spinner(l),
		`a CSS spinner on ::after (content ${l.after}, animation ${l.animation})`,
	);
}

/** Not busy: no aria-busy="true", no spinner. */
export function assertNotBusy(l: ButtonLook | null, what = "the button") {
	if (!l) return;
	assert.notEqual(l.busy, "true", `${what} not aria-busy`);
	assert.equal(spinner(l), false, `${what} has no spinner`);
}

/** The buttons under `scope` that say they are busy. */
export const busyButtons = (scope: Locator) =>
	scope.locator('button[aria-busy="true"]');

/** Signed commands the page sends on its socket, some of which can be held back. */
export interface SocketHold {
	/** The type of every command the page sent (held ones too), in order. */
	sent: string[];
	/** Commands of these types wait until released (the hub gets nothing meanwhile). */
	hold(...types: string[]): void;
	/** Sends the held commands of `type` (all types when none) and stops holding them. */
	release(type?: string): void;
	/** How many commands of `type` the page sent. */
	count(type: string): number;
}

/**
 * Routes the page's /admin/ws through a proxy (call before the page opens
 * its socket: reload after it). Everything passes both ways, but commands
 * of held types.
 */
export async function holdSocket(page: Page): Promise<SocketHold> {
	const holding = new Set<string>();
	const queue: { type: string; go: () => void }[] = [];
	const sent: string[] = [];
	const closeCode = (code?: number) =>
		code === 1000 || (code !== undefined && code >= 3000 && code <= 4999)
			? code
			: undefined;
	await page.routeWebSocket(/\/admin\/ws$/, (ws) => {
		const server = ws.connectToServer();
		ws.onMessage((m) => {
			let type: string | undefined;
			if (typeof m === "string")
				try {
					const j = JSON.parse(m) as { t?: string; env?: { type?: string } };
					if (j.t === "cmd") type = j.env?.type;
				} catch {}
			if (type) sent.push(type);
			if (type && holding.has(type))
				queue.push({ type, go: () => server.send(m) });
			else server.send(m);
		});
		server.onMessage((m) => ws.send(m));
		ws.onClose((code, reason) =>
			server.close({ code: closeCode(code), reason }),
		);
		server.onClose((code, reason) =>
			ws.close({ code: closeCode(code), reason }),
		);
	});
	return {
		sent,
		hold: (...types) => {
			for (const t of types) holding.add(t);
		},
		release: (type) => {
			if (type) holding.delete(type);
			else holding.clear();
			for (const q of queue.splice(0))
				if (!type || q.type === type) q.go();
				else queue.push(q);
		},
		count: (type) => sent.filter((t) => t === type).length,
	};
}

/** HTTP calls to /admin/api the page made that a `holdHttp` matched, held until released. */
export interface HttpHold {
	/** `METHOD /path` of every matching call, in order. */
	seen: string[];
	/** Lets the held calls through to the hub, or answers them with `fail` (an error the hub might give). */
	release(fail?: { status: number; error: string }): Promise<void>;
	/** Stops matching (held calls are let through first). */
	stop(): Promise<void>;
}

/** Holds the page's /admin/api calls with `method` whose path matches `path`. */
export async function holdHttp(
	page: Page,
	method: string,
	path: RegExp,
): Promise<HttpHold> {
	const held: Route[] = [];
	const seen: string[] = [];
	const url = "**/admin/api/**";
	const handler = async (route: Route) => {
		const r = route.request();
		const p = new URL(r.url()).pathname;
		if (r.method() !== method || !path.test(p)) return route.fallback();
		seen.push(`${r.method()} ${p}`);
		held.push(route);
	};
	await page.route(url, handler);
	const release = async (fail?: { status: number; error: string }) => {
		for (const r of held.splice(0))
			if (fail)
				await r
					.fulfill({
						status: fail.status,
						contentType: "application/json",
						body: JSON.stringify({ error: fail.error }),
					})
					.catch(() => {});
			// The page may have gone on (a reload aborts it).
			else await r.continue().catch(() => {});
	};
	return {
		seen,
		release,
		stop: async () => {
			await release();
			await page.unroute(url, handler);
		},
	};
}
