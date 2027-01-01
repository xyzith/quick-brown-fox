/** FOX-218: what the owner's answer to candidate pictures says. */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	type Blocker,
	candidateAnswerText,
	candidateCount,
	picksCandidate,
	resourceAnswersText,
	resourceGroups,
} from "../src/index.ts";

const img = { url: "/p" };
const blocker = (over: Partial<Blocker> = {}): Blocker => ({
	at: "2026-01-01T00:00:00.000Z",
	by: "s",
	where: "Round 3: fox",
	need: "pick",
	tried: "",
	...over,
});

describe("answers to candidates", () => {
	test("each action names the round; the owner's text stands on its own lines", () => {
		const b = blocker();
		assert.equal(
			candidateAnswerText(b, { action: "use", image: 2, text: " " }),
			'The owner\'s answer to "Round 3: fox": use image 2. It is the final pick.',
		);
		assert.match(
			candidateAnswerText(b, { action: "use", image: 2, text: "thanks" }),
			/final pick\.\nThe owner adds:\nthanks$/,
		);
		assert.match(
			candidateAnswerText(b, { action: "change", image: 3, text: "a\nb" }),
			/Round 3: fox": change image 3\..*\na\nb$/,
		);
		assert.match(
			candidateAnswerText(b, { action: "redraw", text: "not a fox" }),
			/Round 3: fox": none of them\..*rejected.*\nnot a fox$/,
		);
		assert.equal(
			candidateAnswerText(b, { action: "answer", text: "just this" }),
			"just this",
		);
		assert.equal(
			candidateAnswerText(b, { action: "answer", image: 3, text: "shorter" }),
			'The owner\'s answer to "Round 3: fox": image 3 is picked, and the owner writes:\nshorter',
		);
	});

	test("a round of several resources: numbers go on, each answer stands under its name (FOX-292)", () => {
		const resources = [
			{ name: "Lamp", images: 2 },
			{ name: "Clock", images: 1 },
			{ name: "Door", images: 3 },
		];
		assert.deepEqual(resourceGroups({ resources }), [
			{ name: "Lamp", first: 1, count: 2 },
			{ name: "Clock", first: 3, count: 1 },
			{ name: "Door", first: 4, count: 3 },
		]);
		assert.deepEqual(resourceGroups({}), []);
		assert.deepEqual(resourceGroups({ resources: resources.slice(1, 2) }), []);
		assert.equal(
			resourceAnswersText(
				blocker(),
				[
					{ name: "Lamp", answer: { action: "use", image: 2, text: "" } },
					{ name: "Clock", answer: { action: "redraw", text: "too thin" } },
					{ name: "Door" },
				],
				" all warmer\n",
			),
			[
				'The owner\'s answer to "Round 3: fox", one resource at a time:',
				"Lamp: use image 2. It is the final pick.",
				"Clock: none of them. Only this resource is rejected; redraw it. The reason:\ntoo thin",
				"Door: not answered yet.",
				"The owner's comment on the whole round:\nall warmer",
			].join("\n\n"),
		);
		assert.doesNotMatch(
			resourceAnswersText(blocker(), [{ name: "Lamp" }], " "),
			/whole round/,
		);
	});

	test("only an art ticket's blocker with something to pick takes one", () => {
		const images = [img, img, img];
		assert.equal(candidateCount(blocker({ images, comparisons: 1 })), 2);
		const picks = (kind: "art" | "docs" | undefined, b?: Blocker) =>
			picksCandidate({ kind, blocker: b });
		assert.equal(picks("art", blocker({ images })), true);
		assert.equal(picks("art", blocker({ images, comparisons: 3 })), false);
		assert.equal(picks("art", blocker({ images, by: "runner" })), false);
		assert.equal(picks("art", blocker()), false);
		assert.equal(picks("art"), false);
		assert.equal(picks("docs", blocker({ images })), false);
		assert.equal(picks(undefined, blocker({ images })), false);
	});
});
