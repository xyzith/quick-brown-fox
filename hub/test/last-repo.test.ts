import assert from "node:assert/strict";
import { test } from "node:test";
import type { Repo } from "../../shared/src/index.ts";
import type { Store } from "../web/src/repos.ts";

// repos.ts loads the form elements, which need these two to be defined.
Object.assign(globalThis, {
	HTMLElement: class {},
	customElements: { define() {} },
});
const { lastRepo, rememberConceptRepo, rememberRepo } = await import(
	"../web/src/repos.ts"
);

const repos = ["alpha", "beta", "gamma"].map((name) => ({
	name,
	path: `work/${name}`,
})) as Repo[];

function memory(): Store {
	const m = new Map<string, string>();
	return { get: (k) => m.get(k) ?? null, set: (k, v) => void m.set(k, v) };
}

test("a concept's own last repo comes before the shared one", () => {
	const store = memory();
	assert.equal(lastRepo(store, repos, 1), "alpha");
	rememberRepo(store, "gamma", repos);
	assert.equal(lastRepo(store, repos, 1), "gamma");
	rememberConceptRepo(store, 1, "beta");
	assert.equal(lastRepo(store, repos, 1), "beta");
	assert.equal(lastRepo(store, repos, 2), "gamma");
	assert.equal(lastRepo(store, repos), "gamma");
});

test("a concept's repo off the list gives way to the shared one, then the first", () => {
	const store = memory();
	rememberConceptRepo(store, 1, "gone");
	rememberRepo(store, "gamma", repos);
	assert.equal(lastRepo(store, repos, 1), "gamma");
	assert.equal(lastRepo(store, repos.slice(0, 2), 1), "alpha");
});
