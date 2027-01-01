import assert from "node:assert/strict";
import { test } from "node:test";
import { serveOptions } from "../src/serve-options.ts";

/** The options of a runner whose env has the required values and `env`. */
const options = (
	env: Record<string, string>,
	warn: (m: string) => void = () => {},
) =>
	serveOptions({
		env: {
			HUB_URL: "https://hub.example.com",
			CF_ACCESS_CLIENT_ID: "id",
			CF_ACCESS_CLIENT_SECRET: "secret",
			...env,
		},
		home: "/srv/owner",
		warn,
	});

test("RUNNER_NAME is the name hint; a leftover RUNNER_ROLE is ignored with a warning (FOX-106)", () => {
	const said: string[] = [];
	const o = options({ RUNNER_NAME: "Lab", RUNNER_ROLE: "rho" }, (m) =>
		said.push(m),
	);
	assert.equal(o.name, "Lab");
	assert.equal("role" in o, false);
	assert.equal(said.length, 1);
	assert.match(said[0], /RUNNER_ROLE/);
});

test("CLAUDE_CONFIG_DIR and RUNNER_REPO_ROOT (absolute or ~/…) come from the runner's env, and both are left out when unset (FOX-107)", () => {
	const set = options({
		CLAUDE_CONFIG_DIR: "/srv/claude-b",
		RUNNER_REPO_ROOT: "~/runner-b",
	});
	assert.equal(set.claudeConfigDir, "/srv/claude-b");
	assert.equal(set.repoRoot, "/srv/owner/runner-b");
	assert.equal(
		options({ RUNNER_REPO_ROOT: "/srv/repos-b" }).repoRoot,
		"/srv/repos-b",
	);
	const unset = options({});
	assert.equal("claudeConfigDir" in unset, false);
	assert.equal("repoRoot" in unset, false);
});
