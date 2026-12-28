/**
 * FOX-217: what sessions are told about pictures: a planner asks for reference
 * images, and an art ticket's session works from them, draws only with
 * `ticket draw` and stops when it cannot. Rules are looked for one by one
 * (all of a rule's patterns on one line), wherever they stand.
 */
import assert from "node:assert/strict";
import { afterEach, before, describe, test } from "node:test";
import { gateAccount, gateRunner } from "./fixtures/agent-gates.ts";
import { artPrompt, artReady, artWorld } from "./fixtures/art.ts";
import { toldAll } from "./fixtures/draw.ts";
import {
	finishSetup,
	finishTeardown,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { runningOn, sessionInitLine } from "./fixtures/reassign.ts";

const NEVER = /\b(not|never|don't|no)\b/i;
const REFERENCE = /\breference (image|picture)s?\b/i;

before(() => finishSetup("fox-e2e-draw-prompts-"));
afterEach(() => finishTeardown());

describe("prompts about pictures (FOX-217)", () => {
	test("a planner is told: for something that really exists, ask for reference images first, which thing in them it is and what must not be wrong; none yet goes in Open questions [FOX-217 AC4]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { d } = await gateRunner(w, "nova", [gateAccount("1")]);
		const { sessionId } = (await d.request(
			"session.create",
			{ cwd: w.clones.nova, prompt: "Plan a picture", planner: true } as never,
			"nova",
		)) as { sessionId: string };
		const { argv } = await sessionInitLine(w, "nova", sessionId);
		toldAll(argv[argv.indexOf("--append-system-prompt") + 1], {
			"something that exists: ask the owner for reference images first": [
				REFERENCE,
				/\b(exists?|existing|real)\b/i,
				/\bask\b/i,
				/\b(first|before)\b/i,
			],
			"which one in the image it is": [
				REFERENCE,
				/\bwhich\b/i,
				/\bin (the|each|it|them|that)\b/i,
			],
			"what must not be wrong": [
				REFERENCE,
				/\b(must|may|can)(not| not)\b.*\bwrong\b|\bmust be (right|exact|correct)\b|\bget(s|ting)? wrong\b/i,
			],
			"no image yet: Open questions": [REFERENCE, /\bOpen questions\b/],
		});
	});

	test("an art ticket's session is told how to work from the references, to draw only with ticket draw, and to stop with a blocker instead of writing SVG when it cannot [FOX-217 AC5]", async () => {
		const a = await artWorld();
		const id = await artReady(a, "a picture of a lamp");
		const told = await artPrompt(a.w, await runningOn(a.w, id, "nova"));
		toldAll(told, {
			"write down what the reference images show, before drawing": [
				REFERENCE,
				/\b(write|describe|put)\b/i,
				/\bsee\b|\bshows?\b/i,
				/\b(shape|outline)\b/i,
				/\bbefore\b|\bfirst\b/i,
			],
			"show that to the owner with the first round": [
				/\b(first round|round 1|first candidates)\b/i,
				/\bowner\b/i,
				/\b(see|saw|seen|description|wrote|written|reading)\b/i,
				/\b(with|together|along|beside|next to)\b/i,
			],
			"every draw carries a reference or base image": [
				/\b(every|each|always)\b/i,
				REFERENCE,
				/\bbase (image|picture)\b/i,
			],
			"shape and composition first, style after the owner agrees": [
				/\b(shape|outline)\b/i,
				/\bcomposition\b/i,
				/\bstyles?\b/i,
				/\b(first round|round 1|first)\b/i,
				/\b(after|once|until|only when)\b/i,
			],
			"change only what the owner named": [
				/\bonly\b/i,
				/\bchange\b/i,
				/\bowner\b/i,
				/\b(said|says|named?|names|asked|asks|mentioned|pointed)\b/i,
			],
			"check each picture before the owner sees it, redraw the bad ones": [
				/\b(check|look at|inspect)\b/i,
				/\b(each|every)\b/i,
				/\bbefore\b.*\b(owner|show)/i,
				/\b(redraw|draw (it|them|that one) again)\b/i,
				/\breference\b/i,
			],
			"two readings, or remark or request: ask, do not guess": [
				/\b(two (ways|readings|meanings)|ambiguous|more than one way|either way|unclear)\b/i,
				/\bask\b/i,
				/\bguess/i,
			],
			"draw with ticket draw only, never an image CLI on the machine": [
				/\bticket draw\b/,
				/\bonly\b/i,
				/\b(CLI|command|tool|program)s?\b/i,
				NEVER,
			],
			"even if the personal instructions name one": [
				/\b(personal|global|own|user'?s?)\b.*\b(settings?|instructions?|config(uration)?|CLAUDE\.md)\b/i,
				/\bCLIs?\b|\btools?\b|\bprograms?\b/i,
				/\beven (if|when|though)\b/i,
			],
			"cannot draw: a blocker, not SVG": [
				/\bticket blocker\b/,
				/\bSVG\b/,
				/\b(fails?|cannot|can't)\b/i,
				NEVER,
			],
		});
		for (const s of told.split(/(?<=[.;:])\s|\n/))
			if (/\bSVG\b/.test(s) && /\bno image tool\b/i.test(s))
				assert.match(s, /\b(not|never|don't)\b/i, `the old advice: ${s}`);
	});
});
