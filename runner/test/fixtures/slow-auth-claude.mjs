/**
 * Fake claude whose `auth status` (part of every self-check) can be slow:
 * `node slow-auth-claude.mjs <dir> …`. While `<dir>/slow` is there it takes
 * that many ms. Notes each in `<dir>/checks`: `start <pid>`, `end <pid>`.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const [dir] = process.argv.splice(2, 1);
if (process.argv[2] === "auth" && process.argv[3] === "status") {
	const note = (what) =>
		appendFileSync(join(dir, "checks"), `${what} ${process.pid}\n`);
	note("start");
	process.on("exit", () => note("end"));
	let ms = 0;
	try {
		ms = Number(readFileSync(join(dir, "slow"), "utf8"));
	} catch {}
	await new Promise((r) => setTimeout(r, ms));
}
await import("./fake-claude.mjs");
