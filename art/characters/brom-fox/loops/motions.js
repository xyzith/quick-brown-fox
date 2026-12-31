// The loops as motions (art/motion.md): moments in time, each with its layers from back to front. A layer is a picture and
// where its points go: { src, move } bends it on a mesh, { arm } is the straight arm bent as a band.
import { mix, smooth } from "../breath/mesh.js";
import { BODIES, body, fromLook, headAs, shin, TAILS, tail, toLook, wave } from "./parts.js";

const TAU = 2 * Math.PI, BLINK = 120;
/** In and out once per turn u (0..1): in for the share `inn` of it, then out. */
const breath = (u, inn = 0.45) => { u -= Math.floor(u); return u < inn ? smooth(0, inn, u) : 1 - smooth(inn, 1, u); };

/**
 * Keys that move all the time. moments: { ms, layers(t: ms into it, hold: other drawings follow at its end) }; where the next one
 * has other drawings, these go on to where that one starts, and only then are they changed: nothing moves without the rest.
 */
function keysOf(moments) {
	const keys = [], drawings = (list) => list.filter((l) => !l.tap).map((l) => l.src);
	/** Everything of a is in b too, so nothing goes that would have to come along first. */
	const same = (a, b) => { const rest = drawings(b); return drawings(a).every((src) => { const i = rest.indexOf(src); if (i >= 0) rest.splice(i, 1); return i >= 0; }); };
	moments.forEach((m, i) => {
		const next = moments[(i + 1) % moments.length], here = m.layers(0), there = next.layers(0);
		if (same(here, there)) return keys.push({ name: m.name, ms: m.ms, layers: here });
		keys.push({ name: m.name, ms: m.ms - 1, layers: here }, { name: `${m.name}-end`, ms: 1, layers: m.layers(m.ms) });
	});
	return keys;
}
/** A moment of `ms` with closed eyes for its first BLINK ms. */
const blinking = (m) => [{ ...m, name: `${m.name}-blink`, ms: BLINK, layers: (t) => m.layers(t, true) }, { ...m, name: `${m.name}-open`, ms: m.ms - BLINK, layers: (t) => m.layers(t + BLINK) }];

