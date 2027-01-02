import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { isCommit } from "@fox/shared";
import { serve } from "@hono/node-server";
import { createRemoteJWKSet } from "jose";
import { createApp } from "./app.ts";
import { ConceptStore } from "./concepts.ts";
import { loadConfig } from "./config.ts";
import { DailyStore } from "./daily.ts";
import { DeviceListStore } from "./devices.ts";
import { type HubMigration, MigrationError, migrateHub } from "./migrate.ts";
import { RepoStore } from "./repos.ts";
import { RunnerStore } from "./runners.ts";
import { TicketStore } from "./tickets.ts";
import { PlannerUsageStore } from "./usage.ts";
import { WeeklyStore } from "./weekly.ts";

/**
 * The exit code of a failed migration step: fox.service's
 * RestartPreventExitStatus, so the unit stays failed (no restart loop
 * re-running the snapshot and the migration every few seconds).
 */
export const MIGRATION_FAILED_EXIT = 78;

const BACKUP = fileURLToPath(
	new URL("../../deploy/backup-db.mjs", import.meta.url),
);

/**
 * Start the hub from the env (server.ts; tests spawn it with their own
 * migrations): open hub.db, run the `migrations` not run yet (FOX-76), then
 * listen. A migration that fails ends the process (MIGRATION_FAILED_EXIT)
 * before it listens, so the unit fails and so does the deploy's check.
 */
export async function startHub(migrations: readonly HubMigration[]) {
	const config = loadConfig();
	const accessKey = createRemoteJWKSet(
		new URL(`${config.issuer}/cdn-cgi/access/certs`),
	);
	// deploy/backup-db.mjs repeats this default (plain node, cannot import it).
	const db =
		process.env.FOX_DB?.trim() || join(homedir(), ".local/state/fox/hub.db");
	// The repo list is in hub.db (FOX-128); migration 0004-repos-json
	// imports the old repo list file once.
	const repos = new RepoStore(db);
	// The commit this process runs (its checkout's HEAD at start): runners
	// with older code follow it (FOX-68). Not a git checkout: not told.
	let commit: string | undefined;
	try {
		const out = execFileSync(
			"git",
			[
				"-C",
				fileURLToPath(new URL("../..", import.meta.url)),
				"rev-parse",
				"HEAD",
			],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
		).trim();
		if (isCommit(out)) commit = out;
	} catch {}
	const tickets = new TicketStore(db, undefined, repos);
	const runners = new RunnerStore(db);
	const daily = new DailyStore(db);
	const weekly = new WeeklyStore(db);
	const devices = new DeviceListStore(db);
	const plannerUsage = new PlannerUsageStore(db);
	const concepts = new ConceptStore(db);
	runMigrations(db, migrations);
	const { app, injectWebSocket } = createApp({
		config,
		accessKey,
		tickets,
		runners,
		daily,
		weekly,
		devices,
		plannerUsage,
		concepts,
		reportsDir: join(homedir(), ".local/state/fox/reports"),
		repos,
		hubCommit: () => commit,
		log: (m) => console.log(m),
	});

	const server = serve(
		{ fetch: app.fetch, hostname: config.host, port: config.port },
		(info) => {
			console.log(`fox listening on http://${info.address}:${info.port}`);
		},
	);
	injectWebSocket(server);
}

/**
 * The migrations step: stores have made their tables; a snapshot of
 * hub.db (deploy/backup-db.mjs --before <first pending id>, kept apart
 * from the daily ones) is taken before anything pending runs. Any failure is logged and exits.
 */
function runMigrations(path: string, migrations: readonly HubMigration[]) {
	const db = new DatabaseSync(path);
	try {
		const ran = migrateHub(db, migrations, {
			snapshot: (first) =>
				execFileSync(process.execPath, [BACKUP, "--before", first], {
					env: { ...process.env, FOX_DB: resolve(path) },
					stdio: ["ignore", "inherit", "inherit"],
				}),
		});
		for (const id of ran) console.log(`fox: migration ${id} done`);
	} catch (e) {
		console.error(
			e instanceof MigrationError
				? `fox: ${e.message}`
				: `fox: migrations not run: ${(e as Error).message}`,
		);
		if (e instanceof MigrationError && e.cause instanceof Error)
			console.error(e.cause.stack);
		process.exit(MIGRATION_FAILED_EXIT);
	} finally {
		db.close();
	}
}
