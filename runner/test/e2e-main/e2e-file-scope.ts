/**
 * FOX-72: `ticket test e2e --file F …` runs only the named files of the
 * repo's e2e list, the hub records the run as partial (with the files) or
 * full (FOX-191: a ticket never runs it full now), the 工單 detail says 「部分：N 個檔案」 or 「全量」, and a ticket
 * session is told to run --file during development (and, since FOX-124,
 * for its last run before handing in too).
 *
 * Each test has its own temp repo whose committed `.fox/test-e2e` keeps
 * the real script's contract (`--list` prints the list, file arguments run
 * only those, none runs the whole list) but prints canned TAP per file with
 * a different count each, so the totals say which files ran; every run
 * appends the files it ran to a marker file outside the repo.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { MainCtx } from "../fixtures/e2e-main.ts";
import { sessionInit } from "../fixtures/hub.ts";
import { ticketPromptOf } from "../fixtures/phase-docs.ts";
import {
	openTicket,
	reloadTickets,
	ticketDetail,
} from "../fixtures/tickets-ui.ts";
import { gitRepo, runnerCli } from "../fixtures/util.ts";

/** The e2e list of the temp repos, in the order --list prints it. */
const FORM = "runner/test/e2e-form.test.ts";
const CHAT = "runner/test/e2e-chat.test.ts";
const SHELL = "hub/test/web-shell.e2e.ts";
const LIST = [FORM, CHAT, SHELL];
/** In the repo, but not on its e2e list (a unit test). */
const OFF_LIST = "runner/test/sessions.test.ts";
/** Not in the repo at all. */
const MISSING = "runner/test/e2e-nowhere.test.ts";

/**
 * A fake `.fox/test-e2e` for ticket `id`: FORM prints 1 passing test
 * (tagged AC1), CHAT 2 passing and 1 failing (the failure tagged AC1),
 * SHELL 4 passing; each run appends its files (one line) to `marker`.
 */
const fakeScript = (id: number, marker: string) =>
	[
		"#!/usr/bin/env bash",
		"set -euo pipefail",
		'cd "$(dirname "$0")/.."',
		`files=(${LIST.join(" ")})`,
		`if [[ \${1:-} == --list ]]; then printf "%s\\n" "\${files[@]}"; exit 0; fi`,
		'if (( $# )); then files=("$@"); fi',
		`echo "\${files[*]}" >> ${JSON.stringify(marker)}`,
		"n=0 pass=0 fail=0",
		'ok() { n=$((n+1)); pass=$((pass+1)); echo "ok $n - $1"; }',
		'bad() { n=$((n+1)); fail=$((fail+1)); echo "not ok $n - $1"; }',
		`for f in "\${files[@]}"; do`,
		'\tcase "$f" in',
		`\t${FORM}) ok "form works [FOX-${id} AC1]" ;;`,
		`\t${CHAT}) ok "chat a"; ok "chat b"; bad "chat breaks it [FOX-${id} AC1]" ;;`,
		`\t${SHELL}) ok "shell a"; ok "shell b"; ok "shell c"; ok "shell d" ;;`,
		"\tesac",
		"done",
		'echo "1..$n"',
		'echo "# pass $pass"',
		'echo "# fail $fail"',
		"(( fail == 0 ))",
		"",
	].join("\n");

