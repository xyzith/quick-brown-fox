/**
 * FOX-176: an art ticket's session from start to hand-in, without the page:
 * the flow it is told, candidates and rounds, character settings, and the
 * final commit; on claude and on Grok, a quota cut-off included. The model is
 * scripted (fixtures/art-script.mjs); each test also checks that the prompt
 * tells a real one to do what the script does. Helpers: fixtures/art.ts.
 */
import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { afterEach, before, describe, test } from "node:test";
import { RESUME_TEXT } from "../src/quota.ts";
import { gateShut } from "./fixtures/agent-gates.ts";
import {
	ARIA_TEXT,
	ART_SETTINGS,
	type ArtWorld,
	artBlocked,
	artChanged,
	artHandedIn,
	artProgress,
	artPrompt,
	artPromptOf,
	artReady,
	artReply,
	artRound,
	artWorld,
	blockerImages,
	isArtFlow,
	toldTo,
} from "./fixtures/art.ts";
import { ART_COUNT } from "./fixtures/art-script.mjs";
import {
	finishSetup,
	finishTeardown,
	finishTicket,
} from "./fixtures/finish-world.ts";
import { grokHome, grokRuns } from "./fixtures/grok.ts";
import { sessionInitLine, worktreeOf } from "./fixtures/reassign.ts";
import { git, waitFor } from "./fixtures/util.ts";

