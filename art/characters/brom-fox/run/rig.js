// Brom Fox's rig (FOX-294): bends her drawn pieces along a skeleton and draws one frame. Runs in the browser
// (render.mjs loads it into a headless one). How it works and what to reuse: art/sprite-animation.md.
// A movement gives poses: runPose makes one from a gait, keyPose from a key written by hand (../brake/).
//
// Units: 1/4 px of a 256 px frame (the frame is 1024 wide). Angles: 0 = straight down, positive = forward (right) / toe up.
const SIZE = 1024, GROUND = 252 * 4, DEG = Math.PI / 180;
const dir = (a) => [Math.sin(a), Math.cos(a)];
/** Turns a vector by angle a (down goes to dir(a)). */
const rot = ([x, y], a) => [x * Math.cos(a) + y * Math.sin(a), -x * Math.sin(a) + y * Math.cos(a)];
const add = ([a, b], [c, d]) => [a + c, b + d];
const lerp = (a, b, t) => a + (b - a) * t;
const ease = (t) => { t = Math.min(1, Math.max(0, t)); return t * t * (3 - 2 * t); };
const wave = (p, at = 0) => Math.cos(2 * Math.PI * (p - at));
const mod1 = (p) => ((p % 1) + 1) % 1;
const smax = (a, b, k) => (a + b + Math.sqrt((a - b) ** 2 + k * k)) / 2;

/** Where each piece's joints are, in its own pixels, and its size in the frame. */
export const RIG = {
	leg: { sx: 0.55, sy: 0.55, axis: 92, hip: 35, knee: 400, ankle: 850, sole: 1015, heel: [40, 1005], ball: 228, tread: [[40, 1005], [228, 1015], [246, 1012], [257, 1003], [262, 992]], kneeBand: 105, ankleBand: 70 },
	arm: { sx: 0.40, sy: 0.295, axis: 65, shoulder: 55, elbow: 455, wrist: 865, band: 230, wristBand: 60 },
	torso: { s: 0.45, hip: [165, 560], shoulder: [100, 150], neck: [150, 15], waist: [170, 395] },
	head: { s: 0.345, neck: [290, 545] },
	// The neck goes from `root` of the torso, inside the collar, to the head's joint and on behind the jaw. wide: in
	// the frame; from, to: the rows of the drawing that are used, without the lines that close its ends; side: how much of its
	// thick outline is left out on either side.
	neck: { root: [153, 62], wide: 40, over: 26, from: 225, to: 20, side: 4 },
	// Front edge of the collar's opening in each drawing that has one: what is below it lies in front of the neck.
	collar: {
		torso: [[103, 11], [110, 17], [120, 21], [140, 27], [160, 31], [180, 33], [192, 32], [204, 27]],
		front: [[139, 13], [150, 17], [160, 19], [172, 20], [184, 19], [194, 17], [204, 13]],
		quarter: [[138, 13], [145, 18], [160, 23], [175, 26], [193, 28], [205, 27], [215, 25], [222, 21]],
	},
	skirt: { sx: 0.37, sy: 0.31, waist: [142, 430], hem: [5, 575], top: 8, bottom: 555 },
	// The tail bends along `line`, its middle from the tip to the root.
	tail: { s: 0.31, root: [815, 255], line: [[-10, 232], [120, 205], [200, 180], [280, 170], [360, 180], [440, 208], [520, 234], [600, 254], [680, 264], [740, 262], [815, 255], [860, 250]] },
	jumper: { cut: [[185, 180], [160, 611]], from: 380 },
};

/** Cubic through keys [phase, value] that loop. */
function loop(keys, p) {
	const n = keys.length, at = (i) => { const k = keys[((i % n) + n) % n]; return [k[0] + Math.floor(i / n), k[1]]; };
	p = mod1(p - keys[0][0]) + keys[0][0];
	let i = 0; while (i < n - 1 && keys[i + 1][0] <= p) i++;
	const [t0, v0] = at(i), [t1, v1] = at(i + 1), [ta, va] = at(i - 1), [tb, vb] = at(i + 2);
	const h = t1 - t0, m0 = ((v1 - va) / (t1 - ta)) * h, m1 = ((vb - v0) / (tb - t0)) * h, t = (p - t0) / h;
	return (2 * t ** 3 - 3 * t * t + 1) * v0 + (t ** 3 - 2 * t * t + t) * m0 + (3 * t * t - 2 * t ** 3) * v1 + (t ** 3 - t * t) * m1;
}

/** Centre line of a limb: per source row, the point it goes to and its angle. bends: [row, band, angle after it]. */
function spine(start, a0, sy, rows, from, bends) {
	let p = start;
	const ang = (y) => { let a = a0, prev = a0; for (const [row, band, next] of bends) { a += (next - prev) * ease((y - row) / band + 0.5); prev = next; } return a; };
	const step = 5;
	// back from the joint to the top of the piece, then down
	const up = []; let q = start;
	for (let y = from; y > 0; y -= step) { up.push([y, q, ang(y)]); q = add(q, dir(ang(y)).map((v) => -v * step * sy)); }
	up.push([from - step * up.length, q, ang(0)]);
	const out = up.reverse();
	for (let y = from + step; y <= rows + step; y += step) { p = add(p, dir(ang(y - step / 2)).map((v) => v * step * sy)); out.push([y, p, ang(y)]); }
	return out;
}
const pointAt = (line, y) => { let i = line.findIndex((r) => r[0] >= y); if (i < 1) i = 1; const [y0, p0] = line[i - 1], [y1, p1] = line[i], t = (y - y0) / (y1 - y0); return [lerp(p0[0], p1[0], t), lerp(p0[1], p1[1], t)]; };

