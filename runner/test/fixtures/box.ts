import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Sandbox } from "../../src/sandbox.ts";
import "./claude-dir.ts";

/** A sandbox for a runner with an empty home of its own, gone when the test's process ends (FOX-316). */
export function emptyHomeSandbox(): Sandbox {
	const home = mkdtempSync(join(tmpdir(), "fox-box-"));
	process.on("exit", () => rmSync(home, { recursive: true, force: true }));
	const configDir = join(home, ".config", "fox-runner");
	const stateDir = join(home, ".local", "state", "fox-runner");
	for (const d of [configDir, stateDir]) mkdirSync(d, { recursive: true });
	return new Sandbox({ home, configDir, stateDir });
}
