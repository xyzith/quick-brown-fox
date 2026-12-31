/**
 * How Brom Fox gets about the page (FOX-313): where she may go, and which cell
 * of which sheet in hub/web/assets/fox/ shows where on the way. Lengths in
 * `Cell` are units of a 256 px cell, as in art/characters/brom-fox/setting.md;
 * all others are px.
 */

/** Cell `cell` of `sheet` shows for `ms`, that far from her place. */
export interface Cell {
	sheet: Sheet;
	cell: number;
	x: number;
	y: number;
	ms: number;
}

/** From standing to standing in one direction; `rounds` of the walk's or the run's twelve cells. */
export interface Leg {
	gait: "walk" | "run";
	left: boolean;
	rounds: number;
	/** How far down, px. */
	dy: number;
}

/** Her box, and the page she must stay in. */
export interface Room {
	page: { width: number; height: number };
	box: { x: number; y: number; width: number; height: number };
	/** Px a unit. */
	unit: number;
}

export interface Point {
	x: number;
	y: number;
}

/** The mouse is near her from here, px (the owner's). */
export const NEAR = 100;
/** Px down for each px across, at most. */
const SLOPE = 0.5;
/** A stroll goes at least this far, px. */
const FAR_ENOUGH = 100;

/** A cell of a gait: how far she has moved on since the one before, and how long it shows. */
type Step = [forward: number, ms: number];

/** `STRIDE` is `RUN.step` in run/gait.js, the brake's steps are `from` and `at` in brake/keys.js, its last times `STAND_MS`. */
const STRIDE = 28;
const RUN_MS = 50;
const BRAKE: Step[] = [
	[47.5, 60],
	[41, 70],
	[27.5, 80],
	[13, 100],
	[3.5, 120],
	[0, 70],
	[0, 80],
	[0, 90],
	[0, 100],
	[0, 160],
];
/** `at` and `ms` of START and STOP in steps/keys.js. */
const START: Step[] = [
	[1.25, 90],
	[5, 85],
	[8, 83],
];
/** The start leads to the walk's fourth cell. */
const WALK_FROM = 3;
const INTO_WALK = 10.5;
const WALK_STEP = 15;
const WALK_MS = 83;
const STOP: Step[] = [
	[15.75, 83],
	[9, 90],
	[6.25, 100],
	[4.25, 100],
];
/** `ms` of TURN in turn/keys.js. */
const TURN_MS = [60, 70, 70, 80, 80];
/** In the start, stop and turn her hip is in the middle of the cell; in her poses, and when a run begins or ends, it is this far ahead of it. */
const HIP = 6.5;

/** How many cells each sheet has. */
export const SHEETS = {
	walk: 12,
	"walk-left": 12,
	run: 12,
	"run-left": 12,
	brake: BRAKE.length,
	"brake-left": BRAKE.length,
	start: START.length,
	"start-left": START.length,
	stop: STOP.length,
	"stop-left": STOP.length,
	"turn-left": TURN_MS.length,
	"turn-right": TURN_MS.length,
};
export type Sheet = keyof typeof SHEETS;

/**
 * How far ahead of the middle of a cell her shadow lies (FOX-337), under her
 * feet: her hip where they pass under it, further on where she stands on them.
 * In the turn she stands like that in the last two cells, before them on her
 * middle.
 */
const FEET = { walk: 8, run: 7, brake: 26, start: 19, stop: 19, turn: 0 };
const TURNED = 3;

const sum = (all: number[]) => all.reduce((a, b) => a + b, 0);
const BRAKE_WAY = sum(BRAKE.map(([forward]) => forward));

type SheetStep = [sheet: Sheet, cell: number, ...Step];

const allOf = (sheet: Sheet, steps: Step[]) =>
	steps.map((s, i): SheetStep => [sheet, i, ...s]);

