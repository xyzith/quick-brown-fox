import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import {
	type Followup,
	followupFree,
	generateSigningKey,
	hasOpenQuestions,
	MAX_FOLLOWUPS,
	mergeConflicts,
	openQuestionCount,
	planningLabel,
	planningState,
	signAuthorization,
	signConflictAuthorization,
	specHash,
	type Ticket,
} from "@fox/shared";
import { TEST_REPOS } from "../../shared/test/fixtures/repos.ts";
import { HUB_MIGRATIONS } from "../src/migrations.ts";
import { hashSpec, TicketStore } from "../src/tickets.ts";

const key = await generateSigningKey();
const sign = async (
	s: TicketStore,
	id: number,
	opts?: { notes?: Record<string, string> },
) => signAuthorization(key, s.get(id) as Ticket, opts);
const ready = async (s: TicketStore, id: number) =>
	s.setStatusByUser(id, "ready", undefined, await sign(s, id));

const spec = {
	title: "Dark mode",
	repo: "fox",
	story: "As the owner I want a dark theme so that night use is easier.",
	acceptance: [
		"Given dark OS, When I open /admin, Then the page is dark",
		" ",
		"Toggle persists",
	],
	weight: "light",
};
const S = "0b5c2f6e-3a43-4c39-9a51-6f1e8f1d2c3b";
/** The grade every followup needs (FOX-362). */
const LATER = { severity: "later", effect: "looks off" } as const;
const store = () => {
	let n = 0;
	return new TicketStore(
		":memory:",
		() => `2026-11-26T00:00:${String(n++).padStart(2, "0")}Z`,
		TEST_REPOS,
	);
};

