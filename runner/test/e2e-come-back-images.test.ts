import assert from "node:assert/strict";
import { afterEach, before, test } from "node:test";
import { toldTo } from "./fixtures/art.ts";
import {
	backBlock,
	backReceived,
	backTicket,
	novaWorld,
} from "./fixtures/come-back.ts";
import {
	imageNames,
	NEW_IMAGE,
	OLD_IMAGE,
	redraftWithImages,
} from "./fixtures/come-back-images.ts";
import { finishSetup, finishTeardown } from "./fixtures/finish-world.ts";

before(() => finishSetup("fox-e2e-come-back-images-"));
afterEach(finishTeardown);

test("back to draft, the ticket's image swapped for another, approved again: the same session gets the new image, not the old one, and is told it replaces what it had [FOX-385 AC1]", async () => {
	const { w, d } = await novaWorld();
	const t = await backTicket(w, d.key, { images: [OLD_IMAGE] });
	const first = await backReceived(t, 1);
	assert.deepEqual(imageNames(first.images), ["old"], "the first message");
	await backBlock(t, "The hum", "Which note?");
	await redraftWithImages(w, d, t.id, [NEW_IMAGE]);
	const { text, images } = await backReceived(t, 2);
	assert.deepEqual(imageNames(images), ["new"], `attached to: ${text}`);
	toldTo(
		text,
		"these are the ticket's images now, in place of the earlier ones",
		/\b(images?|pictures?)\b/i,
		/\bticket\b/i,
		/\b(now|current(ly)?)\b/i,
		/replac|supersede|in place of|instead of/i,
	);
});
