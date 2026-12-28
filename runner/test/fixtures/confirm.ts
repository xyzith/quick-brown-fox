/**
 * FOX-91's two-step confirm as the browser e2e tests see it: which button
 * has the focus (through open shadow roots), the HTTP calls the page makes
 * to /admin/api (counted, optionally answered by the test so nothing
 * reaches the hub), and DOM events the page fires (counted on window).
 */
import type { Locator, Page, Request, Route } from "playwright";

/** The element that has the focus, as the user sees it. */
export interface Focused {
	tag: string;
	text: string;
	/** Whether it carries the `danger` class. */
	danger: boolean;
}

/** The focused element, looking into open shadow roots; null for none (body). */
export const focusedButton = (page: Page): Promise<Focused | null> =>
	page.evaluate(() => {
		let a: Element | null = document.activeElement;
		while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
		if (!a || a === document.body || a === document.documentElement)
			return null;
		return {
			tag: a.tagName.toLowerCase(),
			text: (a.textContent ?? "").trim(),
			danger: a.classList.contains("danger"),
		};
	});

/** Whether `button` carries the `danger` class. */
export const isDanger = (button: Locator) =>
	button.evaluate((b) => b.classList.contains("danger"));

/** /admin/api calls the page made that matched, from now on. */
export interface ApiCalls {
	/** `METHOD /path` of each, in order. */
	seen: string[];
	stop(): Promise<void>;
}

/**
 * Watches the page's /admin/api calls with `method` whose path matches
 * `path`. With `answer`, the test answers them (200 with that JSON) and the
 * hub never sees them; else they go through.
 */
export async function watchApi(
	page: Page,
	method: string,
	path: RegExp,
	answer?: unknown,
): Promise<ApiCalls> {
	const seen: string[] = [];
	const url = "**/admin/api/**";
	const match = (r: Request) =>
		r.method() === method && path.test(new URL(r.url()).pathname);
	if (answer === undefined) {
		const onRequest = (r: Request) => {
			if (match(r)) seen.push(`${r.method()} ${new URL(r.url()).pathname}`);
		};
		page.on("request", onRequest);
		return {
			seen,
			stop: async () => {
				page.off("request", onRequest);
			},
		};
	}
	const handler = async (route: Route) => {
		const r = route.request();
		if (!match(r)) return route.fallback();
		seen.push(`${r.method()} ${new URL(r.url()).pathname}`);
		await route
			.fulfill({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify(answer),
			})
			.catch(() => {});
	};
	await page.route(url, handler);
	return { seen, stop: () => page.unroute(url, handler) };
}

declare global {
	interface Window {
		foxEventCounts?: Record<string, number>;
	}
}

/**
 * Counts `type` events that reach window (bubbling ones), from now on;
 * returns a reader of the count.
 */
export async function countEvents(
	page: Page,
	type: string,
): Promise<() => Promise<number>> {
	await page.evaluate((type) => {
		window.foxEventCounts ??= {};
		const counts = window.foxEventCounts;
		counts[type] = 0;
		const key = `foxCounting:${type}`;
		const w = window as unknown as Record<string, boolean>;
		if (w[key]) return;
		w[key] = true;
		window.addEventListener(
			type,
			() => {
				counts[type] = (counts[type] ?? 0) + 1;
			},
			true,
		);
	}, type);
	return () =>
		page.evaluate((type) => window.foxEventCounts?.[type] ?? 0, type);
}

/** Replaces window.confirm with one that says yes and counts its calls; returns a reader. */
export async function countConfirmDialogs(
	page: Page,
): Promise<() => Promise<number>> {
	await page.evaluate(() => {
		const w = window as unknown as { foxConfirms: number };
		w.foxConfirms = 0;
		window.confirm = () => {
			w.foxConfirms++;
			return true;
		};
	});
	return () =>
		page.evaluate(
			() => (window as unknown as { foxConfirms: number }).foxConfirms,
		);
}
