import type { BlockerImage, PictureLink } from "./images.ts";
import type { Ticket } from "./tickets.ts";

/**
 * Something a ticket made that the owner opens to look at or play (FOX-323):
 * an art ticket's final picture, a prototype, a tool. Recorded by the ticket's
 * own session (`ticket artifact`), the same title again replacing it. Not
 * part of the spec.
 */
export interface Artifact {
	/** Names it within its ticket. */
	title: string;
	/** The file or folder, relative to the repo's root ("." = the root). */
	path: string;
	/** How to start it, before and after Accept. */
	run?: { command: string; note: string };
	/** The session that recorded it. */
	by: string;
	at: string;
	/**
	 * The path was no longer on the repo's base at the last check (one follows
	 * every Accept in that repo): not shown until it is back.
	 */
	gone?: true;
}

/** An artifact as the ticket's page gets it, with the addresses of its pictures. */
export type ShownArtifact = Artifact & {
	images: BlockerImage<PictureLink>[];
};

/** At most this many artifacts per ticket. */
export const MAX_ARTIFACTS = 20;

/** What a runner found on a repo's base, of the paths the hub asked about. */
export interface ArtifactPaths {
	there: string[];
	gone: string[];
}

/** Why an art ticket cannot be handed in yet (hub and runner alike), if it cannot. */
export const artifactMissing = (
	t: Pick<Ticket, "kind" | "artifacts">,
): string | undefined =>
	t.kind === "art" && !t.artifacts?.length
		? "not handed in: an art ticket needs at least one artifact first; record each final picture with ticket artifact --title T --path P --image FILE, then hand in again"
		: undefined;
