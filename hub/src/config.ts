import { isIPv4 } from "node:net";

export interface HubConfig {
	/** Cloudflare Access team URL, the JWT `iss`. */
	issuer: string;
	/** AUD tag of each Access app in front of the hub. */
	aud: { hub: string; admin: string };
	/** Lower-cased owner emails. Anyone not listed is refused. */
	owners: string[];
	/**
	 * The runner's Access app (service token only): the door. Any service
	 * token on it gets to /runner/ws; which runner it is
	 * comes from the hub's own pairing table, never the token. Absent = no
	 * runner.
	 */
	runner?: { aud: string };
}

export interface ServerConfig extends HubConfig {
	host: string;
	port: number;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
	const v = env[name]?.trim();
	if (!v) throw new Error(`missing env ${name}`);
	return v;
}

function emails(env: NodeJS.ProcessEnv, name: string): string[] {
	return (env[name] ?? "")
		.split(",")
		.map((e) => e.trim().toLowerCase())
		.filter(Boolean);
}

/** Loopback only: the tunnel is the one way in, so any other HOST is refused. */
function loopbackHost(host: string): string {
	const loopback =
		host === "localhost" ||
		host === "::1" ||
		(isIPv4(host) && host.startsWith("127."));
	if (!loopback)
		throw new Error(
			`HOST=${host} is not a loopback address: the hub listens on loopback only, behind the Cloudflare tunnel; use 127.0.0.1 or leave HOST out`,
		);
	return host;
}

export function loadConfig(
	env = process.env,
	warn: (m: string) => void = (m) => console.warn(`fox: ${m}`),
): ServerConfig {
	const owners = emails(env, "OWNER_EMAILS");
	if (!owners.length) throw new Error("OWNER_EMAILS is empty");

	const runnerAud = env.ACCESS_AUD_RUNNER?.trim();
	if (env.RUNNER_TOKEN_CN?.trim())
		warn(
			"RUNNER_TOKEN_CN is no longer used (runners pair in /admin; any token on the runner app may connect); remove it from the env",
		);

	return {
		issuer: required(env, "ACCESS_TEAM_DOMAIN").replace(/\/+$/, ""),
		aud: {
			hub: required(env, "ACCESS_AUD_HUB"),
			admin: required(env, "ACCESS_AUD_ADMIN"),
		},
		owners,
		runner: runnerAud ? { aud: runnerAud } : undefined,
		host: loopbackHost(env.HOST?.trim() || "127.0.0.1"),
		port: Number(env.PORT ?? 3010),
	};
}
