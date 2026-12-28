// Test PNGs (FOX-15), for fake-claude.mjs and the tests.
import { crc32, deflateSync } from "node:zlib";

/** A 1×1 PNG, padded with a private ancillary chunk to `size` bytes when bigger. */
export function png(size) {
	const chunk = (type, data) => {
		const head = Buffer.alloc(4);
		head.writeUInt32BE(data.length);
		const body = Buffer.concat([Buffer.from(type), data]);
		const crc = Buffer.alloc(4);
		crc.writeUInt32BE(crc32(body));
		return Buffer.concat([head, body, crc]);
	};
	const ihdr = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
	const idat = deflateSync(Buffer.from([0, 255, 0, 0]));
	const parts = [Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", ihdr), chunk("IDAT", idat)];
	const base = parts.reduce((n, b) => n + b.length, 0) + 12;
	if (size > base + 12) parts.push(chunk("paDd", Buffer.alloc(size - base - 12)));
	parts.push(chunk("IEND", Buffer.alloc(0)));
	return Buffer.concat(parts);
}

/**
 * A real w×h RGB PNG that decodes (FOX-159): a screenshot-like picture (flat
 * bands that change every 40 rows) with per-pixel noise of `noise` levels on
 * each channel, so its size is like a phone screenshot's (1080×2400 at
 * noise 3 is about 2 MB; noise 256 is pure noise that compresses badly).
 * `seed` makes another picture of the same kind; `color` ([r, g, b]) gives
 * one flat colour under the noise instead of the bands (FOX-176).
 */
export function noisyPng(w, h, noise, seed = 1, color = undefined) {
	let s = seed >>> 0 || 1;
	const rand = () => {
		s ^= s << 13;
		s ^= s >>> 17;
		s ^= s << 5;
		return (s >>> 0) & 0xff;
	};
	const raw = Buffer.alloc((w * 3 + 1) * h);
	let o = 0;
	for (let y = 0; y < h; y++) {
		raw[o++] = 0; // filter: none
		const band = Math.floor(y / 40);
		const base = color ?? [(band * 37 + seed * 11) & 0xff, (band * 73) & 0xff, (band * 151 + 90) & 0xff];
		for (let x = 0; x < w; x++)
			for (let c = 0; c < 3; c++) {
				const n = noise >= 256 ? rand() : rand() % noise;
				raw[o++] = noise >= 256 ? n : Math.min(255, (base[c] & 0xf0) + n);
			}
	}
	const chunk = (type, data) => {
		const head = Buffer.alloc(4);
		head.writeUInt32BE(data.length);
		const body = Buffer.concat([Buffer.from(type), data]);
		const crc = Buffer.alloc(4);
		crc.writeUInt32BE(crc32(body));
		return Buffer.concat([head, body, crc]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(w, 0);
	ihdr.writeUInt32BE(h, 4);
	ihdr.set([8, 2, 0, 0, 0], 8);
	return Buffer.concat([
		Buffer.from("89504e470d0a1a0a", "hex"),
		chunk("IHDR", ihdr),
		chunk("IDAT", deflateSync(raw)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}
