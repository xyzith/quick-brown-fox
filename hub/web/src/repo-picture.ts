import type { GalleryItem, RepoFile } from "../../../shared/src/index.ts";
import { imageSrc, type MovingImage } from "./animation.ts";
import { el } from "./dom.ts";
import { cutSheet } from "./sheet.ts";

/** What an item of art/gallery.json shows as: a picture, or an animation that plays. */
export async function itemView(
	{ title, frame }: GalleryItem,
	file: RepoFile,
	controls: boolean,
): Promise<Node> {
	const moving = (image: MovingImage) =>
		Object.assign(el("fox-animation"), { image, alt: title, controls });
	if ("motion" in file) return moving(file);
	if (frame && "image" in file)
		return moving(await cutSheet(imageSrc(file.image), frame));
	return still(file, title);
}

export function still(file: RepoFile, alt: string): HTMLImageElement {
	if (!("image" in file)) throw new Error("not a picture");
	return el("img", { src: imageSrc(file.image), alt });
}
