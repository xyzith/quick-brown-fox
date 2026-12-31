// How the loops move her: the tail along its own line, the bent arm, the upper body. Places are pixels of a cell, y down.
import { clamp, mix, smooth } from "../breath/mesh.js";

const RAD = Math.PI / 180;
export const turn = (deg, dx, dy) => { const a = deg * RAD; return [dx * (Math.cos(a) - 1) - dy * Math.sin(a), dy * (Math.cos(a) - 1) + dx * Math.sin(a)]; };

/** Where each standing tail runs, from the root (inside the skirt) to the tip. */
export const TAILS = {
	rest: [[238, 428], [222, 452], [213, 482], [208, 520], [206, 558], [215, 604]],
	ask: [[208, 394], [191, 422], [181, 452], [176, 490], [176, 530], [193, 578]],
	work: [[240, 456], [205, 484], [165, 486], [125, 496], [98, 528], [107, 580]],
};

/**
 * The tail bends like a rope that is held at its root: at the share s of its length it is turned by
 * deg * s * sin(phase - lag * s), so the tip comes `lag` (radians) later than the root and the line is an S while
 * it swings back. bias: degrees it is turned at the tip all the time. Clockwise is positive.
 */
export function tail(line, { deg, lag, phase, bias = 0 }) {
	const N = 60, pts = [], lens = [0];
	for (let i = 1; i < line.length; i++) lens.push(lens[i - 1] + Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]));
	const L = lens[lens.length - 1];
	for (let n = 0; n <= N; n++) { // even steps on a smooth curve through the points
		const at = (n / N) * L; let i = 1; while (i < line.length - 1 && lens[i] < at) i++;
		const t = (at - lens[i - 1]) / (lens[i] - lens[i - 1]), p = [i - 2, i - 1, i, i + 1].map((k) => line[Math.min(line.length - 1, Math.max(0, k))]);
		pts.push([0, 1].map((k) => 0.5 * (2 * p[1][k] + (p[2][k] - p[0][k]) * t + (2 * p[0][k] - 5 * p[1][k] + 4 * p[2][k] - p[3][k]) * t * t + (3 * p[1][k] - p[0][k] - 3 * p[2][k] + p[3][k]) * t ** 3)));
	}
	const HOLD = 0.12; // so much of it, under the skirt, does not turn at all
	const angle = (s) => { const u = clamp((s - HOLD) / (1 - HOLD)); return u * (deg * Math.sin(phase - lag * u) + bias); };
	const to = [pts[0]];
	for (let n = 1; n <= N; n++) { const d = [pts[n][0] - pts[n - 1][0], pts[n][1] - pts[n - 1][1]], m = turn(angle((n - 0.5) / N), ...d); to.push([to[n - 1][0] + d[0] + m[0], to[n - 1][1] + d[1] + m[1]]); }
	return (x, y) => {
		let sum = 0, dx = 0, dy = 0, best = Infinity;
		const ds = pts.map((p) => { const d = Math.hypot(x - p[0], y - p[1]); best = Math.min(best, d); return d; });
		for (let n = 0; n <= N; n++) { // near points of the line carry the pixel; softly, or the inner side of a bend would fold
			const w = Math.exp(-((ds[n] - best) / 7)); if (w < 1e-4) continue;
			const m = turn(angle(n / N), x - pts[n][0], y - pts[n][1]);
			sum += w; dx += w * (to[n][0] - pts[n][0] + m[0]); dy += w * (to[n][1] - pts[n][1] + m[1]);
		}
		return [dx / sum, dy / sum];
	};
}

/**
 * Upper body: chest px up, out px to either side, lean px to the right, head px up and turned by tilt degrees around the nape, hair
 * tips a further hair px to the right. side: px the head
 * alone goes to the right. rib: a breath of the chest alone, px up at its middle and a third of that out to the sides; the neck,
 * the head and all below the ribs stay where they are. B says where these are in a picture, and right of which x (until) the chest leaves everything where it is.
 */
