import type { Animation, PictureLink } from "../../../shared/src/index.ts";
import { el } from "./dom.ts";

/**
 * The cells of a sheet (a picture with its frames in one row), each `width`
 * pixels wide and shown for `ms`: one time for all, or a time each.
 */
export async function cutSheet(
	src: string,
	{ width, ms }: { width: number; ms: number | number[] },
): Promise<Animation<PictureLink>> {
	const sheet = el("img", { src });
	await sheet.decode();
	const { naturalWidth: w, naturalHeight: h } = sheet;
	const count = w / width;
	if (!Number.isInteger(count))
		throw new Error(
			`The picture is ${w} pixels wide, which is no whole number of ${width} pixel frames`,
		);
	const times = Array.isArray(ms) ? ms : new Array<number>(count).fill(ms);
	if (times.length !== count)
		throw new Error(
			`The picture has ${count} frames, but frame.ms has ${times.length} times`,
		);
	const canvas = el("canvas");
	canvas.width = width;
	canvas.height = h;
	const g = canvas.getContext("2d") as CanvasRenderingContext2D;
	return {
		cells: times.map((ms, i) => {
			g.clearRect(0, 0, width, h);
			g.drawImage(sheet, -i * width, 0);
			return { url: canvas.toDataURL(), ms };
		}),
	};
}
