import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { type BlockerImage, mapPictures } from "@fox/shared";

/**
 * The pictures of a ticket's blocker and artifacts (FOX-340), each different
 * one once per owner of it: `artifact` is the artifact's title, "" = the
 * blocker. The lists in `blocker_images` and `artifact_images` name them by hash.
 */
export const PICTURES_TABLE = `
	CREATE TABLE IF NOT EXISTS pictures (
		ticket INTEGER NOT NULL REFERENCES tickets(id),
		artifact TEXT NOT NULL,
		hash TEXT NOT NULL,
		type TEXT NOT NULL,
		data BLOB NOT NULL,
		PRIMARY KEY (ticket, artifact, hash)
	);
`;

export interface Picture {
	type: string;
	data: Uint8Array<ArrayBuffer>;
}

/** Deletes the pictures `artifact` has; its list is the caller's. */
export function dropPictures(
	db: DatabaseSync,
	ticket: number,
	artifact: string,
) {
	db.prepare("DELETE FROM pictures WHERE ticket = ? AND artifact = ?").run(
		ticket,
		artifact,
	);
}

/** Stores `images` in place of the ones `artifact` had; returns the list to keep, as JSON. */
export function savePictures(
	db: DatabaseSync,
	ticket: number,
	artifact: string,
	images: BlockerImage[],
): string {
	// A savepoint, not a transaction: a migration already runs in one.
	db.exec("SAVEPOINT pictures");
	try {
		dropPictures(db, ticket, artifact);
		const insert = db.prepare(
			"INSERT OR IGNORE INTO pictures (ticket, artifact, hash, type, data) VALUES (?, ?, ?, ?, ?)",
		);
		const list = images.map((image) =>
			mapPictures(image, ({ mediaType, data }) => {
				const bytes = Buffer.from(data, "base64");
				const hash = createHash("sha256").update(bytes).digest("hex");
				insert.run(ticket, artifact, hash, mediaType, bytes);
				return { hash };
			}),
		);
		db.exec("RELEASE pictures");
		return JSON.stringify(list);
	} catch (e) {
		db.exec("ROLLBACK TO pictures; RELEASE pictures");
		throw e;
	}
}

/** A list `savePictures` returned, each picture as the address `ticketApi` serves it at. */
export function linkedPictures(
	ticket: number,
	list: unknown,
): BlockerImage<{ url: string }>[] {
	const images = JSON.parse(String(list)) as BlockerImage<{ hash: string }>[];
	return images.map((image) =>
		mapPictures(image, ({ hash }) => ({
			url: `/admin/api/tickets/${ticket}/pictures/${hash}`,
		})),
	);
}