const ARIA = { character: "aria", path: "assets/aria.png" };
const BO = {
	character: "bo",
	path: "assets/bo.png",
	setting: "Bo: short red hair, a green scarf.",
};
const NEVER = /\b(not|never|don't)\b/i;

before(() => finishSetup("fox-art-flow-"));
afterEach(() => finishTeardown());

/** The images on the ticket's blocker now, as base64. */
const shown = (a: ArtWorld, id: number) =>
	blockerImages(finishTicket(a.w, id)).map((i) => i.data);

/**
 * While the ticket is blocked: nothing of the candidates is in the worktree.
 * Resolves to the git blob id of round `round`'s original number `n`.
 */
async function original(a: ArtWorld, sid: string, round: number, n: number) {
	const wt = worktreeOf(a.w, "nova", sid);
	const dir = (await sessionInitLine(a.w, "nova", sid)).foxEnv.FOX_ART_DIR;
	assert.ok(isAbsolute(dir), `an absolute $FOX_ART_DIR: ${dir}`);
	assert.match(relative(wt, dir), /^\.\./, "outside the worktree");
	assert.equal(git(wt, "status", "--porcelain"), "", "the worktree is clean");
	const file = join(dir, `round-${round}`, `${n}.png`);
	assert.ok((await stat(file)).size > 0);
	return git(wt, "hash-object", file);
}

describe("an art ticket on a claude agent (FOX-176)", () => {
	test("its prompt is the art flow (settings, candidates, stop for the pick, commit, hand in), with no e2e test and no code review [FOX-176 AC4]", async () => {
		const a = await artWorld();
		const id = await artReady(a, "a portrait of Aria", { order: ARIA });
		const sid = await artRound(a, id, 1);
		isArtFlow(await artPrompt(a.w, sid));
	});

	test("the owner's 「3 號，頭髮改短」 brings a next batch drawn from number 3 and another stop, round after round [FOX-176 AC7]", async () => {
		const a = await artWorld();
		const id = await artReady(a, "a portrait of Aria", { order: ARIA });
		const sid = await artRound(a, id, 1);
		const seen = [shown(a, id)];
		for (const [i, reply] of [
			"3 號，頭髮改短",
			"1 號，外套換成紅色",
			"全部重來，要側面",
		].entries()) {
			const round = i + 2;
			await artReply(a, id, reply);
			assert.equal(await artRound(a, id, round), sid, "the same session");
			const now = shown(a, id);
			assert.equal(now.length, ART_COUNT);
			for (const before of seen)
				assert.ok(
					now.every((d) => !before.includes(d)),
					`round ${round} shows its own images only`,
				);
			seen.push(now);
		}
		const log = artProgress(a.w, id);
		assert.match(log[1], /number 3 of round 1 \(3 號，頭髮改短\)/);
		assert.match(log[2], /number 1 of round 2 /);
		assert.doesNotMatch(log[3], /number \d/);
		const told = await artPrompt(a.w, sid);
		toldTo(
			told,
			"a picked number with changes: the next batch from that image",
			/\bbatch\b/i,
			/\bnumber\b/i,
			/\b(reference|based on)\b/i,
		);
		toldTo(told, "any number of rounds", /\brounds?\b/i, /\b(limit|many)\b/i);
	});

	test("a character with settings: the session draws from its text setting and its reference image, as the progress says [FOX-176 AC8]", async () => {
		const a = await artWorld();
		const id = await artReady(a, "a portrait of Aria", { order: ARIA });
		const sid = await artRound(a, id, 1);
		const [line] = artProgress(a.w, id);
		for (const used of [
			`${ART_SETTINGS}/aria.md`,
			ARIA_TEXT,
			`reference image ${ART_SETTINGS}/aria.png`,
		])
			assert.ok(line.includes(used), `${used} in: ${line}`);
		const told = await artPrompt(a.w, sid);
		toldTo(told, "AGENTS.md says where", /AGENTS\.md/, /\bcharacter\b/i);
		toldTo(
			told,
			"always draw with the reference image",
			/reference image/i,
			/\b(always|every)\b/i,
		);
		toldTo(told, "record what was used", /ticket progress/, /\bsettings?\b/i);
	});

	test("「定案：2 號」 commits the original of number 2 at the criterion's path, no other candidate, and hands in [FOX-176 AC9]", async () => {
		const a = await artWorld();
		const id = await artReady(a, "a portrait of Aria", { order: ARIA });
		const sid = await artRound(a, id, 1);
		const picked = await original(a, sid, 1, 2);
		await artReply(a, id, "定案：2 號");
		const branch = await artHandedIn(a.w, id);
		assert.deepEqual(artChanged(a.w, branch), [ARIA.path]);
		assert.equal(git(a.w.up, "rev-parse", `${branch}:${ARIA.path}`), picked);
		toldTo(
			await artPrompt(a.w, sid),
			"unpicked candidates stay out of the branch",
			/\bcandidates?\b/i,
			/\bcommit\b/i,
			NEVER,
		);
	});

	test("the final pick of a new character also adds its setting where AGENTS.md says, the picked image as its reference [FOX-176 AC10]", async () => {
		const a = await artWorld();
		const id = await artReady(a, "a portrait of Bo", { order: BO });
		const sid = await artRound(a, id, 1);
		await artReply(a, id, "2 號，圍巾長一點");
		await artRound(a, id, 2);
		const picked = await original(a, sid, 2, 4);
		await artReply(a, id, "定案：4 號");
		const branch = await artHandedIn(a.w, id);
		const [md, png] = [`${ART_SETTINGS}/bo.md`, `${ART_SETTINGS}/bo.png`];
		assert.deepEqual(artChanged(a.w, branch), [md, png, BO.path]);
		assert.equal(git(a.w.up, "show", `${branch}:${md}`), BO.setting);
		for (const path of [png, BO.path])
			assert.equal(git(a.w.up, "rev-parse", `${branch}:${path}`), picked, path);
		toldTo(
			await artPrompt(a.w, sid),
			"a new character's setting, with the picked image",
			/\bnew character\b/i,
			/\bsettings?\b/i,
			/\breference\b/i,
		);
	});

	test("AGENTS.md does not say where settings go: the session asks with a blocker and makes nothing; the answer lets it go on [FOX-176 AC11]", async () => {
		const a = await artWorld("claude", { settings: false });
		const id = await artReady(a, "a portrait of Bo", { order: BO });
		const sid = await artBlocked(a, id, "character settings");
		assert.deepEqual(shown(a, id), [], "no images on this one");
		const wt = worktreeOf(a.w, "nova", sid);
		assert.equal(git(wt, "status", "--porcelain"), "", "nothing written");
		assert.equal(
			git(wt, "rev-parse", "HEAD"),
			git(a.w.up, "rev-parse", "main"),
			"nothing committed",
		);
		toldTo(
			await artPrompt(a.w, sid),
			"no place in AGENTS.md: ask, never choose one",
			/AGENTS\.md/,
			/ticket blocker/,
			NEVER,
		);
		await artReply(a, id, "Put them in art/people");
		await artRound(a, id, 1);
		await artReply(a, id, "定案：1 號");
		assert.deepEqual(artChanged(a.w, await artHandedIn(a.w, id)), [
			"art/people/bo.md",
			"art/people/bo.png",
			BO.path,
		]);
	});
});

describe("an art ticket on a Grok agent (FOX-176)", () => {
	test("it is told the art flow, and its ticket progress, blocker with images and status review all work [FOX-176 AC5]", async () => {
		const a = await artWorld("grok");
		const id = await artReady(a, "a portrait of Aria", { order: ARIA });
		await artRound(a, id, 1);
		assert.equal(finishTicket(a.w, id).agent, a.agent);
		assert.equal(artProgress(a.w, id).length, 1);
		assert.equal(shown(a, id).length, ART_COUNT);
		const [run] = await grokRuns(grokHome(a.w, "nova", a.agent));
		isArtFlow(artPromptOf(run.argv));
		await artReply(a, id, "定案：2 號");
		assert.deepEqual(artChanged(a.w, await artHandedIn(a.w, id)), [ARIA.path]);
	});

	test("cut off by a Grok quota error, it goes on by itself once the account's gate opens again [FOX-176 AC5]", async () => {
		const a = await artWorld("grok", { runner: { quotaRerunMs: 200 } });
		const runs = () => grokRuns(grokHome(a.w, "nova", a.agent));
		const id = await artReady(a, "a portrait of Aria", {
			order: { ...ARIA, quotaSecs: 8 },
		});
		await gateShut(a.d, "nova", a.agent);
		assert.equal((await runs()).length, 1, "not resumed while it is shut");
		const sid = finishTicket(a.w, id).sessions.at(-1);
		await waitFor(
			async () => (await runs()).length === 2,
			"resumed after the reset",
			25_000,
		);
		assert.ok((await runs())[1].prompt.includes(RESUME_TEXT));
		assert.equal(await artRound(a, id, 1), sid, "the same session");
		assert.equal(shown(a, id).length, ART_COUNT);
	});
});