/** The cells of one leg to the right. */
const legSteps = (gait: Leg["gait"], rounds: number): SheetStep[] =>
	gait === "run"
		? [
				...Array.from(
					{ length: 12 * rounds },
					(_, i): SheetStep => ["run", i % 12, i ? STRIDE : 0, RUN_MS],
				),
				...allOf("brake", BRAKE),
			]
		: [
				...allOf("start", START),
				...Array.from(
					{ length: 12 * rounds - WALK_FROM },
					(_, i): SheetStep => [
						"walk",
						(i + WALK_FROM) % 12,
						i ? WALK_STEP : INTO_WALK,
						WALK_MS,
					],
				),
				...allOf("stop", STOP),
			];

/** How far a leg goes, in units: 180 for each round of the walk, 336 for each of the run and 104.5 more. */
const legWay = (gait: Leg["gait"], rounds: number) =>
	sum(legSteps(gait, rounds).map(([, , forward]) => forward));

/** Where `legs` take her, px from where she stands. */
export function wayOf(legs: Leg[], unit: number): Point {
	return {
		x: sum(legs.map((l) => legWay(l.gait, l.rounds) * (l.left ? -unit : unit))),
		y: sum(legs.map((l) => l.dy)),
	};
}

/**
 * What to show for `legs`, turning wherever the next goes the other way, and
 * back to the right at the end. Places are measured from where she ends up.
 */
export function legCells(legs: Leg[], unit: number): Cell[] {
	const end = wayOf(legs, unit);
	const cells: Cell[] = [];
	let x = -end.x / unit;
	let y = -end.y / unit;
	let left = false;
	const turnTo = (to: boolean) => {
		if (to === left) return;
		left = to;
		const sheet = to ? "turn-left" : "turn-right";
		for (const [cell, ms] of TURN_MS.entries())
			cells.push({ sheet, cell, x: x + HIP, y, ms });
	};
	for (const leg of legs) {
		turnTo(leg.left);
		const ahead = leg.left ? -1 : 1;
		const way = legWay(leg.gait, leg.rounds);
		// A run's cells have her hip HIP ahead of their middle, whichever way she looks.
		const shift = leg.gait === "walk" ? HIP : HIP - ahead * HIP;
		let come = 0;
		for (const [sheet, cell, forward, ms] of legSteps(leg.gait, leg.rounds)) {
			come += forward;
			cells.push({
				sheet: leg.left ? (`${sheet}-left` as Sheet) : sheet,
				cell,
				x: x + shift + ahead * come,
				y: y + (leg.dy / unit) * (come / way),
				ms,
			});
		}
		x += ahead * way;
		y += leg.dy / unit;
	}
	turnTo(false);
	return cells;
}

/** Where her shadow's middle is across in a cell, measured like the cell's own, and whether she is off the ground. */
export function shadowOf({ sheet, cell, x }: Cell) {
	const [gait, way] = sheet.split("-") as [keyof typeof FEET, string?];
	const ahead = gait === "turn" && cell >= TURNED ? FEET.stop : FEET[gait];
	return {
		x: x + (way === "left" ? -ahead : ahead),
		// The 5th, 6th, 11th and 12th cell of the run (art/characters/brom-fox/setting.md).
		air: gait === "run" && cell % 6 > 3,
	};
}

/** One lap (FOX-294): out over the right edge, in over the left, brake at her place. */
export function lapCells({ page, box, unit }: Room): Cell[] {
	const width = 256 * unit;
	const x = box.x - (width - box.width) / 2; // the cell's
	const stride = STRIDE * unit;
	const out = Math.ceil((page.width - x) / stride);
	const back = Math.ceil((x + width - BRAKE_WAY * unit) / stride + 1);
	// Whole rounds, so that the brake always follows the run's last cell; the
	// strides too many are made off the page.
	const rounds = Math.ceil((out + back) / 12);
	const way = legWay("run", rounds);
	// Until she is out she is that much further on: she starts at her place.
	return legCells([leg("run", rounds, 0)], unit).map((c, i) =>
		i < 12 * rounds - back ? { ...c, x: c.x + way } : c,
	);
}

const pick = <T>(all: T[], random: () => number): T | undefined =>
	all[Math.floor(random() * all.length)];

const between = (from: number, to: number, random: () => number) =>
	from + random() * (to - from);

