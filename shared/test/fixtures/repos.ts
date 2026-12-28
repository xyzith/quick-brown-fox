import type { Repo } from "../../src/repos.ts";

/**
 * A made-up repo list for tests that need listed repos (the real list is a
 * file outside the repo): names and paths relative to a runner's home.
 * Tests that need a real checkout add their temp dirs.
 */
export const TEST_REPOS: readonly Repo[] = [
	{ name: "fox", path: "work/fox" },
	{ name: "other-repo", path: "work/other-repo" },
];
