import assert from "node:assert/strict";
import { test } from "node:test";
import { type Box, placeCard, type Size } from "../web/src/place-card.ts";

const view = { width: 390, height: 780 };
const box = (left: number, top: number, { width, height }: Size): Box => ({
	left,
	top,
	right: left + width,
	bottom: top + height,
});
const word = { width: 40, height: 20 };
const card = { width: 300, height: 120 };
const apart = (a: Box, b: Box) =>
	a.right <= b.left ||
	b.right <= a.left ||
	a.bottom <= b.top ||
	b.bottom <= a.top;
const inside = (b: Box) =>
	b.left >= 0 && b.top >= 0 && b.right <= view.width && b.bottom <= view.height;

test("a card goes right under its keyword, or over it at the bottom", () => {
	assert.deepEqual(placeCard(box(20, 100, word), card, [], view), {
		left: 20,
		top: 126,
	});
	assert.deepEqual(placeCard(box(20, 740, word), card, [], view), {
		left: 20,
		top: 614,
	});
});

test("a card stays inside the view at every edge", () => {
	for (const left of [0, 350])
		for (const top of [-5, 300, 770]) {
			const at = placeCard(box(left, top, word), card, [], view);
			assert.ok(inside(box(at.left, at.top, card)), `${left},${top}`);
		}
});

test("nested cards cover none of the earlier ones while there is room", () => {
	const cards: Box[] = [];
	let anchor = box(300, 380, word);
	for (let level = 0; level < 4; level++) {
		const { left, top } = placeCard(anchor, card, cards, view);
		const next = box(left, top, card);
		assert.ok(inside(next));
		for (const c of cards) assert.ok(apart(next, c), `level ${level}`);
		cards.push(next);
		anchor = box(left + 50, top + 50, word);
	}
});
