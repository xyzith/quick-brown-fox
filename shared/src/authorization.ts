import { toBase64Url } from "./b64.ts";
import { canonicalJson } from "./canonical.ts";
import {
	type Envelope,
	isEnvelope,
	signEnvelope,
	type VerifierOptions,
	verifySignature,
} from "./envelope.ts";
import type { ImageAttachment } from "./images.ts";
import type { SigningKey } from "./keys.ts";
import { isRunnerId, type RunnerId } from "./runner-id.ts";
import {
	type AnswerImages,
	type Criterion,
	kindOf,
	type Ticket,
	type TicketKind,
	ticketRef,
	type Weight,
} from "./tickets.ts";

/**
 * A start authorization: the owner's device signs "ticket N, with exactly
 * this spec, may be started once". The hub stores it with the ticket and
 * hands it to the runner, which checks it before every start (auto or
 * manual). The hub cannot forge one, and cannot change the spec or the
 * overrule notes without the runner noticing.
 *
 * It is a signed envelope (same signing code as commands) of type
 * `ticket.authorize`; `id` is the authorization id, `ts` its time. It is a
 * stored grant, so it never goes through the live Verifier (60s window,
 * notBefore, seen ids): the runner keeps its own used-id list instead.
 */
export const AUTH_TYPE = "ticket.authorize";

export interface AuthBody {
	v: 1;
	ticket: number;
	/** specHash() of the spec the owner saw. */
	specHash: string;
	/** Overrule notes in force, decision id → note. */
	notes?: Record<string, string>;
	/** The owner's note for the next run: the 解除卡點 answer or the 補充指示 typed at 核准 / 退回重做 (#55; 推翻 carries it over). */
	prompt?: string;
	/**
	 * A reassign grant (FOX-65): the runner the owner moves the ticket to.
	 * Only that runner starts it; absent = whichever runner it is on.
	 */
	runner?: RunnerId;
}

export type TicketAuthorization = Envelope<typeof AUTH_TYPE, AuthBody>;

/**
 * A conflict grant (FOX-35): signed with every 驗收 press and sent
 * inside that ticket.accept. It may start the ticket once, only if that very
 * 驗收 hits a merge conflict (the runner holds it in memory while the 驗收
 * runs and spends its id when the 驗收 begins), and only for the commit
 * handed in then (`head`). It carries no prompt: the brief is #33's
 * small fix. Its own type, so no other start path takes it.
 */
export const CONFLICT_AUTH_TYPE = "ticket.authorize-conflict";

export interface ConflictAuthBody extends Omit<AuthBody, "prompt" | "runner"> {
	/** The handed-in commit (delivery.head) the 驗收 merges. */
	head: string;
	prompt?: never;
	runner?: never;
}

export type ConflictAuthorization = Envelope<
	typeof CONFLICT_AUTH_TYPE,
	ConflictAuthBody
>;

/** What the hub stores as a ticket's start grant. */
export type StartGrant = TicketAuthorization | ConflictAuthorization;

/** The part of a ticket an authorization covers. */
export interface SignedSpec {
	title: string;
	repo: string;
	story: string;
	acceptance: { id: string; text: string }[];
	weight: Weight;
	/**
	 * The ticket's kind (FOX-104), only when it is not feature: a feature
	 * ticket hashes as before, so grants signed before FOX-104 stay good.
	 */
	kind?: TicketKind;
	/**
	 * The ticket's images (FOX-97), only when it has any: a ticket without
	 * images hashes as before, so grants signed before FOX-97 stay good.
	 */
	images?: ImageAttachment[];
	/** The images of the owner's answers by hash (FOX-218), only when there are any. */
	answerImages?: AnswerImages[];
}

export function specOf(t: {
	title: string;
	repo: string;
	story: string;
	acceptance: Pick<Criterion, "id" | "text">[];
	weight: Weight;
	kind?: unknown;
	images?: ImageAttachment[];
	answerImages?: AnswerImages[];
}): SignedSpec {
	const kind = kindOf(t);
	return {
		title: t.title,
		repo: t.repo,
		story: t.story,
		acceptance: t.acceptance.map((c) => ({ id: c.id, text: c.text })),
		weight: t.weight,
		...(kind !== "feature" && { kind }),
		...(t.images?.length && {
			images: plainImages(t.images),
		}),
		...(t.answerImages?.length && {
			answerImages: t.answerImages.map((a) => ({
				at: a.at,
				where: a.where,
				hash: a.hash,
			})),
		}),
	};
}

/** Only the signed fields of images. */
export function plainImages(images: ImageAttachment[]): ImageAttachment[] {
	return images.map((i) => ({ mediaType: i.mediaType, data: i.data }));
}

/** SHA-256 over canonical JSON, base64url. */
async function hashOf(value: unknown) {
	const bytes = new TextEncoder().encode(canonicalJson(value));
	return toBase64Url(
		new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
	);
}

/** SHA-256 over canonical JSON of the full spec, base64url. */
export async function specHash(t: Parameters<typeof specOf>[0]) {
	return hashOf(specOf(t));
}

/** What `AnswerImages.hash` is of these images (FOX-218). */
export async function imagesHash(images: ImageAttachment[]) {
	return hashOf(plainImages(images));
}

/** Overrule notes currently on the ticket (what an authorization must carry). */
export function overruleNotes(t: Pick<Ticket, "decisions">) {
	const notes: Record<string, string> = {};
	for (const d of t.decisions)
		if (d.review === "overruled") notes[d.id] = d.note ?? "";
	return notes;
}