const ballOff = (L, ft) => rot([(L.ball - L.axis) * L.sx, (L.sole - L.ankle) * L.sy], ft);
/** Thigh, shin and foot angles that put the ankle at `target`: a two-bone reach, corrected for the soft knee. */
function reach(L, hip, target, ft) {
	const A = (L.knee - L.hip) * L.sy, B = (L.ankle - L.knee) * L.sy;
	const line = (th, sh) => spine(hip, th, L.sy, 1030, L.hip, [[L.knee, L.kneeBand, sh], [L.ankle, L.ankleBand, ft]]);
	const ballOf = (ln) => add(pointAt(ln, L.sole), rot([(L.ball - L.axis) * L.sx, 0], ft));
	let goal = target, res;
	for (let n = 0; n < 12; n++) {
		const dx = goal[0] - hip[0], dy = goal[1] - hip[1], d = Math.min(Math.hypot(dx, dy), (A + B) * 0.9995), to = Math.atan2(dx, dy);
		const k = Math.acos(Math.min(1, (A * A + d * d - B * B) / (2 * A * d))), th = to + k;
		const kn = add(hip, dir(th).map((v) => v * A)), sh = Math.atan2(goal[0] - kn[0], goal[1] - kn[1]);
		res = [th, sh, ft];
		const got = ballOf(line(th, sh)), want = add(target, ballOff(L, ft));
		goal = [goal[0] + want[0] - got[0], goal[1] + want[1] - got[1]];
	}
	return res;
}

/**
 * Ankle place of a foot at angle ft that rolls on the ground from heel to toe tip without sliding, its ball coming
 * down at ballX: the lowest corner of its tread is on the ground, as far from there as the tread is long in between.
 */
function rollOn(L, ballX, ft) {
	const pts = L.tread.map(([x, y]) => [(x - L.axis) * L.sx, (y - L.ankle) * L.sy]), ball = L.tread.findIndex(([x]) => x === L.ball);
	const turned = pts.map((v) => rot(v, ft)), low = turned.reduce((best, v, i) => (v[1] > turned[best][1] ? i : best), ball);
	let x = ballX;
	for (let i = Math.min(low, ball); i < Math.max(low, ball); i++) x += Math.sign(low - ball) * Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
	return [x - turned[low][0], GROUND - turned[low][1]];
}

/** Of both feet of a pose, near then far: how high the lowest point is over the ground, and x of ball and heel. */
export function soles(R, P) {
	const L = R.leg;
	return P.legs.map(([th, sh, ft]) => {
		const ankle = pointAt(spine(P.hip, th, L.sy, 1030, L.hip, [[L.knee, L.kneeBand, sh], [L.ankle, L.ankleBand, ft]]), L.sole);
		const at = ([x, y]) => add(ankle, rot([(x - L.axis) * L.sx, (y - L.sole) * L.sy], ft));
		return { up: GROUND - Math.max(...L.tread.map((v) => at(v)[1])), ball: at([L.ball, L.sole])[0], heel: at(L.tread[0])[0] };
	});
}

/**
 * A walk's leg in the air, given by the foot's way instead of the leg's angles: so near the ground a foot placed by
 * angles goes through it. The ankle goes from where the foot left to where it lands, its lowest point G.air.lift
 * high at most (at the share `top` of the way), its angle through G.air.foot ([share, degrees]).
 */
function swingOn(L, G, p, hipAt) {
	const e = 0.0005, span = 1 - G.down, u = (p - G.down) / span;
	const ankle = (q) => rollOn(L, 512 + G.front - q * 12 * G.step, G.roll(q / G.down) * DEG)[0];
	const x0 = ankle(G.down), x1 = ankle(0), v0 = ((x0 - ankle(G.down - e)) / e) * span * G.join, v1 = ((ankle(e) - x1) / e) * span * G.join;
	const x = (2 * u ** 3 - 3 * u * u + 1) * x0 + (u ** 3 - 2 * u * u + u) * v0 + (3 * u * u - 2 * u ** 3) * x1 + (u ** 3 - u * u) * v1;
	const ks = [[0, G.roll(1)], ...G.air.foot, [1, G.roll(0)]]; let j = 0; while (j < ks.length - 2 && ks[j + 1][0] <= u) j++;
	const ft = lerp(ks[j][1], ks[j + 1][1], ease((u - ks[j][0]) / (ks[j + 1][0] - ks[j][0]))) * DEG;
	const w = u ** (Math.log(0.5) / Math.log(G.air.top)), lift = G.air.lift * Math.sin(Math.PI * w) ** 1.2;
	const low = Math.max(...L.tread.map(([x, y]) => rot([(x - L.axis) * L.sx, (y - L.ankle) * L.sy], ft)[1]));
	return reach(L, hipAt(p), [x, GROUND - lift - low], ft);
}

