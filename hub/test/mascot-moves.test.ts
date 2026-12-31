import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type Cell,
	distance,
	flee,
	type Leg,
	lapCells,
	legCells,
	Mouse,
	NEAR,
	type Room,
	shadowOf,
	stroll,
	wayOf,
} from "../web/src/mascot-moves.ts";

const WIDTH = 200;
const UNIT = (WIDTH * 1.38) / 256;
const HEIGHT = (WIDTH * 800) / 560;
const PAGE = { width: 1600, height: 900 };
const roomAt = (x: number, y: number): Room => ({
	page: PAGE,
	box: { x, y, width: WIDTH, height: HEIGHT },
	unit: UNIT,
});
const CORNER = roomAt(PAGE.width - WIDTH, PAGE.height - HEIGHT);

/** The same numbers in every run. */
function seeded() {
	let n = 1;
	return () => {
		n = (n * 48271) % 2147483647;
		return n / 2147483647;
	};
}

const walk = (left: boolean, rounds: number, dy = 0): Leg => ({
	gait: "walk",
	left,
	rounds,
	dy,
});
const near = (a: number, b: number) =>
	assert.ok(Math.abs(a - b) < 1e-6, `${a}, not ${b}`);
const sheets = (cells: Cell[]) =>
	cells.map((c) => c.sheet).filter((s, i, all) => s !== all[i - 1]);

