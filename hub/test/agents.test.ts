import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import {
	type AgentRef,
	ALL_CAPS,
	type RunnerState,
	type Ticket,
	targetOf,
} from "@fox/shared";
import { migrateHub } from "../src/migrate.ts";
import { HUB_MIGRATIONS } from "../src/migrations.ts";
import { agentSettingsOf, RunnerError, RunnerStore } from "../src/runners.ts";
import { StartGate } from "../src/start-gate.ts";
import { T } from "./fixtures/relay.ts";

const PUB = "BKuxrR66DqE6aAoDvJeRR9EqipvGL3XEStFUr3G1HfriXUFmOZgFksjK";

describe("agent settings (FOX-177)", () => {
	test("an agent with no row has everything on but art (FOX-176) and draw (FOX-217); set and drop change only that agent", () => {
		const s = new RunnerStore(":memory:");
		s.add(PUB, "NOVA", "nova");
		assert.deepEqual(agentSettingsOf(s.agentSettings(), "nova", "claude"), {
			tickets: true,
			chat: true,
			art: false,
			draw: false,
		});
		assert.deepEqual(s.setAgent("nova", "claude-abc123", { chat: false }), {
			tickets: true,
			chat: false,
			art: false,
			draw: false,
		});
		s.setAgent("nova", "claude", { tickets: false });
		assert.equal(s.agentSettings().nova?.claude?.tickets, false);
		s.dropAgent("nova", "claude-abc123");
		assert.deepEqual(Object.keys(s.agentSettings().nova ?? {}), ["claude"]);
	});

	test("bad patches, runners and agent ids are refused", () => {
		const s = new RunnerStore(":memory:");
		s.add(PUB, "NOVA", "nova");
		for (const p of [
			{},
			{ chat: "no" },
			{ limit: true },
			// Gone with FOX-224: only a runner has an auto-start.
			{ autoStart: false },
			[],
			null,
		])
			assert.throws(() => s.setAgent("nova", "claude", p), RunnerError);
		assert.throws(() => s.setAgent("lab", "claude", { chat: false }));
		assert.throws(() => s.setAgent("nova", "../x", { chat: false }));
	});
});

describe("hub migration 0005-agents (FOX-177)", () => {
	const run = (d: DatabaseSync) =>
		migrateHub(d, HUB_MIGRATIONS, { snapshot: () => {} });

	test("a runner's Tickets / Chat rows go to its claude agent; tickets that ran somewhere ran with it", () => {
		const d = new DatabaseSync(":memory:");
		d.exec(`
			CREATE TABLE runner_caps (id TEXT NOT NULL, cap TEXT NOT NULL, enabled INTEGER NOT NULL, PRIMARY KEY (id, cap));
			INSERT INTO runner_caps VALUES ('rho', 'tickets', 0), ('rho', 'test-e2e', 0);
			CREATE TABLE tickets (id INTEGER PRIMARY KEY AUTOINCREMENT, doc TEXT NOT NULL, images TEXT);
			INSERT INTO tickets (doc) VALUES ('{"ranOn":"rho"}'), ('{}');
		`);
		// Mark the earlier migrations done: only 0005 runs on this db.
		d.exec("CREATE TABLE migrations (id TEXT PRIMARY KEY, at TEXT NOT NULL)");
		for (const m of HUB_MIGRATIONS)
			if (m.id !== "0005-agents")
				d.prepare("INSERT INTO migrations VALUES (?, 'x')").run(m.id);
		assert.deepEqual(run(d), ["0005-agents"]);
		assert.deepEqual(
			d
				.prepare("SELECT runner, agent, name, enabled FROM agent_settings")
				.all()
				.map((r) => ({ ...r })),
			[{ runner: "rho", agent: "claude", name: "tickets", enabled: 0 }],
		);
		assert.deepEqual(
			d
				.prepare("SELECT cap FROM runner_caps")
				.all()
				.map((r) => r.cap),
			["test-e2e"],
		);
		assert.deepEqual(
			d
				.prepare("SELECT doc FROM tickets ORDER BY id")
				.all()
				.map((r) => JSON.parse(String(r.doc))),
			[{ ranOn: "rho", agent: "claude" }, {}],
		);
	});

	test("a fresh hub.db: every migration runs, nothing to move", () => {
		const d = new DatabaseSync(":memory:");
		// The tables the stores make before the migrations run (startHub).
		d.exec(
			"CREATE TABLE tickets (id INTEGER PRIMARY KEY AUTOINCREMENT, doc TEXT NOT NULL, images TEXT)",
		);
		assert.ok(run(d).includes("0005-agents"));
		assert.equal(
			d.prepare("SELECT count(*) AS n FROM agent_settings").get()?.n,
			0,
		);
	});
});