export function idle(o) {
	const N = 16, T = N * o.ms, B = BODIES.rest;
	const t = (phase) => ({ src: "rest-tail", move: tail(TAILS.rest, { ...o.tail, bias: o.tail.deg * 0.95, phase: o.tail.lag * 0.2 + Math.PI / 2 + (phase - 0.55) * TAU }) }); // its upper part is furthest out just after the chest is up, the tip later still
	const still = (u) => ({ rib: o.rib * breath(u) }); // only the chest breathes: the head stays
	const rest = Array.from({ length: N }, (_, i) => ({ name: i ? `idle-breath-${i}` : "idle-rest", ms: o.ms, layers: (at, shut) => { const u = i / N + at / T, move = body(B, still(u)); return [t(u), { src: "rest", move }, ...(shut ? [{ src: "rest-eye", move }] : [])]; } }));
	const breathe = (eyes) => rest.flatMap((m, i) => eyes.includes(i) ? blinking(m) : [m]);
	// the stretch: arms out and up, held, and down again. near, far: [upper, fore, right, up] of the arms; as: the head drawing its body numbers are for
	const S = o.stretch, total = S.reduce((n, k) => n + k.ms, 0), zero = { rib: 0, chest: 0, wide: 0, head: 0, tilt: 0, lean: 0, hair: 0, side: 0 }, first = { ...zero, ...still(0) };
	const near = (a) => [[246 + (a[2] ?? 0), 262 - (a[3] ?? 0)], a[0], a[1], { away: a[4] ?? 0 }], far = (a) => [[338 + (a[2] ?? 0), 256 - (a[3] ?? 0)], a[0], a[1], { flip: true, size: 0.205, wide: 1.02 }];
	const set = (k) => (k.head === 2 ? "yawn-head" : k.head ? "mid-head" : "bare");
	const list = (a, b, s) => [0, 1, 2, 3, 4].map((n) => mix(a[n] ?? 0, b[n] ?? 0, s)), posed = (k) => (k === S[0] || k === S.at(-1) || !k.body ? first : k.as ? headAs({ ...zero, ...k.body }, k.as, set(k)) : { ...zero, ...k.body }); // it begins and ends in the breath's own place
	let at = 0;
	const up = S.flatMap((k, i) => {
		const from = at, n = S[i + 1]; at += k.ms;
		// an arm that turns far goes there in small steps, or it would be shorter on the way
		const steps = n ? Math.max(k === S[0] || n === S.at(-1) ? 2 : 1, Math.ceil(Math.max(...["near", "far"].flatMap((a) => [0, 1].map((j) => Math.abs(n[a][j] - k[a][j])))) / 12)) : 1;
		const layers = (ms) => {
			const s = n ? ms / k.ms : 0, u = (from + ms) / total, N1 = n ?? k, here = posed(k), next = headAs(posed(N1), set(N1), set(k)); // where the next drawing takes over, this one lies on it
			const move = body(B, Object.fromEntries(Object.keys(here).map((q) => [q, mix(here[q], next[q], s)]))), A = { src: "arm", arm: far(list(k.far, N1.far, s)) }, C = near(list(k.near, N1.near, s));
			if (!k.behind && !N1.behind) return [t(u), A, ...(k.head ? [{ src: "rest-headless", move }, { src: set(k), move }] : [{ src: "rest-bare", move }]), { src: "arm", arm: C }];
			// the hand is still behind her: the forearm goes behind the jacket, its sleeve lies in front of it
			const back = [t(u), A, { src: "arm", arm: C }], sleeve = { src: "arm-sleeve", arm: C };
			// from the standing picture's own arm to the one that moves, both in the same place: first the new one comes over it, then the old one goes
			if (k === S[0] || N1 === S.at(-1)) { const f = k === S[0] ? s : n ? 1 - s : 0, alpha = Math.min(1, 2 * f); return [t(u), { ...A, alpha }, { src: "arm", arm: C, alpha }, { src: "rest-bare", move }, { src: "rest-arm", move, alpha: Math.min(1, 2 - 2 * f) }, { ...sleeve, alpha }]; }
			return [...back, { src: "rest-bare", move }, sleeve, ...(k.behind && N1.behind ? [] : [{ src: "arm", arm: C, alpha: k.behind ? s : 1 - s }])];
		};
		const cuts = Array.from({ length: steps + 1 }, (_, j) => Math.round((k.ms * j) / steps));
		return cuts.slice(1).map((end, j) => ({ name: `idle-stretch-${i + 1}${j ? `-${j}` : ""}`, ms: end - cuts[j], layers: (ms) => layers(cuts[j] + ms) }));
	});
	return keysOf([...o.blinks.flatMap(breathe), ...up]);
}

