import { el } from "./dom.ts";
import type { FoxKeyword } from "./keyword.ts";
import "./keyword-card.ts";
import { placeCard } from "./place-card.ts";

interface Open {
	mark: FoxKeyword;
	card: HTMLElementTagNameMap["fox-keyword-card"];
	/** Opened on purpose (a click, a tap or a key), so the mouse leaving does not close it. */
	pinned: boolean;
}

const OPEN_MS = 120;
const LEAVE_MS = 400;

/** The open cards, each but the first opened from a keyword in the one before. */
const stack: Open[] = [];
const sizes = new ResizeObserver(() => placeAll());

let hovered: FoxKeyword | null = null;
let openTimer: ReturnType<typeof setTimeout> | undefined;
let leaveTimer: ReturnType<typeof setTimeout> | undefined;
let pointer = { x: -1, y: -1 };
let tabbed = false;

const markAt = (e: Event) =>
	e.target instanceof Element ? e.target.closest("fox-keyword") : null;

/** How many of the open cards `node` is under or in. */
const levelOf = (node: Node) =>
	stack.findIndex(({ card }) => card.contains(node)) + 1;

function closeTop() {
	const top = stack.pop();
	if (!top) return;
	const { mark, card } = top;
	sizes.unobserve(card);
	if (card.contains(document.activeElement))
		mark.focus({ preventScroll: true });
	card.remove();
	mark.ariaExpanded = "false";
}

function trim(level: number) {
	while (stack.length > level) closeTop();
}

function open(mark: FoxKeyword, pinned: boolean): Open | undefined {
	const { keyword, dictionary } = mark;
	if (!mark.isConnected || !keyword || !dictionary) return undefined;
	const level = levelOf(mark);
	const there = stack[level];
	if (there?.mark === mark) {
		there.pinned ||= pinned;
		return there;
	}
	trim(level);
	const card = el("fox-keyword-card");
	card.show(keyword, dictionary);
	document.body.append(card);
	card.showPopover();
	mark.ariaExpanded = "true";
	const opened = { mark, card, pinned };
	stack.push(opened);
	sizes.observe(card);
	placeAll();
	return opened;
}

export function closeCardOf(mark: FoxKeyword) {
	const at = stack.findIndex((o) => o.mark === mark);
	if (at >= 0) trim(at);
}

function placeAll() {
	const { clientWidth: width, clientHeight: height } = document.documentElement;
	const placed: DOMRect[] = [];
	for (const { mark, card } of stack) {
		const [anchor = mark.getBoundingClientRect()] = mark.getClientRects();
		const size = { width: card.offsetWidth, height: card.offsetHeight };
		const { left, top } = placeCard(anchor, size, placed, { width, height });
		card.style.left = `${left}px`;
		card.style.top = `${top}px`;
		placed.push(card.getBoundingClientRect());
	}
}

function closeLeft() {
	leaveTimer = undefined;
	const kept = stack.findLastIndex(
		({ pinned, card }) => pinned || card.contains(document.activeElement),
	);
	trim(kept + 1);
}

function leave() {
	leaveTimer ??= setTimeout(closeLeft, LEAVE_MS);
}

function stay() {
	clearTimeout(leaveTimer);
	leaveTimer = undefined;
}

function hover(mark: FoxKeyword | null) {
	if (mark === hovered) return;
	hovered = mark;
	clearTimeout(openTimer);
	if (mark) openTimer = setTimeout(() => open(mark, false), OPEN_MS);
}

document.addEventListener("pointermove", (e) => {
	const still = e.clientX === pointer.x && e.clientY === pointer.y;
	if (e.pointerType !== "mouse" || e.buttons || still) return;
	pointer = { x: e.clientX, y: e.clientY };
	const mark = markAt(e);
	hover(mark);
	if (mark || levelOf(e.target as Node)) stay();
	else leave();
});

document.documentElement.addEventListener("pointerleave", () => {
	hover(null);
	leave();
});

document.addEventListener(
	"pointerdown",
	() => {
		tabbed = false;
	},
	true,
);

document.addEventListener(
	"click",
	(e) => {
		const mark = markAt(e);
		if (mark) open(mark, true);
		else if (!stack.at(-1)?.card.contains(e.target as Node)) closeTop();
	},
	true,
);

document.addEventListener("focusin", (e) => {
	if (!tabbed) return;
	const mark = markAt(e);
	if (mark) open(mark, true);
	else trim(levelOf(e.target as Node));
});

document.addEventListener(
	"keydown",
	(e) => {
		if (e.isComposing) return;
		tabbed = e.key === "Tab";
		const mark = markAt(e);
		if (e.key === "Escape" && stack.length) {
			clearTimeout(openTimer);
			closeTop();
		} else if (mark && (e.key === "Enter" || e.key === " "))
			open(mark, true)?.card.focus();
		else return;
		e.preventDefault();
		e.stopPropagation();
	},
	true,
);

/** A scroll inside a card leaves the cards where they are. */
document.addEventListener(
	"scroll",
	(e) => {
		if (!stack.length || levelOf(e.target as Node)) return;
		const { top, bottom } = stack[0].mark.getBoundingClientRect();
		if (bottom < 0 || top > document.documentElement.clientHeight) trim(0);
		else placeAll();
	},
	true,
);

window.addEventListener("resize", placeAll);
window.addEventListener("hashchange", () => trim(0));