/** Every number of rounds that keeps her on the page, to the left negative. */
function roundsIn({ page, box, unit }: Room, gait: Leg["gait"]): number[] {
	const all: number[] = [];
	for (const [side, space] of [
		[-1, box.x],
		[1, page.width - box.width - box.x],
	])
		for (let n = 1; legWay(gait, n) * unit <= space; n++) all.push(side * n);
	return all;
}

const leg = (gait: Leg["gait"], rounds: number, dy: number): Leg => ({
	gait,
	left: rounds < 0,
	rounds: Math.abs(rounds),
	dy,
});

/**
 * A walk to a place picked at random from all she can stop at: straight there,
 * or, when that would be too steep, first past it or the other way and back.
 */
export function stroll(room: Room, random: () => number): Leg[] | undefined {
	const { page, box, unit } = room;
	const round = legWay("walk", 1) * unit;
	const columns = roundsIn(room, "walk");
	const routes = [0, ...columns].flatMap((to): Leg[][] => {
		const dy = between(0, page.height - box.height, random) - box.y;
		if (Math.hypot(to * round, dy) < FAR_ENOUGH) return [];
		const needed = Math.ceil(Math.abs(dy) / (SLOPE * round));
		if (to && Math.abs(to) >= needed) return [[leg("walk", to, dy)]];
		const [route] = columns
			.map((via) => ({ via, all: Math.abs(via) + Math.abs(to - via) }))
			.filter(({ via, all }) => via !== to && all >= needed)
			.sort((a, b) => a.all - b.all);
		if (!route) return [];
		const { via, all } = route;
		return [
			[via, to - via].map((n) => leg("walk", n, (dy * Math.abs(n)) / all)),
		];
	});
	return pick(routes, random);
}

/** From `mouse` to the nearest edge of her box, px; 0 inside it. */
export function distance(box: Room["box"], mouse: Point): number {
	return Math.hypot(
		Math.max(box.x - mouse.x, 0, mouse.x - box.x - box.width),
		Math.max(box.y - mouse.y, 0, mouse.y - box.y - box.height),
	);
}

/**
 * Straight to a place that is not near the mouse, in the first of `gaits` there
 * is room for; past the mouse only when no gait takes her away from it.
 */
export function flee(
	room: Room,
	mouse: Point,
	gaits: Leg["gait"][],
	random: () => number,
): Leg[] | undefined {
	const { page, box, unit } = room;
	const clear = (gait: Leg["gait"]) =>
		roundsIn(room, gait).flatMap((n) => {
			const steepest = SLOPE * legWay(gait, Math.abs(n)) * unit;
			const legs = [
				leg(
					gait,
					n,
					between(
						Math.max(-steepest, -box.y),
						Math.min(steepest, page.height - box.height - box.y),
						random,
					),
				),
			];
			const way = wayOf(legs, unit);
			const there = { ...box, x: box.x + way.x, y: box.y + way.y };
			return distance(there, mouse) > NEAR ? [legs] : [];
		});
	// On her, above or below, it is on neither side.
	const past = ([{ left }]: Leg[]) =>
		left ? mouse.x < box.x : mouse.x > box.x + box.width;
	const all = gaits.map(clear);
	const away = all.map((ways) => ways.filter((legs) => !past(legs)));
	return pick([...away, ...all].find((ways) => ways.length) ?? [], random);
}

/** Px a ms from which the mouse comes suddenly, and how long that counts: a hand slows down before it arrives. */
const SUDDEN = { speed: 3, ms: 200 };

/** Where the mouse is, and whether it came there suddenly. */
export class Mouse {
	at?: Point;
	#time = 0;
	#fastAt = -Infinity;

	/** `time` and `now` are `performance.now()`'s, as an event's timeStamp is. */
	moved(to: Point, time: number) {
		if (this.at) {
			// The page hears of it once a frame, and not at all while it rests.
			const ms = Math.min(Math.max(time - this.#time, 8), 16);
			const way = Math.hypot(to.x - this.at.x, to.y - this.at.y);
			if (way / ms > SUDDEN.speed) this.#fastAt = time;
		}
		this.at = to;
		this.#time = time;
	}

	/** Out of the page: she need not mind it. */
	left() {
		this.at = undefined;
	}

	sudden(now: number) {
		return now - this.#fastAt < SUDDEN.ms;
	}
}