/** Pose of one leg: thigh, shin and foot angles that put the foot where it must be. */
function legAngles(R, G, p, hipAt) {
	const L = R.leg;
	// While the foot is down its ball stays on one spot of the ground, so in the frame it moves back by one step per frame.
	const stance = (q) => { const t = q / G.down, ft = G.roll(t) * DEG, ball = [512 + G.front - q * 12 * G.step, GROUND]; if (G.rolls) return reach(L, hipAt(q), rollOn(L, ball[0], ft), ft); const o = ballOff(L, ft); return reach(L, hipAt(q), [ball[0] - o[0], ball[1] - o[1]], ft); };
	if (p <= G.down) return stance(p);
	if (G.air) return swingOn(L, G, p, hipAt);
	const keys = [0, 1, 2].map((i) => { const e = 0.0005;
		const k0 = stance(G.down)[i] / DEG, k0b = stance(G.down - e)[i] / DEG, k1 = stance(0)[i] / DEG, k1b = stance(e)[i] / DEG;
		return { a: [G.down, k0, ((k0 - k0b) / e)], b: [1, k1, ((k1b - k1) / e)] }; });
	const val = (i) => { // Hermite through the swing keys, joined to the stance at both ends
		const ks = [keys[i].a, ...G.swing.map((k) => [k[0], i === 0 ? k[1] : i === 1 ? k[1] - k[2] : k[1] - k[2] + k[3]]), keys[i].b];
		const m = ks.map((k, j) => k[2] !== undefined && (j === 0 || j === ks.length - 1) ? k[2] * G.join : (ks[j + 1][1] - ks[j - 1][1]) / (ks[j + 1][0] - ks[j - 1][0]));
		let j = 0; while (j < ks.length - 2 && ks[j + 1][0] <= p) j++;
		const h = ks[j + 1][0] - ks[j][0], t = (p - ks[j][0]) / h;
		return ((2 * t ** 3 - 3 * t * t + 1) * ks[j][1] + (t ** 3 - 2 * t * t + t) * m[j] * h + (3 * t * t - 2 * t ** 3) * ks[j + 1][1] + (t ** 3 - t * t) * m[j + 1] * h) * DEG;
	};
	return [val(0), val(1), val(2)];
}

// ---- drawing: a piece is a texture on a mesh, so a bent limb has no seam
const spare = []; // empty layers to use again: a blurred part takes dozens
const layer = () => spare.pop() ?? new Float32Array(SIZE * SIZE * 4);
function triangle(buf, tex, [p0, p1, p2], [s0, s1, s2], shade) {
	const den = (p1[1] - p2[1]) * (p0[0] - p2[0]) + (p2[0] - p1[0]) * (p0[1] - p2[1]); if (!den) return;
	const x0 = Math.max(0, Math.floor(Math.min(p0[0], p1[0], p2[0]))), x1 = Math.min(SIZE - 1, Math.ceil(Math.max(p0[0], p1[0], p2[0])));
	const y0 = Math.max(0, Math.floor(Math.min(p0[1], p1[1], p2[1]))), y1 = Math.min(SIZE - 1, Math.ceil(Math.max(p0[1], p1[1], p2[1])));
	const { w, h, d } = tex;
	for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
		const a = ((p1[1] - p2[1]) * (x - p2[0]) + (p2[0] - p1[0]) * (y - p2[1])) / den, b = ((p2[1] - p0[1]) * (x - p2[0]) + (p0[0] - p2[0]) * (y - p2[1])) / den, c = 1 - a - b;
		if (a < -1e-6 || b < -1e-6 || c < -1e-6) continue;
		const u = a * s0[0] + b * s1[0] + c * s2[0] - 0.5, v = a * s0[1] + b * s1[1] + c * s2[1] - 0.5;
		const ui = Math.floor(u), vi = Math.floor(v); if (ui < 0 || vi < 0 || ui >= w - 1 || vi >= h - 1) continue;
		const fu = u - ui, fv = v - vi, i = (vi * w + ui) * 4, o = (y * SIZE + x) * 4;
		const f = [(1 - fu) * (1 - fv), fu * (1 - fv), (1 - fu) * fv, fu * fv], at = [i, i + 4, i + w * 4, i + w * 4 + 4];
		let al = 0; for (let k = 0; k < 4; k++) al += f[k] * d[at[k] + 3];
		if (al < buf[o + 3]) continue; // where a limb folds over itself the solid part wins
		for (let q = 0; q < 3; q++) { let s = 0; for (let k = 0; k < 4; k++) s += f[k] * d[at[k] + q]; buf[o + q] = s * shade[q]; }
		buf[o + 3] = al;
	}
}
function mesh(tex, grid, shade = [1, 1, 1]) { // grid: rows of {p: place, s: source}
	const buf = layer(), all = grid.flat().map((g) => g.p), lim = (v) => Math.min(SIZE - 1, Math.max(0, v));
	buf.box = [0, 1].map((i) => lim(Math.floor(Math.min(...all.map((p) => p[i]))))).concat([0, 1].map((i) => lim(Math.ceil(Math.max(...all.map((p) => p[i])))))); // where anything is drawn
	for (let r = 0; r + 1 < grid.length; r++) for (let c = 0; c + 1 < grid[r].length; c++) {
		const a = grid[r][c], b = grid[r][c + 1], e = grid[r + 1][c], f = grid[r + 1][c + 1];
		triangle(buf, tex, [a.p, b.p, e.p], [a.s, b.s, e.s], shade); triangle(buf, tex, [b.p, f.p, e.p], [b.s, f.s, e.s], shade);
	}
	return buf;
}
const over = (dst, src) => { for (let i = 0; i < dst.length; i += 4) { const k = 1 - src[i + 3] / 255; if (k === 1) continue; for (let q = 0; q < 4; q++) dst[i + q] = src[i + q] + dst[i + q] * k; } };
const limb = (tex, line, axis, sx, shade) => mesh(tex, line.map(([y, p, a]) => [0, tex.w].map((x) => ({ p: add(p, rot([(x - axis) * sx, 0], a)), s: [x, y] }))), shade);
const rigid = (tex, s, pivot, at, a, bend, n = 24) => { const g = [];
	for (let r = 0; r <= n; r++) { const row = []; for (let c = 0; c <= n; c++) { const x = (tex.w * c) / n, y = (tex.h * r) / n, o = bend ? bend(x, y) : [0, 0]; row.push({ p: add(at, rot([(x - pivot[0]) * s + o[0], (y - pivot[1]) * s + o[1]], a)), s: [x, y] }); } g.push(row); }
	return g; };

