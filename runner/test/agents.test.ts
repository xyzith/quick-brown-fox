import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import {
	AGENTS_MIGRATION,
	agentDir,
	dropAgentDir,
	LEGACY_AGENT,
	newAgentId,
	readAgents,
	writeAgents,
} from "../src/agents.ts";
import type { RunnerMigrationContext } from "../src/migrate.ts";

const dirs: string[] = [];
after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true }))));

async function ctx(): Promise<RunnerMigrationContext> {
	const dir = await mkdtemp(join(tmpdir(), "fox-agents-"));
	dirs.push(dir);
	return {
		paths: { configDir: join(dir, "config"), stateDir: join(dir, "state") },
		home: dir,
		log: () => {},
	};
}

describe("runner agents (FOX-177)", () => {
	test("0001-agents: a runner from before (it has a key) gets agent claude", async () => {
		const c = await ctx();
		await mkdir(c.paths.configDir, { recursive: true });
		await writeFile(join(c.paths.configDir, "runner-key.json"), "{}");
		await AGENTS_MIGRATION.run(c);
		assert.deepEqual(await readAgents(c.paths.stateDir), [
			{ id: LEGACY_AGENT, kind: "claude" },
		]);
	});

	test("0001-agents: a fresh install (no key) gets none; an agents.json there is kept", async () => {
		const c = await ctx();
		await AGENTS_MIGRATION.run(c);
		assert.deepEqual(await readAgents(c.paths.stateDir), []);
		await mkdir(c.paths.configDir, { recursive: true });
		await writeFile(join(c.paths.configDir, "runner-key.json"), "{}");
		await writeAgents(c.paths.stateDir, []);
		await AGENTS_MIGRATION.run(c);
		assert.deepEqual(await readAgents(c.paths.stateDir), []);
	});

	test("a bad agents.json is an error naming the file", async () => {
		const c = await ctx();
		await mkdir(c.paths.stateDir, { recursive: true });
		await writeFile(
			join(c.paths.stateDir, "agents.json"),
			'[{"id":"../x","kind":"claude"}]',
		);
		await assert.rejects(
			readAgents(c.paths.stateDir),
			/agents\.json: bad agent/,
		);
	});

	test("new ids are never the legacy one; deleting drops only a new agent's dir", async () => {
		const c = await ctx();
		const id = newAgentId("claude");
		assert.match(id, /^claude-[0-9a-f]{6}$/);
		await mkdir(join(agentDir(c.paths.stateDir, id), "claude"), {
			recursive: true,
		});
		await dropAgentDir(c.paths.stateDir, id);
		await assert.rejects(stat(agentDir(c.paths.stateDir, id)));
		await mkdir(agentDir(c.paths.stateDir, LEGACY_AGENT), { recursive: true });
		await dropAgentDir(c.paths.stateDir, LEGACY_AGENT);
		await stat(agentDir(c.paths.stateDir, LEGACY_AGENT));
	});
});