/** The note signed with the ticket's stored grant, if any; 推翻 re-signs it. */
export function approvalNote(
	t: Pick<Ticket, "authorization">,
): string | undefined {
	return t.authorization?.body.prompt;
}

export async function signAuthorization(
	key: SigningKey,
	t: Ticket,
	opts: {
		notes?: Record<string, string>;
		prompt?: string;
		/** A reassign grant to this runner (FOX-65). */
		runner?: RunnerId;
	} = {},
): Promise<TicketAuthorization> {
	const notes = opts.notes ?? overruleNotes(t);
	const body: AuthBody = {
		v: 1,
		ticket: t.id,
		specHash: await specHash(t),
		...(Object.keys(notes).length && { notes }),
		...(opts.prompt?.trim() && { prompt: opts.prompt.trim() }),
		...(opts.runner && { runner: opts.runner }),
	};
	return signEnvelope(key, AUTH_TYPE, body);
}

/** Signs the conflict grant for a 驗收 of `t` (in review, with a delivery). */
export async function signConflictAuthorization(
	key: SigningKey,
	t: Ticket,
): Promise<ConflictAuthorization> {
	if (!t.delivery)
		throw new Error(`ticket ${ticketRef(t.id)} has no handed-in branch`);
	const notes = overruleNotes(t);
	const body: ConflictAuthBody = {
		v: 1,
		ticket: t.id,
		specHash: await specHash(t),
		head: t.delivery.head,
		...(Object.keys(notes).length && { notes }),
	};
	return signEnvelope(key, CONFLICT_AUTH_TYPE, body);
}

const MAX_NOTE = 2000;

/** Shape check (hub and runner); says nothing about the signature. */
export function isAuthorization(x: unknown): x is TicketAuthorization {
	if (!isEnvelope(x) || x.type !== AUTH_TYPE || !isGrantBody(x.body))
		return false;
	const b = x.body as Record<string, unknown>;
	return (
		(b.prompt === undefined ||
			(typeof b.prompt === "string" && b.prompt.length <= 10_000)) &&
		(b.runner === undefined || isRunnerId(b.runner))
	);
}

/** Shape check of a conflict grant; says nothing about the signature. */
export function isConflictAuthorization(
	x: unknown,
): x is ConflictAuthorization {
	if (!isEnvelope(x) || x.type !== CONFLICT_AUTH_TYPE || !isGrantBody(x.body))
		return false;
	const b = x.body as Record<string, unknown>;
	return (
		b.prompt === undefined &&
		b.runner === undefined &&
		typeof b.head === "string" &&
		/^[0-9a-f]{40}$/.test(b.head)
	);
}

/** What both grants' bodies share: v, ticket, specHash, notes. */
function isGrantBody(b: unknown): boolean {
	if (typeof b !== "object" || b === null || Array.isArray(b)) return false;
	const o = b as Record<string, unknown>;
	if (o.v !== 1 || !Number.isSafeInteger(o.ticket)) return false;
	if (typeof o.specHash !== "string" || o.specHash.length > 100) return false;
	const notes = o.notes;
	if (notes !== undefined) {
		if (typeof notes !== "object" || notes === null || Array.isArray(notes))
			return false;
		const entries = Object.entries(notes);
		if (entries.length > 100) return false;
		for (const [k, v] of entries)
			if (k.length > 20 || typeof v !== "string" || v.length > MAX_NOTE)
				return false;
	}
	return true;
}

export type AuthCheck =
	| { ok: true; kid: string }
	| {
			ok: false;
			reason:
				| "missing"
				| "malformed"
				| "unknown-key"
				| "bad-signature"
				| "ticket"
				| "spec"
				| "notes"
				| "head";
			signed: boolean;
	  };

/**
 * Everything the runner checks before a start except "not used before":
 * signed by a known device, for this ticket, over this spec and these
 * overrule notes. `signed` says whether the signature itself was good (only
 * then is the id worth burning).
 */
export function checkAuthorization(
	auth: unknown,
	t: Ticket,
	lookup: KeyLookup,
): Promise<AuthCheck> {
	return checkGrant(auth, t, lookup, isAuthorization);
}

/**
 * The same for a conflict grant, which must also be for the commit the
 * ticket has handed in now.
 */
export async function checkConflictAuthorization(
	auth: unknown,
	t: Ticket,
	lookup: KeyLookup,
): Promise<AuthCheck> {
	const check = await checkGrant(auth, t, lookup, isConflictAuthorization);
	if (
		check.ok &&
		(auth as ConflictAuthorization).body.head !== t.delivery?.head
	)
		return { ok: false, reason: "head", signed: true };
	return check;
}

type KeyLookup = VerifierOptions["lookup"];

async function checkGrant(
	auth: unknown,
	t: Ticket,
	lookup: KeyLookup,
	shape: (x: unknown) => x is StartGrant,
): Promise<AuthCheck> {
	if (auth === undefined || auth === null)
		return { ok: false, reason: "missing", signed: false };
	if (!shape(auth)) return { ok: false, reason: "malformed", signed: false };
	const key = await lookup(auth.from);
	if (!key) return { ok: false, reason: "unknown-key", signed: false };
	if (!(await verifySignature(auth, key)))
		return { ok: false, reason: "bad-signature", signed: false };
	if (auth.body.ticket !== t.id)
		return { ok: false, reason: "ticket", signed: true };
	if (auth.body.specHash !== (await specHash(t)))
		return { ok: false, reason: "spec", signed: true };
	if (canonicalJson(auth.body.notes ?? {}) !== canonicalJson(overruleNotes(t)))
		return { ok: false, reason: "notes", signed: true };
	return { ok: true, kid: auth.from };
}