/**
 * Pieces as premultiplied pixels. left: the head is drawn facing left; it is turned over to fit this rig, in which
 * she always faces right, and sheet() turns the finished cells over. So only the head has to be drawn twice.
 */
export async function load(urls, left = false) {
	const T = {};
	for (const [name, url] of Object.entries(urls)) {
		const img = new Image(); img.src = url; await img.decode();
		const c = new OffscreenCanvas(img.width, img.height), g = c.getContext("2d"); if (left && name.startsWith("head")) g.setTransform(-1, 0, 0, 1, img.width, 0); g.drawImage(img, 0, 0);
		const raw = g.getImageData(0, 0, img.width, img.height).data, d = new Float32Array(raw.length);
		for (let i = 0; i < raw.length; i += 4) { const a = raw[i + 3]; for (let q = 0; q < 3; q++) d[i + q] = (raw[i + q] * a) / 255; d[i + 3] = a; }
		T[name] = { w: img.width, h: img.height, d };
	}
	T.hoodie = splitHoodie(T, RIG);
	for (const [name, edge] of Object.entries(RIG.collar)) if (T[name]) T[`${name}Collar`] = splitCollar(T[name], edge);
	return T;
}

/** A point of the torso piece in the frame. `long` stretches the body along its own axis; the head never changes. */
const onTorso = (R, { hip, lean, long }, pt) => add(hip, rot([((pt[0] - R.torso.hip[0]) * R.torso.s) / long, (pt[1] - R.torso.hip[1]) * R.torso.s * long], lean));

/**
 * How neck and head follow a body that leans further than when she stands (REST), forward or back, as shares of that
 * extra lean. neck: how far the neck turns back against it (0 = in line with the body, 1 = as upright as when she
 * stands, below 0 = further out than the body). nod: how far the head tips along with it (0 = keeps its own angle).
 */
const REST = -3 * DEG;
const FOLLOW = { forward: { neck: -0.5, nod: -0.5 }, back: { neck: 1.5, nod: -0.3 } };

/** Angle of the skirt's front (side 1) or back (-1) edge: it lies on the thigh that is out furthest. */
function skirtEdge(R, { skirtOn, skirtOff, skirtRest }, P, side) {
	const S = R.skirt, half = ((S.waist[1] - S.waist[0]) / 2) * S.sx;
	const top = add(onTorso(R, P, R.torso.waist), rot([side * half, 0], P.lean));
	const on = P.legs.map(([th]) => { const t = add(add(P.hip, dir(th).map((v) => v * skirtOn)), rot([side * skirtOff, 0], th)); return side * Math.atan2(t[0] - top[0], t[1] - top[1]); });
	const cap = 46 * DEG, a = smax(smax(on[0], on[1], 0.15), skirtRest * DEG, 0.15);
	return side * (cap - smax(cap - a, 0, 0.2)); // cloth does not follow a high knee all the way
}

/**
 * The pose of gait G at phase p. What follows the body does so later, the further out the later. twist: how far the near
 * shoulder goes with its arm, the far one the other way. rise: how much the body stretches as it goes up. The head stays
 * at the neck's end: up and down later than the body, it would pull the neck long and short like a spring. wrist:
 * [middle, swing] of the hand against the forearm, it trails behind the arm. hair, hem, hood: [middle, swing] of how far
 * tips and edges are thrown, forward and down.
 * tail: its angle at the root, hang: how much more at the tip (positive = down); tailSwing: [root, tip] of its swing;
 * tailLate: how much of the cycle the tip is behind the root (0.25 = the other way than the root).
 */
