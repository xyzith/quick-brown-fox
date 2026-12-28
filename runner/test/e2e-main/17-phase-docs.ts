/**
 * FOX-116: a ticket session's prompt is a short skeleton that is always
 * appended, plus phase documents (a runner-made Claude Code plugin passed
 * with --plugin-dir, one skill per phase, rendered per session into the
 * runner's state dir; the skeleton also names each md file's absolute path
 * for Read). Planner and manager prompts stay as they were. A module of
 * e2e-main.test.ts (FOX-67). Helpers: fixtures/phase-docs.ts,
 * fixtures/ticket-kind.ts.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import { after, before, describe, test } from "node:test";
import { LANGUAGE_RULE } from "../../src/manager.ts";
import type { MainCtx } from "../fixtures/e2e-main.ts";
import { sessionInit } from "../fixtures/hub.ts";
import {
	allPhaseText,
	beforePrompt,
	type PhaseDocs,
	phaseDocsOf,
	promptRules,
	reviewPhaseText,
} from "../fixtures/phase-docs.ts";
import { KINDS, type Kind, startKindTicket } from "../fixtures/ticket-kind.ts";
import { gitRepo, waitFor } from "../fixtures/util.ts";

type Weight = "light" | "heavy";

/** The review rules of the old prompt, by the start of their line. */
const REVIEW_RULES = [
	"- Review:",
	"- The review loop:",
	"- A major finding",
	"- Stop at the limit",
	"- Stop early",
	"- Review summary",
];

/** `inner` is `outer` or inside it. */
const inside = (outer: string, inner: string) => {
	const r = relative(outer, inner);
	return r === "" || (!r.startsWith("..") && !r.startsWith("/"));
};

