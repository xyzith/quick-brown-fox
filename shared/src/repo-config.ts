import {
	type Envelope,
	isEnvelope,
	signEnvelope,
	type VerifierOptions,
	verifySignature,
} from "./envelope.ts";
import type { SigningKey } from "./keys.ts";
import type { Repo } from "./repos.ts";
import { isRunnerId, type RunnerId } from "./runner-id.ts";

/**
 * A repo's settings as the owner saved them (FOX-128): what a runner
 * clones (`url` into `path` under its repo root) and runs at 驗收
 * (`deploy`, bash; "" = no deploy) and on which runner (`deployOn`; none =
 * the one the ticket ran on, as settings signed before it say). The
 * owner's device signs them on Save;
 * the hub stores the envelope with the row and cannot change a value
 * without the runner noticing. A stored grant like a start authorization:
 * checked with the signing key only, never by the live Verifier.
 */
export const REPO_CONFIG_TYPE = "repo.config";

/**
 * The runner that deploys a repo (FOX-347). `pub` is its key as the signing
 * browser pinned it: which runner has which id is only the hub's word, so a
 * runner knows itself by its key.
 */
export interface DeployOn {
	id: RunnerId;
	pub: string;
}

const isDeployOn = (v: unknown): v is DeployOn => {
	const o = v as Record<string, unknown> | null;
	return (
		typeof o === "object" &&
		o !== null &&
		Object.keys(o).length === 2 &&
		isRunnerId(o.id) &&
		typeof o.pub === "string"
	);
};

export interface RepoSettings {
	name: string;
	url: string;
	path: string;
	deploy: string;
	deployOn?: DeployOn;
}

export interface RepoConfigBody extends RepoSettings {
	v: 1;
}

export type RepoConfig = Envelope<typeof REPO_CONFIG_TYPE, RepoConfigBody>;

export const MAX_REPO_NAME = 64;
export const MAX_REPO_URL = 2000;
export const MAX_REPO_PATH = 500;
export const MAX_DEPLOY_SCRIPT = 100_000;

/** A save made from settings that are no longer the stored ones. */
export const REPO_STALE =
	"These settings were already updated elsewhere; reload the page to see them";

/** Why a repo name is refused, if it is. */
export function badRepoName(name: unknown): string | undefined {
	if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name))
		return "name: letters, digits, '.', '_' or '-', starting with a letter or digit";
	if (name.length > MAX_REPO_NAME)
		return `name: at most ${MAX_REPO_NAME} characters`;
	return undefined;
}

/** Why a repo path (relative to the home dir) is refused, if it is. */
export function badRepoPath(path: unknown): string | undefined {
	if (
		typeof path !== "string" ||
		!path.trim() ||
		path !== path.trim() ||
		path.startsWith("/") ||
		path.endsWith("/") ||
		path.length > MAX_REPO_PATH ||
		path.split("/").some((p) => p === "" || p === "." || p === "..")
	)
		return "path: relative to the home dir (like work/<name>), no '.' or '..' parts";
	return undefined;
}

/** Why a git URL is refused, if it is (never one git could read as an option). */
export function badRepoUrl(url: unknown): string | undefined {
	if (
		typeof url !== "string" ||
		!url.trim() ||
		url !== url.trim() ||
		url.startsWith("-") ||
		url.length > MAX_REPO_URL ||
		/\s/.test(url)
	)
		return "Git URL: a URL or path git can clone, without spaces";
	return undefined;
}

/** Why a repo's settings are refused, if they are. */
export function badRepoSettings(s: unknown): string | undefined {
	if (typeof s !== "object" || s === null) return "settings missing";
	const o = s as Record<string, unknown>;
	if (typeof o.deploy !== "string" || o.deploy.length > MAX_DEPLOY_SCRIPT)
		return `Deploy script: at most ${MAX_DEPLOY_SCRIPT} characters`;
	if (o.deployOn !== undefined && !isDeployOn(o.deployOn))
		return "Deploy on: not a runner";
	return badRepoName(o.name) ?? badRepoUrl(o.url) ?? badRepoPath(o.path);
}

/**
 * Shape check of a signed config; not the signature, nor the values (the
 * hub checks those with badRepoSettings when the page saves one; a runner
 * takes what the owner signed, an absolute test path included).
 */
export function isRepoConfig(x: unknown): x is RepoConfig {
	if (!isEnvelope(x) || x.type !== REPO_CONFIG_TYPE) return false;
	const b = x.body as Record<string, unknown> | null;
	return (
		typeof b === "object" &&
		b !== null &&
		b.v === 1 &&
		Object.keys(b).length === ("deployOn" in b ? 6 : 5) &&
		(!("deployOn" in b) || isDeployOn(b.deployOn)) &&
		(["name", "url", "path", "deploy"] as const).every(
			(k) => typeof b[k] === "string",
		)
	);
}

/** The owner's device signs a repo's settings (the Repos tab's Add / Save). */
export function signRepoConfig(
	key: SigningKey,
	s: RepoSettings,
): Promise<RepoConfig> {
	const body: RepoConfigBody = {
		v: 1,
		name: s.name,
		url: s.url,
		path: s.path,
		deploy: s.deploy,
		...(s.deployOn && { deployOn: s.deployOn }),
	};
	return signEnvelope(key, REPO_CONFIG_TYPE, body);
}

export type RepoConfigCheck =
	| { ok: true; settings: RepoSettings; signedAt: number }
	| { ok: false; reason: "unsigned" | "signature"; error: string };

/**
 * A runner's check before it clones `r` or runs its deploy script:
 * signed by a device it trusts, and the row the hub sent says exactly
 * what was signed. `error` names the repo and why.
 */
export async function checkRepoConfig(
	r: Repo,
	lookup: VerifierOptions["lookup"],
): Promise<RepoConfigCheck> {
	if (r.config === undefined)
		return {
			ok: false,
			reason: "unsigned",
			error: `the settings of repo ${r.name} are not signed yet: open it in the Repos tab and press Save`,
		};
	const bad = (why: string): RepoConfigCheck => ({
		ok: false,
		reason: "signature",
		error: `the settings of repo ${r.name} do not match the owner's signature (${why})`,
	});
	const c = r.config;
	if (!isRepoConfig(c)) return bad("malformed");
	const key = await lookup(c.from);
	if (!key) return bad("signed by a device this runner does not know");
	if (!(await verifySignature(c, key))) return bad("bad signature");
	const b = c.body;
	for (const k of ["name", "url", "path", "deploy"] as const)
		if (b[k] !== (r[k] ?? "")) return bad(`${k} changed`);
	return {
		ok: true,
		signedAt: c.ts,
		settings: {
			name: b.name,
			url: b.url,
			path: b.path,
			deploy: b.deploy,
			// Only the signed body has it: the row has no copy to compare.
			...(b.deployOn && { deployOn: b.deployOn }),
		},
	};
}
