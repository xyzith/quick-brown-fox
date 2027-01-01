import { fileURLToPath } from "node:url";
import { childTestEnv, run } from "./util.ts";

export const at = (path: string) =>
	fileURLToPath(new URL(path, import.meta.url));

export interface Existing {
	file: string;
	names: string[];
}

/** Runs tests of an existing file once, without the e2e runner's second try. */
export async function runExisting(
	{ file, names }: Existing,
	env: NodeJS.ProcessEnv,
	preload?: string,
) {
	const r = await run(
		process.execPath,
		[
			...["--import", "tsx"],
			...(preload ? ["--import", at(preload)] : []),
			// A failed test can leave a fake claude behind that keeps node alive.
			...["--test", "--test-force-exit", "--test-reporter=tap"],
			...names.map(
				(n) => `--test-name-pattern=${n.replace(/[()[\]+*?.]/g, "\\$&")}`,
			),
			at(`../${file}`),
		],
		{ cwd: at("../.."), env: childTestEnv(env) },
	);
	return { passed: r.code === 0, out: `${r.stdout}\n${r.stderr}` };
}
