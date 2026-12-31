import { fromBase64Url } from "./b64.ts";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const DOMAIN = new TextEncoder().encode("fox-pair-v1");

/** How long a pairing request waits for its code; the page and the runner each time it. */
export const PAIR_TIMEOUT_MS = 600_000;

/**
 * Short comparison code for pairing: SHA-256 over both public keys, first
 * 40 bits as 8 base32 chars. The browser shows it; the user types it on
 * the runner. A hub that swaps either key gets a different code.
 */
export async function pairCode(
	devicePub: string,
	runnerPub: string,
): Promise<string> {
	const d = fromBase64Url(devicePub);
	const r = fromBase64Url(runnerPub);
	const buf = new Uint8Array(DOMAIN.length + d.length + r.length);
	buf.set(DOMAIN, 0);
	buf.set(d, DOMAIN.length);
	buf.set(r, DOMAIN.length + d.length);
	const h = new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
	return base32(h, 8);
}

/** The first `chars` × 5 bits of `bytes` as base32 (RFC 4648 alphabet). */
export function base32(bytes: Uint8Array, chars: number): string {
	let n = 0n;
	const need = Math.ceil((chars * 5) / 8);
	for (const b of bytes.subarray(0, need)) n = (n << 8n) | BigInt(b);
	const extra = need * 8 - chars * 5;
	n >>= BigInt(extra);
	let out = "";
	for (let i = chars - 1; i >= 0; i--)
		out += BASE32[Number((n >> BigInt(i * 5)) & 31n)];
	return out;
}

/** Uppercase, drop spaces and dashes. */
export function normalizePairCode(typed: string): string {
	return typed.toUpperCase().replace(/[\s-]/g, "");
}

/** Constant-time compare of a typed code against the expected one. */
export function pairCodeMatches(typed: string, expected: string): boolean {
	const a = normalizePairCode(typed);
	if (a.length !== expected.length || expected.length === 0) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++)
		diff |= a.charCodeAt(i) ^ expected.charCodeAt(i);
	return diff === 0;
}
