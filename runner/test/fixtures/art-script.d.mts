/** The colours of candidates 1..4 of round 1, in order (then noise on top). */
export const ART_COLORS: [number, number, number][];
/** Candidates per batch. */
export const ART_COUNT: number;
/** Width and height of a candidate's original. */
export const ART_SIZE: number;
/** One turn of an art session (undefined: `id` is none). */
export function artTurn(
	id: string,
	text: string,
	cwd: string,
): { say?: string; quota?: string } | undefined;
