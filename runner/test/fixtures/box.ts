import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Sandbox } from "../../src/sandbox.ts";

/** A sandbox for a runner whose home and state are under `tmp` (FOX-316). */
export function sandboxIn(tmp: string): Sandbox {
	const home = join(tmp, "box-home");
	const configDir = join(home, ".config", "fox-runner");
	const stateDir = join(home, ".local", "state", "fox-runner");
	for (const d of [configDir, stateDir]) mkdirSync(d, { recursive: true });
	return new Sandbox({ home, configDir, stateDir });
}
