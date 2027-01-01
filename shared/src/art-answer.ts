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

/** The owner's answer about one resource of a round (FOX-292). */
export type ResourceAnswer = Exclude<CandidateAnswer, { action: "answer" }>;

/** One resource of a round and its candidates' numbers. */
export interface ResourceGroup {
	name: string;
	/** Its first candidate's number in the round. */
	first: number;
	count: number;
}

/** How many of the blocker's images can be picked; the comparisons come after them. */
export function candidateCount(b: Pick<Blocker, "images" | "comparisons">) {
	return (b.images?.length ?? 0) - (b.comparisons ?? 0);
}

/** Whether the blocked ticket is answered by picking a candidate. */
export function picksCandidate<T extends Pick<Ticket, "blocker" | "kind">>(
	t: T,
): t is T & { blocker: Blocker } {
	return (
		kindOf(t) === "art" &&
		!!t.blocker &&
		t.blocker.by !== "runner" &&
		candidateCount(t.blocker) > 0
	);
}

/**
 * The resources the owner answers one by one (FOX-292); [] when the
 * candidates are of one thing, or the session did not say.
 */
export function resourceGroups(b: Pick<Blocker, "resources">): ResourceGroup[] {
	if (!b.resources || b.resources.length < 2) return [];
	let first = 1;
	return b.resources.map(({ name, images: count }) => {
		const g = { name, first, count };
		first += count;
		return g;
	});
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

/** What an action says; `rejected` = what "none of them" turns down. */
function verdict(a: ResourceAnswer, rejected: string): string {
	const text = a.text.trim();
	switch (a.action) {
		case "use":
			return `use image ${a.image}. It is the final pick.${text && `\nThe owner adds:\n${text}`}`;
		case "change":
			return `change image ${a.image}. Start from that image and make this change:\n${text}`;
		case "redraw":
			return `none of them. ${rejected} is rejected; redraw it. The reason:\n${text}`;
	}
}

export function candidateAnswerText(
	b: Pick<Blocker, "where">,
	a: CandidateAnswer,
): string {
	const about = `The owner's answer to "${b.where}":`;
	if (a.action !== "answer") return `${about} ${verdict(a, "The whole round")}`;
	const text = a.text.trim();
	return a.image
		? `${about} image ${a.image} is picked, and the owner writes:\n${text}`
		: text;
}

/**
 * The answer to a round of several resources (FOX-292): one entry per
 * resource, in the round's order, then what the owner says about all of it.
 */
export function resourceAnswersText(
	b: Pick<Blocker, "where">,
	answers: { name: string; answer?: ResourceAnswer }[],
	overall: string,
): string {
	const text = overall.trim();
	return [
		`The owner's answer to "${b.where}", one resource at a time:`,
		...answers.map(
			({ name, answer }) =>
				`${name}: ${answer ? verdict(answer, "Only this resource") : "not answered yet."}`,
		),
		...(text ? [`The owner's comment on the whole round:\n${text}`] : []),
	].join("\n\n");
}
