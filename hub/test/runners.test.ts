import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { freeName, RunnerStore, runnerIdOf } from "../src/runners.ts";

describe("RunnerStore (FOX-106)", () => {
	test("a record per runner: key-derived id, unique names, rename, free names with -2", () => {
		const s = new RunnerStore(":memory:");
		const a = s.add("pubA", " Lab ");
		assert.equal(a.id, runnerIdOf("pubA"));
		assert.equal(a.name, "Lab");
		assert.throws(() => s.add("pubB", "Lab"), /already exists/);
		const b = s.add("pubB", "Box");
		assert.throws(() => s.rename(b.id, "Lab"), /already exists/);
		assert.equal(s.rename(b.id, "Berry").name, "Berry");
		assert.equal(s.freeName("Lab"), "Lab-2");
		assert.equal(s.freeName("New"), "New");
		assert.equal(
			freeName("x", (n) => ["x", "x-2"].includes(n)),
			"x-3",
		);
		assert.deepEqual(s.order(), [a.id, b.id]);
		assert.deepEqual(s.limits(), { [a.id]: 1, [b.id]: 1 });
	});

	test("revoked: kept with its name, out of list, order and limits; its key comes back with its old id; a name it had is free", () => {
		const s = new RunnerStore(":memory:");
		const a = s.add("pubA", "Lab");
		s.setLimits({ [a.id]: 3 });
		assert.equal(s.remove("pubA"), true);
		assert.equal(s.remove("pubA"), false);
		assert.equal(s.get("pubA"), undefined);
		assert.equal(s.byId(a.id)?.name, "Lab");
		assert.ok(s.byId(a.id)?.revokedAt);
		assert.deepEqual(s.order(), []);
		assert.deepEqual(s.limits(), {});
		const other = s.add("pubC", "Lab");
		assert.notEqual(other.id, a.id);
		assert.throws(() => s.add("pubA", "Lab"), /already exists/);
		assert.equal(s.add("pubA", "Lab again").id, a.id);
		assert.equal(s.limits()[a.id], 3, "its limit kept");
	});
});

describe("RunnerStore capabilities (FOX-121)", () => {
	test("every runner takes tickets and chats until the owner turns one off; kept in hub.db", () => {
		const dir = mkdtempSync(join(tmpdir(), "fox-caps-"));
		try {
			const file = join(dir, "hub.db");
			const s = new RunnerStore(file);
			s.add("pubN", "NOVA", "nova");
			s.add("pubP", "Rho", "rho");
			const all = {
				tickets: true,
				chat: true,
				"test-unit": true,
				"test-e2e": true,
			};
			assert.deepEqual(s.caps(), { nova: all, rho: all });
			assert.deepEqual(s.setCaps("rho", { tickets: false }), {
				...all,
				tickets: false,
			});
			assert.deepEqual(s.setCaps("rho", { chat: false, tickets: true }), {
				...all,
				chat: false,
			});
			for (const bad of [{ tickets: 1 }, { test: false }, [], null, "x"])
				assert.throws(() => s.setCaps("rho", bad), /caps turn/);
			assert.throws(() => s.setCaps("lab", { chat: false }), /no such runner/);
			s.close();
			const again = new RunnerStore(file);
			assert.deepEqual(again.caps(), {
				nova: all,
				rho: { ...all, chat: false },
			});
			// A revoked runner is not listed; its key back, its caps are.
			again.remove("pubP");
			assert.deepEqual(again.caps(), { nova: all });
			again.add("pubP", "Rho");
			assert.deepEqual(again.caps().rho, { ...all, chat: false });
			again.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("RunnerStore limits (FOX-54)", () => {
	test("each runner's limit is kept in hub.db", () => {
		const dir = mkdtempSync(join(tmpdir(), "fox-limits-"));
		try {
			const file = join(dir, "hub.db");
			const s = new RunnerStore(file);
			s.add("pubN", "NOVA", "nova");
			s.add("pubP", "Rho", "rho");
			s.setLimits({ nova: 2, rho: 3 });
			s.close();
			const again = new RunnerStore(file);
			assert.deepEqual(again.limits(), { nova: 2, rho: 3 });
			again.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("RunnerStore repos a runner does not handle (FOX-149)", () => {
	test("only the pairs turned off are stored; kept in hub.db; a revoked runner is not listed", () => {
		const dir = mkdtempSync(join(tmpdir(), "fox-repo-off-"));
		try {
			const file = join(dir, "hub.db");
			const s = new RunnerStore(file);
			s.add("pubN", "NOVA", "nova");
			s.add("pubP", "Rho", "rho");
			assert.deepEqual(s.repoOff(), {});
			assert.deepEqual(s.setRepos("rho", { "win-app": false, fox: false }), [
				"fox",
				"win-app",
			]);
			assert.deepEqual(s.setRepos("rho", { fox: true }), ["win-app"]);
			for (const bad of [{ x: 1 }, [], null, "x"])
				assert.throws(() => s.setRepos("rho", bad), /repos turn/);
			assert.throws(() => s.setRepos("lab", { x: false }), /no such runner/);
			s.close();
			const again = new RunnerStore(file);
			assert.deepEqual(again.repoOff(), { rho: ["win-app"] });
			again.remove("pubP");
			assert.deepEqual(again.repoOff(), {});
			again.add("pubP", "Rho");
			assert.deepEqual(again.repoOff(), { rho: ["win-app"] });
			again.dropRepo("win-app");
			assert.deepEqual(again.repoOff(), {});
			again.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("RunnerStore agent order (FOX-178)", () => {
	test("the order saved; without a revoked runner's or a dropped agent; a bad one is refused and changes nothing", () => {
		const s = new RunnerStore(":memory:");
		s.add("k1", "NOVA", "nova");
		s.add("k2", "Rho", "rho");
		assert.deepEqual(s.agentOrder(), []);
		const order = [
			{ runner: "rho", agent: "claude" },
			{ runner: "nova", agent: "claude-abc123" },
			{ runner: "nova", agent: "claude" },
		];
		s.setAgentOrder(order);
		assert.deepEqual(s.agentOrder(), order);
		for (const bad of [
			"nova",
			[{ runner: "nova" }],
			[order[0], order[0]],
			[{ runner: "Bad id", agent: "claude" }],
		])
			assert.throws(() => s.setAgentOrder(bad), /order/i);
		assert.deepEqual(s.agentOrder(), order);
		s.dropAgent("nova", "claude-abc123");
		assert.deepEqual(s.agentOrder(), [order[0], order[2]]);
		s.remove("k2");
		assert.deepEqual(s.agentOrder(), [order[2]]);
	});
});
