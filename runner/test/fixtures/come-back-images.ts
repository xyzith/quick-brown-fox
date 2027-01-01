import assert from "node:assert/strict";
import type { ImageAttachment } from "@fox/shared";
import type { DeviceClient } from "../../src/devtools/device.ts";
import { pictureImage } from "./art-answer.ts";
import { type FinishWorld, finishTicket } from "./finish-world.ts";
import { answerReady, autoStart } from "./reassign.ts";

export const OLD_IMAGE = pictureImage([16, 96, 208]);
export const NEW_IMAGE = pictureImage([208, 96, 16]);
const NAMES = new Map([
	[OLD_IMAGE.data, "old"],
	[NEW_IMAGE.data, "new"],
]);

/** Which pictures these are, by their bytes. */
export const imageNames = (images: ImageAttachment[]) =>
	images.map((i) => NAMES.get(i.data) ?? "unknown").sort();

/** A blocked ticket goes back to draft, gets `images`, and is approved again. */
export async function redraftWithImages(
	w: FinishWorld,
	d: DeviceClient,
	id: number,
	images: ImageAttachment[],
) {
	// Else the unblocked ticket starts before it is a draft.
	await autoStart(w, d, "nova", false);
	await answerReady(w, d.key, id);
	w.tickets.setStatusByUser(id, "draft");
	const { title, repo, story, kind, acceptance } = finishTicket(w, id);
	w.tickets.edit(
		id,
		{
			title,
			repo,
			story,
			kind,
			acceptance: acceptance.map((c) => c.text),
			images,
		},
		"user",
	);
	assert.deepEqual(
		(finishTicket(w, id).images ?? []).map((i) => i.data),
		images.map((i) => i.data),
		"the ticket's images after the edit",
	);
	await answerReady(w, d.key, id);
	await autoStart(w, d, "nova", true);
}
