import {
	badRepoSettings,
	handlesRepo,
	type Repo,
	type RepoSettings,
	type RunnerId,
	repoByName,
	runnersInOrder,
	signRepoConfig,
} from "../../../shared/src/index.ts";
import { api, withTimeout } from "./api.ts";
import type { BrowserConn } from "./conn.ts";
import { el } from "./dom.ts";
import { formText } from "./form.ts";

/** A repo as the hub lists it. */
export interface ListedRepo extends Repo {
	/** The owner switched its tests to the Claude cloud. */
	cloud?: true;
}

/**
 * The hub's repo list (hub.db since FOX-128, edited in the Repos tab:
 * `GET /admin/api/repos`). FoxApp fetches it at boot and passes it down as
 * each view's `repos`, and again on the hub's `{t:"repos"}` hint.
 */
export async function fetchRepos(): Promise<ListedRepo[]> {
	// Never holds the page up: no answer in 10s counts as a failed load.
	const r = await withTimeout(
		api("/admin/api/repos")<{ repos?: unknown }>("GET"),
		10_000,
	).catch((e: Error) => {
		throw e.message === "timeout" ? new Error("/admin/api/repos: timeout") : e;
	});
	if (!Array.isArray(r.repos)) throw new Error("/admin/api/repos: no list");
	return r.repos as ListedRepo[];
}

/**
 * The hub said its list changed (FOX-128, `{t:"repos"}`): fetch it again into
 * each view's `repos`, which the pickers drawn from then on offer. A failed
 * load keeps the old list.
 */
export async function reloadRepos(views: { repos: readonly ListedRepo[] }[]) {
	const r = await fetchRepos().catch(() => undefined);
	if (r) for (const v of views) v.repos = r;
}

/** What a repo picker says when it has nothing to offer. */
export const NO_REPOS =
	"No repos: add one in the Repos tab (or the list failed to load: reload the page)";

/** A note for a form with a repo picker: nothing while the list has repos. */
export function noReposNote(repos: readonly Repo[]): HTMLElement[] {
	return repos.length ? [] : [el("p.no-repos.bad", {}, NO_REPOS)];
}

/** localStorage, or a stand-in in tests. */
export interface Store {
	get(k: string): string | null;
	set(k: string, v: string): void;
}

/** The page's localStorage as a Store (a blocked storage reads as empty). */
export const LS: Store = {
	get: (k) => {
		try {
			return localStorage.getItem(k);
		} catch {
			return null;
		}
	},
	set: (k, v) => {
		try {
			localStorage.setItem(k, v);
		} catch {}
	},
};

/** The last repo chosen anywhere (新工單, 編輯, 新對話): its name (FOX-59). */
const LAST = "fox.cwd";

/** The last repo chosen for concept `id` (FOX-232); ids are never reused. */
const conceptKey = (id: number) => `fox.conceptRepo.${id}`;

/**
 * The repo last chosen for `concept` (if given), else the last chosen
 * anywhere, else the first entry; one no longer on the list does not count.
 */
export function lastRepo(
	store: Store,
	repos: readonly Repo[],
	concept?: number,
): string {
	const listed = (key: string) => repoByName(store.get(key) ?? "", repos)?.name;
	return (
		(concept !== undefined && listed(conceptKey(concept))) ||
		listed(LAST) ||
		repos[0]?.name ||
		""
	);
}

export function rememberRepo(
	store: Store,
	name: string,
	repos: readonly Repo[],
) {
	if (repoByName(name, repos)) store.set(LAST, name);
}

/** Concept `id`'s own last repo; a repo just made may not be on the page's list yet. */
export function rememberConceptRepo(store: Store, id: number, name: string) {
	store.set(conceptKey(id), name);
}

/**
 * A session's cwd for listed repo `name`: its path on the list (relative
 * to the runner's home, which each runner expands, FOX-59); a value off the
 * list as it is.
 */
export function repoCwd(name: string, repos: readonly Repo[]): string {
	return repoByName(name, repos)?.path ?? name;
}

/**
 * The repo list's options, showing and valued by name, with `value`
 * selected. A value off the list (an old ticket's path) gets its own
 * option, so saving keeps it.
 */
