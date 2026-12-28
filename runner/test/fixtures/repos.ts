import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Repo, type SigningKey, signRepoConfig } from "@fox/shared";

/**
 * The two named repos of a test's repo list (fox, other-repo) as temp
 * dirs on disk: sessions started there need their cwd to exist. `remove()`
 * in the file's `after`.
 */
export function namedRepos(): { repos: Repo[]; remove: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "fox-e2e-repos-"));
	const repos = ["fox", "other-repo"].map((name) => {
		const path = join(dir, name);
		mkdirSync(path);
		return { name, path };
	});
	return {
		repos,
		remove: () => rmSync(dir, { recursive: true, force: true }),
	};
}

/**
 * A repo list entry with the owner's signed settings (FOX-128): what a hub
 * row carries once the Repos tab saved it. `url` defaults to "unused" (the
 * clone is not tried when the path exists).
 */
export async function signedRepo(
	key: SigningKey,
	r: { name: string; path: string; url?: string; deploy: string },
): Promise<Repo> {
	const s = {
		name: r.name,
		path: r.path,
		url: r.url ?? "unused",
		deploy: r.deploy,
	};
	return { ...s, config: await signRepoConfig(key, s) };
}
