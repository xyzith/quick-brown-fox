import { fromBase64Url, toBase64Url } from "./b64.ts";

const ALG = { name: "ECDSA", namedCurve: "P-256" } as const;

/** A private key plus its public half, ready to sign envelopes. */
export interface SigningKey {
	/** Key id: sent as `from`, derived from `pub`. */
	kid: string;
	/** Raw uncompressed P-256 public key, base64url (65 bytes). */
	pub: string;
	privateKey: CryptoKey;
}

export async function keyId(pub: string): Promise<string> {
	const hash = await crypto.subtle.digest("SHA-256", fromBase64Url(pub));
	return toBase64Url(new Uint8Array(hash).slice(0, 16));
}

async function fromPair(
	privateKey: CryptoKey,
	publicKey: CryptoKey,
): Promise<SigningKey> {
	const pub = toBase64Url(
		new Uint8Array(await crypto.subtle.exportKey("raw", publicKey)),
	);
	return { kid: await keyId(pub), pub, privateKey };
}

/**
 * New P-256 signing key. Browsers keep the default (non-extractable, stored
 * as a CryptoKey in IndexedDB). The runner needs `extractable` once, to
 * write the key to disk.
 */
export async function generateSigningKey({
	extractable = false,
} = {}): Promise<SigningKey> {
	const pair = await crypto.subtle.generateKey(ALG, extractable, [
		"sign",
		"verify",
	]);
	return fromPair(pair.privateKey, pair.publicKey);
}

export async function importPublicKey(pub: string): Promise<CryptoKey> {
	const raw = fromBase64Url(pub);
	if (raw.length !== 65 || raw[0] !== 4)
		throw new Error("not a raw P-256 public key");
	return crypto.subtle.importKey("raw", raw, ALG, true, ["verify"]);
}

export async function exportPrivateJwk(key: CryptoKey): Promise<JsonWebKey> {
	return crypto.subtle.exportKey("jwk", key);
}

/** Restores a key saved with exportPrivateJwk. The result is non-extractable. */
export async function importPrivateJwk(jwk: JsonWebKey): Promise<SigningKey> {
	const { d: _d, key_ops: _ops, ...pubJwk } = jwk;
	const privateKey = await crypto.subtle.importKey("jwk", jwk, ALG, false, [
		"sign",
	]);
	const publicKey = await crypto.subtle.importKey("jwk", pubJwk, ALG, true, [
		"verify",
	]);
	return fromPair(privateKey, publicKey);
}
