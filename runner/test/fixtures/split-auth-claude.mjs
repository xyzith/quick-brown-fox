// A claude stand-in for tests that run the real claude logged out (free
// synthetic replies) on a runner that must look logged in (FOX-105: a
// runner whose claude is not logged in takes no ticket). argv = <login
// dir> <bin> [args…]: `auth …` (and `update`) goes to fake-claude.mjs with
// CLAUDE_CONFIG_DIR=<login dir> (its fake credentials), anything else to
// <bin> [args…] with the env as the runner gave it. Since FOX-107 a runner
// gives every claude it runs the same config dir, so the two can no longer
// be told apart by the runner's options alone.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const [loginDir, bin, ...args] = process.argv.slice(2);
// `update` too (FOX-223): a test must never update the machine's real claude.
const fake = args[0] === "auth" || args[0] === "update";
const child = fake
	? spawn(
			process.execPath,
			[fileURLToPath(new URL("./fake-claude.mjs", import.meta.url)), ...args],
			{ stdio: "inherit", env: { ...process.env, CLAUDE_CONFIG_DIR: loginDir } },
		)
	: spawn(bin, args, { stdio: "inherit" });
for (const s of ["SIGTERM", "SIGINT", "SIGHUP"])
	process.on(s, () => child.kill(s));
child.on("error", (e) => {
	process.stderr.write(`split-auth-claude: ${bin}: ${e.message}\n`);
	process.exit(127);
});
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
