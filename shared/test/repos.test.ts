import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	loadRepos,
	offListRepo,
	parseRepos,
	type Repo,
	repoAtDir,
	repoDir,
	repoOfLegacyPath,
	reposFile,
	ticketRepoDir,
} from "../src/repos.ts";

const LIST: Repo[] = [
	{ name: "a", path: "work/a" },
	{ name: "b", path: "src/b" },
];

describe("repo list", () => {
	test("a name and a path under home: each runner expands it with its own home (FOX-59)", () => {
		assert.equal(repoDir(LIST[0], "/srv/one"), "/srv/one/work/a");
		assert.equal(repoDir(LIST[0], "/srv/two/"), "/srv/two/work/a");
		assert.equal(ticketRepoDir("a", LIST, "/srv/two"), "/srv/two/work/a");
		assert.equal(ticketRepoDir("/old/x", LIST, "/srv/two"), "/old/x");
		assert.equal(repoAtDir("/srv/one/work/a/", LIST, "/srv/one"), LIST[0]);
		assert.equal(repoAtDir("/srv/one/work/a", LIST, "/srv/two"), undefined);
		// An absolute entry (tests' temp dirs) is the same on every runner.
		assert.equal(repoDir({ name: "t", path: "/tmp/t" }, "/srv/one"), "/tmp/t");
		for (const r of LIST) assert.equal(offListRepo(r.name, LIST), undefined);
		assert.match(offListRepo("/x", LIST) ?? "", /\(a, b\)/);
		assert.match(offListRepo("work/a", LIST) ?? "", /not on the repo list/);
		assert.match(offListRepo("/x", []) ?? "", /empty/);
	});

	test("an old absolute ticket repo maps to the entry its path ends with, else to the one named like its last part", () => {
		assert.equal(repoOfLegacyPath("/srv/hx/work/a", LIST), LIST[0]);
		assert.equal(repoOfLegacyPath("/srv/hx/workspace/b", LIST), LIST[1]);
		assert.equal(repoOfLegacyPath("/srv/hx/other", LIST), undefined);
		assert.equal(repoOfLegacyPath("a", LIST), undefined);
	});

	test("the list is read from a JSON file outside the repo", () => {
		assert.equal(reposFile({}, "/h"), "/h/.config/fox/repos.json");
		assert.equal(
			reposFile({ FOX_REPOS: " /etc/r.json " }, "/h"),
			"/etc/r.json",
		);
		assert.equal(reposFile({ FOX_REPOS: "~/r.json" }, "/h"), "/h/r.json");
		assert.equal(reposFile({ FOX_REPOS: "c/r.json" }, "/h"), "/h/c/r.json");
		assert.deepEqual(parseRepos(JSON.stringify(LIST)), LIST);
		assert.deepEqual(parseRepos('[{"name":"a","path":"./x/a/","extra":1}]'), [
			{ name: "a", path: "x/a" },
		]);
		for (const bad of ["{}", '[{"name":"a"}]', '[{"name":"a","path":"../a"}]'])
			assert.throws(() => parseRepos(bad, "f.json"), /f\.json/);
		assert.throws(
			() => parseRepos("[1,]", "f.json"),
			/f\.json/,
			"a JSON typo names the file",
		);
		for (const dup of [
			'[{"name":"a","path":"x"},{"name":"a","path":"y"}]',
			'[{"name":"a","path":"x"},{"name":"b","path":"x/"}]',
		])
			assert.throws(() => parseRepos(dup, "f.json"), /listed twice/);
	});

	test("an old-format list (absolute path) is read with this home: the path under it becomes relative, with a warning", () => {
		const old =
			'[{"name":"a","path":"/srv/hn/work/a"},{"name":"t","path":"/tmp/t"}]';
		const warned: string[] = [];
		const w = (m: string) => warned.push(m);
		assert.deepEqual(parseRepos(old, "f.json", "/srv/hn", w), [
			{ name: "a", path: "work/a" },
			{ name: "t", path: "/tmp/t" },
		]);
		assert.match(warned[0], /old format/);
		// Not under this home: kept absolute, used as it is.
		assert.deepEqual(parseRepos(old, "f.json", "/srv/hz", () => {})[0], {
			name: "a",
			path: "/srv/hn/work/a",
		});
	});

	test("loadRepos: a missing file is an empty list and a warning; a bad one throws", () => {
		const warned: string[] = [];
		const missing = () => {
			throw Object.assign(new Error("nope"), { code: "ENOENT" });
		};
		assert.deepEqual(
			loadRepos({}, "/h", missing, (m) => warned.push(m)),
			[],
		);
		assert.match(warned[0], /\/h\/\.config\/fox\/repos\.json/);
		assert.deepEqual(
			loadRepos(
				{ FOX_REPOS: "/r.json" },
				"/h",
				(f) => (f === "/r.json" ? JSON.stringify(LIST) : ""),
				() => {},
			),
			LIST,
		);
		assert.throws(
			() =>
				loadRepos(
					{},
					"/h",
					() => "{}",
					() => {},
				),
			/repos\.json/,
		);
	});
});