export function register(ctx: MainCtx) {
	describe("ticket test e2e --file: partial e2e runs during development (FOX-72)", () => {
		/**
		 * A started ticket on a fresh repo with the fake test-e2e: its id,
		 * session, the session's FOX_ env (for the CLI), its argv and
		 * the marker file.
		 */
		async function startScoped(name: string) {
			// Started by hand: another module may have left auto-start on.
			await ctx.quietNova();
			const repo = ctx.listed(join(ctx.tmp, name));
			const marker = join(ctx.tmp, `${name}.ran`);
			const t = ctx.tickets.create(
				{
					title: "Scoped e2e",
					repo,
					story: "s",
					acceptance: ["first", "second"],
				},
				"user",
			);
			const stub = 'import { test } from "node:test";\n';
			gitRepo(repo, {
				".fox/test-e2e": fakeScript(t.id, marker),
				[FORM]: stub,
				[CHAT]: stub,
				[SHELL]: stub,
				[OFF_LIST]: stub,
			});
			await ctx.approve(t.id);
			const ack = await ctx.device.command("session.create", {
				cwd: repo,
				prompt: "go",
				ticket: t.id,
			});
			assert.equal(ack.ok, true, ack.error ?? "");
			const { sessionId } = ack.result as { sessionId: string };
			const init = await sessionInit(ctx.device, sessionId);
			const runs = () =>
				existsSync(marker)
					? readFileSync(marker, "utf8").split("\n").filter(Boolean)
					: [];
			/** `fox-runner ticket test e2e [--file F …]` as the session runs it. */
			const e2e = (...files: string[]) =>
				runnerCli(init.foxEnv, [
					"ticket",
					"test",
					"e2e",
					...files.flatMap((f) => ["--file", f]),
				]);
			const close = () =>
				ctx.device.command("session.close", { sessionId }).then(() => {});
			return { t, init, runs, e2e, close };
		}
		/** The hub's latest e2e record of ticket `id` (files: the partial run's list). */
		const lastE2e = (id: number) =>
			ctx.tickets.get(id)?.tests.e2e as
				| {
						pass: number;
						fail: number;
						ok: boolean;
						files?: string[];
				  }
				| undefined;

		test("ticket test e2e --file runner/test/e2e-form.test.ts runs only that file: pass/fail come from it alone, and the hub records the run as partial with that one file [FOX-72 AC1]", async () => {
			const s = await startScoped("scope-one");
			try {
				const r = await s.e2e(FORM);
				assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
				assert.deepEqual(s.runs(), [FORM], "the script ran only that file");
				const run = lastE2e(s.t.id);
				assert.ok(run, "an e2e record");
				assert.equal(run.pass, 1, "pass count from e2e-form only");
				assert.equal(run.fail, 0, "fail count from e2e-form only");
				assert.equal(run.ok, true);
				assert.deepEqual(run.files, [FORM], "recorded as partial: [FORM]");
				// The chat file's failing AC1 test did not run.
				assert.equal(ctx.tickets.get(s.t.id)?.acceptance[0].e2e, "passing");
			} finally {
				await s.close();
			}
		});

		test("ticket test e2e without --file is refused (since FOX-191; it ran every file and was recorded as full): nothing runs and the last partial record stays [FOX-72 AC2]", async () => {
			const s = await startScoped("scope-full");
			try {
				await s.e2e(SHELL);
				const before = lastE2e(s.t.id);
				assert.deepEqual(before?.files, [SHELL]);
				const r = await s.e2e();
				assert.notEqual(r.code, 0, r.stdout);
				assert.match(`${r.stdout}\n${r.stderr}`, /needs --file/);
				assert.deepEqual(s.runs(), [SHELL], "only the --file run ran");
				assert.deepEqual(lastE2e(s.t.id), before, "no new record");
			} finally {
				await s.close();
			}
		});

		test("ticket test e2e --file naming a file that does not exist, or one not on the e2e list, is refused naming the file and why; no test runs and no record is added [FOX-72 AC3]", async () => {
			const s = await startScoped("scope-refused");
			try {
				const before = ctx.tickets.get(s.t.id);
				assert.ok(before);
				const events = ctx.tickets.events(s.t.id).length;
				for (const [file, why] of [
					[MISSING, /does not exist|not found|no such|不存在|找不到/i],
					[OFF_LIST, /not (on|in) the (e2e )?list|--list|清單/i],
				] as const) {
					const r = await s.e2e(file);
					const said = `${r.stdout}\n${r.stderr}`;
					assert.notEqual(r.code, 0, `refused: ${file}\n${said}`);
					assert.ok(said.includes(file), `names ${file}: ${said}`);
					assert.match(said, why, `says why for ${file}`);
					// Mixed with a good file: refused all the same.
					const mixed = await s.e2e(FORM, file);
					assert.notEqual(mixed.code, 0, `refused: ${FORM} + ${file}`);
					assert.ok(`${mixed.stdout}\n${mixed.stderr}`.includes(file));
				}
				assert.deepEqual(s.runs(), [], "the script never ran tests");
				const after = ctx.tickets.get(s.t.id);
				assert.deepEqual(after?.tests, before.tests, "no test record");
				assert.equal(ctx.tickets.events(s.t.id).length, events, "no event");
			} finally {
				await s.close();
			}
		});

		test("the ticket detail marks a partial latest e2e of 2 files 「部分：2 個檔案」 with both files listed, and a full one (from before FOX-191) 「全量」 [FOX-72 AC4]", async () => {
			const s = await startScoped("scope-page");
			try {
				const r = await s.e2e(FORM, CHAT);
				assert.equal(
					s.runs().at(-1),
					`${FORM} ${CHAT}`,
					`${r.stdout}\n${r.stderr}`,
				);
				const p = (await ctx.ticketsPage()).page;
				await openTicket(p, s.t.id);
				const detail = ticketDetail(p);
				const label = detail.getByText("partial: 2 files");
				await label.first().waitFor({ timeout: 5000 });
				// The list may sit behind the label (a <details>): open it.
				if (!(await detail.getByText(FORM).first().isVisible()))
					await label.first().click();
				for (const f of [FORM, CHAT])
					await detail.getByText(f).first().waitFor({ timeout: 5000 });
				assert.ok(!(await detail.textContent())?.includes("e2e: full"));

				// A full run: only on tickets from before FOX-191.
				ctx.tamper(s.t.id, (t) => {
					if (t.tests.e2e) t.tests.e2e.files = undefined;
				});
				await reloadTickets(p);
				await openTicket(p, s.t.id);
				await detail
					.getByText("e2e: full ·", { exact: false })
					.first()
					.waitFor({ timeout: 5000 });
				assert.ok(!(await detail.textContent())?.includes("partial:"));
			} finally {
				await s.close();
			}
		});

		test("a new ticket's system prompt says RED, GREEN, simplify and the fixes after a review run ticket test e2e --file with this ticket's own e2e files and related ones, and (since FOX-124) a --file run after the last code change must pass before handing in [FOX-72 AC5]", async () => {
			const s = await startScoped("scope-prompt");
			try {
				const prompt = ticketPromptOf(s.init.argv);
				assert.ok(
					prompt.includes("ticket test e2e --file"),
					"names ticket test e2e --file",
				);
				const lines = prompt.split("\n");
				const dev = lines.filter((l) => l.includes("--file"));
				assert.ok(
					dev.some(
						(l) =>
							/\bRED\b/.test(l) &&
							/\bGREEN\b/.test(l) &&
							/simplify/i.test(l) &&
							/\bfix/i.test(l) &&
							/review/i.test(l) &&
							/(own|this ticket'?s?)\b/i.test(l) &&
							/(related|relevant)/i.test(l),
					),
					`a line: RED, GREEN, simplify, fixes after review use --file with this ticket's own and related e2e files:\n${dev.join("\n")}`,
				);
				// FOX-124: the last run before handing in is --file too; the
				// daily full test runs the whole list.
				assert.ok(
					lines.some(
						(l) =>
							/--file/.test(l) &&
							/\blast\b[^.]*\bchange/i.test(l) &&
							/hand(ing)? (it )?in/i.test(l) &&
							/\b(pass|passes|passing|green)\b/i.test(l),
					),
					"a line: after the last change, the --file e2e run, all passing, before handing in",
				);
			} finally {
				await s.close();
			}
		});
	});
}
