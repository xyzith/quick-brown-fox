import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	followupViewsOf,
	generateSigningKey,
	signAuthorization,
	type Ticket,
} from "@fox/shared";
import { TEST_REPOS } from "../../shared/test/fixtures/repos.ts";
import { TicketStore } from "../src/tickets.ts";

const S = "3f0c8a52-1111-4222-8333-444455556666";
const LONG = "LONGTEXT";

const made = () => {
	const s = new TicketStore(":memory:", undefined, TEST_REPOS);
	const add = (title: string, story: string) =>
		s.create(
			{
				title,
				story,
				repo: TEST_REPOS[0].name,
				acceptance: [`criterion ${LONG}`],
			},
			"user",
		).id;
	const start = async (id: number) => {
		const grant = await signAuthorization(
			await generateSigningKey(),
			s.get(id) as Ticket,
		);
		s.setStatusByUser(id, "ready", undefined, grant);
		s.start(id, S, "lab");
	};
	const finish = async (id: number, commit?: string) => {
		await start(id);
		s.sessionOp(id, S, "status", { status: "review" });
		s.accept(id, { result: "done", commit });
	};
	return { s, add, start, finish };
};

const followup = {
	title: `title ${LONG}`,
	note: `note ${LONG}`,
	severity: "severe",
	effect: `effect ${LONG}`,
};

describe("what the ticket list sends", () => {
	test("a row has none of the ticket's long texts, and keeps what the list works out", async () => {
		const { s, add, start } = made();
		const id = add("Short", `story ${LONG}`);
		await start(id);
		s.sessionOp(id, S, "decision", {
			what: `what ${LONG}`,
			why: `why ${LONG}`,
		});
		s.sessionOp(id, S, "followup", followup);
		s.sessionOp(id, S, "manual", { title: LONG, note: LONG, when: "before" });
		s.sessionOp(id, S, "blocker", { where: LONG, need: LONG });
		const [row] = s.rows();
		assert.doesNotMatch(JSON.stringify(row), new RegExp(LONG));
		assert.equal(row.title, "Short");
		assert.equal(row.status, "blocked");
		assert.equal(row.blocker?.by, S);
		assert.equal(row.manualSteps?.[0].when, "before");
		assert.equal(row.followups?.[0].severity, "severe");
	});

	test("the rows are enough to tell a followup's status from its ticket", async () => {
		const { s, add, finish } = made();
		const from = add("From", "story");
		const to = add("To", "story");
		s.sessionOp(from, S, "followup", followup);
		const t = s.get(from);
		assert.ok(t);
		const converted = {
			...t,
			followups: t.followups?.map((f) => ({ ...f, convertedTo: to })),
		};
		const status = () => followupViewsOf(converted, s.rows())[0].status;
		assert.equal(status(), "converted");
		await finish(to);
		assert.equal(status(), "fixed");
	});
});

describe("ticket search", () => {
	test("title and story in any case; a commit by its start, told apart", async () => {
		const { s, add, finish } = made();
		const title = add("Dark page", "story");
		const story = add("Other", "so the page is dArk");
		const done = add("Done", "story");
		await finish(done, "abcdef12".repeat(5));
		const ids = (q: string) => s.search(q).ids.sort();
		assert.deepEqual(ids(" DARK "), [title, story]);
		assert.deepEqual(s.search("ABCDEF12"), { ids: [done], commit: [done] });
		assert.deepEqual(s.search("dark").commit, []);
		for (const none of ["bcdef12a", "nowhere", "", "  "])
			assert.deepEqual(s.search(none), { ids: [], commit: [] }, none);
	});
});

describe("what the pages with more read", () => {
	test("followups: their texts, and of the ticket that recorded each only id and repo", () => {
		const { s, add } = made();
		const id = add("From", "story");
		s.sessionOp(id, S, "followup", followup);
		const [v] = s.followupItems();
		assert.equal(v.f.note, followup.note);
		assert.equal(v.status, "open");
		assert.deepEqual(v.origin, { id, repo: TEST_REPOS[0].name });
	});

	test("usage: no story or criteria", () => {
		const { s, add } = made();
		const id = add("Used", `story ${LONG}`);
		const [u] = s.usage();
		assert.equal(u.id, id);
		assert.doesNotMatch(JSON.stringify(u), new RegExp(LONG));
	});
});
