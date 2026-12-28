import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import {
	generateSigningKey,
	MAX_MANUAL_STEPS,
	manualPending,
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
const S = "0b5c2f6e-3a43-4c39-9a51-6f1e8f1d2c3b";
const store = () => {
	let n = 0;
	return new TicketStore(
		":memory:",
		() => `2026-12-03T00:00:${String(n++).padStart(2, "0")}Z`,
		TEST_REPOS,
	);
};
const step = { title: "DNS", note: "add a CNAME", when: "after" };

describe("TicketStore manual steps (FOX-75)", () => {
	test("the session's op and the owner add M1, M2… with who added them", () => {
		const s = store();
		const t = s.create(spec, "user");
		s.sessionOp(t.id, S, "manual", step);
		const after = s.addManualStep(t.id, { title: "sudo", note: "n" }, "user");
		assert.deepEqual(
			after.manualSteps.map((m) => [m.id, m.when, m.by, m.doneAt]),
			[
				["M1", "after", S, undefined],
				["M2", "before", "user", undefined],
			],
		);
		assert.deepEqual(
			s.events(t.id).filter((e) => e.kind === "manual").length,
			2,
		);
	});

	test("bad input is refused", () => {
		const s = store();
		const t = s.create(spec, "user");
		assert.throws(
			() => s.addManualStep(t.id, { ...step, when: "later" }, "user"),
			/before or after/,
		);
		assert.throws(() => s.addManualStep(t.id, { note: "n" }, "user"), /title/);
		assert.throws(() => s.setManualStepDone(t.id, "M9", true, "user"), /M9/);
		s.addManualStep(t.id, step, "user");
		assert.throws(() => s.setManualStepDone(t.id, "M1", "yes", "user"), /done/);
	});

	test("tick, untick and delete; ids are not reused below the highest", () => {
		const s = store();
		const t = s.create(spec, "user");
		for (const title of ["a", "b", "c"])
			s.addManualStep(t.id, { ...step, title }, "user");
		let x = s.setManualStepDone(t.id, "M1", true, "user");
		assert.ok(x.manualSteps[0].doneAt);
		assert.equal(manualPending(x, "after").length, 2);
		x = s.setManualStepDone(t.id, "M1", false, "user");
		assert.equal(x.manualSteps[0].doneAt, undefined);
		x = s.deleteManualStep(t.id, "M2", "user");
		assert.deepEqual(
			x.manualSteps.map((m) => m.id),
			["M1", "M3"],
		);
		x = s.addManualStep(t.id, step, "user");
		assert.equal(x.manualSteps.at(-1)?.id, "M4");
	});

	test("the limit and a cancelled ticket refuse, steps unchanged", () => {
		const s = store();
		const t = s.create(spec, "user");
		for (let i = 0; i < MAX_MANUAL_STEPS; i++)
			s.addManualStep(t.id, step, "user");
		assert.throws(
			() => s.addManualStep(t.id, step, "user"),
			/already has 20 manual steps/,
		);
		assert.throws(
			() => s.sessionOp(t.id, S, "manual", step),
			/already has 20 manual steps/,
		);
		s.setStatusByUser(t.id, "cancelled");
		for (const f of [
			() => s.addManualStep(t.id, step, "user"),
			() => s.setManualStepDone(t.id, "M1", true, "user"),
			() => s.deleteManualStep(t.id, "M1", "user"),
		])
			assert.throws(f, /cancelled/);
		assert.equal(s.get(t.id)?.manualSteps.length, MAX_MANUAL_STEPS);
	});

	test("an approved ticket takes them and keeps its grant", async () => {
		const s = store();
		const t = s.create(spec, "user");
		const key = await generateSigningKey();
		const auth = await signAuthorization(key, s.get(t.id) as Ticket);
		s.setStatusByUser(t.id, "ready", undefined, auth);
		s.addManualStep(t.id, step, "user");
		s.setManualStepDone(t.id, "M1", true, "user");
		assert.deepEqual(s.get(t.id)?.authorization, auth);
		assert.equal(s.get(t.id)?.status, "ready");
	});

	test("a row stored before FOX-75 reads as no steps", () => {
		const dir = mkdtempSync(join(tmpdir(), "fox75-"));
		try {
			const path = join(dir, "hub.db");
			const s = new TicketStore(path, undefined, TEST_REPOS);
			const t = s.create(spec, "user");
			s.close();
			const db = new DatabaseSync(path);
			db.prepare(
				"UPDATE tickets SET doc = json_remove(doc, '$.manualSteps') WHERE id = ?",
			).run(t.id);
			db.close();
			const again = new TicketStore(path, undefined, TEST_REPOS);
			assert.deepEqual(again.get(t.id)?.manualSteps, []);
			again.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