export function working(o) {
	const N = 24, ALL = 7 * N, B = BODIES.work, ms = o.ms ?? 120;
	// the chest breathes by itself; the shoulders and the head move at set places of the round: moods [from cell, to cell, { lean, head, tilt }], in and out softly
	const state = (c) => {
		const s = { rib: o.rib * breath((c / ALL) * o.breaths), chest: 0, wide: 0, lean: 0, head: 0, tilt: 0, hair: 0 };
		for (const [from, to, by] of o.moods) for (const q of Object.keys(by)) { const late = q === "lean" ? 0 : 1; s[q] += by[q] * smooth(from + late, from + late + 5, c) * (1 - smooth(to + late - 5, to + late, c)); }
		return s;
	};
	// she turns to the look and back in four cells each; the drawings change halfway, where both are bent to the same place
	const turned = (how, at, then) => {
		const s = { turn: smooth(10, 14, at), look: Math.max(1 - smooth(10, 14, at), smooth(22, 26, at)), back: 1 - smooth(-2, 2, at) }[how]; if (!s) return then;
		const bend = (how === "look" ? fromLook : toLook)(s);
		return (x, y) => { const [a, b] = bend(x, y), [c, d] = then(x + a, y + b); return [a + c, b + d]; };
	};
	// cell i of the turn r of the round (N cells each)
	const cell = (r, i, how = "type") => ({
		name: `working-${how}-${r * N + i}`, ms,
		layers: (t, shut) => {
			const u = (i + t / ms) / N, move = turned(how, i + t / ms, body(B, state((r * N + i + t / ms) % ALL))), deg = how === "foot" ? o.foot * o.kick(u * 2) : 0;
			return [{ src: "work-tail", move: tail(TAILS.work, { ...o.tail, phase: u * TAU }) }, { src: how === "look" ? "work-look" : "work", move }, ...(shut ? [{ src: "working-eye", move }] : []), ...(how === "look" || i % 4 === 0 ? [] : [{ src: `fingers-${i % 4}`, move, tap: true }]), { src: "work-shin", move: shin(deg) }];
		},
	});
	// how: the kind of cell i in the turn r; eyes: the cell of a turn she blinks in (120 ms: may be the whole cell)
	const how = (r, i) => (r === 1 || r === 4) && i < 12 ? "foot" : r === 5 && i >= 10 ? (i < 12 ? "turn" : "look") : r === 6 && i < 2 ? "back" : "type", [a, b] = o.blinks, eyes = { 0: a, 2: b, ...(a < 12 && { 5: a }) }; // the closed eyes are for the typing drawing only
	return keysOf(Array.from({ length: ALL }, (_, n) => { const r = Math.floor(n / N), i = n % N, one = cell(r, i, how(r, i)); return i === eyes[r] ? blinking(one).filter((m) => m.ms > 0) : [one]; }).flat());
}

export function asking(o) {
	const B = BODIES.ask, busy = o.waves * o.per * o.ms, total = busy + o.rest * 200;
	const deg = (t) => { t = ((t % total) + total) % total; if (t >= busy) return 0; const c = Math.cos((TAU * t * o.waves) / busy); return o.from + (o.to - o.from) * (0.5 - 0.5 * c) - o.from * (1 - smooth(0, 160, t) * (1 - smooth(busy - 160, busy, t))); };
	const layers = (t, shut) => {
		const d = deg(t), late = deg(t - 90), slow = (deg(t - 60) + deg(t - 160) + deg(t - 260)) / 3, u = t / total, b = breath(u * 2);
		const share = -slow / 14, move = body(B, { chest: o.chest * b, head: o.head * breath(u * 2 - 0.1), lean: -o.lean * share, tilt: -o.tilt * share + o.tilt * 0.5 * Math.sin(TAU * u), hair: o.hair * (deg(t - 200) - deg(t - 60)) / 8 });
		const arm = wave(d, o.wrist * (late - d));
		// the forearm hangs on the shoulder, not on the head beside it
		const fore = (x, y) => { const a = arm(x, y), c = move(x, Math.max(y, 272)); return [a[0] + c[0], a[1] + c[1]]; };
		return [{ src: "ask-tail", move: tail(TAILS.ask, { ...o.tail, phase: TAU * u * o.beats }) }, { src: "ask", move }, ...(shut ? [{ src: "asking-eye", move }] : []), { src: "ask-fore", move: fore }];
	};
	const moments = [], halves = o.ms / 2;
	for (let i = 0, t = 0; t < total; i++) {
		const ms = t < busy ? (i % 2 ? Math.ceil(halves) : Math.floor(halves)) : 200, from = t; t += ms;
		moments.push({ from, ms });
	}
	const blinks = o.blinks.map((i) => i < o.waves * o.per ? i * o.ms : busy + (i - o.waves * o.per) * 200);
	return keysOf(moments.flatMap(({ from, ms }, i) => { const m = { name: i ? `asking-wave-${i}` : "asking", ms, layers: (t, shut) => layers(from + t, shut) }; return blinks.includes(from) ? blinking(m) : [m]; }));
}
