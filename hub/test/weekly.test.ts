import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	generateSigningKey,
	signWeeklyConfig,
	type WeeklyCheckFrame,
} from "@fox/shared";
import { WeeklyStore, WeeklyTimer, weeklyDraftArgs } from "../src/weekly.ts";

const key = await generateSigningKey();
/** 2026-12-06 is a Sunday. */
const sunday = (week: number, h: number, m = 0) =>
	new Date(2026, 11, 6 + 7 * week, h, m).getTime();
const iso = (ms: number) => new Date(ms).toISOString();
const signed = (repos: string[], time = "03:00") =>
	signWeeklyConfig(key, { runner: "nova", day: 0, time, repos });

function world() {
	const store = new WeeklyStore(":memory:");
	const x = {
		store,
		now: sunday(0, 2),
		sent: [] as WeeklyCheckFrame[],
		blocked: undefined as string | undefined,
		online: true,
		waiting: new Set<number>(),
	};
	const timer = new WeeklyTimer({
		store,
		blocked: () => x.blocked,
		send: (_, f) => {
			if (x.online) x.sent.push(f);
			return x.online;
		},
		waiting: (n) => x.waiting.has(n),
		now: () => x.now,
	});
	const tick = (at: number) => {
		x.now = at;
		timer.tick();
	};
	return Object.assign(x, { timer, tick });
}

describe("WeeklyTimer (FOX-261)", () => {
	test("asks once per ticked repo at the set time, with the settings as signed", async () => {
		const w = world();
		const config = await signed(["fox", "other-repo"]);
		assert.equal(
			w.timer.save(config, () => true),
			undefined,
		);
		assert.equal(w.timer.state().next, iso(sunday(0, 3)));
		w.tick(sunday(0, 2, 59));
		assert.equal(w.sent.length, 0);
		w.tick(sunday(0, 3));
		w.tick(sunday(0, 3, 1));
		assert.deepEqual(w.sent, [
			{ t: "weekly", repo: "fox", config },
			{ t: "weekly", repo: "other-repo", config },
		]);
		assert.equal(w.timer.state().next, iso(sunday(1, 3)));
	});

	test("save refuses malformed settings and unknown runners, keeping the old ones", async () => {
		const w = world();
		w.timer.save(await signed(["fox"]), () => true);
		assert.match(w.timer.save({ any: 1 }, () => true) ?? "", /malformed/);
		assert.match(
			w.timer.save(await signed(["other-repo"]), () => false) ?? "",
			/No such runner/,
		);
		assert.deepEqual(w.timer.state().settings?.repos, ["fox"]);
	});

	test("blocked or gone at the time: the reason, no catch-up, next week again", async () => {
		const w = world();
		w.timer.save(await signed(["fox"]), () => true);
		w.blocked = "the runner was offline";
		w.tick(sunday(0, 3));
		w.blocked = undefined;
		w.tick(sunday(0, 5));
		assert.equal(w.sent.length, 0);
		assert.deepEqual(w.store.latest(), [
			{
				repo: "fox",
				at: iso(sunday(0, 3)),
				runner: "nova",
				error: "the runner was offline",
			},
		]);
		w.online = false;
		w.tick(sunday(1, 3));
		assert.match(w.store.latest()[0].error ?? "", /offline/);
		w.online = true;
		w.tick(sunday(2, 3));
		assert.equal(w.sent.length, 1);
	});

	test("a hub started after the time waits for next week; off, nothing runs", async () => {
		const w = world();
		w.store.save(await signed(["fox"]));
		w.now = sunday(0, 4);
		w.timer.arm();
		w.tick(sunday(0, 5));
		assert.equal(w.sent.length, 0);
		w.timer.turnOff();
		w.tick(sunday(1, 3));
		assert.equal(w.sent.length, 0);
		const s = w.timer.state();
		assert.equal(s.next, undefined);
		assert.deepEqual(s.settings?.repos, ["fox"], "kept for the form");
	});

	test("the last draft still waiting: skipped with its id, even weeks later", async () => {
		const w = world();
		w.timer.save(await signed(["fox"]), () => true);
		w.tick(sunday(0, 3));
		w.store.opened("fox", "nova", { session: "s1" });
		w.store.drafted("s1", 7);
		w.waiting.add(7);
		for (const week of [1, 2]) {
			w.tick(sunday(week, 3));
			const [run] = w.store.latest();
			assert.equal(run.ticket, 7);
			assert.match(run.error ?? "", /FOX-7 is still waiting/);
		}
		assert.equal(w.sent.length, 1);
		w.waiting.clear();
		w.tick(sunday(3, 3));
		assert.equal(w.sent.length, 2);
	});
});

describe("WeeklyStore (FOX-261)", () => {
	const asked = () => {
		const s = new WeeklyStore(":memory:");
		s.add({ repo: "fox", at: iso(sunday(0, 3)), runner: "nova" });
		return s;
	};

	test("opened: only the asked runner's first answer counts", () => {
		const s = asked();
		s.opened("fox", "rho", { session: "x" });
		s.opened("other-repo", "nova", { session: "x" });
		assert.equal(s.latest()[0].session, undefined);
		s.opened("fox", "nova", { session: "s1" });
		s.opened("fox", "nova", { error: "too soon" });
		assert.equal(s.latest()[0].session, "s1");
		assert.equal(s.latest()[0].error, undefined);
	});

	test("ended: a good turn settles it; an error only until then", () => {
		const s = asked();
		s.opened("fox", "nova", { session: "s1" });
		s.ended("s1", "usage limit");
		s.ended("s1", "the chat was closed");
		assert.equal(s.latest()[0].error, "usage limit", "the first reason stays");
		s.ended("s1");
		s.ended("s1", "claude exited");
		assert.equal(s.latest()[0].done, true);
		assert.equal(s.latest()[0].error, undefined);
	});
});

describe("weeklyDraftArgs (FOX-261)", () => {
	const store = new WeeklyStore(":memory:");
	store.add({ repo: "fox", at: iso(sunday(0, 3)), runner: "nova" });
	store.opened("fox", "nova", { session: "s1" });
	const asked = { title: "T", kind: "feature", priority: "high", repo: "x" };
	const forced = { title: "T", kind: "refactor", priority: "low", repo: "fox" };

	test("one low refactor for its own repo; a second one is refused", () => {
		assert.deepEqual(weeklyDraftArgs(store, "s1", asked), forced);
		assert.throws(
			() => weeklyDraftArgs(store, "s1", asked, 3),
			/its own draft/,
		);
		store.drafted("s1", 7);
		assert.throws(
			() => weeklyDraftArgs(store, "s1", asked),
			/At most one draft per weekly check.*FOX-7/,
		);
		assert.deepEqual(
			weeklyDraftArgs(store, "s1", asked, 7),
			{ title: "T" },
			"an update keeps what the owner may have set since",
		);
		assert.throws(
			() => weeklyDraftArgs(store, "s1", asked, 8),
			/its own draft/,
		);
	});

	test("other sessions' drafts pass unchanged", () => {
		assert.equal(weeklyDraftArgs(store, "s2", asked), asked);
	});
});