export const BODIES = {
	rest: { nape: [290, 219], neck: [219.5, 240], chest: [262, 346], mid: 300, half: 70, hair: [165, 225], face: [262, 332], ribs: [238, 284, 346] },
	work: { nape: [281, 217], neck: [217, 238], chest: [262, 338], mid: 285, half: 70, hair: [165, 222], face: [250, 324], until: [345, 375], ribs: [236, 280, 338] },
	ask: { nape: [318, 256], neck: [246, 272], chest: [290, 384], mid: 320, half: 70, hair: [200, 262], face: [284, 372] },
};
export const body = (B, { chest = 0, wide = 0, lean = 0, head = 0, tilt = 0, hair = 0, side = 0, rib = 0 }) => (x, y) => {
	const hold = (1 - smooth(...B.chest, y)) * (B.until ? 1 - smooth(...B.until, x) : 1), below = smooth(...B.neck, y);
	if (y >= B.chest[1]) return [0, 0];
	const [dx, dy] = turn(tilt, x - B.nape[0], y - B.nape[1]);
	const tips = hair * smooth(...B.hair, y) * (1 - smooth(B.face[0] - 18, B.face[0], x) + smooth(B.face[1] - 8, B.face[1] + 8, x));
	const out = Math.max(-1, Math.min(1, (x - B.mid) / B.half)), air = rib && rib * smooth(B.ribs[0], B.ribs[1], y) * (1 - smooth(B.ribs[1], B.ribs[2], y)) * (B.until ? 1 - smooth(...B.until, x) : 1);
	return [mix(dx + lean + side + tips, (lean + wide * out) * hold, below) + (air * out) / 3, mix(dy - head, -chest * hold, below) - air];
};

/** How the drawings of her head lie on the standing one: turned by degrees around the nape, then right, down. */
const HEADS = { bare: [0, 0, 0], "mid-head": [8.625, 2.438, -2.531], "yawn-head": [0.375, 1.219, 7.219] };
/** The state b of a head drawn as `from`, for the drawing `to`: both then lie on the same place. */
export function headAs(b, from, to) {
	const spin = (deg, [x, y]) => { const [dx, dy] = turn(deg, x, y); return [x + dx, y + dy]; }, [f, t] = [HEADS[from], HEADS[to]];
	const stand = b.tilt - f[0], a = spin(stand, f.slice(1)), c = spin(stand, t.slice(1));
	return { ...b, tilt: stand + t[0], side: (b.side ?? 0) - a[0] + c[0], head: b.head + a[1] - c[1] };
}

