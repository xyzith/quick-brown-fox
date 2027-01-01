import assert from "node:assert/strict";
import { test } from "node:test";
import { followupViews, needsAttention, type Ticket } from "@fox/shared";
import { TEST_REPOS } from "../../shared/test/fixtures/repos.ts";
import { SHOW_BUDGET } from "../src/show-fit.ts";
import { TicketStore } from "../src/tickets.ts";

// Followups across tickets (FOX-362): what the store lets each role do.
const S = "0b5c2f6e-3a43-4c39-9a51-6f1e8f1d2c3b";
const LATER = { severity: "later", effect: "looks off" } as const;
const { name: REPO } = TEST_REPOS[0];
const { name: OTHER } = TEST_REPOS[1];

const store = () =>
	new TicketStore(":memory:", () => "2026-11-26T00:00:00Z", TEST_REPOS);
const ticket = (s: TicketStore, title: string, repo = REPO) =>
	s.create({ title, repo, story: "s", acceptance: ["a"] }, "user").id;
const record = (s: TicketStore, id: number, title: string, more = {}) =>
	s.sessionOp(id, S, "followup", { title, note: "n", ...LATER, ...more });
const view = (s: TicketStore, ref: string) => {
	const v = followupViews(s.list()).find((x) => x.ref === ref);
	assert.ok(v, ref);
	return v;
};

test("met again: counted per ticket, raised but never lowered", () => {
	const s = store();
	const [a, b, c] = ["a", "b", "c"].map((t) => ticket(s, t));
	record(s, a, "flaky");
	s.followupSeen(b, S, { ref: "FOX-1/F1", note: "again" });
	s.followupSeen(b, S, { ref: "FOX-1/F1", note: "and again" });
	s.followupSeen(a, S, { ref: "FOX-1/F1", note: "here too" });
	assert.deepEqual(view(s, "FOX-1/F1").tickets, [a, b]);
	assert.equal(needsAttention(view(s, "FOX-1/F1")), false);
	s.followupSeen(c, S, { ref: "FOX-1/F1", note: "third" });
	assert.equal(needsAttention(view(s, "FOX-1/F1")), true);
	assert.throws(
		() =>
			s.followupSeen(c, S, { ref: "FOX-1/F1", note: "n", severity: "later" }),
		/never lower/,
	);
	assert.throws(() => s.followupSeen(c, S, { ref: "FOX-1/F1" }), /note/);
	assert.throws(() => s.followupSeen(c, S, { ref: "FOX-1/F9", note: "n" }));
	const other = ticket(s, "elsewhere", OTHER);
	assert.throws(
		() => s.followupSeen(other, S, { ref: "FOX-1/F1", note: "n" }),
		/another repo/,
	);
	assert.equal(s.get(a)?.followups[0].seen?.length, 4);
});

test("acceptable stays hidden however often it is met, until raised to severe", () => {
	const s = store();
	const ids = ["a", "b", "c", "d"].map((t) => ticket(s, t));
	record(s, ids[0], "flaky");
	s.setFollowup(ids[0], "F1", { state: "acceptable" });
	for (const id of ids.slice(1))
		s.followupSeen(id, S, { ref: "FOX-1/F1", note: "n" });
	assert.equal(view(s, "FOX-1/F1").status, "acceptable");
	assert.equal(view(s, "FOX-1/F1").tickets.length, 4);
	assert.equal(needsAttention(view(s, "FOX-1/F1")), false);
	s.followupSeen(ids[1], S, {
		ref: "FOX-1/F1",
		note: "lost data",
		severity: "severe",
	});
	assert.equal(view(s, "FOX-1/F1").status, "open");
	assert.equal(needsAttention(view(s, "FOX-1/F1")), true);
});

test("the owner's changes: severity, fixed, acceptable and open again", () => {
	const s = store();
	const id = ticket(s, "a");
	record(s, id, "x", { severity: "severe" });
	s.setFollowup(id, "F1", { state: "fixed" });
	assert.equal(view(s, "FOX-1/F1").status, "fixed");
	assert.throws(
		() => s.setFollowup(id, "F1", { state: "acceptable" }),
		/reopen it first/,
	);
	assert.throws(() =>
		s.followupSeen(ticket(s, "b"), S, { ref: "FOX-1/F1", note: "n" }),
	);
	s.setFollowup(id, "F1", { state: "open" });
	s.setFollowup(id, "F1", { severity: "later" });
	assert.equal(view(s, "FOX-1/F1").f.severity, "later");
	assert.throws(
		() => s.setFollowup(id, "F1", { severity: "bad" }),
		/severe or later/,
	);
	assert.throws(() => s.setFollowup(id, "F1", { state: "merged" }), /state is/);
});

test("triage: only its repo, reasons required, the original kept, undone by the owner", () => {
	const s = store();
	const a = ticket(s, "a");
	const b = ticket(s, "b");
	record(s, a, "one", { note: "original" });
	record(s, b, "two");
	const run = (op: string, args: Record<string, unknown>, repo = REPO) =>
		s.triageFollowup(S, repo, `followup.${op}`, args);
	const merge = { ref: "FOX-1/F1", into: "FOX-2/F1", reason: "same test" };
	assert.throws(() => run("merge", merge, OTHER), /another repo/);
	assert.throws(() => run("merge", { ...merge, reason: "" }), /reason/);
	assert.throws(() => run("fixed", { ref: "FOX-1/F1" }), /reason/);
	assert.throws(() => run("merge", { ...merge, into: "FOX-1/F1" }), /itself/);
	run("grade", { ref: "FOX-1/F1", severity: "severe", effect: "data lost" });
	assert.throws(() => run("merge", merge), /grade FOX-2\/F1 severe first/);
	run("grade", { ref: "FOX-2/F1", severity: "severe", effect: "data lost" });
	run("merge", merge);
	const merged = view(s, "FOX-1/F1");
	assert.equal(merged.status, "merged");
	assert.equal(merged.f.note, "original");
	assert.equal(merged.f.closed?.reason, "same test");
	assert.deepEqual(view(s, "FOX-2/F1").tickets.sort(), [a, b]);
	// Nothing merges into a merged one, so no loop.
	assert.throws(() =>
		run("merge", { ref: "FOX-2/F1", into: "FOX-1/F1", reason: "r" }),
	);
	s.setFollowup(a, "F1", { state: "open" });
	assert.equal(view(s, "FOX-1/F1").status, "open");
	assert.deepEqual(view(s, "FOX-2/F1").tickets, [b]);
});