export function runPose(R, G, p) {
	const hipAt = (q) => [512 + G.x, GROUND - G.hip + G.bob * wave(2 * (q - G.low))]; // lowest at phase G.low of each step
	const body = (p) => {
		const lean = -(G.lean + G.leanSwing * wave(2 * (p - G.low))) * DEG;
		return { hip: hipAt(p), lean, long: 1, legs: [p, p + 0.5].map((q) => legAngles(R, G, mod1(q), hipAt)) };
	};
	const P = body(p), late = body(mod1(p - 0.05));
	const armsAt = (p, lean) => [p, p + 0.5].map((q) => { const s = wave(q, G.armBack), up = (G.arm[0] - G.arm[1] * s) * DEG + lean * 0.5, fore = up + (G.elbow[0] - G.elbow[1] * s) * DEG; return [up, fore, fore + (G.wrist[0] - G.wrist[1] * wave(q, G.armBack + 0.25)) * DEG]; });
	const thrown = ([mid, swing], late) => mid.map((v, i) => v + swing[i] * wave(2 * (p - G.low - late)));
	// A foot on the ground stays sharp: its leg is blurred only for as long as it has been in the air.
	const blur = G.blur && { long: G.blur, legs: [p, p + 0.5].map((q) => Math.min(G.blur, Math.max(0, mod1(q) - G.down) * 12)), at: (back) => runPose(R, { ...G, blur: 0 }, mod1(p - back / 12)) };
	return {
		...P, long: 1 - G.rise * wave(2 * (p - G.low)), farArm: G.farArm, hand: G.hand, blur,
		twist: -G.twist * wave(p, G.armBack + 0.02),
		arms: armsAt(p, P.lean),
		head: (-G.head + G.headSwing * wave(2 * (p - G.low - 0.06))) * DEG,
		hair: thrown(G.hair, 0.2),
		hood: thrown(G.hood, 0.12), hem: (t) => thrown(G.hem, 0.1 + 0.14 * t),
		tail: (t) => (G.tail + G.tailHang * t + lerp(...G.tailSwing, t) * wave(2 * (p - G.low - 0.12 - G.tailLate * t))) * DEG,
		skirt: [-1, 1].map((side) => [skirtEdge(R, G, P, side), skirtEdge(R, G, late, side)]), // at the waist, at the hem
	};
}

/**
 * The pose of a key written by hand, in degrees and frame units. hip: [x, height over the ground]. feet, near then
 * far: [ankle x, angle (toe up is positive), how high its lowest point is], or { ball, up } for a foot on the ground
 * that rolls on its sole, as in a walk (rollOn). arms, near then far: [upper arm, fore-
 * arm, hand (the forearm's when left out)]. head: positive = chin up. hair, hem (the coat's), hood: how far they are thrown
 * forward and down. tail: angles from root to tip, evenly spread, 0 = straight back, positive = up. skirt: how far the
 * hem is thrown forward. twist: how far the near shoulder is forward. hand: the piece for the arms, when not the fist's.
 */
export function keyPose(R, K) {
	const L = R.leg, hip = [K.hip[0], GROUND - K.hip[1]];
	const legs = K.feet.map((foot) => {
		if (foot.ball) return reach(L, hip, rollOn(L, foot.ball, foot.up * DEG), foot.up * DEG);
		const [x, up, lift] = foot;
		const low = Math.max(...[L.heel, [L.ball, L.sole]].map(([x, y]) => rot([(x - L.axis) * L.sx, (y - L.ankle) * L.sy], up * DEG)[1]));
		return reach(L, hip, [x, GROUND - lift - low], up * DEG);
	});
	const P = { hip, lean: -K.lean * DEG, long: K.long, legs };
	return {
		...P,
		arms: K.arms.map(([u, f, w = f]) => [u, f, w].map((v) => v * DEG)), hand: K.hand, twist: K.twist ?? 0, hood: K.hood ?? [0, 0], hem: () => K.hem ?? [0, 0],
		head: K.head * DEG, hair: K.hair, tail: tailOf(K.tail),
		skirt: [-1, 1].map((side) => { const a = skirtEdge(R, K, P, side); return [a, a + K.skirt * DEG]; }),
	};
}

/** A tail through these angles, from root to tip, evenly spread; positive = up. */
export const tailOf = (angles) => (t) => {
	const n = angles.length - 1, at = (i) => angles[Math.min(n, Math.max(0, i))], i = Math.min(n - 1, Math.floor(t * n)), f = t * n - i;
	const m0 = (at(i + 1) - at(i - 1)) / 2, m1 = (at(i + 2) - at(i)) / 2;
	return -((2 * f ** 3 - 3 * f * f + 1) * at(i) + (f ** 3 - 2 * f * f + f) * m0 + (3 * f * f - 2 * f ** 3) * at(i + 1) + (f ** 3 - f * f) * m1) * DEG;
};

/**
 * The tail's angles at time ms when its root goes through `keys` ([ms, degrees up]) and the tip does the same `late` ms
 * after it, `more` times as far from `rest` ([root, tip]).
 */
export const dragged = ({ keys, late, more, rest }, ms, n = 8) => Array.from({ length: n + 1 }, (_, k) => {
	const t = k / n, at = Math.min(keys.at(-1)[0], Math.max(keys[0][0], ms - late * t));
	const i = Math.max(1, keys.findIndex(([q]) => q >= at)), [a, b] = [keys[i - 1], keys[i]], [z, y] = [keys[Math.max(0, i - 2)], keys[Math.min(keys.length - 1, i + 1)]];
	const h = b[0] - a[0], f = (at - a[0]) / h, m0 = ((b[1] - z[1]) / (b[0] - z[0])) * h, m1 = ((y[1] - a[1]) / (y[0] - a[0])) * h;
	const v = (2 * f ** 3 - 3 * f * f + 1) * a[1] + (f ** 3 - 2 * f * f + f) * m0 + (3 * f * f - 2 * f ** 3) * b[1] + (f ** 3 - f * f) * m1;
	return lerp(...rest, t) + (v - rest[0]) * lerp(1, more, t);
});

