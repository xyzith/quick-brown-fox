import { once } from "node:events";
import { createConnection } from "node:net";
import type { Locator, Page } from "playwright";

/** What the hub sends the page waits, in order, until `release`. */
export async function holdHub(page: Page) {
	let held: (() => void)[] | undefined;
	await page.routeWebSocket(/\/admin\/ws$/, (ws) => {
		const hub = ws.connectToServer();
		hub.onMessage((m) => {
			if (held) held.push(() => ws.send(m));
			else ws.send(m);
		});
	});
	return {
		hold() {
			held = [];
		},
		release() {
			const late = held ?? [];
			held = undefined;
			for (const send of late) send();
			return late.length;
		},
	};
}

/** Calls `looked` once a look at the page has its answer, or once a call that may wait for the page has begun. */
export function onFirstLook(page: Page, looked: () => void) {
	const proto: Locator = Object.getPrototypeOf(page.locator("body"));
	type Call = (...args: never[]) => unknown;
	let done = false;
	const lookedOnce = () => {
		if (done) return;
		done = true;
		looked();
	};
	for (const name of ["isVisible", "evaluate"] as const) {
		const real = proto[name] as Call;
		proto[name] = async function (this: Locator, ...args: never[]) {
			const seen = await real.apply(this, args);
			lookedOnce();
			return seen;
		} as never;
	}
	for (const name of ["waitFor", "selectOption", "fill", "click"] as const) {
		const real = proto[name] as Call;
		proto[name] = function (this: Locator, ...args: never[]) {
			const call = real.apply(this, args);
			lookedOnce();
			return call;
		} as never;
	}
}

/** Ends the pairing window open on a runner, if any: a new one replaces it, and closes with its socket. */
export async function closePairing(controlSocket: string) {
	const sock = createConnection(controlSocket);
	sock.write(`${JSON.stringify({ t: "pair" })}\n`);
	await once(sock, "data");
	sock.destroy();
}