test("list: this repo's that can be met again by default, else as asked", () => {
	const s = store();
	const a = ticket(s, "a");
	const e = ticket(s, "e", OTHER);
	for (const t of ["open one", "accepted", "done with"]) record(s, a, t);
	record(s, e, "elsewhere");
	s.setFollowup(a, "F2", { state: "acceptable" });
	s.setFollowup(a, "F3", { state: "fixed" });
	const refs = (args: Record<string, unknown>) =>
		s.sessionFollowups(args, a).map((r) => r.ref);
	assert.deepEqual(refs({}).sort(), ["FOX-1/F1", "FOX-1/F2"]);
	assert.deepEqual(refs({ status: "fixed" }), ["FOX-1/F3"]);
	assert.deepEqual(refs({ query: "ACCEPT" }), ["FOX-1/F2"]);
	assert.equal(refs({ repo: "all", status: "all" }).length, 4);
	assert.throws(() => refs({ status: "nope" }), /--status is one of/);
});

test("a planner's draft takes the followups it names", () => {
	const s = store();
	const a = ticket(s, "a");
	record(s, a, "x");
	const draft = s.draftCreate(S, {
		title: "Fix x",
		repo: REPO,
		story: "s",
		acceptance: ["a"],
		followups: ["FOX-1/F1"],
	});
	assert.equal(view(s, "FOX-1/F1").status, "converted");
	assert.deepEqual(s.followupsInto(draft.id), [
		{ ref: "FOX-1/F1", ticket: a, title: "x" },
	]);
	assert.throws(
		() => s.setFollowup(a, "F1", { state: "open" }),
		/cancel that ticket/,
	);
	const done = s
		.list()
		.map((t) => (t.id === draft.id ? { ...t, status: "done" as const } : t));
	assert.equal(followupViews(done)[0].status, "fixed");
	s.setStatusByUser(draft.id, "cancelled");
	assert.equal(view(s, "FOX-1/F1").status, "open");
});

test("a followup from before grading is ungraded, not later", () => {
	const s = store();
	const a = ticket(s, "a");
	record(s, a, "x");
	const [f] = (s.get(a) as Ticket).followups;
	const old = { ...f, severity: undefined, effect: undefined };
	const [v] = followupViews([{ ...(s.get(a) as Ticket), followups: [old] }]);
	assert.equal(needsAttention(v), false);
	assert.equal(v.f.severity, undefined);
});

test("the owner's word stands against a planner still at work on it", () => {
	const s = store();
	const id = ticket(s, "a");
	record(s, id, "x");
	s.planFollowup(id, "F1", S);
	s.setFollowup(id, "F1", { state: "acceptable" });
	assert.equal(s.followupDrafted(S, ticket(s, "draft")), undefined);
	assert.equal(view(s, "FOX-1/F1").status, "acceptable");
});

test("another grade drops the reason given for the last one", () => {
	const s = store();
	const [a, b] = [ticket(s, "a"), ticket(s, "b")];
	const grade = () =>
		s.triageFollowup(S, REPO, "followup.grade", {
			ref: "FOX-1/F1",
			...LATER,
			reason: "only cosmetic",
		});
	record(s, a, "x");
	grade();
	s.setFollowup(a, "F1", { severity: "later" });
	assert.equal(view(s, "FOX-1/F1").f.gradeReason, "only cosmetic");
	s.setFollowup(a, "F1", { severity: "severe" });
	assert.equal(view(s, "FOX-1/F1").f.gradeReason, undefined);
	grade();
	s.followupSeen(b, S, { ref: "FOX-1/F1", note: "n", severity: "severe" });
	assert.equal(view(s, "FOX-1/F1").f.gradeReason, undefined);
});

test("a draft update that moves the draft links followups of its new repo", () => {
	const s = store();
	record(s, ticket(s, "here"), "x");
	record(s, ticket(s, "there", OTHER), "y");
	const draft = s.create(
		{ title: "d", repo: REPO, story: "s", acceptance: ["a"] },
		`session:${S}`,
	).id;
	assert.throws(
		() => s.draftUpdate(draft, S, { repo: OTHER, followups: ["FOX-1/F1"] }),
		/another repo/,
	);
	assert.equal(s.get(draft)?.repo, REPO);
	s.draftUpdate(draft, S, { repo: OTHER, followups: ["FOX-2/F1"] });
	assert.equal(view(s, "FOX-2/F1").f.convertedTo, draft);
});

test("a list too big for one frame has its texts cut until it fits", () => {
	const s = store();
	const long = "長".repeat(2000);
	for (let i = 0; i < 4; i++) {
		const id = ticket(s, `t${i}`);
		for (let n = 0; n < 50; n++)
			record(s, id, `f${n}`, { note: long, effect: long });
	}
	const rows = s.sessionFollowups({ status: "all" }, 1);
	assert.equal(rows.length, 200);
	assert.ok(rows.every((r) => r.truncated));
	assert.ok(Buffer.byteLength(JSON.stringify(rows)) <= SHOW_BUDGET);
});
