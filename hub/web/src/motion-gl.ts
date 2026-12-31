/**
 * Draws the pieces of a motion (art/motion.md): with the browser's WebGL, or,
 * where there is none, with a 2D canvas, which is enough for a still picture.
 * One painter serves the whole page, since a page may have only a few WebGL
 * contexts; what it drew is handed over as an ImageBitmap.
 */

/** A piece picture and its mesh. */
export interface Piece {
	img: HTMLImageElement;
	/** x, y of each point in the picture, in its pixels. */
	points: Float32Array;
	/** Three point numbers each. */
	triangles: Uint16Array;
}

export interface Drawn {
	piece: Piece;
	/** x, y of each point in the motion's pixels; without it, where the picture has it. */
	to?: ArrayLike<number>;
	alpha: number;
}

interface Size {
	width: number;
	height: number;
}

interface Painter {
	/** `layers` from back to front on a picture of `size` px, a motion of `of` px filling its middle. */
	draw(size: Size, of: Size, layers: Drawn[]): ImageBitmap;
	/** Drops what it keeps of these pieces; drawn again, they are loaded again. */
	free(pieces: Iterable<Piece>): void;
}

/** Where a motion lies on the picture: as big as fits, in the middle. */
function placeOf(size: Size, of: Size) {
	const scale = Math.min(size.width / of.width, size.height / of.height);
	const width = of.width * scale;
	const height = of.height * scale;
	return {
		scale,
		x: (size.width - width) / 2,
		y: (size.height - height) / 2,
		width,
		height,
	};
}

const VERTEX = `#version 300 es
uniform vec2 size, picture;
in vec2 to, point;
out vec2 at;
void main() {
	at = point / picture;
	gl_Position = vec4(to.x / size.x * 2. - 1., 1. - to.y / size.y * 2., 0, 1);
}`;

