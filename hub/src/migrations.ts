import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { type BlockerImage, loadRepos, repoDir } from "@fox/shared";
import type { HubMigration } from "./migrate.ts";
import { PICTURES_TABLE, savePictures } from "./pictures.ts";
import { REPOS_TABLE } from "./repos.ts";
import { AGENT_SETTINGS_TABLE } from "./runners.ts";

/**
 * The hub's one-time migrations, in the order they run (FOX-76). Append
 * only; never change or remove one that has shipped:
 * `.claude/rules/migrations.md`.
 */
export const HUB_MIGRATIONS: readonly HubMigration[] = [
	{
		// FOX-97: a ticket's images live in a column of their own (JSON,
		// NULL = none), so lists, which read only `doc`, never load them.
		// A hub.db made since has it already (TicketStore's CREATE TABLE).
		id: "0001-ticket-images",
		run(db) {
			const cols = db.prepare("PRAGMA table_info(tickets)").all();
			if (!cols.some((c) => c.name === "images"))
				db.exec("ALTER TABLE tickets ADD COLUMN images TEXT");
		},
	},
	// 0002 is gone (FOX-281): only hub.db files from before FOX-106 needed it.
	{
		// FOX-114: a planner's turns and peak context, NULL for rows from
		// before (shown as —). A hub.db made since has them already
		// (PlannerUsageStore's CREATE TABLE).
		id: "0003-planner-context",
		run(db) {
			const cols = db
				.prepare("PRAGMA table_info(planner_usage)")
				.all()
				.map((c) => String(c.name));
			if (!cols.length) return;
			if (!cols.includes("turns"))
				db.exec("ALTER TABLE planner_usage ADD COLUMN turns INTEGER");
			if (!cols.includes("peak_context"))
				db.exec("ALTER TABLE planner_usage ADD COLUMN peak_context INTEGER");
		},
	},
	{
		// FOX-128: the repo list moves from repos.json into hub.db. On a
		// hub.db with no repo rows, every entry of the hub's repo list file
		// (env FOX_REPOS, default ~/.config/fox/repos.json; none =
		// nothing to do) becomes an unsigned repo (config NULL): runners use
		// its existing clones but clone nothing and deploy nothing until the
		// owner saves it in the Repos tab. Its git URL is the fox-sync remote
		// of the hub host's clone at that path, if there is one (D3).
		id: "0004-repos-json",
		run(db) {
			db.exec(REPOS_TABLE);
			if (db.prepare("SELECT 1 FROM repos LIMIT 1").get()) return;
			const home = homedir();
			const repos = loadRepos(process.env, home, readFileSync, (m) =>
				console.warn(`fox: ${m}`),
			);
			const put = db.prepare(
				"INSERT INTO repos (name, path, url, deploy, config) VALUES (?, ?, ?, '', NULL)",
			);
			for (const r of repos) {
				let url = "";
				try {
					url = execFileSync(
						"git",
						["-C", repoDir(r, home), "remote", "get-url", "fox-sync"],
						{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
					).trim();
				} catch {}
				put.run(r.name, r.path, url);
			}
		},
	},
	{
		// FOX-177: a runner's Tickets / Chat switches belong to its agents.
		// Each runner's one claude agent (the runner migration 0001-agents
		// names it "claude", reusing the runner's login) takes them over,
		// and a ticket that ran on a runner ran with that agent. A fresh
		// hub.db has no rows of either, so nothing changes there.
		id: "0005-agents",
		run(db) {
			db.exec(AGENT_SETTINGS_TABLE);
			const tables = new Set(
				db
					.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
					.all()
					.map((r) => String(r.name)),
			);
			if (tables.has("runner_caps")) {
				db.exec(`
					INSERT OR REPLACE INTO agent_settings (runner, agent, name, enabled)
						SELECT id, 'claude', cap, enabled FROM runner_caps
						WHERE cap IN ('tickets', 'chat');
					DELETE FROM runner_caps WHERE cap IN ('tickets', 'chat');
				`);
			}
			if (tables.has("tickets"))
				db.exec(`
					UPDATE tickets SET doc = json_set(doc, '$.agent', 'claude')
					WHERE json_extract(doc, '$.ranOn') IS NOT NULL
						AND json_extract(doc, '$.agent') IS NULL;
				`);
		},
	},
	{
		// FOX-203: concepts can be archived; those from before are not. A
		// hub.db made since has the column already (ConceptStore's CREATE
		// TABLE).
		id: "0006-concept-archived",
		run(db) {
			const cols = db.prepare("PRAGMA table_info(concepts)").all();
			if (cols.length && !cols.some((c) => c.name === "archived"))
				db.exec(
					"ALTER TABLE concepts ADD COLUMN archived INTEGER NOT NULL DEFAULT 0",
				);
		},
	},
	{
		// FOX-215: concepts have goals; those from before start with none.
		id: "0007-concept-goals",
		run(db) {
			const cols = db.prepare("PRAGMA table_info(concepts)").all();
			if (cols.length && !cols.some((c) => c.name === "goals"))
				db.exec(`
					ALTER TABLE concepts ADD COLUMN goals TEXT NOT NULL DEFAULT '[]';
					ALTER TABLE concepts ADD COLUMN next_goal INTEGER NOT NULL DEFAULT 1;
				`);
		},
	},
	{
		// FOX-224: an agent has no auto-start of its own any more, only its
		// runner has; a stored "off" must not outlive the switch.
		id: "0008-agent-autostart",
		run(db) {
			db.exec(AGENT_SETTINGS_TABLE);
			db.exec("DELETE FROM agent_settings WHERE name = 'autoStart'");
		},
	},
	{
		// FOX-272: concepts have refs, in tables of their own; the next id is
		// the concept's.
		id: "0009-concept-refs",
		run(db) {
			const cols = db.prepare("PRAGMA table_info(concepts)").all();
			if (cols.length && !cols.some((c) => c.name === "next_ref"))
				db.exec(
					"ALTER TABLE concepts ADD COLUMN next_ref INTEGER NOT NULL DEFAULT 1",
				);
		},
	},
	{
		// FOX-340: a blocker's and an artifact's pictures live in a table of
		// their own, each different one once; the lists only name them. The
		// candidates of finished tickets go.
		id: "0010-pictures",
		run(db) {
			if (!db.prepare("PRAGMA table_info(blocker_images)").all().length) return;
			db.exec(PICTURES_TABLE);
			db.exec(`
				DELETE FROM blocker_images WHERE ticket IN (
					SELECT id FROM tickets
					WHERE json_extract(doc, '$.status') IN ('done', 'cancelled')
				)
			`);
			const images = (r: Record<string, unknown>) =>
				JSON.parse(String(r.images)) as BlockerImage[];
			for (const r of db.prepare("SELECT * FROM blocker_images").all())
				db.prepare("UPDATE blocker_images SET images = ? WHERE ticket = ?").run(
					savePictures(db, Number(r.ticket), "", images(r)),
					r.ticket,
				);
			for (const r of db.prepare("SELECT * FROM artifact_images").all())
				db.prepare(
					"UPDATE artifact_images SET images = ? WHERE ticket = ? AND title = ?",
				).run(
					savePictures(db, Number(r.ticket), String(r.title), images(r)),
					r.ticket,
					r.title,
				);
		},
	},
];
