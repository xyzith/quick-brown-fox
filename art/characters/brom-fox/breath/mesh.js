// The mesh over done.webp (560x800): which part of the picture follows which number of keys.js, and the drawing of
// a bent mesh. All places are pixels of done.webp, y down. Between two parts the mesh stretches, so those stretches
// lie where the picture is plain: the collar, the strip between the arms and the skirt's waist seam, the jacket below
// the elbows, the inside of the tail. Everything else is moved as it is.
const STEP = 2; // px between the mesh's nodes

/** The head, hair and ears end above this line, the shoulders begin below the second one. */
const NECK = [219.5, 240];
/** The shoulders' number holds down to the first line, the arms' from the second on. */
const CHEST = [250, 298];
/** The lower outline of the crossed arms (x, y): all above it moves. */
const ARMS = [[250, 336], [256, 346], [266, 357], [276, 364.5], [285, 364.5], [296, 361], [310, 356], [322, 350.5], [326, 350.5], [337, 354], [348, 355], [360, 355], [372, 353], [384, 348], [389, 334]];
/** Below this line nothing moves: the hem of the jacket at both sides, the seam of the skirt's waistband between. */
const STILL = [[276, 412], [284, 404], [291, 385], [299, 366.5], [347, 366.5], [356, 385], [362, 404], [368, 412]];
/** The middle of the chest and how far out `wide` is reached. */
const MIDDLE = 313, HALF = 75;
/** The tail turns around its root, the more the nearer to the tip. */
const TAIL = { root: [250, 440], from: 445, tip: 604 };
/** Right of this line (y, x) is no tail: the skirt's side and hem, then the leg. The turn fades out over the third number's px before it. */
const BESIDE = [[425, 235, 8], [464, 223, 8], [476, 244, 8], [482, 253, 8], [498, 254, 2], [515, 257, 5], [532, 261, 10], [564, 265, 12], [590, 263, 12], [610, 260, 12]];
/** Under the tip the picture is still again. */
const UNDER = [606, 622];
/** What a tilting head turns around. */
const NAPE = [290, 219];

export const clamp = (v) => Math.min(1, Math.max(0, v));
export const smooth = (a, b, v) => { const t = clamp((v - a) / (b - a)); return t * t * (3 - 2 * t); };
export const mix = (a, b, t) => a + (b - a) * t;
/** The value at `at` on a line of [at, value, …] points; flat past its ends. */
export const along = (line, at, k = 1) => {
	if (at <= line[0][0]) return line[0][k];
	const i = line.findIndex((p) => p[0] >= at);
	if (i < 0) return line[line.length - 1][k];
	const [a, b] = [line[i - 1], line[i]];
	return mix(a[k], b[k], (at - a[0]) / (b[0] - a[0]));
};

/** How far the point (x, y) of the picture moves in cell `k`: [right, down]. */
function move(k, x, y) {
	if (y > 440 || x < 230) {
		const beside = clamp((along(BESIDE, y) - x) / along(BESIDE, y, 2));
		const t = clamp((y - TAIL.from + (TAIL.root[0] - x) * 0.3) / (TAIL.tip - TAIL.from));
		const a = ((k.tail * Math.PI) / 180) * t * t * beside * smooth(425, 450, y) * (1 - smooth(...UNDER, y));
		const [dx, dy] = [x - TAIL.root[0], y - TAIL.root[1]];
		if (y > 440) return [dx * (Math.cos(a) - 1) - dy * Math.sin(a), dy * (Math.cos(a) - 1) + dx * Math.sin(a)];
	}
	const top = along(ARMS, x), body = 1 - clamp((y - top) / (along(STILL, x) - top));
	const up = mix(k.chest, k.arms, smooth(...CHEST, y)) * body;
	const out = k.wide * Math.max(-1, Math.min(1, (x - MIDDLE) / HALF)) * body;
	const a = (k.tilt * Math.PI) / 180, [hx, hy] = [x - NAPE[0], y - NAPE[1]];
	const head = [hx * (Math.cos(a) - 1) - hy * Math.sin(a), hy * (Math.cos(a) - 1) + hx * Math.sin(a) - k.head];
	const below = smooth(...NECK, y);
	return [mix(head[0], out, below), mix(head[1], -up, below)];
}

/** Draws the picture (ImageData) with its mesh moved as cell `k` says, into a new ImageData of the same size. */
export const bend = (picture, k) => warp(picture, (x, y) => move(k, x, y));

/** Draws any picture with each point (x, y) of its mesh moved by `move(x, y)`: [right, down]. */
export function warp(picture, move) {
	const { width: W, height: H, data } = picture;
	const cols = Math.ceil(W / STEP) + 2, rows = Math.ceil(H / STEP) + 2;
	const mesh = new Float64Array(cols * rows * 2);
	for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) mesh.set(move(c * STEP, r * STEP), (r * cols + c) * 2);
	const at = (x, y, n) => {
		const c = Math.min(cols - 2, Math.max(0, Math.floor(x / STEP))), r = Math.min(rows - 2, Math.max(0, Math.floor(y / STEP)));
		const u = x / STEP - c, v = y / STEP - r, i = (r * cols + c) * 2 + n;
		return mix(mix(mesh[i], mesh[i + 2], u), mix(mesh[i + cols * 2], mesh[i + cols * 2 + 2], u), v);
	};
	const soft = new Float64Array(data.length); // premultiplied, or the edges would take a colour from outside
	for (let i = 0; i < data.length; i += 4) for (let n = 0; n < 4; n++) soft[i + n] = n < 3 ? (data[i + n] * data[i + 3]) / 255 : data[i + 3];
	const cubic = (t) => [((2 - t) * t - 1) * t / 2, ((3 * t - 5) * t * t + 2) / 2, (((4 - 3 * t) * t + 1) * t) / 2, ((t - 1) * t * t) / 2];
	const out = new ImageData(W, H);
	for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
		// Where in the picture this pixel comes from: the point that the mesh moves here.
		let sx = x, sy = y;
		for (let n = 0; n < 40; n++) {
			const nx = x - at(sx, sy, 0), ny = y - at(sx, sy, 1), off = Math.abs(nx - sx) + Math.abs(ny - sy);
			sx = nx; sy = ny;
			if (off < 1e-4) break;
		}
		if (Math.abs(sx - Math.round(sx)) < 1e-3) sx = Math.round(sx);
		if (Math.abs(sy - Math.round(sy)) < 1e-3) sy = Math.round(sy);
		const ix = Math.floor(sx), iy = Math.floor(sy), wx = cubic(sx - ix), wy = cubic(sy - iy), sum = [0, 0, 0, 0], o = (y * W + x) * 4;
		if (sx === ix && sy === iy) { // moved by whole pixels: the picture's own
			if (ix >= 0 && iy >= 0 && ix < W && iy < H) for (let n = 0; n < 4; n++) out.data[o + n] = data[(iy * W + ix) * 4 + n];
			continue;
		}
		for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) {
			const px = ix + i - 1, py = iy + j - 1;
			if (px < 0 || py < 0 || px >= W || py >= H) continue;
			for (let n = 0; n < 4; n++) sum[n] += soft[(py * W + px) * 4 + n] * wx[i] * wy[j];
		}
		const alpha = Math.min(255, Math.max(0, sum[3]));
		if (alpha < 0.5) continue;
		for (let n = 0; n < 3; n++) out.data[o + n] = Math.min(255, Math.max(0, (sum[n] * 255) / alpha));
		out.data[o + 3] = alpha;
	}
	return out;
}
