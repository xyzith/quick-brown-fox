import type { WebSocketRoute } from "playwright";
import { onNewContext } from "./new-context.ts";

const HOLD_MS = 1000;

let held: (() => void)[] | undefined;
let timer: NodeJS.Timeout | undefined;

function begin() {
	held = [];
	console.log("late paired: the page's pair.ok is held");
	timer = setTimeout(() => {
		console.log(`late paired: delivered after ${HOLD_MS} ms`);
		const late = held ?? [];
		held = undefined;
		for (const send of late) send();
	}, HOLD_MS);
}

/** What the page had not got when it reloads is lost with its socket. */
function dropOnReload() {
	if (!held) return;
	clearTimeout(timer);
	held = undefined;
	console.log("late paired: the page reloaded before it got pair.ok");
}

const isPairOk = (m: string | Buffer) =>
	typeof m === "string" && JSON.parse(m).env?.type === "pair.ok";

function proxy(ws: WebSocketRoute) {
	const hub = ws.connectToServer();
	hub.onMessage((m) => {
		if (!timer && isPairOk(m)) begin();
		if (held) held.push(() => ws.send(m));
		else ws.send(m);
	});
}

onNewContext(async (context) => {
	await context.routeWebSocket(/\/admin\/ws$/, proxy);
	context.on("page", (page) => {
		const reload = page.reload.bind(page);
		page.reload = (...args) => {
			dropOnReload();
			return reload(...args);
		};
	});
});
