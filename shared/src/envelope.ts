import { fromBase64Url, toBase64Url } from "./b64.ts";
import { canonicalJson } from "./canonical.ts";
import type { SigningKey } from "./keys.ts";
import { PROTOCOL_VERSION } from "./version.ts";

/** A signed message. Browser → runner is signed by the device key, runner → browser by the runner key. */
export interface Envelope<T extends string = string, B = unknown> {
	/** PROTOCOL_VERSION; anything else is refused. */
	v: number;
	/** Random, unique per message; the replay check keys on it. */
	id: string;
	/** Sender clock, ms since epoch. */
	ts: number;
	/** kid of the signing key. */
	from: string;
	type: T;
	body: B;
	/** ECDSA P-256 / SHA-256, raw r‖s, base64url, over canonicalJson of the other fields. */
	sig: string;
}

const SIGN = { name: "ECDSA", hash: "SHA-256" } as const;
const MAX_ID = 64;

function signedBytes(env: Omit<Envelope, "sig">): Uint8Array<ArrayBuffer> {
	const { v, id, ts, from, type, body } = env;
	return new TextEncoder().encode(
		canonicalJson({ v, id, ts, from, type, body }),
	);
}

export function isEnvelope(x: unknown): x is Envelope {
	if (typeof x !== "object" || x === null) return false;
	const e = x as Record<string, unknown>;
	return (
		e.v === PROTOCOL_VERSION &&
		typeof e.id === "string" &&
		e.id.length > 0 &&
		e.id.length <= MAX_ID &&
		typeof e.ts === "number" &&
		Number.isFinite(e.ts) &&
		typeof e.from === "string" &&
		typeof e.type === "string" &&
		"body" in e &&
		e.body !== undefined &&
		typeof e.sig === "string"
	);
}

export async function signEnvelope<T extends string, B>(
	key: SigningKey,
	type: T,
	body: B,
	opts: { id?: string; ts?: number } = {},
): Promise<Envelope<T, B>> {
	const unsigned = {
		v: PROTOCOL_VERSION,
		id: opts.id ?? crypto.randomUUID(),
		ts: opts.ts ?? Date.now(),
		from: key.kid,
		type,
		body,
	};
	const sig = await crypto.subtle.sign(
		SIGN,
		key.privateKey,
		signedBytes(unsigned),
	);
	return { ...unsigned, sig: toBase64Url(new Uint8Array(sig)) };
}

/** Signature check only. Freshness and replay belong to Verifier. */
export async function verifySignature(
	env: unknown,
	publicKey: CryptoKey,
): Promise<boolean> {
	if (!isEnvelope(env)) return false;
	try {
		return await crypto.subtle.verify(
			SIGN,
			publicKey,
			fromBase64Url(env.sig),
			signedBytes(env),
		);
	} catch {
		return false;
	}
}

export type VerifyResult =
	| { ok: true }
	| {
			ok: false;
			reason:
				| "malformed"
				| "unknown-key"
				| "stale"
				| "bad-signature"
				| "replay";
	  };

export interface VerifierOptions {
	/** Public key for a kid, or undefined if it is not trusted. */
	lookup: (
		kid: string,
	) => Promise<CryptoKey | undefined> | CryptoKey | undefined;
	/** Max |now - ts|. Default 60s. */
	windowMs?: number;
	/** Refuse anything stamped before this (process start), so a restart does not reopen the replay window. */
	notBefore?: number;
	now?: () => number;
}

/** How far two machines' clocks may be apart. */
export const CLOCK_SKEW_MS = 60_000;

/** Full receive-side check: known key, fresh ts, valid signature, id not seen before. */
export class Verifier {
	readonly #lookup: VerifierOptions["lookup"];
	readonly #window: number;
	readonly #notBefore: number;
	readonly #now: () => number;
	readonly #seen = new Map<string, number>();

	constructor(opts: VerifierOptions) {
		this.#lookup = opts.lookup;
		this.#window = opts.windowMs ?? CLOCK_SKEW_MS;
		this.#notBefore = opts.notBefore ?? Number.NEGATIVE_INFINITY;
		this.#now = opts.now ?? Date.now;
	}

	get seenCount(): number {
		return this.#seen.size;
	}

	async verify(env: unknown): Promise<VerifyResult> {
		if (!isEnvelope(env)) return { ok: false, reason: "malformed" };
		const key = await this.#lookup(env.from);
		if (!key) return { ok: false, reason: "unknown-key" };
		const now = this.#now();
		if (Math.abs(now - env.ts) > this.#window || env.ts < this.#notBefore)
			return { ok: false, reason: "stale" };
		if (!(await verifySignature(env, key)))
			return { ok: false, reason: "bad-signature" };
		this.#prune(now);
		// Only signed envelopes reach here, so a forger cannot burn ids.
		const seenKey = `${env.from}:${env.id}`;
		if (this.#seen.has(seenKey)) return { ok: false, reason: "replay" };
		this.#seen.set(seenKey, env.ts);
		return { ok: true };
	}

	#prune(now: number) {
		// Anything older than the window would be refused as stale anyway.
		for (const [k, ts] of this.#seen)
			if (now - ts > this.#window * 2) this.#seen.delete(k);
	}
}
