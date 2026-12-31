// How a tail that is a piece of its own bends: along its middle line, the tip later than the root.
// Degrees are clockwise, ms are of the round (or of what plays once), places are pixels of the piece, y down.
import { clamp } from "../breath/mesh.js";

/** The pieces: the tail's middle line from its root to its tip, and the share of it at the root that never turns. */
export const TAILS = {
	"done-tail": { line: [[240, 440], [224, 456], [212, 482], [208, 515], [204, 550], [212, 603]], hold: 0.12 },
	"think-tail": { line: [[198, 442], [175, 458], [150, 480], [135, 510], [125, 545], [144, 588]], hold: 0.12 },
	"tail-right": { line: [[8, 44], [28, 50], [52, 46], [80, 45], [108, 50], [122, 68], [128, 95]], hold: 0.2 },
	"tail-left": { line: [[114, 42], [95, 42], [72, 42], [48, 52], [30, 70], [24, 92], [50, 116]], hold: 0.15 },
};

const hill = (t) => (t > 0 && t < 1 ? Math.sin(Math.PI * t) ** 2 : 0);
/**
 * Swings: at (ms it starts), ms (out and back), deg (at the tip), lag (ms the tip is later), back (the share of deg it goes to
 * the other side after it). -> the turn in degrees at the share u of the tail, at the time t. It starts and ends at 0.
 */
export const swing = (swings) => (u, t) => swings.reduce((sum, { at, ms, deg, lag, back = 0.25 }) => {
	const s = (t - at - lag * u) / ms;
	return sum + deg * u * (hill(s) - back * hill((s - 0.8) / 0.6));
}, 0);
/** How long after `at` a swing is over, tip and all. */
export const lasts = ({ ms, lag }) => 1.4 * ms + lag;

/** Bends a tail by angle(u) degrees, u the share of its length past what is held: (x, y) -> [right, down]. */
export function bend({ line, hold }, angle) {
	const N = 60, points = [], lengths = [0];
	const turned = (deg, [x, y]) => { const a = (deg * Math.PI) / 180; return [x * Math.cos(a) - y * Math.sin(a), y * Math.cos(a) + x * Math.sin(a)]; };
	for (let i = 1; i < line.length; i++) lengths.push(lengths[i - 1] + Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]));
	const total = lengths.at(-1);
	for (let n = 0; n <= N; n++) { // even steps on a smooth curve through the line's points
		const at = (n / N) * total;
		let i = 1;
		while (i < line.length - 1 && lengths[i] < at) i++;
		const t = (at - lengths[i - 1]) / (lengths[i] - lengths[i - 1]);
		const p = [i - 2, i - 1, i, i + 1].map((k) => line[Math.min(line.length - 1, Math.max(0, k))]);
		points.push([0, 1].map((k) => 0.5 * (2 * p[1][k] + (p[2][k] - p[0][k]) * t + (2 * p[0][k] - 5 * p[1][k] + 4 * p[2][k] - p[3][k]) * t * t + (3 * p[1][k] - p[0][k] - 3 * p[2][k] + p[3][k]) * t ** 3)));
	}
	const at = (n) => { const u = clamp((n / N - hold) / (1 - hold)); return u && angle(u); };
	const to = [points[0]];
	for (let n = 1; n <= N; n++) {
		const [dx, dy] = turned(at(n - 0.5), [points[n][0] - points[n - 1][0], points[n][1] - points[n - 1][1]]);
		to.push([to[n - 1][0] + dx, to[n - 1][1] + dy]);
	}
	return (x, y) => {
		const far = points.map((p) => Math.hypot(x - p[0], y - p[1])), near = Math.min(...far), sum = [0, 0, 0];
		for (let n = 0; n <= N; n++) { // the near points of the line carry it, softly, or the inner side of a bend would fold
			const share = Math.exp((near - far[n]) / 7);
			if (share < 1e-4) continue;
			const [dx, dy] = turned(at(n), [x - points[n][0], y - points[n][1]]);
			sum[0] += share * (to[n][0] + dx - x); sum[1] += share * (to[n][1] + dy - y); sum[2] += share;
		}
		return [sum[0] / sum[2], sum[1] / sum[2]];
	};
}