/**
 * Pose P with its arms, body, head, hair and tail on the way (t: 0 to 1) to those of pose Q, such as a cell of the walk.
 * tip: the same share for the tail's tip.
 */
export function mixPose(P, Q, t, tip = t) {
	const at = (a, b) => (Array.isArray(a) ? a.map((v, i) => at(v, b[i])) : lerp(a, b, t));
	return { ...P, arms: at(P.arms, Q.arms), head: at(P.head, Q.head), hair: at(P.hair, Q.hair), long: at(P.long, Q.long), twist: at(P.twist, Q.twist), hood: at(P.hood, Q.hood), hem: (x) => at(P.hem(x), Q.hem(x)), tail: (x) => lerp(P.tail(x), Q.tail(x), lerp(t, tip, x)), farArm: at(P.farArm ?? FAR_ARM, Q.farArm ?? FAR_ARM) };
}

/**
 * Pose P with motion blur, when it was made by hand: its arms and tail come from where they are in the pose `before`,
 * and so does a leg whose foot is in the air (`air`, near then far). long: how much of the way between the two is blurred.
 */
export function blurFrom(before, P, long, air) {
	const mix = (a, b, t) => a.map((v, i) => v.map((x, j) => lerp(x, b[i][j], t)));
	return { ...P, blur: { long, legs: air.map((up) => (up ? long : 0)), at: (t) => ({ ...P, legs: mix(P.legs, before.legs, t), arms: mix(P.arms, before.arms, t), tail: (x) => lerp(P.tail(x), before.tail(x), t) }) } };
}

/**
 * How much of the hair's throw a point of the side heads takes: the face, up to its jaw line, stays as drawn, only the
 * hair behind and in front of it moves, the thin lock in front less than half as far, or it is drawn out to a thread.
 */
const sideHair = (x, y) => {
	const jaw = 500 - Math.max(0, y - 455) * 1.05;
	return x > jaw ? 0.45 * ease((x - jaw) / 90) : 0.8 * ease((325 - x) / 170);
};

/**
 * How far a point of the torso piece is from where it was drawn, before the body leans: the shoulder turns with the arm
 * and takes most of the hood along, the hood bounces, the coat's back hem flies.
 */
function coat({ twist, hood, hem }, x, y) {
	const turn = twist * lerp(ease((y - 50) / 90), 1, 0.6 * ease((120 - x) / 80)) * ease((520 - y) / 330) * ease((310 - x) / 140);
	const bump = Math.exp(-(((x - 40) / 55) ** 2) - ((y - 78) / 45) ** 2);
	const t = Math.max(0, (y - 390) / 220), out = t ** 1.5 * (x < 175 ? lerp(1, 0.4, x / 175) : 0.4 * ease((235 - x) / 60)), fly = hem(t);
	return [turn + bump * hood[0] + out * fly[0], bump * hood[1] + out * fly[1]];
}

/**
 * The tail as a mesh with its root at `at`: bent along its middle by the angles Q.tail (0 = root, 1 = tip), so that it
 * is as thick as drawn everywhere. Q.tailWide: its length across the picture against its real one, by place.
 */
function tailGrid({ s, root, line }, tex, at, Q) {
	const mid = (x) => { const i = Math.max(1, line.findIndex(([q]) => q >= x)), [a, b] = [line[i - 1], line[i]]; return lerp(a[1], b[1], (x - a[0]) / (b[0] - a[0])); };
	const place = (x) => Math.min(1, Math.max(0, (root[0] - x) / root[0])), wide = Q.tailWide ?? (() => 1);
	const column = (x, p) => Array.from({ length: 13 }, (_, r) => { const y = (tex.h * r) / 12; return { p: add(p, rot([0, (y - mid(x)) * s], Q.tail(place(x)))), s: [x, y] }; });
	const walk = (to) => { const out = [], n = Math.ceil(Math.abs(to - root[0]) / 12); let p = at;
		for (let i = 1; i <= n; i++) { const [a, b] = [i - 1, i].map((k) => lerp(root[0], to, k / n)), t = place((a + b) / 2); p = add(p, rot([(b - a) * s * wide(t), (mid(b) - mid(a)) * s], Q.tail(t))); out.push(column(b, p)); }
		return out; };
	const grid = [...walk(0).reverse(), column(root[0], at), ...walk(tex.w)];
	return grid[0].map((_, r) => grid.map((c) => c[r]));
}

/** What is on her far side is one step darker. */
const FAR = [0.76, 0.74, 0.73];
/** Where the far shoulder is, from the near one. */
const FAR_ARM = [38, -2];

/**
 * P.figure, for a turn: she is seen from the front or half from it, and a drawing of her whole body in one piece,
 * without head and tail, stands in for the pieces. piece: its name; at: x of its middle, which keeps its place; high:
 * from its soles to the top of its collar, in the frame; head: the same to the head's joint; wide: how wide, against the drawing.
 */
