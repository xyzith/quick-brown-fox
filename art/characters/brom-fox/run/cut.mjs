// Cuts a drawn piece off its plain background into a trimmed transparent PNG (FOX-294).
//
//   node art/characters/brom-fox/run/cut.mjs OUT_DIR leg=drawing.jpg …
//
// Needs the repo's own packages (npm ci) and Playwright's Chromium. The piece's joints in rig.js are in pixels
// of the PNG written here, so a piece that was drawn again needs its joints measured again.
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.resolve("../../../../runner/package.json"))("playwright");
const [out, ...jobs] = process.argv.slice(2);
const browser = await chromium.launch();
await Promise.all(jobs.map(async (job) => {
	const [name, file] = job.split("=");
	const page = await browser.newPage();
	const r = await page.evaluate(async (src) => {
		const img = new Image(); img.src = src; await img.decode();
		const w = img.width, h = img.height;
		const c = new OffscreenCanvas(w, h), g = c.getContext("2d");
		g.drawImage(img, 0, 0);
		const data = g.getImageData(0, 0, w, h), d = data.data;
		// Background colour: the median of the border.
		const med = [0, 1, 2].map((k) => {
			const v = [];
			for (let x = 0; x < w; x++) v.push(d[(3 * w + x) * 4 + k], d[((h - 4) * w + x) * 4 + k]);
			return v.sort((a, b) => a - b)[v.length >> 1];
		});
		const dist = (i) => Math.hypot(d[i * 4] - med[0], d[i * 4 + 1] - med[1], d[i * 4 + 2] - med[2]);
		const bg = new Uint8Array(w * h), stack = [];
		const flood = (seed) => { const got = []; stack.push(seed); bg[seed] = 1;
			while (stack.length) { const i = stack.pop(), x = i % w; got.push(i);
				for (const j of [x && i - 1, x < w - 1 && i + 1, i - w, i + w])
					if (j !== false && j >= 0 && j < w * h && !bg[j] && dist(j) < 22) { bg[j] = 1; stack.push(j); } }
			return got; };
		for (let x = 0; x < w; x++) for (const i of [x, (h - 1) * w + x]) if (!bg[i]) flood(i);
		// Holes the background shows through (between hair strands).
		for (let i = 0; i < w * h; i++) if (!bg[i] && dist(i) < 9) { const got = flood(i); if (got.length < 40) for (const j of got) bg[j] = 0; }
		// Edge: every outline is the dark line colour, so an edge pixel is background mixed with line.
		const line = [70, 45, 28], v = line.map((l, k) => l - med[k]), vv = v.reduce((s, q) => s + q * q, 0);
		const near = new Uint8Array(w * h);
		for (let y = 2; y < h - 2; y++) for (let x = 2; x < w - 2; x++) { const i = y * w + x; if (bg[i]) continue;
			for (let a = -2; a <= 2 && !near[i]; a++) for (let b = -2; b <= 2; b++) if (bg[i + a * w + b]) { near[i] = 1; break; } }
		for (let i = 0; i < w * h; i++) {
			if (bg[i]) { d[i * 4 + 3] = 0; continue; }
			if (!near[i]) continue;
			const a = Math.min(1, Math.max(0, v.reduce((s, q, k) => s + q * (d[i * 4 + k] - med[k]), 0) / vv) * 1.15);
			for (let k = 0; k < 3; k++) d[i * 4 + k] = a > 0.05 ? Math.min(255, Math.max(0, (d[i * 4 + k] - (1 - a) * med[k]) / a)) : line[k];
			d[i * 4 + 3] = a * 255;
		}
		let x0 = w, x1 = 0, y0 = h, y1 = 0;
		for (let i = 0; i < w * h; i++) if (d[i * 4 + 3] > 40) { const x = i % w, y = (i / w) | 0; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
		x0 -= 4; y0 -= 4; x1 += 5; y1 += 5;
		const o = new OffscreenCanvas(x1 - x0, y1 - y0); o.getContext("2d").putImageData(data, -x0, -y0);
		const buf = new Uint8Array(await (await o.convertToBlob({ type: "image/png" })).arrayBuffer());
		return { b64: buf.toBase64?.() ?? btoa(Array.from(buf, (q) => String.fromCharCode(q)).join("")), size: [o.width, o.height], med };
	}, `data:image/jpeg;base64,${readFileSync(file).toString("base64")}`);
	writeFileSync(`${out}/${name}.png`, Buffer.from(r.b64, "base64"));
	console.log(name, r.size.join("x"), "bg", r.med.join());
}));
await browser.close();
