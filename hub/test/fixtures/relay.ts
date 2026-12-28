/**
 * Hub test helpers for the relay and the scheduler (FOX-82): a fake peer on
 * either side of the relay, a NOVA runner taken online through the real
 * handshake, and a ticket builder. Import them from here; do not copy them
 * into a test file.
 */
import assert from "node:assert/strict";
import { type SigningKey, signRunnerAuth, type Ticket } from "@fox/shared";
import type { Peer, Relay } from "../../src/relay.ts";

/** A runner or browser socket that keeps what the relay sends it. */
export class FakePeer implements Peer {
	sent: Record<string, unknown>[] = [];
	closed?: { code?: number; reason?: string };
	send(data: string) {
		const f = JSON.parse(data);
		// Every runner frame carries the limits and the order (#54); the
		// tests of those look at `raw`, the rest at the frame without them.
		this.raw.push(JSON.parse(data));
		if (f.t === "runner") {
			delete f.order;
			f.runners = (f.runners as Record<string, unknown>[]).map(
				({ limit: _, ...r }) => r,
			);
		}
		this.sent.push(f);
	}
	raw: Record<string, unknown>[] = [];
	close(code?: number, reason?: string) {
		this.closed ??= { code, reason };
	}
	take() {
		const s = this.sent;
		this.sent = [];
		return s;
	}
	/** Without the {t:"runners"} list hints. */
	frames() {
		return this.take().filter((f) => f.t !== "runners");
	}
}

/** Connects `k` (paired as nova in the relay's store) and signs its challenge. */
export async function onlineNova(relay: Relay, k: SigningKey) {
	const p = new FakePeer();
	relay.runnerConnected(p);
	await relay.runnerMessage(
		p,
		JSON.stringify({ t: "hello", runnerPub: k.pub, protocol: 1 }),
	);
	const ch = p.take();
	assert.equal(ch[0]?.t, "challenge");
	await relay.runnerMessage(
		p,
		JSON.stringify({
			t: "auth",
			sig: await signRunnerAuth(k, ch[0].nonce as string),
		}),
	);
	const paired = p.take().find((f) => f.t === "auth.state");
	assert.equal(paired?.state, "paired");
	return p;
}

/** A ticket in `status`; a running one runs on NOVA (its ranOn, FOX-59). */
export const T = (
	id: number,
	status: Ticket["status"],
	approvedAt?: string,
	priority: Ticket["priority"] = "medium",
): Ticket => ({
	id,
	title: `t${id}`,
	repo: "fox",
	story: "s",
	acceptance: [],
	status,
	weight: "light",
	priority,
	decisions: [],
	followups: [],
	manualSteps: [],
	tests: {},
	sessions: [],
	createdAt: "2026-01-01T00:00:00Z",
	updatedAt: "2026-01-01T00:00:00Z",
	...(approvedAt && { approvedAt }),
	...(status === "running" && { ranOn: "nova" as const }),
});
