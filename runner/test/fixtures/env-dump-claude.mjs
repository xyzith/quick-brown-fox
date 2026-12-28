// A claude stand-in that records its environment, then runs the real
// program: argv = <dump dir> <bin> [args…]. Writes <dump dir>/<session
// id>.json (the id from --session-id or --resume; else the pid) with the
// whole process.env as the runner gave it, then runs <bin> [args…] on the
// same stdio and exits with its code. Use it through `envDumpClaude` in
// session-env.ts.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const [dir, bin, ...args] = process.argv.slice(2);
const flag = (f) => {
	const i = args.indexOf(f);
	return i === -1 ? undefined : args[i + 1];
};
const id = flag("--session-id") ?? flag("--resume") ?? String(process.pid);
writeFileSync(join(dir, `${id}.json`), JSON.stringify(process.env), {
	mode: 0o600,
});
const child = spawn(bin, args, { stdio: "inherit" });
for (const s of ["SIGTERM", "SIGINT", "SIGHUP"])
	process.on(s, () => child.kill(s));
child.on("error", (e) => {
	process.stderr.write(`env-dump-claude: ${bin}: ${e.message}\n`);
	process.exit(127);
});
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
