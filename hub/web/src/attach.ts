/**
 * <fox-attach>: a message's images (FOX-15): the chat box, and since FOX-95
 * the first message of 新對話 and ＋ 新工單. A 圖片 button opens the file
 * picker; `pasteFrom(box)` attaches what is pasted there. Every image is
 * shrunk and re-encoded as WebP before it is kept (FOX-159, `shrink`), then
 * checked with the shared imageProblem against what is attached already: refused
 * files are not kept and `fox-attach-error` says why. `fox-attach-change`
 * fires whenever `images` changes.
 */
import {
	IMAGE_TYPES,
	type ImageAttachment,
	imageCountProblem,
	imageProblem,
	imageTypeProblem,
	SHRINK_MAX_EDGE,
	SHRINK_WEBP_QUALITY,
	SLASH_WITH_IMAGES,
	slashWithImages,
} from "../../../shared/src/index.ts";
import { el, icon } from "./dom.ts";
import "./thumbs.ts";

/** A file or blob as an attachment: standard base64 from its data: URL. */
function read(blob: Blob): Promise<ImageAttachment> {
	return new Promise((resolve, reject) => {
		const r = new FileReader();
		r.onload = () => {
			const url = String(r.result);
			resolve({ mediaType: blob.type, data: url.slice(url.indexOf(",") + 1) });
		};
		r.onerror = () => reject(r.error ?? new Error("Cannot read this file"));
		r.readAsDataURL(blob);
	});
}

/**
 * A picked or pasted image as it is sent (FOX-159): its long edge at most
 * SHRINK_MAX_EDGE, re-encoded as WebP whatever its size (a GIF keeps only
 * its first frame). The original's type and header are checked first, so
 * a file that is no image we take gets imageProblem's reason.
 */
async function shrink(file: File): Promise<ImageAttachment> {
	const problem = imageTypeProblem(await read(file));
	if (problem) throw new Error(problem);
	const bitmap = await createImageBitmap(file).catch(() => {
		throw new Error(`Cannot read this image: ${file.name || file.type}`);
	});
	const scale = Math.min(
		1,
		SHRINK_MAX_EDGE / Math.max(bitmap.width, bitmap.height),
	);
	const w = Math.max(1, Math.round(bitmap.width * scale));
	const h = Math.max(1, Math.round(bitmap.height * scale));
	const canvas = new OffscreenCanvas(w, h);
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("Cannot shrink this image: no canvas");
	ctx.imageSmoothingQuality = "high";
	ctx.drawImage(bitmap, 0, 0, w, h);
	bitmap.close();
	const webp = await canvas.convertToBlob({
		type: "image/webp",
		quality: SHRINK_WEBP_QUALITY,
	});
	return read(webp);
}

export class FoxAttach extends HTMLElement {
	/** What the cap is for, in refusals: a message, or a ticket's images (FOX-97). */
	per: "message" | "ticket" = "message";
	#images: ImageAttachment[] = [];
	/** The adds still shrinking their files; each says whether they went in. */
	#adding = new Set<Promise<boolean>>();
	#built = false;
	#input = el("input", {
		type: "file",
		accept: IMAGE_TYPES.join(","),
		multiple: true,
		hidden: true,
	});
	#button = el(
		"button.attach.icon",
		{
			type: "button",
			title: "Attach image (or paste one)",
			"aria-label": "Attach image",
		},
		icon("image-plus"),
	);
	#thumbs = el("fox-thumbs");

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.#button.onclick = () => this.#input.click();
		this.#input.onchange = () => {
			const files = [...(this.#input.files ?? [])];
			this.#input.value = "";
			void this.add(files);
		};
		this.#thumbs.removable = true;
		this.#thumbs.addEventListener("fox-thumb-remove", (e) => {
			e.stopPropagation();
			this.images = this.#images.filter((_, i) => i !== e.detail);
		});
		this.append(this.#input, this.#button, this.#thumbs);
		this.#thumbs.images = this.#images;
	}

	get images(): ImageAttachment[] {
		return this.#images;
	}
	set images(v: ImageAttachment[]) {
		this.#images = v;
		this.#thumbs.images = v;
		this.dispatchEvent(new CustomEvent("fox-attach-change", { bubbles: true }));
	}

	get disabled(): boolean {
		return this.#button.disabled;
	}
	set disabled(v: boolean) {
		this.#button.disabled = v;
	}

	/**
	 * Attach screenshots pasted into `box`; pasted text goes in as usual,
	 * also text with a picture of it (a spreadsheet, a word processor).
	 */
	pasteFrom(box: HTMLTextAreaElement) {
		box.addEventListener("paste", (e) => {
			const files = [...(e.clipboardData?.files ?? [])].filter((f) =>
				f.type.startsWith("image/"),
			);
			if (!files.length || e.clipboardData?.types.includes("text/plain"))
				return;
			e.preventDefault();
			void this.add(files);
		});
	}

	/** Waits for images still being shrunk; false when one of them was refused. */
	async settled(): Promise<boolean> {
		return (await Promise.all(this.#adding)).every(Boolean);
	}

	/** Attach these files if all of them, with what is there, may be sent. */
	async add(files: File[]) {
		const adding = this.#add(files);
		this.#adding.add(adding);
		await adding;
		this.#adding.delete(adding);
	}

	async #add(files: File[]): Promise<boolean> {
		if (!files.length) return true;
		if (this.disabled)
			return this.#error(
				"Cannot attach now (sending, or Claude is waiting for your answer)",
			);
		// Before reading them: too many is refused at once. Their size is
		// checked only once shrunk (FOX-159).
		const early = imageCountProblem(
			this.#images.length + files.length,
			0,
			this.per,
		);
		if (early) return this.#error(early);
		try {
			const more = await Promise.all(files.map(shrink));
			const all = [...this.#images, ...more];
			const problem = imageProblem(all, this.per);
			if (problem) return this.#error(problem);
			this.images = all;
			return true;
		} catch (e) {
			return this.#error((e as Error).message);
		}
	}

	/** Says why; false, for `#add` to return. */
	#error(text: string): false {
		this.dispatchEvent(
			new CustomEvent<string>("fox-attach-error", {
				detail: text,
				bubbles: true,
			}),
		);
		return false;
	}
}

customElements.define("fox-attach", FoxAttach);

/**
 * The images of a form's first message (FOX-95: 新對話, ＋ 新工單): an
 * `<fox-attach>` that takes what is pasted into `box`, and keeps the submit
 * button `go` off (titled why) while a / message has images. `go` stays off
 * if it was off to begin with.
 */
export function firstMessageAttach(
	box: HTMLTextAreaElement,
	go: HTMLButtonElement,
): FoxAttach {
	const attach = el("fox-attach");
	attach.pasteFrom(box);
	const usable = !go.disabled;
	const sync = () => {
		const slash = slashWithImages(box.value, attach.images);
		go.disabled = !usable || slash;
		go.title = slash ? SLASH_WITH_IMAGES : "";
	};
	box.addEventListener("input", sync);
	attach.addEventListener("fox-attach-change", sync);
	return attach;
}

declare global {
	interface HTMLElementTagNameMap {
		"fox-attach": FoxAttach;
	}
	interface HTMLElementEventMap {
		"fox-attach-change": CustomEvent<void>;
		"fox-attach-error": CustomEvent<string>;
	}
}
