/** What a ticket's picture addresses serve, back as the images that were sent (FOX-340). */
import {
	type BlockerImage,
	mapPictures,
	type PictureLink,
	packImage,
} from "@fox/shared";
import type { TicketStore } from "../../src/tickets.ts";

export const loaded = (
	s: TicketStore,
	id: number,
	images: BlockerImage<PictureLink>[],
): BlockerImage[] =>
	images.map((image) =>
		mapPictures(image, ({ url }) => {
			const [base, hash] = url.split("/pictures/");
			const p = s.picture(id, hash);
			if (!p || base !== `/admin/api/tickets/${id}`)
				throw new Error(`no picture at ${url}`);
			return {
				mediaType: p.type,
				data: Buffer.from(p.data).toString("base64"),
			};
		}),
	);

/** The images on the ticket's blocker; undefined = none. */
export const shownImages = (s: TicketStore, id: number) => {
	const images = s.get(id)?.blocker?.images;
	return images && loaded(s, id, images);
};

/** Sends one image of `upload` like a runner, in parts of `size` characters. */
export function addImage(
	s: TicketStore,
	id: number,
	upload: string,
	image: BlockerImage,
	size = 1000,
) {
	const text = JSON.stringify(packImage(image));
	for (let at = 0; at < text.length; at += size)
		s.addBlockerImage(id, {
			upload,
			part: text.slice(at, at + size),
			last: at + size >= text.length,
		});
}
