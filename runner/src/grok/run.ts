import type { ChildProcessByStdio } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { isObj, type Obj } from "./events.ts";

/**
 * Reads one run of the Grok CLI until it has ended, each JSON line it prints
 * to `onLine`. Returns how it ended and the end of its stderr, for a run that
 * printed no result.
 */
export async function readGrok(
	child: ChildProcessByStdio<null, Readable, Readable>,
	onLine: (o: Obj) => void,
): Promise<{ how: string; stderr: string }> {
	const ended = new Promise<string>((done) => {
		child.on("error", (e) => done(`Grok CLI did not start: ${e.message}`));
		child.on("close", (code, signal) =>
			done(`Grok CLI ended without a result (${signal ?? `exit ${code}`})`),
		);
	});
	let stderr = "";
	child.stderr.on("data", (b: Buffer) => {
		stderr = (stderr + b).slice(-2000);
	});
	for await (const raw of createInterface({ input: child.stdout })) {
		let o: unknown;
		try {
			o = JSON.parse(raw);
		} catch {
			continue; // not one of its JSON lines
		}
		if (isObj(o)) onLine(o);
	}
	const how = await ended;
	return { how, stderr: stderr.trim() };
}
