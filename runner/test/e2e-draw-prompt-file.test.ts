/**
 * FOX-366: `ticket draw --prompt` given a file's name is refused before
 * anything is drawn; what the flags take is in worker-cli.test.ts.
 * Helpers: fixtures/draw.ts.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, before, describe, test } from "node:test";
import {
	drawAgent,
	drawTicket,
	drawWorld,
	fakeDraws,
	picturesIn,
	ticketDraw,
	toldAll,
} from "./fixtures/draw.ts";
import { finishSetup, finishTeardown } from "./fixtures/finish-world.ts";
import { putFile } from "./fixtures/util.ts";

const FILE = "prompts/hair-1.txt";

before(() => finishSetup("fox-e2e-draw-prompt-file-"));
afterEach(() => finishTeardown());

/**
 * An art ticket's session and an agent that can draw. `draw` runs
 * `ticket draw` in a folder that has FILE and is not the art folder;
 * `refused` runs it and checks that it fails with nothing drawn and no file
 * made, and returns its error message.
 */
async function promptFolder() {
	const a = await drawWorld();
	const grok = await drawAgent(a, true);
	const { env, dir } = await drawTicket(a);
	const cwd = join(a.w.dir, "drawing-notes");
	await putFile(join(cwd, FILE), "a fox\n");
	const draw = (args: string[], input?: string) =>
		ticketDraw(env, [...args, "--out", "1.png"], input, cwd);
	const draws = () => fakeDraws(a.w, grok);
	const refused = async (args: string[]) => {
		const before = await picturesIn(dir);
		const r = await draw(args);
		assert.notEqual(r.code, 0, "it fails");
		assert.deepEqual(await draws(), [], "nothing drawn");
		assert.deepEqual(await picturesIn(dir), before, "no file made");
		return r.stderr;
	};
	return { draw, draws, refused };
}

describe("ticket draw --prompt with a file's name (FOX-366)", () => {
	test("--prompt with the name of an existing file fails, says it takes the prompt's text and names --prompt-file, and nothing is drawn; the same words from stdin are a prompt [FOX-366 AC2]", async () => {
		const { draw, draws, refused } = await promptFolder();
		toldAll(await refused(["--prompt", FILE]), {
			"--prompt takes the text": [
				/--prompt(?!-file)\b/,
				/\b(text|contents?)\b/i,
			],
			"a file goes to --prompt-file": [/--prompt-file\b/, /\bfile\b/i],
		});
		const r = await draw(["--prompt", "-"], FILE);
		assert.equal(r.code, 0, r.stderr);
		assert.deepEqual(
			(await draws()).map((d) => d.prompt),
			[FILE],
		);
	});
});
