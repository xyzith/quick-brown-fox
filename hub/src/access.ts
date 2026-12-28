import type { MiddlewareHandler } from "hono";
import { type CryptoKey, type JWTVerifyGetKey, jwtVerify } from "jose";
import type { HubConfig } from "./config.ts";

/** Which Access app let a person through. */
export type AccessApp = "hub" | "admin";

/** A person, from an Access login. */
export interface Identity {
	email: string;
	app: AccessApp;
	/** The Access JWT's issue and expiry times (seconds), when it has them. */
	iat?: number;
	exp?: number;
}

/**
 * Something with a service token on the runner Access app. Only the door:
 * which runner it is, the hub learns from its signed challenge.
 */
export interface ServiceIdentity {
	commonName: string;
}

export type AccessKey = CryptoKey | JWTVerifyGetKey;

/** The only path a service token may reach. */
export const RUNNER_WS_PATH = "/runner/ws";

declare module "hono" {
	interface ContextVariableMap {
		identity: Identity;
		service: ServiceIdentity;
	}
}

/**
 * Verifies the Cloudflare Access JWT on every request.
 * Bad or missing token → 401. Valid token for an email not in OWNER_EMAILS → 403.
 * A runner service token may reach RUNNER_WS_PATH and nothing else; a person
 * may reach everything except it.
 */
export function accessAuth(
	config: HubConfig,
	key: AccessKey,
): MiddlewareHandler {
	const audiences = [config.aud.hub, config.aud.admin];
	if (config.runner) audiences.push(config.runner.aud);
	return async (c, next) => {
		const token = c.req.header("Cf-Access-Jwt-Assertion");
		if (!token) return c.text("missing Access token", 401);

		let payload: Awaited<ReturnType<typeof jwtVerify>>["payload"];
		try {
			// jose's overloads split on key type; both branches are the same call.
			({ payload } = await jwtVerify(token, key as CryptoKey, {
				issuer: config.issuer,
				audience: audiences,
				algorithms: ["RS256"],
			}));
		} catch {
			return c.text("invalid Access token", 401);
		}

		const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
		const isRunnerPath = c.req.path === RUNNER_WS_PATH;

		if (config.runner && aud.includes(config.runner.aud)) {
			if (!isRunnerPath) return c.text("forbidden", 403);
			const cn = payload.common_name;
			c.set("service", { commonName: typeof cn === "string" ? cn : "" });
			return next();
		}

		if (isRunnerPath) return c.text("forbidden", 403);
		const app: AccessApp = aud.includes(config.aud.admin) ? "admin" : "hub";
		const email =
			typeof payload.email === "string" ? payload.email.toLowerCase() : "";
		if (!config.owners.includes(email)) return c.text("not on the list", 403);

		c.set("identity", { email, app, iat: payload.iat, exp: payload.exp });
		await next();
	};
}

/** /admin needs the admin Access app. */
export const requireAdmin: MiddlewareHandler = async (c, next) => {
	if (c.get("identity")?.app !== "admin") return c.text("forbidden", 403);
	await next();
};

/**
 * A WebSocket is not held to the same-origin policy, and the admin cookie goes
 * along on cross-site requests: only the hub's own page may connect. The
 * scheme is not compared: the tunnel reaches the hub over plain http. No
 * Origin means no browser, which still needs the owner's JWT.
 */
export const requireOwnOrigin: MiddlewareHandler = async (c, next) => {
	const origin = c.req.header("Origin");
	if (
		origin !== undefined &&
		URL.parse(origin)?.host !== (c.req.header("Host") ?? "")
	)
		return c.text("forbidden", 403);
	await next();
};

/** Belt and braces on the runner route: accessAuth must have set a service identity. */
export const requireRunner: MiddlewareHandler = async (c, next) => {
	if (!c.get("service")) return c.text("forbidden", 403);
	await next();
};
