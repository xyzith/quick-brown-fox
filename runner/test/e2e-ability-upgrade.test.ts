/**
 * FOX-224 end to end, the upgrade: a hub.db from before it may store an
 * agent's own Auto-start as off. After the upgrade that setting is gone and
 * nothing holds the agent back. No page needed.
 */

import assert from "node:assert/strict";
import { afterEach, before, describe, test } from "node:test";
import { gateAccount, gateRunner, gateRunsOn } from "./fixtures/agent-gates.ts";
import { hubMigrateFrom, onHubDb } from "./fixtures/agents.ts";
import {
	finishHubReboot,
	finishReady,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { stopRunner } from "./fixtures/reassign.ts";

/** The hub migrations every hub.db had run before FOX-224 (frozen here). */
const BEFORE = [
	"0001-ticket-images",
	"0003-planner-context",
	"0004-repos-json",
	"0005-agents",
	"0006-concept-archived",
	"0007-concept-goals",
];

/** agent_settings as the hub stored it before: one row per switch set. */
const STORED = [
	["nova", "claude", "tickets", 1],
	["nova", "claude", "chat", 0],
	["nova", "claude", "art", 1],
	["nova", "claude", "autoStart", 0],
	["rho", "claude", "tickets", 0],
	["rho", "claude", "autoStart", 1],
] as const;

describe("FOX-224: a hub.db with an agent's Auto-start", {
	timeout: 300_000,
}, () => {
	before(() => finishSetup("fox-e2e-ability-upgrade-"));
	afterEach(() => finishTeardown());

	test("an agent stored with Auto-start off and Tickets on gets the ready ticket after the upgrade; no autoStart setting is left and the other settings are the same [FOX-224 AC8]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { agents } = await gateRunner(w, "nova", [gateAccount("1")]);
		// Offline until the hub is upgraded, so nothing starts before that.
		await stopRunner(w, "nova");
		const id = await finishReady(w, "升級前就等著的工單");
		await finishHubReboot(w, async () =>
			hubMigrateFrom(w, BEFORE, (db) => {
				db.exec("DELETE FROM agent_settings");
				for (const row of STORED)
					db.prepare(
						"INSERT INTO agent_settings (runner, agent, name, enabled) VALUES (?, ?, ?, ?)",
					).run(...row);
			}),
		);
		await finishRunner(w, "nova", { claudeConfigDir: agents[0].dir });
		await gateRunsOn(w, id, "nova", agents[0]);
		const left = onHubDb(w, (db) =>
			db
				.prepare(
					"SELECT runner, agent, name, enabled FROM agent_settings ORDER BY runner, agent, name",
				)
				.all()
				.map((r) => Object.values(r).join(" ")),
		);
		assert.deepEqual(
			left,
			STORED.filter((r) => r[2] !== "autoStart")
				.map((r) => r.join(" "))
				.sort(),
			"every other setting as it was, no autoStart",
		);
	});
});
