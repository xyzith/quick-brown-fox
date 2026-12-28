import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	generateSigningKey,
	heldUntil,
	type RunnerId,
	reassignBlock,
	signAuthorization,
	type Ticket,
} from "@fox/shared";
import { TEST_REPOS } from "../../shared/test/fixtures/repos.ts";
import { TicketStore } from "../src/tickets.ts";

const spec = {
	title: "Tunnel",
	repo: "fox",
	story: "As the owner I want a tunnel.",
	acceptance: ["Given x, When y, Then z"],
	weight: "light",
};
/** The two runners' names (FOX-106: the hub's records name them). */
const N = (id: RunnerId) => (id === "nova" ? "NOVA" : "Rho");
const store = () => {
	let n = 0;
	const s = new TicketStore(
		":memory:",
		() => `2026-12-04T00:00:${String(n++).padStart(2, "0")}Z`,
		TEST_REPOS,
	);
	s.runnerName = N;
	return s;
};
/** NOVA offline, the Rho online and able: the case a reassign is for. */
const rhoUp = (id: RunnerId) => ({ online: id === "rho", name: N(id) });
const all = (online: boolean) => (id: RunnerId) => ({ online, name: N(id) });

/** A ready ticket that ran on NOVA (session s1) and came back to ready. */
async function ranOnNova(s: TicketStore, prompt?: string) {
	const key = await generateSigningKey();
	const t = s.create(spec, "user");
	s.setStatusByUser(
		t.id,
		"ready",
		undefined,
		await signAuthorization(key, t as Ticket),
	);
	s.start(t.id, "s1", "nova");
	s.sessionOp(t.id, "s1", "blocker", { where: "x", need: "y" });
	const back = s.get(t.id) as Ticket;
	s.setStatusByUser(
		t.id,
		"ready",
		undefined,
		await signAuthorization(key, back, prompt ? { prompt } : {}),
	);
	return { key, id: t.id };
}

describe("reassignBlock (FOX-65)", () => {
	const ready = {
		status: "ready",
		ranOn: "nova",
		repo: "fox",
	} as Pick<Ticket, "status" | "ranOn" | "repo" | "authorization">;
	test("allowed only for a ready ticket that ran elsewhere, that runner offline, the target able", () => {
		assert.equal(reassignBlock(ready, "rho", rhoUp), undefined);
		assert.match(
			reassignBlock({ ...ready, status: "running" }, "rho", rhoUp) ?? "",
			/Only an approved ticket/,
		);
		assert.match(
			reassignBlock({ ...ready, ranOn: undefined }, "rho", rhoUp) ?? "",
			/has not run on any runner yet/,
		);
		assert.match(
			reassignBlock(ready, "rho", all(true)) ?? "",
			/NOVA is online/,
		);
		assert.match(
			reassignBlock(ready, "rho", all(false)) ?? "",
			/Rho is offline/,
		);
	});
	test("the target's self-check: fox-sync missing has its own words, the rest says it cannot run it", () => {
		const env = (e: object) => (id: RunnerId) =>
			id === "rho"
				? { online: true, env: e, name: N(id) }
				: { online: false, name: N(id) };
		assert.equal(
			reassignBlock(
				ready,
				"rho",
				env({ repos: { fox: "/w 沒有 fox-sync remote" } }),
			),
			"This repo has no fox-sync, so the code cannot be carried over",
		);
		assert.match(
			reassignBlock(ready, "rho", env({ claude: "找不到 claude" })) ?? "",
			/Rho cannot run this ticket \(找不到 claude\)/,
		);
	});
});

describe("TicketStore.reassign (FOX-65)", () => {
	test("moves ranOn, stores the grant, records the handover and the event", async () => {
		const s = store();
		const { key, id } = await ranOnNova(s, "keep this");
		const t = s.get(id) as Ticket;
		const g = await signAuthorization(key, t, {
			prompt: "keep this",
			runner: "rho",
		});
		const after = s.reassign(id, g, rhoUp);
		assert.equal(after.ranOn, "rho");
		assert.equal(after.authorization?.id, g.id);
		assert.deepEqual(after.handover, {
			from: "nova",
			to: "rho",
			at: after.handover?.at,
			sessions: ["s1"],
		});
		assert.ok(
			s
				.events(id)
				.some(
					(e) => e.text === "Reassigned: NOVA → Rho (taking over from base)",
				),
		);
	});
	test("refuses no grant, another ticket's, one naming no runner, and a blocked case", async () => {
		const s = store();
		const { key, id } = await ranOnNova(s);
		const other = await ranOnNova(s);
		assert.throws(
			() => s.reassign(id, undefined, rhoUp),
			/signed by the owner/,
		);
		const elsewhere = await signAuthorization(key, s.get(other.id) as Ticket, {
			runner: "rho",
		});
		assert.throws(
			() => s.reassign(id, elsewhere, rhoUp),
			new RegExp(`another ticket \\(FOX-${other.id}\\)`),
		);
		const plain = await signAuthorization(key, s.get(id) as Ticket);
		assert.throws(
			() => s.reassign(id, plain, rhoUp),
			/does not name the runner/,
		);
		const g = await signAuthorization(key, s.get(id) as Ticket, {
			runner: "rho",
		});
		assert.throws(() => s.reassign(id, g, all(true)), /NOVA is online/);
		assert.equal(s.get(id)?.ranOn, "nova");
	});
	test("keeps its place in the queue and holds no place on the new runner", async () => {
		const s = store();
		const { key, id } = await ranOnNova(s);
		const before = s.get(id) as Ticket;
		assert.ok(heldUntil(before, Date.parse(before.updatedAt)), "held on NOVA");
		const g = await signAuthorization(key, before, { runner: "rho" });
		const after = s.reassign(id, g, rhoUp);
		assert.equal(after.approvedAt, before.approvedAt);
		assert.equal(heldUntil(after, Date.parse(after.updatedAt)), undefined);
	});
	test("the old runner's later op start is refused; the new runner's goes through", async () => {
		const s = store();
		const { key, id } = await ranOnNova(s);
		const g = await signAuthorization(key, s.get(id) as Ticket, {
			runner: "rho",
		});
		s.reassign(id, g, rhoUp);
		assert.throws(() => s.start(id, "late", "nova"), /reassigned to Rho/);
		assert.equal(s.start(id, "p1", "rho").status, "running");
	});
	test("costs: each runner's own total is kept and summed; an old total is the old runner's", async () => {
		const s = store();
		const { key, id } = await ranOnNova(s);
		s.setCost(id, 0.5, "nova");
		const g = await signAuthorization(key, s.get(id) as Ticket, {
			runner: "rho",
		});
		s.reassign(id, g, rhoUp);
		s.setCost(id, 0.25, "rho");
		assert.equal(s.get(id)?.costUsd, 0.75);
		s.setCost(id, 0.5, "nova");
		assert.equal(s.get(id)?.costUsd, 0.75);
	});
});

describe("reassignBlock and repos a runner does not handle (FOX-149)", () => {
	test("refused to a runner that does not handle the repo, naming both", () => {
		const t = { status: "ready", ranOn: "nova", repo: "fox" } as Pick<
			Ticket,
			"status" | "ranOn" | "repo" | "authorization"
		>;
		const rhoOff = (id: RunnerId) => ({
			online: id === "rho",
			name: N(id),
			...(id === "rho" && { repoOff: ["fox"] }),
		});
		assert.equal(reassignBlock(t, "rho", rhoOff), "Rho does not handle fox");
		assert.equal(
			reassignBlock({ ...t, repo: "other-repo" }, "rho", rhoOff),
			undefined,
		);
	});
});
