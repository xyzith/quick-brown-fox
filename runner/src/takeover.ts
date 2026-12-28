import {
	AUTH_TYPE,
	type Handover,
	type RunnerId,
	type Ticket,
} from "@fox/shared";
import { commitOf } from "./sync.ts";

/**
 * Why runner `me` does not start ticket `t` (FOX-65), if it does not: the
 * ticket is on another runner (ranOn), or its grant is a reassign to
 * another runner. Checked before anything is spent; the ticket stays ready.
 */
export function notHere(
	t: Ticket,
	me: RunnerId | undefined,
): string | undefined {
	if (t.ranOn && t.ranOn !== me)
		return `The ticket is on another runner (${t.ranOn}); this runner does not start it (to change runner, the owner reassigns it)`;
	const g = t.authorization;
	if (g?.type === AUTH_TYPE && g.body.runner && g.body.runner !== me)
		return `The grant reassigns it to another runner (${g.body.runner}); this runner does not start it`;
	return undefined;
}

/**
 * The commit a taken-over ticket's new session starts at (FOX-65): the
 * last hand-in, which the start's sync just fetched from fox-sync; undefined
 * = the base (no hand-in, or its commit is not there).
 */
export async function takeoverStart(
	cwd: string,
	h: Handover,
): Promise<string | undefined> {
	if (!h.head) return undefined;
	return (await commitOf(cwd, h.head)) === h.head ? h.head : undefined;
}
