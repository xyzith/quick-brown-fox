/**
 * The owner's answer to candidate pictures (FOX-218): which blockers take one,
 * and the text each action signs as the grant's prompt. The art session reads
 * that text, so it names the action, the round and the picture's number.
 */
import {
	type AnswerImages,
	type Blocker,
	kindOf,
	type Ticket,
} from "./tickets.ts";

export type CandidateAnswer =
	| { action: "use" | "change"; image: number; text: string }
	| { action: "redraw"; text: string }
	/** What the owner typed; `image` when one was picked as well. */
	| { action: "answer"; image?: number; text: string };

/** How many of the blocker's images can be picked; the comparisons come after them. */
export function candidateCount(b: Pick<Blocker, "images" | "comparisons">) {
	return (b.images?.length ?? 0) - (b.comparisons ?? 0);
}

/** Whether the blocked ticket is answered by picking a candidate. */
export function picksCandidate<T extends Pick<Ticket, "blocker" | "kind">>(
	t: T,
): t is T & { blocker: Blocker } {
	return kindOf(t) === "art" && !!t.blocker && candidateCount(t.blocker) > 0;
}

/**
 * The ticket's `answerImages` once its blocker is answered with images of
 * this hash: the page signs them, and the hub checks the grant against them.
 */
export function withAnswerImages(
	t: Pick<Ticket, "answerImages"> & { blocker: Blocker },
	hash: string,
): AnswerImages[] {
	const { at, where } = t.blocker;
	return [...(t.answerImages ?? []), { at, where, hash }];
}

export function candidateAnswerText(
	b: Pick<Blocker, "where">,
	a: CandidateAnswer,
): string {
	const about = `The owner's answer to "${b.where}":`;
	const text = a.text.trim();
	switch (a.action) {
		case "use":
			return `${about} use image ${a.image}. It is the final pick.${text && `\nThe owner adds:\n${text}`}`;
		case "change":
			return `${about} change image ${a.image}. Start from that image and make this change:\n${text}`;
		case "redraw":
			return `${about} none of them. The whole round is rejected; redraw it. The reason:\n${text}`;
		case "answer":
			return a.image
				? `${about} image ${a.image} is picked, and the owner writes:\n${text}`
				: text;
	}
}