/** The same spots of her in the typing drawing and in the one that looks at the viewer: [x, y there, x, y here]. */
const LOOK = [
	[232.2, 75, 224.5, 78.7], [236.2, 85.3, 229, 89.2], [257.2, 113.3, 249.5, 111.5], [237.7, 132.8, 233.3, 131.3], [225.5, 111.7, 221.7, 111.7], [266.3, 102.5, 261.2, 103.7],
	[280, 101, 278.3, 99.5], [304.2, 107.7, 302.2, 103.7], [343.7, 86, 340, 78.7], [338.8, 95.3, 335.3, 88.3], [319.2, 117.5, 315, 111.5], [329.7, 129.7, 329.7, 128.7],
	[333.3, 137, 334.7, 138], [344, 175, 346, 178.3], [336.7, 200.5, 339.5, 199.3], [338.3, 183, 340.8, 181.3], [326.5, 220.5, 330.3, 217.2], [312.8, 225.3, 313.3, 225],
	[303.3, 225, 306.2, 223.7], [205.5, 175.8, 214.5, 180.8], [215, 150, 221.7, 155], [212.5, 192.5, 221.7, 199.7], [212.8, 170.3, 220.8, 178.7], [220.5, 206.3, 229.5, 213.3],
	[231.3, 212.5, 239.7, 220.3], [241.7, 216.7, 250, 220.3], [236.7, 175, 230.5, 171.7], [243, 145, 237.2, 141.7], [242, 182.5, 236.3, 185.3], [243, 200, 238.3, 200.8],
	[269.2, 156.7, 257, 153.3], [265.8, 176.7, 254.5, 173.3], [267.5, 192.5, 257.8, 193], [290.8, 170.8, 278.7, 168.3], [282, 188.3, 272.8, 187.5], [310.2, 146.7, 299.2, 140.8],
	[315.8, 163.3, 307.5, 159.3], [318, 152.5, 308.7, 146.7], [324.2, 173.3, 320.3, 166.7], [306.2, 168.3, 296.2, 163.3], [321.7, 166.7, 315.5, 162], [302.5, 178.3, 293.8, 174.7],
	[322.5, 177.2, 320, 173], [308.8, 182.5, 303.7, 178.7], [308.3, 188.3, 303.7, 184.7], [303.2, 194.2, 287.3, 192.8], [294.7, 205, 285.8, 203.7], [291.2, 219.2, 285.3, 218.7],
	[265, 205.8, 262.5, 205.3], [314.2, 203.3, 312.5, 201.7], [248.3, 220, 259.2, 223.3], [288.7, 220.8, 298.3, 220], [210.4, 242, 221, 242], [213.6, 255.6, 222.4, 251],
	[212, 275, 217.4, 275], [212.6, 295, 216, 295], [214, 315, 215, 315], [213, 335, 213, 335], [229, 236, 235, 237.6], [266, 255, 266.4, 255.6],
	[279.4, 269, 279.4, 270.6], [280, 241.4, 289, 241.4], [290, 235, 301, 235], [260, 235, 264, 235.6], [274, 253, 277.4, 253], [284, 285, 283.2, 285],
	[284.4, 305, 283.6, 305], [274, 315.4, 273, 315.6], [289, 226.4, 299.4, 226], [315, 241, 324.4, 240.6], [327, 264, 336, 268], [338.6, 283, 340.4, 283],
	[339, 305, 338.4, 305], [301, 241, 310, 242], [310, 255, 321, 258], [331, 281, 332.4, 281], [332.6, 295, 333, 293], [230, 275, 233, 276],
	[253, 319, 253, 319], [254, 292, 255.6, 292], [222, 225, 229, 226.6], [190, 336, 190, 336], [220, 336, 220, 336], [250, 336, 250, 336],
	[280, 336, 280, 336], [310, 336, 310, 336], [340, 336, 340, 336], [370, 336, 370, 336],
];
/** Bends all smoothly so that every spot `from` comes to its `to` (a thin plate spline). */
function plate(pairs) {
	const n = pairs.length, phi = (r2) => (r2 ? r2 * Math.log(r2) : 0), M = pairs.map(([x, y, tx, ty], i) => [...pairs.map(([u, v], j) => phi((x - u) ** 2 + (y - v) ** 2) + (i === j ? 60 : 0)), 1, x, y, tx - x, ty - y]);
	for (let k = 0; k < 3; k++) M.push([...pairs.map((p) => [1, p[0], p[1]][k]), 0, 0, 0, 0, 0]);
	for (let c = 0; c < n + 3; c++) {
		let p = c; for (let r = c; r < n + 3; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
		[M[c], M[p]] = [M[p], M[c]];
		for (let r = 0; r < n + 3; r++) { const f = M[r][c] / M[c][c]; if (r !== c && f) for (let k = c; k < n + 5; k++) M[r][k] -= f * M[c][k]; }
	}
	const w = M.map((row, i) => [row[n + 3] / row[i], row[n + 4] / row[i]]);
	return (x, y) => [0, 1].map((k) => pairs.reduce((sum, [u, v], i) => sum + w[i][k] * phi((x - u) ** 2 + (y - v) ** 2), w[n][k] + w[n + 1][k] * x + w[n + 2][k] * y));
}
/** The typing drawing on its way to the look (toLook) and the look on its way back: the share s of it. Hands and laptop stay. */
const above = (bend) => (s) => (x, y) => { const low = smooth(212, 232, y), k = s * (1 - smooth(318, 334, y)) * (1 - low * smooth(340, 348, x)); return k ? bend(x, y).map((d) => d * k) : [0, 0]; };
export const toLook = above(plate(LOOK)), fromLook = above(plate(LOOK.map(([a, b, c, d]) => [c, d, a, b])));

/** The waving forearm turned around the elbow, the hand a little further around the wrist. The elbow and the upper arm stay. */
export const ELBOW = [218, 326], WRIST = [225, 280];
export const wave = (deg, hand) => (x, y) => {
	const w = 1 - smooth(296, 348, y);
	if (!w) return [0, 0];
	const [ax, ay] = turn(deg * w, x - ELBOW[0], y - ELBOW[1]);
	const v = 1 - smooth(262, 286, y); if (!v) return [ax, ay];
	const [bx, by] = turn(hand * v, x + ax - WRIST[0], y + ay - WRIST[1]);
	return [ax + bx, ay + by];
};

/** The raised lower leg turned around the knee. */
export const KNEE = [398, 398];
export const shin = (deg) => (x, y) => { const w = smooth(430, 492, y - (x - 385) * 0.35); return w ? turn(deg * w, x - KNEE[0], y - KNEE[1]) : [0, 0]; };

/** Where the straight arm of src/arm.webp lies in its picture: x of its middle, y of the shoulder, the elbow and the end of the hand. */
const ARM = { axis: 357, top: 205, elbow: 606, end: 1122 };
/**
 * That arm bent, as a band of points: `points` on a picture of the arm at `scale`, `to` in the cell. shoulder [x, y]; upper and
 * fore are the directions of the two halves in degrees (0 = down, 90 = to the left, 180 = up). flip: the other arm, to the right.
 * away (0..1): how far the forearm points away behind her, which makes it look shorter, the sleeve more than cuff and hand.
 */
export function band([sx, sy], upper, fore, { flip = false, size = 0.228, wide = 1.02, flare = 0.3, away = 0 } = {}, scale = 1) {
	const side = flip ? -1 : 1, step = 6, half = 100 * size * wide, every = 3, from = ARM.top - 90, end = ARM.end + 30;
	const dir = (deg) => [-Math.sin(deg * RAD) * side, Math.cos(deg * RAD)], at = (v) => mix(upper, fore, smooth(ARM.elbow - 75, ARM.elbow + 75, v));
	const rows = []; let q = [sx, sy]; const back = [];
	for (let v = ARM.top; v >= from; v -= step) { back.push([v, q]); const d = dir(at(v)); q = [q[0] - d[0] * step * size, q[1] - d[1] * step * size]; }
	rows.push(...back.reverse()); let p = [sx, sy];
	const long = (v) => step * size * (1 - away * (v < ARM.elbow + 10 ? 0 : v < 880 ? 0.67 : v < 985 ? 0.25 : 0.5));
	for (let v = ARM.top + step; v <= end; v += step) { const d = dir(at(v - step / 2)); p = [p[0] + d[0] * long(v), p[1] + d[1] * long(v)]; rows.push([v, p]); }
	const points = [], to = [], triangles = [];
	rows.filter((_, i) => i % every === 0 || i === rows.length - 1).forEach(([v, r], i) => {
		// the seam under the shoulder opens downwards as the arm goes up
		const d = dir(at(v)), n = [d[1] * half, -d[0] * half], open = 1 + flare * clamp(upper / 90) * (1 - smooth(ARM.top - 60, ARM.top + 330, v)), [l, g] = flip ? [open, 1] : [1, open];
		points.push((ARM.axis + 100) * scale, v * scale, (ARM.axis - 100) * scale, v * scale);
		to.push(r[0] + n[0] * l, r[1] + n[1] * l, r[0] - n[0] * g, r[1] - n[1] * g);
		if (i) { const k = 2 * i; triangles.push(k - 2, k - 1, k, k - 1, k + 1, k); }
	});
	return { points, to, triangles };
}
