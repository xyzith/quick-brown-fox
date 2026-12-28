/**
 * The fake Cloudflare Access login of the e2e hubs (FOX-67): one RS256 key
 * pair per test process, the team, the owner and their JWTs.
 */
import { type GenerateKeyPairResult, generateKeyPair, SignJWT } from "jose";

export const TEAM = "https://example-team.cloudflareaccess.com";
export const OWNER = "owner@example.com";

let keys: Promise<GenerateKeyPairResult> | undefined;
/** The key pair the test hub checks JWTs with (`accessKey: publicKey`). */
export const accessKeyPair = () => {
	keys ??= generateKeyPair("RS256");
	return keys;
};

/** An Access JWT for `aud` from `iss`, issued `ageS` ago and good for `ttlS`. */
export async function jwt(
	claims: Record<string, string>,
	aud: string,
	{
		ttlS = 3600,
		ageS = 0,
		iss = TEAM,
	}: { ttlS?: number; ageS?: number; iss?: string } = {},
) {
	const iat = Math.floor(Date.now() / 1000) - ageS;
	return new SignJWT(claims)
		.setProtectedHeader({ alg: "RS256" })
		.setIssuer(iss)
		.setAudience(aud)
		.setIssuedAt(iat)
		.setExpirationTime(iat + ttlS)
		.sign((await accessKeyPair()).privateKey);
}

/** The owner's request headers through the admin app. */
export const ownerHeaders = async (ttlS?: number) => ({
	"Cf-Access-Jwt-Assertion": await jwt({ email: OWNER }, "aud-admin", { ttlS }),
});