describe("hub migration 0008-agent-autostart (FOX-224)", () => {
	test("the agents' stored auto-start goes, their other switches stay", () => {
		const d = new DatabaseSync(":memory:");
		d.exec(`
			CREATE TABLE agent_settings (runner TEXT NOT NULL, agent TEXT NOT NULL, name TEXT NOT NULL, enabled INTEGER NOT NULL, PRIMARY KEY (runner, agent, name));
			INSERT INTO agent_settings VALUES
				('nova', 'claude', 'autoStart', 0), ('nova', 'claude', 'chat', 0),
				('rho', 'b', 'autoStart', 1), ('rho', 'b', 'tickets', 1);
			CREATE TABLE migrations (id TEXT PRIMARY KEY, at TEXT NOT NULL);
		`);
		for (const m of HUB_MIGRATIONS)
			if (m.id !== "0008-agent-autostart")
				d.prepare("INSERT INTO migrations VALUES (?, 'x')").run(m.id);
		assert.deepEqual(migrateHub(d, HUB_MIGRATIONS, { snapshot: () => {} }), [
			"0008-agent-autostart",
		]);
		assert.deepEqual(
			d
				.prepare("SELECT * FROM agent_settings ORDER BY runner")
				.all()
				.map((r) => ({ ...r })),
			[
				{ runner: "nova", agent: "claude", name: "chat", enabled: 0 },
				{ runner: "rho", agent: "b", name: "tickets", enabled: 1 },
			],
		);
	});
});

describe("scheduler with agents (FOX-177)", () => {
	const ready = (t: Partial<Ticket> = {}): Ticket => ({
		...T(1, "ready", "2026-01-01T00:00:00Z"),
		...t,
	});
	const world =
		(agents: Record<string, Partial<RunnerState>>, runner = {}) =>
		(_id: string, agent?: string): RunnerState => {
			const base: RunnerState = {
				online: true,
				autoStart: true,
				agents: Object.keys(agents),
				...runner,
			};
			return agent === undefined ? base : { ...base, ...agents[agent] };
		};
	const NOVA_BOTH: AgentRef[] = [
		{ runner: "nova", agent: "claude" },
		{ runner: "nova", agent: "b" },
	];
	const target = (
		t: Ticket,
		w: ReturnType<typeof world>,
		order = NOVA_BOTH,
		tickets = [t],
	) =>
		targetOf(t, {
			tickets,
			runner: w,
			repos: [],
			order,
			limits: { nova: 2 },
			now: Date.now(),
		});

	test("the first agent in add order takes it", () => {
		assert.deepEqual(target(ready(), world({ claude: {}, b: {} })), {
			runner: "nova",
			agent: "claude",
		});
	});

	test("an agent with Tickets off is passed over; the runner's off stops both", () => {
		const w = world({
			claude: { caps: { ...ALL_CAPS, tickets: false } },
			b: {},
		});
		assert.deepEqual(target(ready(), w), { runner: "nova", agent: "b" });
		assert.equal(
			target(ready(), world({ claude: {}, b: {} }, { autoStart: false })),
			undefined,
		);
	});

	test("the owner's agent order decides, not the add order (FOX-178)", () => {
		assert.deepEqual(
			target(ready(), world({ claude: {}, b: {} }), NOVA_BOTH.toReversed()),
			{ runner: "nova", agent: "b" },
		);
	});

	test("a full machine stops all its agents; an account out of quota all of that account, on any runner (FOX-178)", () => {
		const order = [...NOVA_BOTH, { runner: "rho", agent: "c" }];
		const all = world({ claude: {}, b: {}, c: {} });
		const running = [2, 3].map((id) => ({
			...T(id, "running"),
			ranOn: "nova",
			agent: id === 2 ? "claude" : "b",
		}));
		assert.deepEqual(target(ready(), all, order, [ready(), ...running]), {
			runner: "rho",
			agent: "c",
		});
		const shut = {
			account: "x",
			quota: { ok: false, resetsAt: Date.now() + 60_000 },
		};
		const onX = world({
			claude: shut,
			b: { account: "x" },
			c: { account: "y" },
		});
		assert.deepEqual(target(ready(), onX, order), {
			runner: "rho",
			agent: "c",
		});
	});

	test("a ticket bound to the runner but to no agent (reassigned) skips an agent with Tickets off", () => {
		const t = ready({
			ranOn: "nova",
			handover: {
				from: "rho",
				to: "nova",
				at: "2026-01-02T00:00:00Z",
				sessions: [],
			},
		});
		const off = {
			caps: { tickets: false, chat: true, "test-unit": true, "test-e2e": true },
		};
		assert.deepEqual(target(t, world({ claude: off, b: {} })), {
			runner: "nova",
			agent: "b",
		});
	});

	test("a ticket that ran with an agent goes only to it", () => {
		const t = ready({ ranOn: "nova", agent: "b" });
		assert.deepEqual(target(t, world({ claude: {}, b: {} })), {
			runner: "nova",
			agent: "b",
		});
		assert.equal(
			target(t, world({ claude: {}, b: {} }, { autoStart: false })),
			undefined,
		);
	});
});

describe("start holds (FOX-177)", () => {
	test("a held start counts on the agent it was checked for", () => {
		const list = [T(1, "ready"), T(2, "ready")];
		const g = new StartGate({
			tickets: () => list,
			runner: () => ({ name: "NOVA", online: true }),
			limits: () => ({ nova: 2 }),
		});
		g.check(1, "nova", "claude-abc123");
		g.check(2, "nova");
		assert.deepEqual(
			g.withHolds(list).map((t) => [t.id, t.ranOn, t.agent]),
			[
				[1, "nova", "claude-abc123"],
				[2, "nova", undefined],
			],
		);
	});
});
