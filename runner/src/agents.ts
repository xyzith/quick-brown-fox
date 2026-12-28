import { randomBytes } from "node:crypto";
import type { FSWatcher } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { type AgentKind, isAgentId, isAgentKind } from "@fox/shared";
import type { AgentLogin, LoginFlow } from "./claude-auth.ts";
import type { RunnerMigration } from "./migrate.ts";
import type { QuotaStore } from "./quota.ts";
import type { QuotaProbe } from "./quota-probe.ts";
import type { ClaudeCommand } from "./sessions.ts";
import { ensurePrivateDir, readJson, writePrivate } from "./store.ts";

/**
 * A runner's agents (FOX-177): one AI account login each, in add order, in
 * `<stateDir>/agents.json` (`[{id, kind, label?}]`). The agent a runner had before
 * agents existed is `claude` (LEGACY_AGENT): it keeps the runner's claude
 * config dir and `<stateDir>/quota.json`. Every other one has its own dir,
 * `<stateDir>/agents/<id>/` (its claude config dir `claude/`, or
 * a Grok agent's GROK_HOME `grok/`, and its quota.json), deleted with it.
 */
export interface AgentRecord {
	id: string;
	kind: AgentKind;
	/** The owner's name for its account, when its login names none (FOX-175). */
	label?: string;
}

export const LEGACY_AGENT = "claude";

const file = (stateDir: string) => join(stateDir, "agents.json");

/** Where a non-legacy agent keeps everything of its own. */
export const agentDir = (stateDir: string, id: string) =>
	join(stateDir, "agents", id);

/** What agents.json keeps of an agent. */
const record = ({ id, kind, label }: AgentRecord): AgentRecord => ({
	id,
	kind,
	...(label && { label }),
});

export async function readAgents(stateDir: string): Promise<AgentRecord[]> {
	const v = await readJson<unknown>(file(stateDir));
	if (v === undefined) return [];
	if (!Array.isArray(v)) throw new Error(`${file(stateDir)} is not a list`);
	return v.map((a) => {
		if (!isAgentId(a?.id) || !isAgentKind(a?.kind))
			throw new Error(`${file(stateDir)}: bad agent ${JSON.stringify(a)}`);
		return record(a);
	});
}

export async function writeAgents(
	stateDir: string,
	list: readonly AgentRecord[],
): Promise<void> {
	await ensurePrivateDir(stateDir);
	await writePrivate(file(stateDir), `${JSON.stringify(list.map(record))}\n`);
}

/** A new agent's id: `<kind>-<6 hex>`, never the legacy one. */
export const newAgentId = (kind: AgentKind) =>
	`${kind}-${randomBytes(3).toString("hex")}`;

/** Removes a non-legacy agent's own dir (its login and quota). */
export async function dropAgentDir(stateDir: string, id: string) {
	if (id === LEGACY_AGENT) return;
	await rm(agentDir(stateDir, id), { recursive: true, force: true });
}

/**
 * 0001-agents (FOX-177): a runner from before agents (it has a runner key)
 * gets its one claude agent, `claude`, which runs as it did (its config
 * dir, quota.json). A fresh install (no key yet) gets none; an
 * agents.json already there is left alone.
 */
export const AGENTS_MIGRATION: RunnerMigration = {
	id: "0001-agents",
	async run({ paths, log }) {
		if ((await readJson(file(paths.stateDir))) !== undefined) return;
		if (
			(await readJson(join(paths.configDir, "runner-key.json"))) === undefined
		)
			return;
		await writeAgents(paths.stateDir, [{ id: LEGACY_AGENT, kind: "claude" }]);
		log(`agents: this runner's claude login is now agent ${LEGACY_AGENT}`);
	},
};

/** One agent as the runner runs it. */
export interface Agent extends AgentRecord {
	/** Its claude config dir or GROK_HOME (the login). */
	configDir: string;
	/** The claude it runs: sessions, probes, `claude auth`; for Grok the adapter. */
	claude: ClaudeCommand;
	quota: QuotaStore;
	probe?: QuotaProbe;
	/** Sees a Grok login come or go. */
	watch?: FSWatcher;
	/** Its login as the last self-check found it. */
	login: AgentLogin;
	/** Why it cannot run sessions now (CLI, login), from the last self-check. */
	problem?: string;
	/** The web login running now, and why the last one failed. */
	flow?: LoginFlow;
	loginError?: string;
}