export function register(ctx: MainCtx) {
	const { listed, quietNova, startPlanner, systemPrompt, tickets } = ctx;

	describe("ticket session prompt as a skeleton plus phase documents (FOX-116)", () => {
		before(quietNova);
		let repo: string;
		let otherRepo: string;
		const opened: string[] = [];
		const made: number[] = [];

		before(async () => {
			await waitFor(
				() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
				"runner and device online",
				15_000,
			);
			repo = gitRepo(listed(join(ctx.tmp, "fox116-repo")));
			otherRepo = gitRepo(listed(join(ctx.tmp, "fox116-other-repo")));
		});
		after(async () => {
			for (const sessionId of opened.reverse())
				await ctx.device.command("session.close", { sessionId });
			for (const id of made)
				if (!["done", "cancelled"].includes(tickets.get(id)?.status ?? ""))
					tickets.setStatusByUser(id, "cancelled");
		});

		interface Started {
			id: number;
			base: string;
			wtPath: string;
			argv: string[];
			/** The whole appended system prompt. */
			appended: string;
			/** The appended prompt without the language rule. */
			skeleton: string;
			docs: PhaseDocs;
		}
		const cache = new Map<string, Promise<Started>>();

		/**
		 * A ticket of `kind` and `weight` on `on` (default the test repo),
		 * approved and started (cancelled after, so
		 * the next start has room); one per combination.
		 */
		const sessionOf = (kind: Kind, weight: Weight, on?: string) => {
			const key = `${kind}/${weight}/${on ?? ""}`;
			let p = cache.get(key);
			if (!p) {
				p = (async () => {
					const where = on ?? repo;
					const t = tickets.create(
						{
							title: `FOX-116 ${kind} ${weight}`,
							repo: where,
							story: "As the owner I want this so that it is done.",
							acceptance: ["Given one, When two, Then three"],
							weight,
							kind,
						},
						"user",
					);
					const id = t.id;
					made.push(id);
					const s = await startKindTicket(ctx, where, id);
					opened.push(s.sessionId);
					tickets.setStatusByUser(id, "cancelled");
					const argv = s.init.argv;
					const appended = systemPrompt(argv);
					assert.ok(
						appended.startsWith(LANGUAGE_RULE),
						"the language rule first",
					);
					const skeleton = appended.slice(LANGUAGE_RULE.length).trimStart();
					return {
						id,
						base: s.base,
						wtPath: s.wtPath,
						argv,
						appended,
						skeleton,
						docs: phaseDocsOf(argv, skeleton),
					};
				})();
				cache.set(key, p);
			}
			return p;
		};

		/** The plugin is there: manifest, skills, and the md files the skeleton names exist. */
		const assertLoadable = (s: Started) => {
			const { docs } = s;
			assert.ok(docs.pluginDir, "the ticket session gets --plugin-dir");
			assert.ok(existsSync(docs.pluginDir), "the plugin dir exists");
			assert.ok(
				docs.pluginName,
				"the plugin has .claude-plugin/plugin.json with a name",
			);
			assert.ok(
				docs.skills.length >= 2,
				"one skill per phase (several phases)",
			);
			assert.ok(
				docs.mdFiles.length >= 2,
				"the skeleton names each phase's md file by absolute path",
			);
			for (const f of docs.mdFiles)
				assert.ok(
					f.text !== undefined,
					`the md file the skeleton names exists: ${f.path}`,
				);
		};

		test("a heavy ticket's session: the appended prompt (language rule aside) is at most 5,000 characters and names each phase's skill and md file and how to load them [FOX-116 AC1]", async () => {
			const s = await sessionOf("feature", "heavy");
			assert.ok(
				s.skeleton.length <= 5000,
				`skeleton is ${s.skeleton.length} characters (at most 5,000)`,
			);
			assert.ok(
				s.appended.length <= LANGUAGE_RULE.length + 2 + 5000,
				`the whole appended text is ${s.appended.length} characters`,
			);
			assertLoadable(s);
			// How to load them: the Skill tool, else Read with the absolute path.
			assert.match(s.skeleton, /\bSkill\b/, "names the Skill tool");
			assert.match(s.skeleton, /\bRead\b/, "names Read as the fallback");
			for (const sk of s.docs.skills)
				assert.ok(
					s.skeleton.includes(`${s.docs.pluginName}:${sk.name}`),
					`the skeleton names skill ${s.docs.pluginName}:${sk.name}`,
				);
			// Each phase's md file is named; the skills and the files are the same documents.
			for (const sk of s.docs.skills) {
				const named = s.docs.mdFiles.some(
					(f) =>
						f.path === sk.path ||
						f.text === sk.text ||
						f.path.includes(sk.name),
				);
				assert.ok(named, `the skeleton names an md file for phase ${sk.name}`);
			}
			// The review loop is a phase document, not part of the skeleton.
			assert.ok(
				!s.skeleton.includes("- The review loop:"),
				"the review loop rules are not carried in the skeleton",
			);
			// Rendered into the runner's state dir, not the worktree.
			assert.ok(
				inside(ctx.paths.stateDir, s.docs.pluginDir as string),
				"plugin dir under the runner's state dir",
			);
			assert.ok(
				!inside(s.wtPath, s.docs.pluginDir as string),
				"not in the worktree",
			);
		});

		test("the review phase's document has the old prompt's review rules word for word, with the review effort by weight, the base branch and the fix limit filled in [FOX-116 AC2]", async () => {
			for (const weight of ["heavy", "light"] as const) {
				const s = await sessionOf("feature", weight);
				assertLoadable(s);
				const review = reviewPhaseText(s.docs);
				assert.ok(review, `a review phase skill or md file (${weight})`);
				// The skeleton points at it.
				const reviewSkill = s.docs.skills.find((k) => /review/i.test(k.name));
				assert.ok(reviewSkill, "a review skill");
				assert.ok(
					s.skeleton.includes(`${s.docs.pluginName}:${reviewSkill.name}`),
					"the skeleton names the review skill",
				);
				const old = beforePrompt(`ticket-feature-${weight}`, {
					id: s.id,
					base: s.base,
				});
				const oldLines = old.split("\n");
				for (const start of REVIEW_RULES) {
					const line = oldLines.find((l) => l.startsWith(start));
					assert.ok(line, `the old prompt has ${start}`);
					assert.ok(
						review.includes(line),
						`${weight}: the review document has the old rule verbatim: ${line.slice(0, 80)}…`,
					);
				}
				const effort = weight === "heavy" ? "high" : "medium";
				assert.match(
					review,
					new RegExp(`effort ${effort} \\(args "${effort} `),
				);
				assert.ok(
					review.includes(`${s.base}...HEAD`),
					"the base branch filled in",
				);
				assert.match(review, /if the review after fix 3 \(review 4\)/);
				for (const t of [review, allPhaseText(s.docs), s.skeleton]) {
					assert.doesNotMatch(t, /\{\{|\}\}|\$\{/, "no unfilled placeholders");
					assert.doesNotMatch(t, /<base>/, "the base is known: no <base>");
				}
			}
		});

		test("every rule of the old ticket prompt is still in the skeleton or a phase document, for every kind and weight [FOX-116 AC3]", async () => {
			for (const kind of KINDS)
				for (const weight of ["light", "heavy"] as const) {
					const s = await sessionOf(kind, weight);
					assertLoadable(s);
					const now = `${s.skeleton}\n${allPhaseText(s.docs)}`;
					const old = beforePrompt(`ticket-${kind}-${weight}`, {
						id: s.id,
						base: s.base,
					});
					const missing = promptRules(old).filter((r) => !now.includes(r));
					assert.deepEqual(
						missing.map((r) => r.slice(0, 100)),
						[],
						`${kind}/${weight}: rules lost in the move`,
					);
				}
		});

		test("a ticket on another repo (no Quick Brown Fox files in it) gets the same phase documents, loadable from outside its worktree [FOX-116 AC4]", async () => {
			const here = await sessionOf("feature", "light");
			const there = await sessionOf("feature", "light", otherRepo);
			assertLoadable(there);
			assert.deepEqual(
				there.docs.skills.map((k) => k.name),
				here.docs.skills.map((k) => k.name),
				"the same phases",
			);
			assert.notEqual(
				there.docs.pluginDir,
				here.docs.pluginDir,
				"rendered per session",
			);
			for (const p of [
				there.docs.pluginDir as string,
				...there.docs.mdFiles.map((f) => f.path),
			]) {
				assert.ok(!inside(there.wtPath, p), `outside the worktree: ${p}`);
				assert.ok(!inside(otherRepo, p), `outside the repo: ${p}`);
			}
			const norm = (s: Started, t: string) =>
				t.replaceAll(`FOX-${s.id}`, "FOX-X").replaceAll(s.base, "BASE");
			assert.equal(
				norm(there, reviewPhaseText(there.docs)),
				norm(here, reviewPhaseText(here.docs)),
				"the same review document",
			);
			assert.ok(reviewPhaseText(there.docs).includes("- The review loop:"));
		});

		test("planner and manager sessions get exactly the prompts they got before [FOX-116 AC6]", async () => {
			assert.equal(
				beforePrompt("language-rule"),
				LANGUAGE_RULE,
				"the language rule is unchanged",
			);
			const p = await startPlanner(repo);
			opened.push(p.sessionId);
			assert.equal(
				systemPrompt(p.argv),
				`${LANGUAGE_RULE}\n\n${beforePrompt("planner", { repoDir: repo })}`,
				"the planner prompt byte for byte",
			);
			assert.ok(
				!p.argv.includes("--plugin-dir"),
				"no phase plugin for a planner",
			);

			const ack = await ctx.device.command("session.create", {
				cwd: repo,
				prompt: "hi",
				manager: true,
			});
			assert.equal(ack.ok, true, ack.error ?? "");
			const mid = (ack.result as { sessionId: string }).sessionId;
			opened.push(mid);
			const m = await sessionInit(ctx.device, mid);
			assert.equal(
				systemPrompt(m.argv),
				`${LANGUAGE_RULE}\n\n${beforePrompt("manager", { repoDir: repo })}`,
				"the manager prompt byte for byte",
			);
			assert.ok(
				!m.argv.includes("--plugin-dir"),
				"no phase plugin for a manager",
			);
		});
	});
}