function draw(T, R, P) {
	const { hip, lean, long } = P, out = layer();
	const armPiece = T[P.hand ?? "arm"];
	const armLine = (Q, i, off) => { const A = R.arm, [u, f, w] = Q.arms[i], turn = rot([(i ? -1 : 1) * (Q.twist ?? 0), 0], lean); return spine(add(add(onTorso(R, P, R.torso.shoulder), off), turn), u, A.sy, armPiece.h, A.shoulder, [[A.elbow, A.band, f], [A.wrist, A.wristBand, w]]); };
	const legLine = (Q, i) => { const L = R.leg, [th, sh, ft] = Q.legs[i]; return spine(hip, th, L.sy, T.leg.h, L.hip, [[L.knee, L.kneeBand, sh], [L.ankle, L.ankleBand, ft]]); };
	/**
	 * Draws a moving part, with motion blur when the pose has one (P.blur). part(Q) draws it as in pose Q, at(back) is
	 * the pose `back` earlier, `room` how far back the blur goes. As by a shutter that opens and closes softly, but
	 * thicker than a plain average, so that the ground does not show through a fast near foot until it looks like the
	 * far one. Fewer than 90 pictures per cell of blur leave stripes.
	 */
	const moving = (part, room = P.blur?.long) => {
		if (!room) return over(out, part(P));
		const n = Math.ceil(room * 90), sum = layer(); let all = 0;
		for (let j = 0; j < n; j++) {
			const w = Math.exp(-(((2 * j + 1) / n - 1) ** 2) * 4), one = part(P.blur.at(((j + 0.5) / n) * room)), [x0, y0, x1, y1] = one.box; all += w;
			for (let y = y0; y <= y1; y++) for (let q = (y * SIZE + x0) * 4, end = (y * SIZE + x1 + 1) * 4; q < end; q++) sum[q] += one[q] * w;
			spare.push(one.fill(0, y0 * SIZE * 4, (y1 + 1) * SIZE * 4));
		}
		for (let q = 0; q < sum.length; q += 4) {
			const al = sum[q + 3] / all / 255; if (!al) continue;
			const k = (1 - (1 - Math.min(1, al)) ** 4) / al / all;
			for (let c = 0; c < 4; c++) sum[q + c] *= k;
		}
		over(out, sum);
	};
	const arm = (i, off, shade) => moving((Q) => limb(armPiece, armLine(Q, i, off), R.arm.axis, R.arm.sx, shade));
	const leg = (i, shade) => moving((Q) => limb(T.leg, legLine(Q, i), R.leg.axis, R.leg.sx, shade), P.blur?.legs[i]);
	// far arm, tail, far leg, near leg
	if (!P.figure) arm(1, P.farArm ?? FAR_ARM, FAR);
	moving((Q) => mesh(T.tail, tailGrid(R.tail, T.tail, P.tailAt ?? add(hip, rot([-38, -28], lean)), Q)));
	/** The neck, bent evenly from the angle of its root to the head's joint nk, and a little further behind the jaw. */
	const neckOn = (root, a, nk) => {
		const N = R.neck, d = [nk[0] - root[0], nk[1] - root[1]], long = Math.hypot(...d), end = Math.atan2(-d[0], -d[1]), rows = [], n = 12, all = long + N.over;
		let p = root;
		for (let i = 0; i <= n; i++) {
			const t = i / n, q = lerp(a, 2 * end - a, Math.min(1, (t * all) / long));
			rows.push([-1, 1].map((side) => ({ p: add(p, rot([(side * N.wide) / 2, 0], q)), s: [side < 0 ? N.side : T.neck.w - N.side, lerp(N.from, N.to, t)] })));
			p = add(p, dir(q).map((v) => (-v * all) / n));
		}
		over(out, mesh(T.neck, rows));
	};
	const headOn = (nk, nod) => moving((Q) => mesh(T.head, rigid(T.head, R.head.s, R.head.neck, nk, Q.head + nod, (x, y) => { const t = Math.max(0, (y - 330) / 270), side = (P.hairSide ?? sideHair)(x, y); return Q.hair.map((v) => t * t * side * v); }, 60)), P.blur?.head ?? 0);
	if (P.figure) {
		const { piece, at, high, wide } = P.figure, F = T[piece], s = high / F.h;
		over(out, mesh(F, [0, F.h].map((y) => [0, F.w].map((x) => ({ p: [at + (x - F.w / 2) * s * wide, GROUND + (y - F.h) * s], s: [x, y] })))));
		const s2 = [s * wide, s], pt = ([x, y]) => [at + (x - F.w / 2) * s2[0], GROUND + (y - F.h) * s2[1]], edge = R.collar[piece];
		const mid = (edge[0][0] + edge.at(-1)[0]) / 2, nk = [at, GROUND - P.figure.head];
		neckOn(pt([mid, edge[0][1] + 50]), 0, nk);
		over(out, mesh(T[`${piece}Collar`], [0, F.h].map((y) => [0, F.w].map((x) => ({ p: pt([x, y]), s: [x, y] })))));
		headOn(nk, 0);
		return out;
	}
	leg(1, FAR); leg(0, [1, 1, 1]);
	// torso, then the skirt over the jumper, then the hoodie again over the skirt
	const tg = rigid(T.torso, R.torso.s, R.torso.hip, hip, lean, (x, y) => add([(x - R.torso.hip[0]) * R.torso.s * (1 / long - 1), (y - R.torso.hip[1]) * R.torso.s * (long - 1)], coat(P, x, y)), 48), body = mesh(T.torso, tg);
	over(out, body);
	const S = R.skirt, W = onTorso(R, P, R.torso.waist), half = ((S.waist[1] - S.waist[0]) / 2) * S.sx, len2 = (S.bottom - S.top) * S.sy;
	const [aB, aF] = P.skirt, grid = [], nv = 14, nu = 20;
	for (let r = 0; r <= nv; r++) { const v = r / nv, row = [];
		for (let c = 0; c <= nu; c++) { const u = c / nu, a = (k) => lerp(aB[k], aF[k], u);
			let q = add(W, rot([(u * 2 - 1) * half, 0], lean)); const m = 10;
			for (let j = 0; j < m; j++) { const t = ((j + 0.5) / m) * v; q = add(q, dir(lerp(a(0), a(1), t)).map((z) => (z * len2 * v) / m)); }
			const l = lerp(S.waist[0], S.hem[0], v), rr = lerp(S.waist[1], S.hem[1], v);
			row.push({ p: q, s: [lerp(l, rr, u), lerp(S.top, S.bottom, v)] }); }
		// a margin outside both edges keeps the outline whole
		const e0 = row[0], e1 = row[1], f0 = row[nu], f1 = row[nu - 1];
		row.unshift({ p: [2 * e0.p[0] - e1.p[0], 2 * e0.p[1] - e1.p[1]], s: [2 * e0.s[0] - e1.s[0], e0.s[1]] });
		row.push({ p: [2 * f0.p[0] - f1.p[0], 2 * f0.p[1] - f1.p[1]], s: [2 * f0.s[0] - f1.s[0], f0.s[1]] });
		grid.push(row); }
	const ext = (a, b) => a.map((q, i) => ({ p: [2 * q.p[0] - b[i].p[0], 2 * q.p[1] - b[i].p[1]], s: [2 * q.s[0] - b[i].s[0], 2 * q.s[1] - b[i].s[1]] }));
	grid.push(ext(grid[nv], grid[nv - 1]));
	over(out, mesh(T.skirt, grid));
	over(out, mesh(T.hoodie, tg));
	const extra = lean - REST, F = extra < 0 ? FOLLOW.forward : FOLLOW.back, root = onTorso(R, P, R.neck.root);
	const top = onTorso(R, P, R.torso.neck), nk = add(root, rot([top[0] - root[0], top[1] - root[1]], -extra * F.neck));
	neckOn(root, lean, nk);
	over(out, mesh(T.torsoCollar, tg));
	headOn(nk, extra * F.nod);
	arm(0, [0, 0], [1, 1, 1]);
	return out;
}

