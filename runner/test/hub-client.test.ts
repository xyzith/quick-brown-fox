import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, describe, test } from "node:test";
import { WebSocketServer } from "ws";
import { HubClient } from "../src/hub-client.ts";
import { waitFor } from "./fixtures/util.ts";

const servers: WebSocketServer[] = [];
after(() => {
	for (const s of servers) s.close();
});

async function hub(answerPings: boolean) {
	const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
	servers.push(wss);
	await new Promise((r) => wss.once("listening", r));
	let connects = 0;
	const pings: number[] = [];
	wss.on("connection", (ws) => {
		const n = ++connects;
		ws.on("message", (d) => {
			if (JSON.parse(d.toString()).t !== "ping") return;
			pings.push(n);
			if (answerPings) ws.send(JSON.stringify({ t: "pong" }));
		});
	});
	const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
	return { url, connects: () => connects, pings };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Waits up to 10s for `pred`, so a busy machine does not fail a timing test. */
const until = (pred: () => boolean) => waitFor(pred, "condition", 10_000);

describe("HubClient keepalive", () => {
	test("a hub that answers keeps one connection", async () => {
		const h = await hub(true);
		const log: string[] = [];
		const deadMs = 2_000;
		const c = new HubClient({
			url: h.url,
			headers: () => ({}),
			onOpen: () => {},
			onFrame: () => {},
			log: (m) => log.push(m),
			pingMs: 20,
			// Seconds, so a stalled event loop is not taken for a silent hub.
			deadMs,
		});
		c.start();
		await until(() => h.pings.length >= 1);
		// Past deadMs: a client that ignored the answers would have given up.
		await wait(deadMs + 500);
		c.stop();
		assert.ok(h.pings.length >= 5, `pings=${h.pings.length}`);
		assert.ok(!log.some((l) => l.includes("no answer")), log.join("\n"));
		assert.equal(h.connects(), 1);
	});

	test("a silent hub is dropped and redialed", async () => {
		const h = await hub(false);
		const log: string[] = [];
		const c = new HubClient({
			url: h.url,
			headers: () => ({}),
			onOpen: () => {},
			onFrame: () => {},
			log: (m) => log.push(m),
			pingMs: 20,
			deadMs: 80,
			retryMs: 50,
		});
		c.start();
		// Waits for the redial, not a fixed time: a loaded machine may stall
		// the event loop between the drop and the redial (FOX-125).
		await until(
			() => h.connects() >= 2 && log.some((l) => l.includes("no answer")),
		);
		c.stop();
		assert.ok(h.connects() >= 2, `connects=${h.connects()}`);
		assert.ok(
			log.some((l) => l.includes("no answer")),
			log.join("\n"),
		);
	});

	test("pong frames are not handed to onFrame", async () => {
		const h = await hub(true);
		const frames: unknown[] = [];
		const c = new HubClient({
			url: h.url,
			headers: () => ({}),
			onOpen: () => {},
			onFrame: (f) => frames.push(f),
			pingMs: 20,
			deadMs: 80,
		});
		c.start();
		await wait(150);
		c.stop();
		assert.deepEqual(frames, []);
	});
});
