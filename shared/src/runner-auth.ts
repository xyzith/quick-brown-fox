import { fromBase64Url, toBase64Url } from "./b64.ts";
import { canonicalJson } from "./canonical.ts";
import { importPublicKey, type SigningKey } from "./keys.ts";
import { base32 } from "./pair.ts";

/**
 * Runner identity at the hub. The runner's key (runner-key.json, the same
 * P-256 key it signs envelopes with) is its identity; the hub keeps a table
 * of approved public keys. Cloudflare Access only says "a Quick Brown Fox runner".
 *
 *   runner → hub   hello {runnerPub, name?}
 *   hub → runner   challenge {nonce}        fresh, random, one per connection
 *   runner → hub   auth {sig}               over runnerAuthBytes(nonce, runnerPub)
 *   hub → runner   auth.state {state, …}    paired (its record's runner) or pending
 */

const SIGN = { name: "ECDSA", hash: "SHA-256" } as const;
/** What a challenge signature covers: never a valid envelope, never another nonce. */
const AUTH_TAG = "fox.runner.auth.v1";
const FP_DOMAIN = new TextEncoder().encode("fox-runner-key-v1");

function runnerAuthBytes(nonce: string, runnerPub: string) {
	return new TextEncoder().encode(
		canonicalJson({ t: AUTH_TAG, nonce, runnerPub }),
	);
}

/** 32 random bytes, base64url. */
export function newNonce(): string {
	return toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function signRunnerAuth(
	key: SigningKey,
	nonce: string,
): Promise<string> {
	const sig = await crypto.subtle.sign(
		SIGN,
		key.privateKey,
		runnerAuthBytes(nonce, key.pub),
	);
	return toBase64Url(new Uint8Array(sig));
}

/** False for a bad key, a bad signature, or one over another nonce or key. */
export async function verifyRunnerAuth(
	runnerPub: string,
	nonce: string,
	sig: string,
): Promise<boolean> {
	try {
		return await crypto.subtle.verify(
			SIGN,
			await importPublicKey(runnerPub),
			fromBase64Url(sig),
			runnerAuthBytes(nonce, runnerPub),
		);
	} catch {
		return false;
	}
}

/**
 * The runner key's pairing code: SHA-256 over a domain tag and the raw
 * public key, first 60 bits as 12 base32 chars in groups of four
 * ("ABCD-EFGH-JKLM"). The runner logs it; /admin shows it next to the
 * pending runner.
 */
export async function runnerKeyCode(runnerPub: string): Promise<string> {
	const raw = fromBase64Url(runnerPub);
	const buf = new Uint8Array(FP_DOMAIN.length + raw.length);
	buf.set(FP_DOMAIN, 0);
	buf.set(raw, FP_DOMAIN.length);
	const h = new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
	const s = base32(h, 12);
	return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}