/** The cells side by side; for a head that faces left (load) each one is turned over. */
export function sheet(cells, left = false) {
	const wide = cells[0].width, c = new OffscreenCanvas(cells.length * wide, cells[0].height), g = c.getContext("2d");
	cells.forEach((cell, k) => { g.setTransform(left ? -1 : 1, 0, 0, 1, (left ? k + 1 : k) * wide, 0); g.drawImage(cell, 0, 0); });
	return c;
}

/** One frame, `cols` px square (1024 / cols whole): each pixel a box of the big drawing, straight alpha. */
export function frame(T, R, P, cols) {
	const buf = draw(T, R, P), k = SIZE / cols, img = new ImageData(cols, cols);
	for (let y = 0; y < cols; y++) for (let x = 0; x < cols; x++) { const s = [0, 0, 0, 0];
		for (let a = 0; a < k; a++) for (let b = 0; b < k; b++) { const i = ((y * k + a) * SIZE + x * k + b) * 4; for (let q = 0; q < 4; q++) s[q] += buf[i + q]; }
		const o = (y * cols + x) * 4, al = s[3]; for (let q = 0; q < 3; q++) img.data[o + q] = al ? (s[q] / al) * 255 : 0; img.data[o + 3] = al / (k * k); }
	return img;
}

/** The collar's front alone: what of the drawing is below the front edge of its opening, between that edge's ends. */
function splitCollar({ w, h, d }, edge) {
	const o = new Float32Array(d.length), [x0] = edge[0], [x1] = edge.at(-1);
	for (let x = x0; x <= x1; x++) {
		const i = Math.max(1, edge.findIndex(([q]) => q >= x)), [a, b] = [edge[i - 1], edge[i]], top = lerp(a[1], b[1], (x - a[0]) / (b[0] - a[0])) - 1.5;
		for (let y = Math.ceil(top); y < 90; y++) for (let q = (y * w + x) * 4, n = 0; n < 4; n++) o[q + n] = d[q + n];
	}
	return { w, h, d: o };
}

/** The hoodie alone, below the waist: the torso without its jumper. It is drawn again over the skirt. */
function splitHoodie(T, R) {
	const { w, h, d } = T.torso, o = new Float32Array(d), [[x0, y0], [x1, y1]] = R.jumper.cut;
	for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (y < R.jumper.from || x > lerp(x0, x1, (y - y0) / (y1 - y0)) + 2) for (let q = 0; q < 4; q++) o[(y * w + x) * 4 + q] = 0;
	return { w, h, d: o };
}
