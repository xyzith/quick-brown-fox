import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { pathsOnBase } from "../src/accept.ts";
import { parseTicketArgs } from "../src/worker-cli.ts";

describe("artifacts (FOX-323)", () => {
	test("ticket artifact: pictures, how to run it, or both; neither is refused", async () => {
		const parse = (args: string[]) => parseTicketArgs(args, async () => "");
		const at = ["artifact", "--title", "T", "--path", "a/b"];
		assert.deepEqual(
			await parse([
				...at,
				...["--image", "/x/1.png", "--image", "/x/1.png:80,/x/2.png:90"],
				...["--command", "make\nrun", "--note", "N"],
			]),
			{
				op: "artifact",
				args: {
					title: "T",
					path: "a/b",
					images: [
						"/x/1.png",
						[
							{ file: "/x/1.png", ms: 80 },
							{ file: "/x/2.png", ms: 90 },
						],
					],
					command: "make\nrun",
					note: "N",
				},
			},
		);
		assert.deepEqual(await parse(["artifact", "--title", "T", "--remove"]), {
			op: "artifact",
			args: { title: "T", remove: true },
		});
		await assert.rejects(parse(at), /--image FILE.*--command/);
		await assert.rejects(parse([...at, "--command", "c"]), /note/);
		await assert.rejects(
			parse([...at, "--image", "/x/1.png", "--note", "n"]),
			/command/,
		);
		await assert.rejects(parse([...at, "stray", "--command", "c"]));
	});

	test("pathsOnBase: fetches fox-sync's base; files, folders, the root, names with spaces", async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "fox-artifacts-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const git = (cwd: string, ...args: string[]) =>
			execFileSync(
				"git",
				["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
				{ cwd, stdio: "pipe" },
			);
		const [bare, work, repo] = ["sync.git", "work", "repo"].map((n) =>
			join(dir, n),
		);
		git(dir, "init", "-q", "--bare", "-b", "main", bare);
		git(dir, "init", "-q", "-b", "main", work);
		mkdirSync(join(work, "game"));
		writeFileSync(join(work, "game", "a b.txt"), "1");
		writeFileSync(join(work, "old.png"), "1");
		git(work, "add", "-A");
		git(work, "commit", "-qm", "1");
		git(work, "push", "-q", bare, "main");
		git(dir, "clone", "-q", "-o", "fox-sync", bare, repo);
		const paths = ["game", "old.png", "game/a b.txt", ".", "never"];
		assert.deepEqual(await pathsOnBase(repo, paths), {
			there: ["game", "old.png", "game/a b.txt", "."],
			gone: ["never"],
		});
		assert.deepEqual(await pathsOnBase(repo, []), { there: [], gone: [] });
		// Moved on by another runner: this clone has not seen it.
		git(work, "rm", "-q", "old.png");
		git(work, "commit", "-qm", "2");
		git(work, "push", "-q", bare, "main");
		assert.deepEqual((await pathsOnBase(repo, paths)).gone, [
			"old.png",
			"never",
		]);
		// Out of reach: no answer at all.
		rmSync(bare, { recursive: true });
		await assert.rejects(pathsOnBase(repo, paths));
	});
});
