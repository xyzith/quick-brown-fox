/**
 * Draws the pieces of a motion (art/motion.md): with piying's WebGL painter,
 * or, where there is no WebGL, with a 2D canvas, enough for a still picture.
 */

import {
	type Layer as Drawn,
	type Piece,
	type Size,
	painter as webglPainter,
} from "../../../node_modules/piying/web/src/painter.ts";

export type { Drawn, Piece };

/** Fine edges may show between a mesh's triangles: each is cut out by itself. */
const flat = {
	draw(size: Size, of: Size, layers: Drawn[]) {
		const canvas = new OffscreenCanvas(size.width, size.height);
		const c = canvas.getContext("2d");
		if (!c) throw new Error("Motion: no 2D canvas");
		const scale = Math.min(size.width / of.width, size.height / of.height);
		c.setTransform(
			scale,
			0,
			0,
			scale,
			(size.width - of.width * scale) / 2,
			(size.height - of.height * scale) / 2,
		);
		c.imageSmoothingQuality = "high";
		for (const { piece, to, alpha = 1 } of layers) {
			c.globalAlpha = alpha;
			const { points, triangles, img } = piece;
			if (!to) {
				c.drawImage(img, 0, 0);
				continue;
			}
			for (let i = 0; i < triangles.length; i += 3) {
				const [a, b, d] = [triangles[i], triangles[i + 1], triangles[i + 2]];
				const at = (from: ArrayLike<number>, p: number) =>
					[from[2 * p], from[2 * p + 1]] as const;
				const [u0, v0] = at(points, a);
				const [x0, y0] = at(to, a);
				const [u1, v1, u2, v2] = [...at(points, b), ...at(points, d)];
				const [x1, y1, x2, y2] = [...at(to, b), ...at(to, d)];
				const area = (u1 - u0) * (v2 - v0) - (u2 - u0) * (v1 - v0);
				if (!area) continue;
				/** How far one px to the right and one down in the picture go here. */
				const across = (p0: number, p1: number, p2: number) =>
					((p1 - p0) * (v2 - v0) - (p2 - p0) * (v1 - v0)) / area;
				const down = (p0: number, p1: number, p2: number) =>
					((p2 - p0) * (u1 - u0) - (p1 - p0) * (u2 - u0)) / area;
				const [ax, ay] = [across(x0, x1, x2), across(y0, y1, y2)];
				const [dx, dy] = [down(x0, x1, x2), down(y0, y1, y2)];
				c.save();
				c.beginPath();
				c.moveTo(x0, y0);
				c.lineTo(x1, y1);
				c.lineTo(x2, y2);
				c.clip();
				c.transform(
					ax,
					ay,
					dx,
					dy,
					x0 - ax * u0 - dx * v0,
					y0 - ay * u0 - dy * v0,
				);
				c.drawImage(img, 0, 0);
				c.restore();
			}
		}
		return canvas.transferToImageBitmap();
	},

	free() {},
};

/** The page's painter. Ask for it at every draw: a lost WebGL context gets a new one. */
export const painter = () => webglPainter() ?? flat;

/** Whether motions can move here; without WebGL they are still pictures. */
export const canMove = () => webglPainter() !== undefined;
