/** A w×h PNG of 8 bits a channel, of PNG colour type `type` (2: RGB, 6: RGBA); `raw`: its rows, each after a filter byte. */
export function pngOf(
	w: number,
	h: number,
	type: number,
	raw: Uint8Array,
): Buffer;
/** A 1×1 PNG, padded with a private ancillary chunk to `size` bytes when bigger. */
export function png(size: number): Buffer;
/** A real w×h RGB PNG, screenshot-like bands with `noise` levels of per-pixel noise (256: pure noise), FOX-159; `color`: one flat colour instead of the bands. */
export function noisyPng(
	w: number,
	h: number,
	noise: number,
	seed?: number,
	color?: [number, number, number],
): Buffer;
