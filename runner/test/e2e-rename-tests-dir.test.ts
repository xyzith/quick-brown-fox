/**
 * FOX-172, a repo's own scripts: they live in `.fox/`, and only the new form
 * of a ticket tag counts. A fake-claude ticket session on a finish-world.ts runner calls
 * `ticket test e2e` itself.
 */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, before, test } from "node:test";
import {
	finishRunner,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { OLD_REF, workingTicket } from "./fixtures/rename.ts";

before(() => finishSetup("rename-tests-dir-"));
afterEach(finishTeardown);

/** A world whose repo has a `.fox/test-e2e`, printing `tap`; its NOVA runner is up. */
async function worldWith(tap: string[]) {
	const w = await finishWorld({
		seed: async (work) => {
			await mkdir(join(work, ".fox"));
			await writeFile(
				join(work, ".fox", "test-e2e"),
				[
					'if [ "$1" = --list ]; then echo fake.e2e.ts; exit 0; fi',
					...tap.map((l) => `echo "${l}"`),
					"",
				].join("\n"),
			);
			await writeFile(join(work, "fake.e2e.ts"), "\n");
		},
	});
	await finishRunner(w, "nova");
	return w;
}

test("[FOX-<id> ACn] counts for the ticket, the same tag with the old prefix does not [FOX-172 AC7]", async () => {
	// The world's first ticket is 1.
	const w = await worldWith([
		"ok 1 - new form [FOX-1 AC1]",
		`not ok 2 - old form [${OLD_REF}1 AC1]`,
		"# pass 1",
		"# fail 1",
	]);
	const s = await workingTicket(w, "Tagged");
	assert.equal(s.id, 1);
	const r = (await s.call("test", {
		kind: "e2e",
		files: ["fake.e2e.ts"],
	})) as { criteria: Record<string, string> };
	assert.deepEqual(r.criteria, { AC1: "passing" });
	assert.equal(finishTicket(w, 1).acceptance[0].e2e, "passing");
});
