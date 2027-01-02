export interface Box {
	left: number;
	top: number;
	right: number;
	bottom: number;
}

export interface Size {
	width: number;
	height: number;
}

const GAP = 6;
const EDGE = 8;

const overlap = (a: Box, b: Box) =>
	Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
	Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));

const distance = (a: Box, b: Box) =>
	Math.max(0, a.left - b.right, b.left - a.right) +
	Math.max(0, a.top - b.bottom, b.top - a.bottom);

const clamp = (at: number, size: number, room: number) =>
	Math.max(EDGE, Math.min(at, room - size - EDGE));

/**
 * Where a card of `size` goes in `view`: inside it, over as little as can be
 * of its `anchor` and the `others`, and then as near to the anchor as it can.
 */
export function placeCard(
	anchor: Box,
	{ width, height }: Size,
	others: Box[],
	view: Size,
): { left: number; top: number } {
	const kept = [anchor, ...others];
	const lefts = [
		anchor.left,
		...others.flatMap((o) => [o.right + GAP, o.left - GAP - width]),
		view.width,
		0,
	].map((x) => clamp(x, width, view.width));
	const tops = [
		...kept.flatMap((o) => [o.bottom + GAP, o.top - GAP - height]),
		...others.map((o) => o.top),
		view.height,
		0,
	].map((y) => clamp(y, height, view.height));
	let best = { left: lefts[0], top: tops[0] };
	let least: [number, number] = [Infinity, Infinity];
	for (const top of tops)
		for (const left of lefts) {
			const box = { left, top, right: left + width, bottom: top + height };
			const over = kept.reduce((sum, o) => sum + overlap(box, o), 0);
			const far = distance(box, anchor) + Math.abs(left - anchor.left) / 100;
			if (over < least[0] || (over === least[0] && far < least[1])) {
				least = [over, far];
				best = { left, top };
			}
		}
	return best;
}