// Drawn smaller than it is, a picture comes from a scaled copy; half a step
// towards the bigger one looks as sharp as the browser's own scaling.
const FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D pixels;
uniform float alpha;
in vec2 at;
out vec4 color;
void main() { color = texture(pixels, at, -.5) * alpha; }`;

/** What the graphics card keeps of a piece. */
interface Kept {
	texture: WebGLTexture;
	points: WebGLBuffer;
	triangles: WebGLBuffer;
}

class GlPainter implements Painter {
	readonly gl: WebGL2RenderingContext;
	readonly #canvas: OffscreenCanvas;
	readonly #kept = new Map<Piece, Kept>();
	/** The points' places, anew for every layer drawn. */
	readonly #to: WebGLBuffer;
	readonly #uniform: Record<
		"size" | "picture" | "alpha",
		WebGLUniformLocation | null
	>;
	readonly #attribute: Record<"to" | "point", number>;

	constructor(canvas: OffscreenCanvas, gl: WebGL2RenderingContext) {
		this.#canvas = canvas;
		this.gl = gl;
		const program = gl.createProgram();
		for (const [type, source] of [
			[gl.VERTEX_SHADER, VERTEX],
			[gl.FRAGMENT_SHADER, FRAGMENT],
		] as const) {
			const shader = gl.createShader(type);
			if (!shader) throw new Error("Motion: no shader");
			gl.shaderSource(shader, source);
			gl.compileShader(shader);
			gl.attachShader(program, shader);
		}
		gl.linkProgram(program);
		if (!gl.getProgramParameter(program, gl.LINK_STATUS))
			throw new Error(`Motion: ${gl.getProgramInfoLog(program)}`);
		gl.useProgram(program);
		gl.enable(gl.BLEND);
		gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
		gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
		this.#to = gl.createBuffer();
		this.#uniform = {
			size: gl.getUniformLocation(program, "size"),
			picture: gl.getUniformLocation(program, "picture"),
			alpha: gl.getUniformLocation(program, "alpha"),
		};
		this.#attribute = {
			to: gl.getAttribLocation(program, "to"),
			point: gl.getAttribLocation(program, "point"),
		};
		gl.enableVertexAttribArray(this.#attribute.to);
		gl.enableVertexAttribArray(this.#attribute.point);
	}

	#keep(piece: Piece): Kept {
		const old = this.#kept.get(piece);
		if (old) return old;
		const { gl } = this;
		const kept: Kept = {
			texture: gl.createTexture(),
			points: gl.createBuffer(),
			triangles: gl.createBuffer(),
		};
		this.#kept.set(piece, kept);
		gl.bindTexture(gl.TEXTURE_2D, kept.texture);
		gl.texImage2D(
			gl.TEXTURE_2D,
			0,
			gl.RGBA,
			gl.RGBA,
			gl.UNSIGNED_BYTE,
			piece.img,
		);
		gl.generateMipmap(gl.TEXTURE_2D);
		for (const [name, value] of [
			[gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR],
			[gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE],
			[gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
		])
			gl.texParameteri(gl.TEXTURE_2D, name, value);
		gl.bindBuffer(gl.ARRAY_BUFFER, kept.points);
		gl.bufferData(gl.ARRAY_BUFFER, piece.points, gl.STATIC_DRAW);
		gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, kept.triangles);
		gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, piece.triangles, gl.STATIC_DRAW);
		return kept;
	}

	draw(size: Size, of: Size, layers: Drawn[]) {
		const { gl } = this;
		const canvas = this.#canvas;
		if (canvas.width !== size.width) canvas.width = size.width;
		if (canvas.height !== size.height) canvas.height = size.height;
		const at = placeOf(size, of);
		// It takes whole pixels only, and cuts off what is over.
		const [x, y, width, height] = [at.x, at.y, at.width, at.height].map(
			Math.round,
		);
		gl.viewport(x, y, width, height);
		gl.clear(gl.COLOR_BUFFER_BIT);
		gl.uniform2f(this.#uniform.size, of.width, of.height);
		for (const { piece, to, alpha } of layers) {
			const kept = this.#keep(piece);
			gl.uniform2f(
				this.#uniform.picture,
				piece.img.naturalWidth,
				piece.img.naturalHeight,
			);
			gl.uniform1f(this.#uniform.alpha, alpha);
			gl.bindTexture(gl.TEXTURE_2D, kept.texture);
			gl.bindBuffer(gl.ARRAY_BUFFER, kept.points);
			gl.vertexAttribPointer(this.#attribute.point, 2, gl.FLOAT, false, 0, 0);
			if (to) {
				gl.bindBuffer(gl.ARRAY_BUFFER, this.#to);
				gl.bufferData(
					gl.ARRAY_BUFFER,
					to instanceof Float32Array ? to : new Float32Array(to),
					gl.DYNAMIC_DRAW,
				);
			}
			gl.vertexAttribPointer(this.#attribute.to, 2, gl.FLOAT, false, 0, 0);
			gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, kept.triangles);
			gl.drawElements(
				gl.TRIANGLES,
				piece.triangles.length,
				gl.UNSIGNED_SHORT,
				0,
			);
		}
		return canvas.transferToImageBitmap();
	}

	free(pieces: Iterable<Piece>) {
		for (const piece of pieces) {
			const kept = this.#kept.get(piece);
			if (!kept) continue;
			this.#kept.delete(piece);
			this.gl.deleteTexture(kept.texture);
			this.gl.deleteBuffer(kept.points);
			this.gl.deleteBuffer(kept.triangles);
		}
	}
}

/** Fine edges may show between a mesh's triangles: each is cut out by itself. */
class FlatPainter implements Painter {
	draw(size: Size, of: Size, layers: Drawn[]) {
		const canvas = new OffscreenCanvas(size.width, size.height);
		const c = canvas.getContext("2d");
		if (!c) throw new Error("Motion: no 2D canvas");
		const { x, y, scale } = placeOf(size, of);
		c.setTransform(scale, 0, 0, scale, x, y);
		c.imageSmoothingQuality = "high";
		for (const { piece, to, alpha } of layers) {
			c.globalAlpha = alpha;
			const { points, triangles, img } = piece;
			if (!to) {
				c.drawImage(img, 0, 0);
				continue;
			}
			for (let i = 0; i < triangles.length; i += 3) {
				const [a, b, d] = triangles.subarray(i, i + 3);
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
	}

	free() {}
}

let current: Painter | undefined;

/** The page's painter; a new one when the browser took the WebGL context away. */
export function painter(): Painter {
	if (current instanceof GlPainter && current.gl.isContextLost())
		current = undefined;
	if (!current) {
		const canvas = new OffscreenCanvas(1, 1);
		const gl = canvas.getContext("webgl2");
		current = gl ? new GlPainter(canvas, gl) : new FlatPainter();
	}
	return current;
}

/** Whether motions can move here; without WebGL they are still pictures. */
export const canMove = () => painter() instanceof GlPainter;
