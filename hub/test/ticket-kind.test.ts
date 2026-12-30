import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	generateSigningKey,
	notCheckedText,
	parseSpec,
	signAuthorization,
	specHash,
	specOf,
	type Ticket,
} from "@fox/shared";
import { TEST_REPOS } from "../../shared/test/fixtures/repos.ts";
import { TicketStore } from "../src/tickets.ts";

const spec = {
	title: "Docs",
	repo: "fox",
	story: "As the owner I want docs.",
	acceptance: ["Given A", "Given B"],
	weight: "light",
};
const S = "0b5c2f6e-3a43-4c39-9a51-6f1e8f1d2c3b";
const store = () => new TicketStore(":memory:", undefined, TEST_REPOS);
/** A ticket of `kind` moved to running by its session. */
const running = (s: TicketStore, kind: string) => {
	const t = s.create({ ...spec, kind }, "user");
	s.sessionOp(t.id, S, "status", { status: "running" });
	return t;
};

describe("ticket kind (FOX-104)", () => {
	test("parseSpec: default feature, the five kinds, anything else refused naming them", () => {
		assert.equal((parseSpec(spec) as { kind: string }).kind, "feature");
		for (const kind of ["feature", "bug", "refactor", "docs", "art"])
			assert.equal(
				(parseSpec({ ...spec, kind }) as { kind: string }).kind,
				kind,
			);
		assert.equal(
			parseSpec({ ...spec, kind: "chore" }),
			"kind must be one of feature, bug, refactor, docs, art",
		);
	});

	test("specOf: kind only when not feature, so old grants keep their hash", async () => {
		const t = { ...spec, acceptance: [{ id: "AC1", text: "A" }] } as never;
		assert.equal("kind" in specOf(t), false);
		assert.equal(
			await specHash({ ...(t as object), kind: "feature" } as never),
			await specHash(t),
		);
		assert.equal(
			specOf({ ...(t as object), kind: "docs" } as never).kind,
			"docs",
		);
		assert.notEqual(
			await specHash({ ...(t as object), kind: "bug" } as never),
			await specHash(t),
		);
	});

	test("the store keeps the kind; an edit without kind keeps it, one with kind changes it", () => {
		const s = store();
		const t = s.create({ ...spec, kind: "docs" }, "user");
		assert.equal(s.get(t.id)?.kind, "docs");
		s.edit(t.id, { ...spec, title: "X" }, "user");
		assert.equal(s.get(t.id)?.kind, "docs");
		s.edit(t.id, { ...spec, kind: "bug" }, "user");
		assert.equal(s.get(t.id)?.kind, "bug");
		assert.equal(s.create(spec, "user").kind, "feature");
	});

	test("ac: checks and unchecks a refactor/docs criterion with an event; refused for feature and bug", () => {
		const s = store();
		const t = running(s, "docs");
		s.sessionOp(t.id, S, "ac", { id: "AC1", checked: true, note: "report §1" });
		const c = s.get(t.id)?.acceptance[0];
		assert.equal(c?.checked?.note, "report §1");
		assert.equal(c?.checked?.by, S);
		assert.match(
			s.events(t.id).at(-1)?.text ?? "",
			/^AC1 review-checked: report §1$/,
		);
		assert.throws(
			() => s.sessionOp(t.id, S, "ac", { id: "AC1", checked: true }),
			/note/,
		);
		assert.throws(
			() => s.sessionOp(t.id, S, "ac", { id: "AC9", checked: true, note: "n" }),
			/no criterion AC9/,
		);
		s.sessionOp(t.id, S, "ac", { id: "AC1", checked: false });
		assert.equal(s.get(t.id)?.acceptance[0].checked, undefined);
		assert.equal(s.events(t.id).at(-1)?.kind, "ac");
		for (const kind of ["feature", "bug"]) {
			const f = running(s, kind);
			assert.throws(
				() =>
					s.sessionOp(f.id, S, "ac", { id: "AC1", checked: true, note: "n" }),
				new RegExp(`refactor, docs and art.*${kind} ticket`),
			);
			assert.equal(s.get(f.id)?.acceptance[0].checked, undefined);
		}
		const draft = s.create({ ...spec, kind: "docs" }, "user");
		assert.throws(
			() =>
				s.sessionOp(draft.id, S, "ac", { id: "AC1", checked: true, note: "n" }),
			/is draft/,
		);
	});

	test("hand-in of a refactor/docs ticket needs every criterion checked; feature and bug do not", () => {
		const s = store();
		const t = running(s, "refactor");
		s.sessionOp(t.id, S, "ac", { id: "AC1", checked: true, note: "n" });
		assert.throws(() => s.sessionOp(t.id, S, "status", { status: "review" }), {
			message: notCheckedText("refactor", ["AC2"]),
		});
		assert.equal(s.get(t.id)?.status, "running");
		s.sessionOp(t.id, S, "ac", { id: "AC2", checked: true, note: "n" });
		assert.equal(
			(s.sessionOp(t.id, S, "status", { status: "review" }) as Ticket).status,
			"review",
		);
		const b = running(s, "bug");
		s.sessionOp(b.id, S, "status", { status: "review" });
		assert.equal(s.get(b.id)?.status, "review");
	});

	test("hand-in of an art ticket needs every criterion checked", () => {
		const s = store();
		const t = running(s, "art");
		s.sessionOp(t.id, S, "ac", { id: "AC1", checked: true, note: "n" });
		assert.throws(() => s.sessionOp(t.id, S, "status", { status: "review" }), {
			message: notCheckedText("art", ["AC2"]),
		});
		assert.equal(s.get(t.id)?.status, "running");
		s.sessionOp(t.id, S, "ac", { id: "AC2", checked: true, note: "n" });
		assert.throws(
			() => s.sessionOp(t.id, S, "status", { status: "review" }),
			/ticket artifact/,
		);
		s.sessionOp(t.id, S, "artifact", {
			title: "t",
			path: "a.png",
			command: "c",
			note: "n",
		});
		s.sessionOp(t.id, S, "status", { status: "review" });
		assert.equal(s.get(t.id)?.status, "review");
	});

	test("checks are dropped when the owner sends the work back or the spec is edited", async () => {
		const s = store();
		const t = running(s, "docs");
		for (const id of ["AC1", "AC2"])
			s.sessionOp(t.id, S, "ac", { id, checked: true, note: "n" });
		s.sessionOp(t.id, S, "status", { status: "review" });
		const auth = await signAuthorization(
			await generateSigningKey(),
			s.get(t.id) as Ticket,
		);
		s.setStatusByUser(t.id, "ready", "redo it", auth);
		assert.deepEqual(
			s.get(t.id)?.acceptance.map((c) => c.checked),
			[undefined, undefined],
		);
		const d = running(s, "refactor");
		s.sessionOp(d.id, S, "ac", { id: "AC1", checked: true, note: "n" });
		s.setStatusByUser(d.id, "cancelled");
		s.setStatusByUser(d.id, "draft");
		s.edit(d.id, { ...spec, kind: "refactor" }, "user");
		assert.equal(s.get(d.id)?.acceptance[0].checked, undefined);
	});
});