describe("TicketStore", () => {
	test("create assigns AC ids and starts as draft", async () => {
		const s = store();
		const t = s.create(spec, "user");
		assert.equal(t.id, 1);
		assert.equal(t.status, "draft");
		assert.deepEqual(
			t.acceptance.map((c) => [c.id, c.e2e]),
			[
				["AC1", "pending"],
				["AC2", "pending"],
			],
		);
		assert.deepEqual(s.get(1), t);
		assert.deepEqual(
			s.list().map((x) => x.id),
			[1],
		);
		assert.equal(s.events(1)[0].kind, "created");
		assert.throws(() => s.create({ ...spec, repo: "" }, "user"), /repo/);
		assert.throws(
			() => s.create({ ...spec, weight: "huge" }, "user"),
			/weight/,
		);
	});

	// The heading, and the one of drafts from before FOX-193.
	for (const h of ["Open questions", "未決問題"])
		test(`a draft with a ${h} section cannot be approved until it is gone (FOX-132)`, async () => {
			const s = store();
			const t = s.create({ ...spec, story: `As x\n\n${h}\n- a` }, "user");
			await assert.rejects(ready(s, t.id), /open questions/);
			assert.equal(s.get(t.id)?.status, "draft");
			assert.equal(s.setStatusByUser(t.id, "cancelled").status, "cancelled");
			s.setStatusByUser(t.id, "draft");
			s.draftUpdate(t.id, S, { story: "As x" });
			assert.equal((await ready(s, t.id)).status, "ready");
		});

	test("hasOpenQuestions: a line that is only the heading (FOX-132)", () => {
		for (const l of [
			"未決問題",
			"## 未決問題",
			" ##未決問題 ： ",
			"未決問題:\r",
			"\u3000未決問題",
			"Open questions",
			"## Open questions",
			" ##Open questions : ",
			"Open questions：\r",
			"### Open Questions",
		])
			assert.ok(hasOpenQuestions(`As x\n${l}\n- a`), l);
		for (const l of [
			"- 未決問題",
			"未決問題：a",
			"沒有未決問題",
			"未決問題 2",
			"- Open questions",
			"Open questions: a",
			"No open questions",
			"Open questions 2",
		])
			assert.ok(!hasOpenQuestions(`As x\n${l}\n- a`), l);
	});

	test("openQuestionCount: list lines up to the next heading (FOX-184)", () => {
		assert.equal(openQuestionCount("As x\n## 範圍\n- a"), undefined);
		for (const h of ["Open questions", "未決問題"]) {
			assert.equal(
				openQuestionCount(
					`As x\n${h}\n- a\n  more of a\n\n2. b\n## Later\n- c`,
				),
				2,
				h,
			);
			assert.equal(openQuestionCount(`As x\n${h}:\nwhich color?`), 0, h);
		}
	});

	test("planningState sums drafts; labels (FOX-184)", () => {
		const open = (n: number) =>
			`As x\n未決問題\n${"- q\n".repeat(n)}`.trimEnd();
		assert.equal(planningState([]), undefined);
		assert.equal(planningState(["As x"]), "ready");
		assert.deepEqual(planningState(["As x", open(2), open(1)]), { open: 3 });
		assert.deepEqual(planningState([open(0)]), { open: 0 });
		assert.deepEqual(planningState([open(2), "As x\n## Open questions\n- q"]), {
			open: 3,
		});
		assert.equal(planningLabel("ready"), "Ready to approve");
		assert.equal(planningLabel({ open: 3 }), "Open questions: 3");
		assert.equal(planningLabel({ open: 0 }), "Open questions");
	});

	test("planning: each session's drafts still in draft (FOX-184)", async () => {
		const s = store();
		const S2 = "1b5c2f6e-3a43-4c39-9a51-6f1e8f1d2c3b";
		const q = `${spec.story}\n未決問題\n- a\n- b`;
		const a = s.draftCreate(S, { ...spec, story: q });
		s.draftCreate(S, spec);
		const b = s.draftCreate(S2, spec);
		s.create(spec, "user");
		assert.deepEqual(s.planning(), { [S]: { open: 2 }, [S2]: "ready" });
		s.draftUpdate(a.id, S, { story: spec.story });
		await ready(s, b.id);
		assert.deepEqual(s.planning(), { [S]: "ready" });
	});

	test("openDrafts: a session's drafts still in draft (FOX-195)", async () => {
		const s = store();
		const a = s.draftCreate(S, spec);
		const b = s.draftCreate(S, spec);
		const own = s.create(spec, "user");
		assert.equal(s.plannerOf(a.id), S);
		assert.equal(s.plannerOf(own.id), undefined);
		assert.equal(s.openDrafts(S), 2);
		await ready(s, a.id);
		assert.equal(s.openDrafts(S), 1);
		s.setStatusByUser(b.id, "cancelled");
		assert.equal(s.openDrafts(S), 0);
		s.setStatusByUser(a.id, "draft");
		assert.equal(s.openDrafts(S), 1);
	});

	test("repo must be on the repo list to create a ticket or point one at it", () => {
		const s = store();
		const off = "/srv/elsewhere";
		for (const f of [
			() => s.create({ ...spec, repo: off }, "user"),
			() => s.draftCreate(S, { ...spec, repo: off }),
		])
			assert.throws(f, /not on the repo list \(fox, other-repo\)/);
		const t = s.create({ ...spec, repo: "other-repo" }, "user");
		assert.throws(
			() => s.edit(t.id, { ...spec, repo: off }, "user"),
			/not on the repo list/,
		);
		assert.throws(
			() => s.draftUpdate(t.id, S, { repo: off }),
			/not on the repo list/,
		);
		assert.equal(s.get(t.id)?.repo, "other-repo");
		assert.equal(s.draftUpdate(t.id, S, { repo: spec.repo }).repo, spec.repo);
	});

	test("an old ticket off the list keeps its repo through edits; it is shown and approved as before", async () => {
		const path = join(mkdtempSync(join(tmpdir(), "fox-tickets-")), "hub.db");
		// Made before the list: a store that took any repo.
		const old = new TicketStore(path, undefined, [
			{ name: "/srv/old", path: "/srv/old" },
		]);
		const t = old.create({ ...spec, repo: "/srv/old" }, "user");
		old.close();
		const s = new TicketStore(path, undefined, TEST_REPOS);
		const v2 = s.edit(t.id, { ...spec, repo: "/srv/old", title: "v2" }, "user");
		assert.equal(v2.title, "v2");
		assert.equal(s.draftUpdate(t.id, S, { story: "x" }).repo, "/srv/old");
		assert.equal(s.list()[0].repo, "/srv/old");
		await ready(s, t.id);
		assert.equal(s.start(t.id, S).status, "running");
		s.close();
	});

	test("an old ticket's absolute repo becomes the name the list maps it to, the path kept as legacyRepo; one the list does not map stays (FOX-59)", () => {
		const path = join(mkdtempSync(join(tmpdir(), "fox-tickets-")), "hub.db");
		const old = new TicketStore(path, undefined, [
			{ name: "/srv/hn/work/fox", path: "/srv/hn/work/fox" },
			{ name: "/srv/hn/workspace/other-repo", path: "/x" },
			{ name: "/srv/gone", path: "/srv/gone" },
		]);
		const ids = [
			"/srv/hn/work/fox",
			"/srv/hn/workspace/other-repo",
			"/srv/gone",
		].map((repo) => old.create({ ...spec, repo }, "user").id);
		const before = old.events(ids[0]).length;
		old.close();
		const s = new TicketStore(path, undefined, TEST_REPOS);
		const [a, b, c] = ids.map((id) => s.get(id) as Ticket);
		assert.equal(a.repo, "fox");
		assert.equal(a.legacyRepo, "/srv/hn/work/fox");
		assert.equal(b.repo, "other-repo", "by its last part");
		assert.equal(c.repo, "/srv/gone");
		assert.equal(c.legacyRepo, undefined);
		assert.equal(s.events(ids[0]).length, before, "no event");
		s.close();
	});

	test("scheduled: a ready ticket that started before ranOn existed is the first runner's in the order (FOX-106); others as stored (#46)", async () => {
		const s = store();
		const fresh = s.create(spec, "user").id;
		await ready(s, fresh);
		const old = s.create(spec, "user").id;
		await ready(s, old);
		s.start(old, S); // no runner named: as before #6
		s.sessionOp(old, S, "blocker", { where: "w", need: "n" });
		await ready(s, old);
		const by = new Map(s.scheduled("lab").map((t) => [t.id, t.ranOn]));
		assert.equal(by.get(fresh), undefined);
		assert.equal(by.get(old), "lab");
		assert.equal(
			s.scheduled().find((t) => t.id === old)?.ranOn,
			undefined,
			"no runner at all: left as it is",
		);
		assert.equal(s.get(old)?.ranOn, undefined, "nothing stored");
		s.close();
	});

	test("the spec is editable only in draft", async () => {
		const s = store();
		const t = s.create(spec, "user");
		s.edit(t.id, { ...spec, title: "Dark mode v2" }, "user");
		assert.equal(s.get(t.id)?.title, "Dark mode v2");
		await ready(s, t.id);
		assert.throws(() => s.edit(t.id, spec, "user"), /back to draft/);
		s.setStatusByUser(t.id, "draft");
		s.edit(t.id, spec, "user");
	});

	test("a planner session creates and updates drafts", async () => {
		const s = store();
		const t = s.draftCreate(S, spec);
		assert.equal(t.status, "draft");
		assert.deepEqual(t.sessions, [S]);
		assert.deepEqual(s.events(t.id)[0], {
			at: s.events(t.id)[0].at,
			by: `session:${S}`,
			kind: "created",
			text: "Dark mode",
		});
		assert.throws(() => s.draftCreate(S, { ...spec, title: "" }), /title/);

		// Given fields replace those in the spec; the rest stays.
		const S2 = "1b5c2f6e-3a43-4c39-9a51-6f1e8f1d2c3b";
		const u = s.draftUpdate(t.id, S2, {
			story: "As the owner I want dark mode at night.",
			acceptance: ["Given night, Then dark"],
		});
		assert.equal(u.title, "Dark mode");
		assert.equal(u.repo, spec.repo);
		assert.equal(u.story, "As the owner I want dark mode at night.");
		assert.deepEqual(
			u.acceptance.map((c) => [c.id, c.text]),
			[["AC1", "Given night, Then dark"]],
		);
		assert.deepEqual(u.sessions, [S, S2]);
		const last = s.events(t.id).at(-1);
		assert.equal(last?.kind, "edited");
		assert.equal(last?.by, `session:${S2}`);
		assert.throws(() => s.draftUpdate(t.id, S, { weight: "huge" }), /weight/);
		assert.throws(
			() => s.draftUpdate(t.id, S, { status: "ready" }),
			/no spec fields/,
		);

		await ready(s, t.id);
		assert.throws(
			() => s.draftUpdate(t.id, S, { title: "x" }),
			/ticket FOX-1 is ready/,
		);
		assert.equal(s.get(t.id)?.title, "Dark mode");
		assert.throws(() => s.draftUpdate(9, S, { title: "x" }), /no ticket FOX-9/);
	});

	test("followups: a session records out-of-scope findings, not spec (#31)", async () => {
		const s = store();
		const { id } = s.create(spec, "user");
		assert.deepEqual(s.get(id)?.followups, []);
		await ready(s, id);
		const hash = hashSpec(s.get(id) as Ticket);
		s.start(id, S);
		s.sessionOp(id, S, "followup", {
			title: "flaky e2e",
			note: "times out",
			kind: "existing",
			severity: "severe",
			effect: "red runs",
		});
		const t = s.sessionOp(id, S, "followup", {
			title: "README",
			note: "not written",
			kind: "unfinished",
			...LATER,
		}) as Ticket;
		assert.deepEqual(t.followups, [
			{
				id: "F1",
				title: "flaky e2e",
				note: "times out",
				kind: "existing",
				severity: "severe",
				effect: "red runs",
				by: S,
				createdAt: t.followups[0]?.createdAt,
			},
			{
				id: "F2",
				title: "README",
				note: "not written",
				kind: "unfinished",
				...LATER,
				by: S,
				createdAt: t.followups[1]?.createdAt,
			},
		]);
		assert.equal(s.get(id)?.status, "running");
		assert.equal(hashSpec(t), hash);
		assert.deepEqual(
			s
				.events(id)
				.filter((e) => e.kind === "followup")
				.map((e) => [e.by, e.text]),
			[
				[`session:${S}`, "F1 (existing, severe): flaky e2e"],
				[`session:${S}`, "F2 (unfinished, later): README"],
			],
		);
		// No kind → existing; bad kind, missing or too long fields → refused.
		assert.equal(
			(
				s.sessionOp(id, S, "followup", {
					title: "a",
					note: "b",
					...LATER,
				}) as Ticket
			).followups?.[2]?.kind,
			"existing",
		);
		for (const bad of [
			{ title: "a", note: "b", kind: "other", ...LATER },
			{ title: "a", note: "b", kind: null, ...LATER },
			{ title: "", note: "b", ...LATER },
			{ title: "a", ...LATER },
			{ title: "a", note: "b", effect: "e" },
			{ title: "a", note: "b", severity: "minor", effect: "e" },
			{ title: "a", note: "b", severity: "later" },
			{ title: "x".repeat(201), note: "b", ...LATER },
		])
			assert.throws(
				() => s.sessionOp(id, S, "followup", bad),
				/followup/,
				JSON.stringify(bad),
			);
		assert.equal(s.get(id)?.followups?.length, 3);
		for (let i = 3; i < MAX_FOLLOWUPS; i++)
			s.sessionOp(id, S, "followup", { title: `f${i}`, note: "n", ...LATER });
		assert.throws(
			() =>
				s.sessionOp(id, S, "followup", {
					title: "one more",
					note: "n",
					...LATER,
				}),
			/already has 50 followups/,
		);
	});

	test("轉成草稿: a followup is tied to its planner, converted by its first draft, freed when it closes without one (#32)", () => {
		const s = store();
		const P = "7f3c2f6e-3a43-4c39-9a51-6f1e8f1d2c3b";
		const Q = "8f3c2f6e-3a43-4c39-9a51-6f1e8f1d2c3b";
		const { id } = s.create(spec, "user");
		for (const title of ["a", "b"])
			s.sessionOp(id, S, "followup", { title, note: "n", ...LATER });
		const fu = (fid: string) => s.get(id)?.followups.find((f) => f.id === fid);
		assert.throws(() => s.planFollowup(id, "F9", P), /no followup F9/);
		assert.throws(() => s.planFollowup(id, "F1", "../x"), /session id/);
		assert.equal(s.planFollowup(id, "F1", P).followups[0]?.planning, P);
		// The same planner again (resumed) is fine.
		assert.equal(s.planFollowup(id, "F1", P).followups[0]?.planning, P);
		assert.throws(() => s.planFollowup(id, "F1", Q), /being planned/);
		// A planner refused for a taken followup may not draft (it is closed).
		assert.throws(() => s.draftCreate(Q, spec), /not tied to it/);
		// Another planner's draft changes nothing; this one's first draft converts.
		const O = "4f3c2f6e-3a43-4c39-9a51-6f1e8f1d2c3b";
		assert.equal(s.followupDrafted(O, s.draftCreate(O, spec).id), undefined);
		const m = s.draftCreate(P, spec).id;
		assert.equal(s.followupDrafted(P, m), id);
		assert.equal(fu("F1")?.convertedTo, m);
		assert.equal(fu("F1")?.planning, undefined);
		assert.deepEqual(s.get(m)?.dependsOn, []);
		assert.equal(s.followupDrafted(P, s.draftCreate(P, spec).id), undefined);
		assert.equal(fu("F1")?.convertedTo, m);
		assert.throws(() => s.planFollowup(id, "F1", O), /already ticket FOX-/);
		assert.equal(s.plannerClosed(P), undefined);
		// Closed without a draft: free again (once).
		const C = "6f3c2f6e-3a43-4c39-9a51-6f1e8f1d2c3b";
		s.planFollowup(id, "F2", C);
		assert.equal(followupFree(fu("F2") as Followup), false);
		assert.equal(s.plannerClosed(C), id);
		assert.equal(s.plannerClosed(C), undefined);
		assert.equal(followupFree(fu("F2") as Followup), true);
		assert.equal(fu("F2")?.convertedTo, undefined);
		// Resumed after the close, its first draft still counts.
		const late = s.draftCreate(C, spec).id;
		assert.equal(s.followupDrafted(C, late), id);
		assert.equal(fu("F2")?.convertedTo, late);
		assert.equal(fu("F2")?.planClosed, undefined);
		// A planner that drafted before the page tied it: converted at once,
		// to a draft no other followup took.
		s.sessionOp(id, S, "followup", { title: "c", note: "n", ...LATER });
		s.sessionOp(id, S, "followup", { title: "d", note: "n", ...LATER });
		const R = "9f3c2f6e-3a43-4c39-9a51-6f1e8f1d2c3b";
		const early = s.draftCreate(R, spec).id;
		assert.equal(s.planFollowup(id, "F3", R).followups[2]?.convertedTo, early);
		const F4 = s.planFollowup(id, "F4", R).followups[3];
		assert.equal(F4?.convertedTo, undefined);
		assert.equal(F4?.planning, R);
		// One followup per planner; a draft it only updated is not its own.
		s.sessionOp(id, S, "followup", { title: "e", note: "n", ...LATER });
		assert.throws(() => s.planFollowup(id, "F5", R), /already plans/);
		const U = "5f3c2f6e-3a43-4c39-9a51-6f1e8f1d2c3b";
		s.draftUpdate(early, U, { title: "updated" });
		assert.equal(s.planFollowup(id, "F5", U).followups[4]?.planning, U);
		assert.equal(
			s.events(id).filter((e) => e.kind === "followup").length,
			5 + 9,
		);
	});

	test("user transitions are limited", async () => {
		const s = store();
		const t = s.create(spec, "user");
		assert.throws(() => s.setStatusByUser(t.id, "done"), /cannot move/);
		assert.throws(() => s.start(t.id, S), /approve it first/);
		await ready(s, t.id);
		const running = s.start(t.id, S);
		assert.equal(running.status, "running");
		assert.deepEqual(running.sessions, [S]);
		assert.throws(() => s.setStatusByUser(t.id, "done"), /cannot move/);
	});

	test("session ops: progress, decisions, blocker, tests, review", async () => {
		const s = store();
		const { id } = s.create(spec, "user");
		await ready(s, id);
		s.start(id, S);
		s.sessionOp(id, S, "progress", { text: "split CSS tokens" });
		s.sessionOp(id, S, "decision", {
			what: "Use prefers-color-scheme",
			why: "no setting needed",
			options: "toggle only",
		});
		let t = s.get(id);
		assert.equal(t?.status, "running");
		assert.deepEqual(
			t?.decisions.map((d) => [d.id, d.reversible, d.review]),
			[["D1", true, "pending"]],
		);

		// An irreversible decision blocks.
		s.sessionOp(id, S, "decision", {
			what: "Drop the old theme file",
			why: "unused",
			reversible: false,
		});
		t = s.get(id);
		assert.equal(t?.status, "blocked");
		assert.equal(t?.blocker?.where, "decision D2");
		assert.throws(
			() => s.reviewDecision(id, "D2", "overruled"),
			/what to do instead/,
		);
		s.reviewDecision(id, "D2", "accepted", "ok");
		await ready(s, id);
		assert.equal(s.get(id)?.blocker?.where, "decision D2");
		s.start(id, S);
		assert.equal(s.get(id)?.blocker, undefined);

		s.sessionOp(id, S, "blocker", {
			where: "test/theme.test.ts",
			tried: "x",
			need: "which colors?",
		});
		assert.equal(s.get(id)?.status, "blocked");
		s.sessionOp(id, S, "status", { status: "running" });
		assert.equal(s.get(id)?.blocker, undefined);

		s.sessionOp(id, S, "test", {
			kind: "e2e",
			pass: 3,
			fail: 1,
			ok: false,
			criteria: { AC1: "passing", AC2: "failing", AC9: "passing" },
		});
		t = s.get(id);
		assert.deepEqual(
			t?.acceptance.map((c) => c.e2e),
			["passing", "failing"],
		);
		assert.deepEqual(
			{ ...t?.tests.e2e, at: undefined },
			{ at: undefined, by: S, pass: 3, fail: 1, ok: false },
		);
		// A partial run (FOX-72) keeps its files; criteria it did not run stay.
		s.sessionOp(id, S, "test", {
			kind: "e2e",
			pass: 1,
			fail: 0,
			ok: true,
			criteria: { AC2: "passing" },
			files: ["runner/test/e2e-a.test.ts"],
		});
		t = s.get(id);
		assert.deepEqual(t?.tests.e2e?.files, ["runner/test/e2e-a.test.ts"]);
		assert.deepEqual(
			t?.acceptance.map((c) => c.e2e),
			["passing", "passing"],
		);
		assert.match(s.events(id).at(-1)?.text ?? "", /^e2e \(--file: 1\): 1 pass/);
		assert.throws(
			() => s.sessionOp(id, S, "status", { status: "done" }),
			/may set status/,
		);
		s.sessionOp(id, S, "status", { status: "review", note: "all green" });
		// Overruling a decision on handed-in work sends it back.
		assert.throws(
			() => s.reviewDecision(id, "D1", "overruled", "use a toggle instead"),
			/needs a signed start authorization/,
		);
		s.reviewDecision(
			id,
			"D1",
			"overruled",
			"use a toggle instead",
			await sign(s, id, { notes: { D1: "use a toggle instead" } }),
		);
		assert.equal(s.get(id)?.status, "ready");
		assert.equal(s.get(id)?.decisions[0].note, "use a toggle instead");
		s.start(id, S);
		s.sessionOp(id, S, "status", { status: "review" });
		s.setStatusByUser(id, "done");
		assert.throws(
			() => s.sessionOp(id, S, "progress", { text: "late" }),
			/is done/,
		);
		const kinds = s.events(id).map((e) => e.kind);
		for (const k of [
			"progress",
			"decision",
			"blocker",
			"test",
			"review",
			"status",
		])
			assert.ok(kinds.includes(k as never), k);
		assert.ok("ticket" in (s.sessionOp(id, S, "show", {}) as object));
	});

	test("setCost stores the runner's total, absolute and without an event", () => {
		const s = store();
		const { id } = s.create(spec, "user");
		assert.equal(s.get(id)?.costUsd, undefined);
		const events = s.events(id).length;
		assert.equal(s.setCost(id, 0.5, "nova").ticket.costUsd, 0.5);
		assert.equal(s.setCost(id, 1.25, "nova").ticket.costUsd, 1.25);
		assert.equal(s.get(id)?.costUsd, 1.25);
		assert.equal(s.events(id).length, events);
		for (const bad of [-1, Number.NaN, "1", undefined])
			assert.throws(() => s.setCost(id, bad, "nova"), /usd/);
		assert.throws(() => s.setCost(99, 1, "nova"), /no ticket FOX-99/);
	});

	test("setCost keeps each runner's tokens and sessions; a repeat or a report without tokens changes nothing", () => {
		const s = store();
		const { id } = s.create(spec, "user");
		const tk = (n: number) => ({
			input: n,
			cacheWrite: n,
			cacheRead: n,
			output: n,
		});
		const nova = {
			tokens: tk(3),
			sessions: [
				{ session: "a", role: "ticket" as const, usd: 0.5, tokens: tk(3) },
			],
		};
		const rho = { tokens: tk(5), sessions: [] };
		const { ticket: t1 } = s.setCost(id, 0.5, "nova", nova);
		assert.deepEqual(t1.usage, { nova });
		const at = t1.updatedAt;
		assert.equal(s.setCost(id, 0.5, "nova", nova).ticket.updatedAt, at);
		// The same cost with tokens added is no update.
		assert.equal(
			s.setCost(id, 0.5, "nova", { ...nova, tokens: tk(4) }).ticket.updatedAt,
			at,
		);
		s.setCost(id, 0.5, "nova", nova);
		s.setCost(id, 0.25, "rho", rho);
		s.setCost(id, 0.5, "nova");
		const t = s.get(id);
		assert.deepEqual(t?.usage, { nova, rho });
		assert.equal(t?.costUsd, 0.75);
	});

	test("bad session input is refused", async () => {
		const s = store();
		const { id } = s.create(spec, "user");
		assert.throws(() => s.sessionOp(id, S, "progress", {}), /needs text/);
		assert.throws(() => s.sessionOp(id, S, "nope", {}), /unknown ticket op/);
		assert.throws(() => s.sessionOp(99, S, "show", {}), /no ticket FOX-99/);
		assert.throws(
			() => s.sessionOp(id, S, "test", { kind: "perf" }),
			/unit or e2e/,
		);
		for (const files of [[], "a", [1], ["x".repeat(501)]])
			assert.throws(
				() => s.sessionOp(id, S, "test", { kind: "e2e", files }),
				/test files/,
			);
		assert.throws(
			() => s.sessionOp(id, S, "test", { kind: "unit", files: ["a"] }),
			/test files/,
		);
	});

	test("a move to ready needs a start authorization for this ticket and spec; it is stored with approvedAt", async () => {
		const s = store();
		const t = s.create(spec, "user");
		const other = s.create({ ...spec, title: "Other" }, "user");
		assert.throws(
			() => s.setStatusByUser(t.id, "ready"),
			/needs a signed start authorization/,
		);
		assert.throws(
			() => s.setStatusByUser(t.id, "ready", undefined, { type: "x" }),
			/not a start authorization/,
		);
		assert.throws(
			() =>
				s.setStatusByUser(t.id, "ready", undefined, {
					...(other as Ticket),
				}),
			/not a start authorization/,
		);
		const stale = await sign(s, t.id);
		s.edit(t.id, { ...spec, story: "changed after signing" }, "user");
		assert.throws(
			() => s.setStatusByUser(t.id, "ready", undefined, stale),
			/another version of the spec/,
		);
		const a = await sign(s, t.id);
		const r = s.setStatusByUser(t.id, "ready", undefined, a);
		assert.deepEqual(r.authorization, a);
		assert.ok(r.approvedAt);
		// Leaving ready drops it; the next approval signs anew.
		assert.equal(s.setStatusByUser(t.id, "draft").authorization, undefined);
	});

	test("priority: medium by default, set on create, changeable in any status with an event, never touches the authorization", async () => {
		const s = store();
		const t = s.create(spec, "user");
		assert.equal(t.priority, "medium");
		assert.equal(
			s.create({ ...spec, priority: "low" }, "user").priority,
			"low",
		);
		assert.throws(
			() => s.create({ ...spec, priority: "urgent" }, "user"),
			/priority must be/,
		);
		const r = await ready(s, t.id);
		const auth = r.authorization;
		const hash = hashSpec(r);
		const up = s.setPriority(t.id, "high", "user");
		assert.equal(up.priority, "high");
		assert.equal(up.status, "ready");
		assert.deepEqual(up.authorization, auth);
		assert.equal(up.approvedAt, r.approvedAt);
		assert.equal(hashSpec(up), hash);
		const ev = s.events(t.id).at(-1);
		assert.equal(ev?.kind, "priority");
		assert.equal(ev?.text, "medium → high");
		// Same value: no event.
		const n = s.events(t.id).length;
		s.setPriority(t.id, "high", "user");
		assert.equal(s.events(t.id).length, n);
		assert.throws(() => s.setPriority(t.id, "HIGH", "user"), /priority/);
		assert.throws(() => s.setPriority(t.id, undefined, "user"), /priority/);
		s.start(t.id, S);
		assert.equal(s.setPriority(t.id, "low", "user").status, "running");
		// Draft edit and planner update carry it too.
		const d = s.create(spec, "user");
		assert.equal(
			s.edit(d.id, { ...spec, priority: "high" }, "user").priority,
			"high",
		);
		assert.equal(s.edit(d.id, spec, "user").priority, "high");
		assert.throws(
			() => s.edit(d.id, { ...spec, priority: 3 }, "user"),
			/priority/,
		);
		const p = s.draftCreate(S, { ...spec, priority: "low" });
		assert.equal(p.priority, "low");
		assert.equal(s.draftUpdate(p.id, S, { priority: "high" }).priority, "high");
		assert.equal(
			s.draftUpdate(p.id, S, { title: "x", priority: "medium" }).priority,
			"medium",
		);
		assert.throws(() => s.draftUpdate(p.id, S, { priority: "x" }), /priority/);
	});

	test("轉成草稿 races: a refused planner may not draft, even after a hub restart; a draft it made already says so; the same planner after its own conversion is fine (#32)", () => {
		const dir = mkdtempSync(join(tmpdir(), "fox-unbound-"));
		try {
			const path = join(dir, "hub.db");
			const s = new TicketStore(path, undefined, [
				{ name: "fox", path: spec.repo },
			]);
			const { id } = s.create(spec, "user");
			s.sessionOp(id, S, "followup", { title: "a", note: "n", ...LATER });
			const A = "1f3c2f6e-3a43-4c39-9a51-6f1e8f1d2c3b";
			const B = "2f3c2f6e-3a43-4c39-9a51-6f1e8f1d2c3b";
			s.planFollowup(id, "F1", A);
			// B drafted before its POST came, which is then refused.
			const orphan = s.draftCreate(B, spec).id;
			assert.throws(() => s.planFollowup(id, "F1", B), /being planned/);
			assert.match(
				s.events(orphan).at(-1)?.text ?? "",
				/not bound to FOX-\d+ F1.*belongs to no followup/,
			);
			assert.throws(() => s.draftCreate(B, spec), /not tied to it/);
			// Refused again (a retried POST): the note is not repeated; and B
			// cannot be tied to another followup either.
			const notes = s.events(orphan).length;
			assert.throws(() => s.planFollowup(id, "F1", B), /refused before/);
			assert.equal(s.events(orphan).length, notes);
			s.sessionOp(id, S, "followup", { title: "z", note: "n", ...LATER });
			assert.throws(() => s.planFollowup(id, "F2", B), /refused before/);
			s.close();
			const again = new TicketStore(path, undefined, [
				{ name: "fox", path: spec.repo },
			]);
			assert.throws(() => again.draftCreate(B, spec), /not tied to it/);
			// A's own draft converts; planning F1 again with A changes nothing.
			const m = again.draftCreate(A, spec).id;
			assert.equal(again.followupDrafted(A, m), id);
			const before = again.events(id).length;
			assert.equal(
				again.planFollowup(id, "F1", A).followups[0]?.convertedTo,
				m,
			);
			assert.equal(again.events(id).length, before);
			assert.doesNotThrow(() => again.draftCreate(A, spec));
			// Refused on another followup: A's converted draft #m gets no
			// 「沒綁到」 note, its loose one does (and the error names it).
			const C = "3f3c2f6e-3a43-4c39-9a51-6f1e8f1d2c3b";
			again.planFollowup(id, "F2", C);
			const mEvents = again.events(m).length;
			const err = (() => {
				try {
					again.planFollowup(id, "F2", A);
				} catch (e) {
					return e as { touched?: number[] };
				}
			})();
			assert.equal(again.events(m).length, mEvents);
			assert.equal(err?.touched?.length, 1);
			assert.notEqual(err?.touched?.[0], m);
			// A closed planner's late repeat of its POST changes nothing.
			assert.equal(again.plannerClosed(C), id);
			const f2 = again.planFollowup(id, "F2", C).followups[1];
			assert.equal(f2?.planClosed, true);
			again.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a ticket stored before priorities and followups reads as medium, with none", () => {
		const dir = mkdtempSync(join(tmpdir(), "fox-prio-"));
		try {
			const path = join(dir, "hub.db");
			new TicketStore(path, undefined, TEST_REPOS).close();
			// A row as the old hub wrote it: no priority or followups in the doc.
			const db = new DatabaseSync(path);
			const {
				priority: _,
				followups: __,
				...old
			} = new TicketStore(":memory:", undefined, TEST_REPOS).create(
				spec,
				"user",
			);
			db.prepare("INSERT INTO tickets (doc) VALUES (?)").run(
				JSON.stringify(old),
			);
			db.close();
			const s = new TicketStore(path, undefined, TEST_REPOS);
			assert.equal(s.get(old.id)?.priority, "medium");
			assert.equal(s.list()[0].priority, "medium");
			assert.deepEqual(s.get(old.id)?.followups, []);
			s.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("hashSpec (hub, sync) equals shared specHash", async () => {
		const s = store();
		const t = s.create(spec, "user");
		assert.equal(hashSpec(t), await specHash(t));
	});

	test("refuse blocks the ticket with the reason and drops the authorization", async () => {
		const s = store();
		const { id } = s.create(spec, "user");
		await ready(s, id);
		const t = s.refuse(id, "規格與簽章不符（規格在核准後被改過）");
		assert.equal(t.status, "blocked");
		assert.equal(t.authorization, undefined);
		assert.deepEqual(
			{ ...t.blocker, at: undefined },
			{
				at: undefined,
				by: "runner",
				where: "Start authorization",
				tried: "",
				need: "規格與簽章不符（規格在核准後被改過）",
			},
		);
		assert.equal(s.events(id).at(-1)?.by, "runner");
		// 解除卡點 = a new signature.
		assert.throws(() => s.setStatusByUser(id, "ready"), /authorization/);
		await ready(s, id);
	});

	test("refuse keeps what the owner wrote until the ticket leaves blocked", async () => {
		const s = store();
		const { id } = s.create(spec, "user");
		const approve = async (prompt?: string) =>
			s.setStatusByUser(
				id,
				"ready",
				undefined,
				await signAuthorization(key, s.get(id) as Ticket, { prompt }),
			);
		await approve("note A\nline 2");
		assert.equal(
			s.refuse(id, "no", "text C").refusedText,
			"note A\nline 2\ntext C",
		);
		assert.equal(s.refuse(id, "again").refusedText, "note A\nline 2\ntext C");
		assert.equal((await approve("B")).refusedText, undefined);
		assert.equal(s.refuse(id, "no").refusedText, "B");
		assert.equal(s.setStatusByUser(id, "cancelled").refusedText, undefined);
	});

	test("refuse of a ticket that runs already keeps what the owner wrote too", async () => {
		const s = store();
		const { id } = s.create(spec, "user");
		s.setStatusByUser(
			id,
			"ready",
			undefined,
			await signAuthorization(key, s.get(id) as Ticket, { prompt: "note" }),
		);
		s.start(id, "s1");
		const t = s.refuse(id, "no", "typed");
		assert.equal(t.status, "blocked");
		assert.equal(t.refusedText, "note\ntyped");
	});

	test("refuse keeps nothing when the owner wrote nothing", async () => {
		const s = store();
		const { id } = s.create(spec, "user");
		await ready(s, id);
		assert.equal(s.refuse(id, "no").refusedText, undefined);
	});

	test("merge checks (#34): reviews lists a repo's review tickets; a check is kept only for the current hand-in in review and dropped on a new hand-in or leaving review", async () => {
		const s = store();
		const { id } = s.create(spec, "user");
		const idle = s.create(spec, "user").id;
		await ready(s, id);
		s.start(id, S);
		const head = "a".repeat(40);
		const baseHead = "b".repeat(40);
		const check = { head, base: "main", baseHead, files: ["x.ts", "x.ts"] };
		assert.throws(() => s.setMergeCheck(id, check), /no longer in review/);
		s.sessionOp(id, S, "status", {
			status: "review",
			subject: "add the work",
			branch: "fox/x",
			head,
		});
		assert.deepEqual(s.reviewsIn(spec.repo), [
			{
				id,
				status: "review",
				repo: spec.repo,
				ranOn: undefined,
				delivery: s.get(id)?.delivery,
			},
		]);
		assert.deepEqual(s.reviewsIn("/elsewhere"), []);
		assert.throws(() => s.reviewsIn(undefined), /needs repo/);
		assert.ok(!s.reviewsIn(spec.repo).some((t) => t.id === idle));
		for (const bad of [
			{ ...check, head: "zz" },
			{ ...check, baseHead: undefined },
			{ ...check, base: "" },
			{ ...check, files: "x.ts" },
			{ ...check, files: [1] },
		])
			assert.throws(() => s.setMergeCheck(id, bad), /merge\.check needs/);
		assert.throws(
			() => s.setMergeCheck(id, { ...check, head: "c".repeat(40) }),
			/no longer in review with that hand-in/,
		);
		const n = s.events(id).length;
		const { ticket: t, changed } = s.setMergeCheck(id, check);
		assert.equal(changed, true);
		assert.deepEqual(
			{ ...t.mergeCheck, at: undefined },
			{ head, base: "main", baseHead, files: ["x.ts"], at: undefined },
		);
		assert.deepEqual(mergeConflicts(t), ["x.ts"]);
		assert.equal(s.events(id).length, n, "no event");
		// The same result again: nothing written, nothing to tell browsers.
		const again = s.setMergeCheck(id, { ...check, files: ["x.ts"] });
		assert.equal(again.changed, false);
		assert.equal(again.ticket.updatedAt, t.updatedAt);
		// Back to ready and handed in again: the old check is gone.
		await ready(s, id);
		assert.equal(s.get(id)?.mergeCheck, undefined);
		s.start(id, S);
		s.sessionOp(id, S, "status", {
			status: "review",
			subject: "add the work",
			branch: "fox/x",
			head: "d".repeat(40),
		});
		assert.equal(s.get(id)?.mergeCheck, undefined);
		s.setMergeCheck(id, { ...check, head: "d".repeat(40), files: [] });
		assert.equal(mergeConflicts(s.get(id) as Ticket), undefined);
	});

	test("a hand-in needs a commit description without a ticket number; its squashes and its commit are recorded and found by hash", async () => {
		const s = store();
		const { id } = s.create(spec, "user");
		await ready(s, id);
		s.start(id, S);
		const handIn = (head: string, subject?: string) =>
			s.sessionOp(id, S, "status", {
				status: "review",
				branch: "fox/x",
				head,
				subject,
			});
		const [head, head2] = ["a".repeat(40), "b".repeat(40)];
		assert.throws(() => handIn(head), /needs --subject/);
		assert.throws(() => handIn(head, "do FOX-42"), /ticket number/);
		assert.equal(s.get(id)?.status, "running");
		handIn(head, " add the work ");
		assert.equal(s.get(id)?.delivery?.subject, "add the work");

		const commit = "12345678".repeat(5);
		assert.throws(() => s.addSquash(id, { commit, head: head2 }), /not in/);
		assert.throws(() => s.addSquash(id, { commit: "12", head }), /needs/);
		s.addSquash(id, { commit, head });
		s.addSquash(id, { commit, head });
		assert.deepEqual(s.get(id)?.squashes, [{ commit, head }]);
		assert.equal(s.get(id)?.commit, undefined);
		s.accept(id, { result: "failed", text: "deploy", commit });
		assert.equal(s.get(id)?.commit, commit);
		const repo = s.get(id)?.repo;
		assert.deepEqual(s.squashesIn(repo), [{ commit, head }]);
		assert.deepEqual(s.squashesIn("no-such-repo"), []);
		for (const query of [commit, "12345678"])
			assert.equal(s.sessionList({ repo: "all", query }).length, 1);
		assert.equal(s.sessionList({ repo: "all", query: "23456781" }).length, 0);

		// Sent back and handed in anew: the old commit is not the new head's.
		await ready(s, id);
		s.start(id, S);
		handIn(head2, "add the rest");
		assert.equal(s.get(id)?.commit, undefined);
		assert.deepEqual(s.squashesIn(repo), [{ commit, head }]);
	});

	test("review stores the handed-in branch; the runner's 驗收 marks it done or notes why not", async () => {
		const s = store();
		const { id } = s.create(spec, "user");
		await ready(s, id);
		s.start(id, S);
		const head = "a".repeat(40);
		assert.throws(
			() =>
				s.sessionOp(id, S, "status", {
					status: "review",
					subject: "add the work",
					branch: "fox/x",
					head: "zz",
				}),
			/head commit/,
		);
		s.sessionOp(id, S, "status", {
			status: "review",
			subject: "add the work",
			branch: "fox/x",
			head,
		});
		assert.deepEqual(
			{ ...s.get(id)?.delivery, at: undefined },
			{ branch: "fox/x", head, subject: "add the work", at: undefined },
		);
		// A stale page's plain 「驗收完成」 cannot skip the merge.
		assert.throws(
			() => s.setStatusByUser(id, "done"),
			/Accept \(merge \+ deploy\)/,
		);
		s.accept(id, { result: "note", text: "merged" });
		s.accept(id, { result: "failed", text: "部署失敗" });
		assert.equal(s.get(id)?.status, "review");
		assert.deepEqual(
			s
				.events(id)
				.slice(-2)
				.map((e) => [e.by, e.text]),
			[
				["runner", "Accept: merged"],
				["runner", "Accept failed: 部署失敗"],
			],
		);
		s.accept(id, { result: "done", text: "部署完成" });
		assert.equal(s.get(id)?.status, "done");
		assert.match(s.events(id).at(-1)?.text ?? "", /review → done: 部署完成/);
		assert.throws(() => s.accept(id, { result: "done" }), /not in review/);

		// Said explicitly (「標記完成（不 merge）」): allowed.
		const other = s.create(spec, "user").id;
		await ready(s, other);
		s.start(other, S);
		s.sessionOp(other, S, "status", {
			status: "review",
			subject: "add the work",
			branch: "fox/y",
			head,
		});
		assert.equal(
			s.setStatusByUser(other, "done", undefined, undefined, { unmerged: true })
				.status,
			"done",
		);
	});

	test("a 驗收 conflict with the owner's conflict grant: review → ready by the runner, the grant stored, the runner's text in the log (#35)", async () => {
		const s = store();
		const { id } = s.create(spec, "user");
		await ready(s, id);
		s.start(id, S);
		const head = "b".repeat(40);
		s.sessionOp(id, S, "status", {
			status: "review",
			subject: "add the work",
			branch: "fox/x",
			head,
		});
		const g = await signConflictAuthorization(key, s.get(id) as Ticket);
		const back = (args: Record<string, unknown>) =>
			s.accept(id, {
				result: "conflict",
				text: "merge 進 main 有衝突",
				...args,
			});
		// Without the grant, a plain start authorization, a hub-edited or an
		// other hand-in's grant: refused, still in review.
		assert.throws(() => back({}), /conflict grant/);
		assert.throws(
			() => back({ authorization: s.get(id)?.authorization }),
			/conflict grant/,
		);
		assert.throws(
			() =>
				back({
					authorization: { ...g, body: { ...g.body, head: "e".repeat(40) } },
				}),
			/another hand-in/,
		);
		assert.equal(s.get(id)?.status, "review");

		const t = back({ authorization: g });
		assert.equal(t.status, "ready");
		assert.deepEqual(t.authorization, g);
		assert.ok(t.approvedAt);
		const status = s.events(id).at(-1);
		assert.equal(status?.by, "runner");
		assert.equal(status?.text, "review → ready: merge 進 main 有衝突");
		assert.throws(() => back({ authorization: g }), /not in review/);
	});

	test("ranOn: set by the runner that started it, kept across moves and restarts", async () => {
		const path = join(mkdtempSync(join(tmpdir(), "fox-ranon-")), "hub.db");
		const s = new TicketStore(path, undefined, TEST_REPOS);
		const { id } = s.create(spec, "user");
		const old = s.create(spec, "user");
		await ready(s, id);
		assert.equal(s.get(id)?.ranOn, undefined);
		assert.equal(s.start(id, S, "rho").ranOn, "rho");
		s.sessionOp(id, S, "blocker", { where: "x", need: "y" });
		assert.equal(s.get(id)?.status, "blocked");
		await ready(s, id);
		s.close();
		const again = new TicketStore(path, undefined, TEST_REPOS);
		assert.equal(again.get(id)?.status, "ready");
		assert.equal(again.get(id)?.ranOn, "rho");
		assert.equal(again.get(old.id)?.ranOn, undefined, "older tickets: absent");
		assert.equal(again.start(id, S, "rho").ranOn, "rho");
		again.close();
	});

	test("dependsOn: [] by default; set on create, edit, draft update and in any status, with an event, never touching the authorization", async () => {
		const s = store();
		const a = s.create(spec, "user");
		assert.deepEqual(a.dependsOn, []);
		const b = s.create({ ...spec, dependsOn: [a.id, `#${a.id}`] }, "user");
		assert.deepEqual(b.dependsOn, [a.id], "deduplicated, #N accepted");
		const c = s.create(spec, "user");
		// Edit without the field keeps it; with it replaces it.
		assert.deepEqual(s.edit(b.id, spec, "user").dependsOn, [a.id]);
		assert.deepEqual(
			s.edit(b.id, { ...spec, dependsOn: [c.id, a.id] }, "user").dependsOn,
			[c.id, a.id],
		);
		// A planner can change only the prerequisites, and clear them.
		assert.deepEqual(s.draftUpdate(b.id, S, { dependsOn: [] }).dependsOn, []);
		assert.deepEqual(s.draftUpdate(b.id, S, { dependsOn: [a.id] }).dependsOn, [
			a.id,
		]);
		await ready(s, b.id);
		const auth = s.get(b.id)?.authorization;
		const t = s.setDependsOn(b.id, [c.id], "user");
		assert.equal(t.status, "ready");
		assert.deepEqual(t.authorization, auth);
		assert.equal(hashSpec(t), auth?.body.specHash);
		assert.deepEqual(
			s
				.events(b.id)
				.filter((e) => e.kind === "depends")
				.map((e) => e.text),
			[
				`Depends on: FOX-${a.id} → FOX-${c.id}, FOX-${a.id}`,
				`Depends on: FOX-${c.id}, FOX-${a.id} → (none)`,
				`Depends on: (none) → FOX-${a.id}`,
				`Depends on: FOX-${a.id} → FOX-${c.id}`,
			],
		);
		// The same list again: no event.
		const n = s.events(b.id).length;
		s.setDependsOn(b.id, [c.id], "user");
		assert.equal(s.events(b.id).length, n);
	});

	test("dependsOn: unknown ids, the ticket itself and loops are refused, saying why; a refused create writes no row", () => {
		const s = store();
		const a = s.create(spec, "user");
		const b = s.create({ ...spec, dependsOn: [a.id] }, "user");
		const c = s.create({ ...spec, dependsOn: [b.id] }, "user");
		const rows = s.list().length;
		assert.throws(
			() => s.create({ ...spec, dependsOn: [99] }, "user"),
			/Prerequisite FOX-99 does not exist/,
		);
		assert.equal(s.list().length, rows);
		assert.throws(
			() => s.setDependsOn(a.id, [a.id], "user"),
			/cannot depend on itself/,
		);
		assert.throws(
			() => s.setDependsOn(a.id, [b.id], "user"),
			new RegExp(
				`Prerequisite FOX-${b.id} would make a loop: FOX-${a.id} → FOX-${b.id} → FOX-${a.id}`,
			),
		);
		assert.throws(
			() => s.setDependsOn(a.id, [c.id], "user"),
			new RegExp(`FOX-${a.id} → FOX-${c.id} → FOX-${b.id} → FOX-${a.id}`),
		);
		assert.throws(
			() => s.edit(a.id, { ...spec, dependsOn: [c.id] }, "user"),
			/loop/,
		);
		for (const bad of ["7", [0], [-1], [1.5], [{}], 7])
			assert.throws(
				() => s.setDependsOn(c.id, bad, "user"),
				/dependsOn/,
				JSON.stringify(bad),
			);
		assert.deepEqual(s.get(a.id)?.dependsOn, []);
		// Not a loop: two tickets on the same prerequisite.
		assert.deepEqual(s.setDependsOn(c.id, [a.id, b.id], "user").dependsOn, [
			a.id,
			b.id,
		]);
	});

	test("show carries each prerequisite's status and handed-in branch", () => {
		const s = store();
		const a = s.create(spec, "user");
		const b = s.create({ ...spec, dependsOn: [a.id] }, "user");
		s.setStatusByUser(a.id, "cancelled");
		const shown = s.sessionOp(b.id, S, "show", {}) as {
			dependencies: { id: number; status?: string; delivery?: unknown }[];
		};
		assert.deepEqual(shown.dependencies, [
			{ id: a.id, status: "cancelled", title: "Dark mode" },
		]);
	});
});

describe("TicketStore images (FOX-97)", () => {
	/** Base64 of `n` bytes that start like a PNG (imageProblem sniffs the head). */
	const png = (n: number) => ({
		mediaType: "image/png",
		data: Buffer.concat([
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			Buffer.alloc(n),
		]).toString("base64"),
	});
	const A = png(10);
	const B = png(20);

	test("create stores them in their own column: get has them, lists do not", () => {
		const s = store();
		const t = s.create({ ...spec, images: [A] }, "user");
		assert.deepEqual(s.get(t.id)?.images, [A]);
		assert.equal(s.list()[0].images, undefined);
		assert.deepEqual(s.get(s.create(spec, "user").id)?.images, []);
	});

	test("edit replaces them, leaves them without images; a save of a listed ticket keeps them", () => {
		const s = store();
		const id = s.create({ ...spec, images: [A] }, "user").id;
		s.edit(id, spec, "user");
		assert.deepEqual(s.get(id)?.images, [A]);
		s.edit(id, { ...spec, images: [B, A] }, "user");
		assert.deepEqual(s.get(id)?.images, [B, A]);
		s.setPriority(id, "high", "user");
		assert.deepEqual(s.get(id)?.images, [B, A]);
		s.edit(id, { ...spec, images: [] }, "user");
		assert.deepEqual(s.get(id)?.images, []);
	});

	test("over the cap or malformed: refused with the reason, nothing changes", () => {
		const s = store();
		const id = s.create({ ...spec, images: [A] }, "user").id;
		assert.throws(
			() => s.edit(id, { ...spec, images: [A, A, A, A, A] }, "user"),
			/At most 4 images per ticket/,
		);
		assert.throws(
			() =>
				s.edit(id, { ...spec, images: [png(300_000), png(300_000)] }, "user"),
			/Images too large: .*one ticket's images/,
		);
		assert.throws(
			() =>
				s.edit(id, { ...spec, images: [{ mediaType: "image/png" }] }, "user"),
			/images must be a list/,
		);
		assert.throws(
			() =>
				s.create(
					{ ...spec, images: [{ mediaType: "image/svg+xml", data: "AAAA" }] },
					"user",
				),
			/Unsupported image type/,
		);
		assert.deepEqual(s.get(id)?.images, [A]);
	});

	test("a planner's draft update may change only the images", () => {
		const s = store();
		const id = s.draftCreate(S, spec).id;
		s.draftUpdate(id, S, { images: [A] });
		assert.deepEqual(s.get(id)?.images, [A]);
		s.draftUpdate(id, S, { images: [] });
		assert.deepEqual(s.get(id)?.images, []);
	});

	test("the grant covers them: the hub refuses one signed over other images", async () => {
		const s = store();
		const id = s.create({ ...spec, images: [A] }, "user").id;
		const signed = await signAuthorization(key, {
			...(s.get(id) as Ticket),
			images: [B],
		});
		assert.throws(
			() => s.setStatusByUser(id, "ready", undefined, signed),
			/another version of the spec/,
		);
		await ready(s, id);
		assert.equal(s.get(id)?.status, "ready");
		assert.equal(
			hashSpec(s.get(id) as Ticket),
			await specHash(s.get(id) as Ticket),
		);
	});

	test("migration 0001-ticket-images adds the column to an older hub.db; its tickets have none", () => {
		const dir = mkdtempSync(join(tmpdir(), "fox-images-"));
		try {
			const path = join(dir, "hub.db");
			const old = new DatabaseSync(path);
			old.exec(
				"CREATE TABLE tickets (id INTEGER PRIMARY KEY AUTOINCREMENT, doc TEXT NOT NULL)",
			);
			const migration = HUB_MIGRATIONS.find(
				(m) => m.id === "0001-ticket-images",
			);
			migration?.run(old);
			old.close();
			const s = new TicketStore(path, undefined, TEST_REPOS);
			const id = s.create(spec, "user").id;
			assert.deepEqual(s.get(id)?.images, []);
			s.edit(id, { ...spec, images: [A] }, "user");
			assert.deepEqual(s.get(id)?.images, [A]);
			s.close();
			// Safe on a fresh hub.db too (the column is there already).
			const fresh = new DatabaseSync(path);
			migration?.run(fresh);
			fresh.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("TicketStore.sessionList and show N (FOX-109)", () => {
	test("filters by repo (own ticket's by default, or all), status and query", () => {
		const s = store();
		const a = s.create({ ...spec, title: "Dark Mode" }, "user");
		const b = s.create(
			{
				...spec,
				title: "Other",
				story: "has a DARK corner",
				repo: "other-repo",
			},
			"user",
		);
		const c = s.create(
			{ ...spec, title: "Plain", story: "nothing" },
			"user",
			[],
		);
		s.setDependsOn(c.id, [a.id], "user");
		const ids = (r: { id: string }[]) => r.map((x) => x.id);
		assert.deepEqual(ids(s.sessionList({}, a.id)), ["FOX-3", "FOX-1"]);
		assert.deepEqual(ids(s.sessionList({ repo: "other-repo" })), ["FOX-2"]);
		assert.deepEqual(ids(s.sessionList({ repo: "all", query: "dark" })), [
			"FOX-2",
			"FOX-1",
		]);
		assert.deepEqual(
			ids(s.sessionList({ repo: "all", status: ["draft"] })).length,
			3,
		);
		assert.deepEqual(s.sessionList({ repo: "all", status: ["done"] }), []);
		assert.deepEqual(s.sessionList({ repo: "fox", query: "plain" }), [
			{
				id: "FOX-3",
				title: "Plain",
				status: "draft",
				repo: "fox",
				weight: "light",
				dependsOn: ["FOX-1"],
			},
		]);
		assert.throws(() => s.sessionList({}), /needs a repo/);
		assert.throws(
			() => s.sessionList({ repo: "navhub" }),
			/repo navhub is not on the repo list/,
		);
		assert.throws(() => s.sessionList({ repo: "all", status: ["nope"] }));
		assert.equal(b.repo, "other-repo");
	});

	test("show with recent: only the newest events", () => {
		const s = store();
		const dep = s.create(spec, "user");
		const { id } = s.create(spec, "user");
		s.setDependsOn(id, [dep.id], "user");
		const all = (s.sessionOp(id, S, "show", {}) as { events: unknown[] })
			.events;
		const recent = (
			s.sessionOp(id, S, "show", { recent: 1 }) as { events: unknown[] }
		).events;
		assert.equal(all.length, 2);
		assert.deepEqual(recent, all.slice(-1));
		assert.throws(
			() => s.sessionOp(99, S, "show", { recent: 1 }),
			/no ticket FOX-99/,
		);
	});
});

describe("a draft linked to a concept (FOX-215)", () => {
	const linked = { ...spec, concept: 7, goals: ["G1", "G1"] };

	test("the link is checked, stored, and no spec: goals change, the grant holds", async () => {
		const s = store();
		s.checkConcept = ({ goals }) => {
			if (goals.includes("G9")) throw new Error("no goal G9");
		};
		assert.throws(
			() => s.draftCreate(S, { ...linked, goals: ["G9"] }),
			/no goal G9/,
		);
		assert.throws(
			() => s.draftCreate(S, { ...spec, goals: ["G1"] }),
			/started from a concept/,
		);
		assert.deepEqual(s.list(), [], "a refused draft is not stored");
		const t = s.draftCreate(S, linked);
		assert.deepEqual(t.concept, { id: 7, goals: ["G1"] });
		const hash = await specHash(t);
		assert.throws(() => s.draftUpdate(t.id, S, { goals: ["G9"] }), /G9/);
		s.draftUpdate(t.id, S, { goals: [] });
		assert.deepEqual(s.get(t.id)?.concept, { id: 7, goals: [] });
		assert.equal(await specHash(s.get(t.id) as Ticket), hash);
	});

	test("goals on a draft of no concept are refused", () => {
		const s = store();
		const t = s.draftCreate(S, spec);
		assert.throws(
			() => s.draftUpdate(t.id, S, { goals: ["G1"] }),
			/linked to no concept/,
		);
	});

	test("onDone hears of a ticket only once it is done", async () => {
		const s = store();
		const done: unknown[] = [];
		s.onDone = (t) => done.push(t.concept);
		const { id } = s.draftCreate(S, linked);
		await ready(s, id);
		s.start(id, S);
		s.sessionOp(id, S, "status", { status: "review" });
		assert.deepEqual(done, []);
		s.setStatusByUser(id, "done");
		assert.deepEqual(done, [{ id: 7, goals: ["G1"] }]);
	});
});

describe("a draft that names refs of its concept (FOX-272)", () => {
	const named = { ...spec, concept: 7, goals: [], refs: ["R1", "R1"] };
	const world = () => {
		const s = store();
		const now = { text: "v1" };
		s.checkConcept = ({ refs = [] }) => {
			if (refs.includes("R2")) throw new Error("no ref R2");
		};
		s.readRefs = ({ refs = [] }) =>
			refs.map((id) => ({
				id,
				title: "Rules",
				when: "Always",
				text: now.text,
			}));
		return { s, now };
	};
	const read = (s: TicketStore, id: number, ref: string) =>
		(s.sessionOp(id, S, "ref", { ref }) as { text: string }).text;

	test("the refs are checked, stored, and no spec", async () => {
		const { s } = world();
		assert.throws(
			() => s.draftCreate(S, { ...named, refs: ["R2"] }),
			/no ref R2/,
		);
		assert.throws(
			() => s.draftCreate(S, { ...spec, refs: ["R1"] }),
			/started from a concept/,
		);
		assert.deepEqual(s.list(), [], "a refused draft is not stored");
		const t = s.draftCreate(S, named);
		assert.deepEqual(t.concept, { id: 7, goals: [], refs: ["R1"] });
		const hash = await specHash(t);
		assert.throws(() => s.draftUpdate(t.id, S, { refs: ["R2"] }), /no ref R2/);
		s.draftUpdate(t.id, S, { refs: [] });
		assert.deepEqual(s.get(t.id)?.concept?.refs, []);
		assert.equal(await specHash(s.get(t.id) as Ticket), hash);
	});

	test("an approved ticket reads its refs as they were at approval, and no other", async () => {
		const { s, now } = world();
		const { id } = s.draftCreate(S, named);
		assert.equal(s.refs(id), undefined, "a draft has none yet");
		await ready(s, id);
		now.text = "v2";
		s.start(id, S);
		assert.equal(read(s, id, "R1"), "v1");
		assert.throws(() => read(s, id, "R2"), /does not name ref R2.*names R1/);
		const shown = s.sessionOp(id, S, "show", {}) as { refs: unknown };
		assert.deepEqual(shown.refs, [
			{ id: "R1", title: "Rules", when: "Always" },
		]);
	});

	test("back to draft drops them; the next approval keeps the newer ones", async () => {
		const { s, now } = world();
		const { id } = s.draftCreate(S, named);
		await ready(s, id);
		now.text = "v2";
		s.setStatusByUser(id, "draft");
		assert.equal(s.refs(id), undefined);
		await ready(s, id);
		assert.equal(s.refs(id)?.[0]?.text, "v2");
	});
});
