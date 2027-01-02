import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type {
	Ticket,
	TicketMatches,
	TicketStatus,
} from "../../shared/src/index.ts";
import { TEST_REPOS } from "../../shared/test/fixtures/repos.ts";
import type { Store } from "../web/src/repos.ts";
import {
	applyFilter,
	defaultFilter,
	FILTER_KEY,
	type FilterStatus,
	loadFilter,
	repoOptions,
	saveFilter,
} from "../web/src/ticket-filter.ts";

const REPOS = TEST_REPOS;

const store = (m = new Map<string, string>()): Store => ({
	get: (k) => m.get(k) ?? null,
	set: (k, v) => {
		m.set(k, v);
	},
});
const t = (id: number, status: TicketStatus, repo = REPOS[0].path) =>
	({ id, status, repo, title: "", story: "" }) as Ticket;

describe("ticket filter", () => {
	test("a search: what the hub found within the filter, what it found by commit whatever the filter", () => {
		const list = [
			t(1, "review", REPOS[0].name),
			t(2, "review", REPOS[0].name),
			t(3, "done", REPOS[0].name),
			t(4, "done", REPOS[1].name),
		];
		const shown = (found?: TicketMatches) =>
			applyFilter(
				list,
				{ ...defaultFilter(), repo: REPOS[0].name },
				REPOS,
				found,
			).shown.map((x) => x.id);
		assert.deepEqual(shown(), [1, 2]);
		assert.deepEqual(shown({ ids: [2, 3], commit: [] }), [2]);
		assert.deepEqual(shown({ ids: [2, 4], commit: [4] }), [2, 4]);
		assert.deepEqual(shown({ ids: [], commit: [] }), []);
	});

	test("default: everything but done and cancelled, manual steps left included, every repo", () => {
		assert.deepEqual(defaultFilter(), {
			statuses: ["draft", "ready", "running", "blocked", "review", "manual"],
			repo: "",
		});
	});

	test("missing, unparsable or malformed saved value → default", () => {
		const m = new Map<string, string>();
		assert.deepEqual(loadFilter(store(m)), defaultFilter());
		for (const bad of ["{", "null", "42", '{"statuses":"review"}', "[]"]) {
			m.set(FILTER_KEY, bad);
			assert.deepEqual(loadFilter(store(m)), defaultFilter(), bad);
		}
	});

	test("saved filter round-trips; unknown statuses dropped, order canonical", () => {
		const s = store();
		saveFilter(s, { statuses: ["review", "draft"], repo: "/x" });
		assert.deepEqual(loadFilter(s), {
			statuses: ["draft", "review"],
			repo: "/x",
		});
		const m = new Map([[FILTER_KEY, '{"statuses":["done","bogus"],"repo":5}']]);
		assert.deepEqual(loadFilter(store(m)), {
			statuses: ["manual", "done"],
			repo: "",
		});
	});

	test("saved before the manual choice: ticked on load, not when none is; unticked stays so (FOX-199)", () => {
		const m = new Map([[FILTER_KEY, '{"statuses":["draft"],"repo":"/x"}']]);
		assert.deepEqual(loadFilter(store(m)), {
			statuses: ["draft", "manual"],
			repo: "/x",
		});
		m.set(FILTER_KEY, '{"statuses":[],"repo":""}');
		assert.deepEqual(loadFilter(store(m)), { statuses: [], repo: "" });
		saveFilter(store(m), { statuses: ["draft"], repo: "" });
		assert.deepEqual(loadFilter(store(m)), { statuses: ["draft"], repo: "" });
	});

	test("a done ticket with an after step left is manual, not done (FOX-199)", () => {
		const step = (when: string, doneAt?: string) => ({ when, doneAt });
		const list = [
			{ ...t(1, "done"), manualSteps: [step("after")] },
			{ ...t(2, "done"), manualSteps: [step("after", "x"), step("before")] },
			t(3, "done"),
			{ ...t(4, "review"), manualSteps: [step("after")] },
		] as Ticket[];
		const ids = (statuses: FilterStatus[]) =>
			applyFilter(list, { statuses, repo: "" }, REPOS).shown.map((x) => x.id);
		assert.deepEqual(ids(["manual"]), [1]);
		assert.deepEqual(ids(["done"]), [2, 3]);
		assert.deepEqual(ids(["review"]), [4]);
	});

	test("no status chosen shows every status (FOX-52)", () => {
		const list = [
			t(1, "draft"),
			t(2, "done"),
			t(3, "cancelled", REPOS[1].path),
		];
		const all = applyFilter(list, { statuses: [], repo: "" }, REPOS);
		assert.deepEqual(
			all.shown.map((x) => x.id),
			[1, 2, 3],
		);
		assert.equal(all.hidden, 0);
		const s = store();
		saveFilter(s, { statuses: [], repo: "" });
		assert.deepEqual(loadFilter(s), { statuses: [], repo: "" });
		const one = applyFilter(list, { statuses: [], repo: REPOS[0].path }, REPOS);
		assert.deepEqual(
			one.shown.map((x) => x.id),
			[1, 2],
		);
	});

	test("applyFilter by status and repo, counting the hidden", () => {
		const list = [
			t(1, "draft"),
			t(2, "review"),
			t(3, "review", REPOS[1].path),
			t(4, "done"),
			t(5, "cancelled"),
		];
		const d = applyFilter(list, defaultFilter(), REPOS);
		assert.deepEqual(
			d.shown.map((x) => x.id),
			[1, 2, 3],
		);
		assert.equal(d.hidden, 2);
		const r = applyFilter(
			list,
			{ statuses: ["review"], repo: REPOS[0].path },
			REPOS,
		);
		assert.deepEqual(
			r.shown.map((x) => x.id),
			[2],
		);
		assert.equal(r.hidden, 4);
	});

	test("a saved repo that is no longer a choice counts as all repos", () => {
		const list = [t(1, "draft"), t(2, "draft", "/old/off-list")];
		const gone = applyFilter(
			list,
			{ ...defaultFilter(), repo: "/srv/gone" },
			REPOS,
		);
		assert.equal(gone.repo, "");
		assert.equal(gone.shown.length, 2);
		// An off-list repo some ticket still has is a choice.
		assert.deepEqual(repoOptions(list, REPOS).at(-1), {
			value: "/old/off-list",
			name: "/old/off-list",
		});
		// A session in no repo (a concept discussion, FOX-138) adds no choice.
		assert.equal(repoOptions([{ repo: "" }], REPOS).length, REPOS.length);
		const off = applyFilter(
			list,
			{ ...defaultFilter(), repo: "/old/off-list" },
			REPOS,
		);
		assert.deepEqual(
			off.shown.map((x) => x.id),
			[2],
		);
	});
});