export function repoOptionEls(
	value: string,
	repos: readonly Repo[],
): HTMLOptionElement[] {
	const options = repos.map((r) =>
		el("option", { value: r.name, selected: r.name === value }, r.name),
	);
	if (value && !repoByName(value, repos))
		options.push(
			el(
				"option",
				{ value, selected: true },
				`Not on the list: ${value} (kept)`,
			),
		);
	return options;
}

/**
 * A select of `repoOptionEls`; nothing else can be typed. Choosing a listed
 * repo remembers it.
 */
export function repoSelect(
	value: string,
	store: Store,
	repos: readonly Repo[],
	/** Its form field name (<fox-form>). */
	name?: string,
): HTMLSelectElement {
	const s = el("select", name ? { name } : {});
	refreshRepoSelect(s, value, store, repos);
	return s;
}

/**
 * Gives a repo select on screen the new list's choices, keeping the chosen
 * repo; one no longer on the list (FOX-134: deleted) gives way to `fallback`.
 */
export function refreshRepoSelect(
	sel: HTMLSelectElement,
	fallback: string,
	store: Store,
	repos: readonly Repo[],
) {
	const value = repoByName(sel.value, repos) ? sel.value : fallback;
	// Never options taken out of another select: it selects the next one each
	// time its selected one leaves, so the last would end up chosen (FOX-232).
	sel.replaceChildren(...repoOptionEls(value, repos));
	sel.onchange = () => rememberRepo(store, sel.value, repos);
}

/**
 * A new repo's Name, Git URL and Path boxes (the Repos tab's Add repo and
 * Create empty repo, a concept's 「New repo…」): fields named name, url,
 * path; Path's placeholder follows the name.
 */
export function newRepoFields(): HTMLElement[] {
	const name = el("input", {
		name: "name",
		required: true,
		pattern: "[A-Za-z0-9][A-Za-z0-9._\\-]*",
	});
	const path = el("input", { name: "path", placeholder: "work/<name>" });
	name.oninput = () => {
		path.placeholder = `work/${name.value || "<name>"}`;
	};
	return [
		el("fox-field", { label: "Name", required: true }, name),
		el(
			"fox-field",
			{ label: "Git URL", required: true },
			el("input", { name: "url" }),
		),
		el("fox-field", { label: "Path" }, path),
	];
}

/** What newRepoFields hold, as a new repo's settings (no deploy script). */
export function newRepoSettings(d: FormData): RepoSettings {
	const name = formText(d, "name");
	return {
		name,
		url: formText(d, "url"),
		path: formText(d, "path") || `work/${name}`,
		deploy: "",
	};
}

/** How long a runner may take to make a new repo (git ls-remote, init, push). */
const INIT_TIMEOUT_MS = 5 * 60_000;

/** For a read of a repo's files: the first one may clone the repo on the runner. */
export const READ_TIMEOUT_MS = 180_000;

/** The first runner online in the owner's order that handles `repo` (FOX-149). */
export const runnerFor = (conn: BrowserConn, repo: string) =>
	runnersInOrder(conn.runners, conn.order).find(
		(r) => conn.usable(r.id) && handlesRepo(r, repo),
	)?.id;

/**
 * 「Create empty repo」 (FOX-182): signs `s`, has runner `to` (default: the
 * first online in the owner's order that handles it, FOX-149) make the repo
 * and push it to its empty Git URL (`repo.init`), and only then lists it at
 * the hub; so a refusal leaves nothing listed. The runner it was made on.
 */
export async function createRepo(
	conn: BrowserConn,
	s: RepoSettings,
	listed: readonly Repo[],
	to?: RunnerId,
): Promise<RunnerId> {
	const bad = badRepoSettings(s);
	if (bad) throw new Error(bad);
	const taken = listed.find((r) => r.name === s.name || r.path === s.path);
	if (taken)
		throw new Error(`Repo ${taken.name} at ${taken.path} is already listed`);
	const runner = to ?? runnerFor(conn, s.name);
	if (!runner) throw new Error("No runner online to create the repo on");
	const config = await signRepoConfig(conn.key, s);
	await conn.request("repo.init", { config }, runner, INIT_TIMEOUT_MS);
	await api("/admin/api/repos")("POST", "", { config });
	return runner;
}