test("legCells: a walk to the right is start, walk from the fourth cell, stop; 180 units a round", () => {
	const cells = legCells([walk(false, 2)], UNIT);
	assert.deepEqual(sheets(cells), ["start", "walk", "stop"]);
	assert.deepEqual(
		cells.filter((c) => c.sheet === "walk").map((c) => c.cell),
		[3, 4, 5, 6, 7, 8, 9, 10, 11, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
	);
	near(wayOf([walk(false, 2)], UNIT).x, 360 * UNIT);
	near(cells[0].x, -360 + 6.5 + 1.25);
	near(cells[cells.length - 1].x, 6.5); // the pose stands 6.5 to the left of it
});

test("legCells: to the left she turns first and turns back at the end, on the spot", () => {
	const cells = legCells([walk(true, 1)], UNIT);
	assert.deepEqual(sheets(cells), [
		"turn-left",
		"start-left",
		"walk-left",
		"stop-left",
		"turn-right",
	]);
	for (const c of cells.slice(0, 5)) near(c.x, 180 + 6.5);
	near(cells[5].x, 180 + 6.5 - 1.25);
	for (const c of cells.slice(-6)) near(c.x, 6.5);
});

test("legCells: a run's stand has her hip where the turns and the poses have it", () => {
	const right = legCells([{ ...walk(false, 1), gait: "run" }], UNIT);
	assert.deepEqual(sheets(right), ["run", "brake"]);
	near(right[0].x, -440.5);
	near(right[right.length - 1].x, 0);
	const left = legCells([{ ...walk(true, 1), gait: "run" }], UNIT);
	assert.deepEqual(sheets(left), [
		"turn-left",
		"run-left",
		"brake-left",
		"turn-right",
	]);
	near(left[5].x, 440.5 + 13);
	near(left[left.length - 10].x, 13);
	near(left[left.length - 1].x, 6.5);
});

test("legCells: up or down goes with the way across, and only then", () => {
	const cells = legCells([walk(false, 1, -90), walk(true, 1, -90)], UNIT);
	near(cells[cells.length - 1].y, 0);
	for (const [i, c] of cells.entries()) {
		if (i === 0) continue;
		const across = Math.abs(c.x - cells[i - 1].x);
		near(c.y - cells[i - 1].y, (-across * 90) / UNIT / 180);
	}
});

test("shadowOf: under her feet whichever way she looks, off the ground in four cells of the run", () => {
	const at = (sheet: Cell["sheet"], cell: number) =>
		shadowOf({ sheet, cell, x: 100, y: 5, ms: 1 });
	// As far from the middle of the cell to the left as to the right.
	for (const sheet of ["walk", "run", "brake", "start", "stop"] as const)
		near(at(sheet, 0).x + at(`${sheet}-left`, 0).x, 2 * at("turn-left", 0).x);
	near(at("turn-right", 4).x, at("start", 0).x);
	near(at("turn-left", 4).x, at("start-left", 0).x);
	for (const sheet of ["run", "run-left"] as const)
		assert.deepEqual(
			Array.from({ length: 12 }, (_, i) => i).filter((i) => at(sheet, i).air),
			[4, 5, 10, 11],
		);
	assert.ok(!at("walk", 4).air);
});

test("lapCells: whole rounds from her place over both edges, then the brake to it", () => {
	const width = 256 * UNIT;
	const cells = lapCells(roomAt(500 + (width - WIDTH) / 2, 300));
	const run = cells.filter((c) => c.sheet === "run");
	assert.equal(run.length % 12, 0);
	assert.equal(run[0].x, 0);
	assert.ok(run.some((c) => 500 + c.x * UNIT >= PAGE.width));
	assert.ok(run.some((c) => 500 + c.x * UNIT <= -width));
	near(run[run.length - 1].x, -132.5);
	near(cells[cells.length - 1].x, 0);
});

const ends = (room: Room, legs: Leg[]) => {
	const way = wayOf(legs, room.unit);
	return { ...room.box, x: room.box.x + way.x, y: room.box.y + way.y };
};
const inPage = (b: Room["box"]) =>
	b.x > -1e-6 &&
	b.y > -1e-6 &&
	b.x + b.width < PAGE.width + 1e-6 &&
	b.y + b.height < PAGE.height + 1e-6;

test("stroll: always in the page, never steep, at every height, straight above too", () => {
	const random = seeded();
	let above = 0;
	let room = CORNER;
	const heights = new Set<number>();
	for (let i = 0; i < 500; i++) {
		const legs = stroll(room, random);
		assert.ok(legs);
		for (const n of [1, legs.length])
			assert.ok(inPage(ends(room, legs.slice(0, n))));
		for (const leg of legs)
			assert.ok(
				Math.abs(leg.dy) <= Math.abs(wayOf([leg], UNIT).x) / 2 + 1e-6,
				"not steep",
			);
		const box = ends(room, legs);
		assert.ok(Math.hypot(box.x - room.box.x, box.y - room.box.y) > 99);
		if (Math.abs(box.x - room.box.x) < 1) above++;
		heights.add(Math.floor(box.y / 100));
		room = roomAt(box.x, box.y);
	}
	assert.ok(above > 0);
	assert.equal(heights.size, 7);
});

test("flee: in one leg to a place clear of the mouse, away from it when there is room", () => {
	const random = seeded();
	const room = roomAt(700, 300);
	const mouse = { x: 690, y: 400 };
	const mouse2 = { x: 1050, y: 400 };
	const onHer = { x: 1150, y: 400 };
	for (let i = 0; i < 200; i++) {
		const legs = flee(room, mouse, ["walk"], random);
		assert.equal(legs?.length, 1);
		assert.equal(legs[0].left, false);
		const box = ends(room, legs);
		assert.ok(inPage(box) && distance(box, mouse) > NEAR);
	}
	const past = flee(CORNER, { x: 1390, y: 800 }, ["run", "walk"], random);
	assert.equal(past?.[0].left, true, "from the corner there is only the left");
	assert.equal(past?.[0].gait, "run");
	// 300 px on her right: too few to run, enough to walk.
	const legs = flee(roomAt(1100, 300), mouse2, ["run", "walk"], random);
	assert.deepEqual([legs?.[0].gait, legs?.[0].left], ["walk", false]);
	const on = flee(roomAt(1100, 300), onHer, ["run", "walk"], random);
	assert.equal(on?.[0].gait, "run", "on her it is on neither side");
});

test("flee: no run where there is no room for one", () => {
	const room = { ...CORNER, page: { ...PAGE, width: 600 } };
	room.box = { ...room.box, x: 200 };
	const mouse = { x: 300, y: 800 };
	assert.equal(flee(room, mouse, ["run"], Math.random), undefined);
});

test("Mouse: sudden is one jump, or a fast move until just now; small steps and the first sight are not", () => {
	const m = new Mouse();
	m.moved({ x: 0, y: 0 }, 0);
	assert.equal(m.sudden(0), false);
	for (let i = 1; i < 50; i++) m.moved({ x: i * 5, y: 0 }, i * 16);
	assert.equal(m.sudden(49 * 16), false);
	m.moved({ x: 900, y: 0 }, 9000);
	assert.equal(m.sudden(9000), true);
	m.moved({ x: 903, y: 0 }, 9100);
	assert.equal(m.sudden(9100), true, "it slowed down only to arrive");
	assert.equal(m.sudden(60_000), false, "it has rested there since");
});
