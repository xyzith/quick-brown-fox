// A claude stand-in whose CLI can be updated (FOX-223): argv = <control dir>
// [args…]. In the control dir (seeded by claudeUpdates in
// claude-update.ts):
//   version  what `--version` prints, as "X.Y.Z (Claude Code)".
//   next     (optional) the version a successful `update` installs.
//   mode     what `update` does: "ok", "fail" (exit 1) or "hang" (never
//            ends and ignores SIGTERM, so only SIGKILL ends it).
//   updates.jsonl  one line per `update` as it starts: {pid, ms (a clock
//            that never steps back, shared by all processes), configDir}.
// Anything else is fake-claude.mjs, in this same process.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [dir] = process.argv.splice(2, 1);
const file = (name) => join(dir, name);
const read = (name) => readFileSync(file(name), "utf8").trim();

if (process.argv[2] === "--version") {
	console.log(`${read("version")} (Claude Code)`);
} else if (process.argv[2] === "update") {
	const mode = read("mode");
	if (mode === "hang") {
		process.on("SIGTERM", () => {});
		setInterval(() => {}, 1000);
	}
	appendFileSync(
		file("updates.jsonl"),
		`${JSON.stringify({
			pid: process.pid,
			ms: Number(process.hrtime.bigint() / 1_000_000n),
			configDir: process.env.CLAUDE_CONFIG_DIR ?? null,
		})}\n`,
	);
	const from = read("version");
	if (mode === "fail") {
		console.error("Error: fake update failure");
		process.exitCode = 1;
	} else if (mode === "ok") {
		const to = existsSync(file("next")) ? read("next") : from;
		writeFileSync(file("version"), to);
		console.log(
			to === from
				? `Claude Code is up to date (${from})`
				: `Successfully updated from ${from} to version ${to}`,
		);
	}
} else {
	await import("./fake-claude.mjs");
}
