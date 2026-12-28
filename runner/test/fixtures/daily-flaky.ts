/**
 * Daily tests whose e2e files flake and take their time (FOX-284), on the
 * `weekly-check.ts` world (repos `fox` and `win-app`, NOVA online, a paired
 * page, a clock the test moves, everything in UTC). `fox` gets this repo's
 * real `.fox/test-e2e` and what it uses over small generated e2e files, so
 * what a script prints, the runner reads, the hub keeps and the page shows is
 * tested as one: nothing here knows the output format or a record's fields.
 *
 * The page's names the ticket does not give are guessed here only ("Assumed").
 * File names, test names and messages have no digits, so a number next to
 * one is the page's.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DailyRecord } from "@fox/shared";
import type { Locator, Page } from "playwright";
import { type RrWorld, rrApi, rrTab } from "./repo-runners.ts";
import { git, waitFor } from "./util.ts";
import {
	WK_MINUTE,
	weeklyMoveTo,
	weeklyPass,
	weeklyTime,
} from "./weekly-check.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const STEP = 10_000;

/** One generated e2e file, `runner/test/e2e-<name>.test.ts`; `name` is letters only. */
export interface FlakyFile {
	name: string;
	/** Fails on its first run of the day with `flakyMessage(name)`. */
	flaky?: boolean;
	/** How long each of its runs takes. */
	ms?: number;
}

export const flakyFileName = (name: string) => `e2e-${name}.test.ts`;
export const flakyMessage = (name: string) => `the ${name} lamp stayed dark`;

/** `marker` lies outside the worktree: it is there on the day's second run. */
const source = ({ name, flaky, ms = 0 }: FlakyFile, marker: string) => `
import { existsSync, writeFileSync } from "node:fs";
import { test } from "node:test";
const marker = ${JSON.stringify(marker)};
test("lights the ${name} lamp", async () => {
	const first = !existsSync(marker);
	writeFileSync(marker, "");
	await new Promise((r) => setTimeout(r, ${ms}));
	if (${Boolean(flaky)} && first) throw new Error(${JSON.stringify(flakyMessage(name))});
});
`;

let commits = 0;

/** A new commit on fox's main whose e2e files are `files`. */
async function pushFiles(w: RrWorld, files: FlakyFile[]): Promise<string> {
	const id = ++commits;
	const work = join(w.dir, `day-${id}`);
	execFileSync("git", ["clone", "-q", w.ups.fox, work]);
	// The real e2e script and whatever lies next to it; the unit suite stays a fake.
	await cp(join(ROOT, ".fox"), join(work, ".fox"), {
		recursive: true,
		filter: (f) => !/\/(test-unit|worktree-setup|accept-check)$/.test(f),
	});
	const script = join(work, ".fox/test-e2e");
	// This test's own node:test variables would make the nested run skip its files.
	const real = await readFile(script, "utf8");
	await writeFile(
		script,
		real.replace("\n", "\nunset NODE_TEST_CONTEXT NODE_TEST_WORKER_ID\n"),
	);
	await writeFile(
		join(work, ".fox/worktree-setup"),
		`ln -s ${JSON.stringify(join(ROOT, "node_modules"))} node_modules\n`,
	);
	const tests = join(work, "runner/test");
	await rm(tests, { recursive: true, force: true });
	await mkdir(tests, { recursive: true });
	for (const f of files)
		await writeFile(
			join(tests, flakyFileName(f.name)),
			source(f, join(w.dir, `ran-${id}-${f.name}`)),
		);
	git(work, "add", ".");
	git(work, "commit", "-qm", `day ${id}`);
	git(work, "push", "-q", "origin", "main");
	return git(work, "rev-parse", "HEAD");
}

/** The last whole minute, a little back: a daily time whose run is not in the page's future. */
export const flakyToday = () =>
	Math.floor(Date.now() / WK_MINUTE) * WK_MINUTE - WK_MINUTE;

/**
 * The daily test at `at` over a new commit with `files`, all of which pass
 * in the end; its record. Call with ever later days at one time of day.
 */
export async function flakyDay(
	w: RrWorld,
	at: number,
	files: FlakyFile[],
): Promise<DailyRecord> {
	const commit = await pushFiles(w, files);
	if (!w.daily.settings()) {
		weeklyMoveTo(w, at - WK_MINUTE);
		const set = await rrApi(w, "PUT", "/daily", {
			runner: "nova",
			time: weeklyTime(at),
		});
		assert.equal(set.status, 200, set.text);
	}
	weeklyPass(w, at);
	const rec = await waitFor(
		() => w.daily.list().find((r) => r.commit === commit),
		`the daily test of ${new Date(at).toISOString()}`,
		120_000,
	);
	assert.deepEqual(
		[rec.unit.ok, rec.e2e.ok, rec.e2e.pass, rec.e2e.fail],
		[true, true, files.length, 0],
		`every test passed in the end: ${rec.e2e.tail}`,
	);
	// The other repo's run of that day, so none is left under way.
	await waitFor(
		() => w.daily.list().some((r) => r.repo === "win-app"),
		"win-app's daily test",
	);
	return rec;
}

/** `repo`'s status row in the Daily tests tab, loaded anew. */
export async function flakyRow(page: Page, repo: string): Promise<Locator> {
	await rrTab(page, "Daily tests");
	const row = page.locator("fox-daily details.daily-repo").filter({
		has: page.locator(".daily-repo-name", {
			hasText: new RegExp(`^\\s*${repo}\\s*$`),
		}),
	});
	await row.waitFor({ state: "visible", timeout: STEP });
	return row;
}

/** Opens a status row; what it then shows. */
export async function flakyOpened(row: Locator): Promise<string> {
	// A load still under way replaces the row: look again after each click.
	await waitFor(
		async () => {
			if (await row.evaluate((e) => (e as HTMLDetailsElement).open))
				return true;
			await row.locator("summary").first().click({ timeout: STEP });
			return false;
		},
		"the row open",
		STEP,
	);
	return row.innerText();
}

/** Assumed: a time is "4.2 s" ("4 s", "4.2s", "4 sec"). */
const SECONDS = String.raw`(\d+(?:\.\d+)?)\s*s(?:ec(?:onds?)?)?\b`;
/** A whole number that is no part of a time, a date or a clock time. */
const COUNT = String.raw`(?<![\d.:/])(\d+)(?![\d.:/]|\s*s(?:ec(?:onds?)?)?\b)`;

export interface FlakyNumber {
	name: string;
	value: number;
}

/**
 * The numbers the row shows for each of `names`, top to bottom. Assumed: a
 * file and its number are in one element that names no other file.
 */
async function numbersOf(
	row: Locator,
	names: string[],
	number: string,
): Promise<FlakyNumber[]> {
	return row.evaluate(
		(top, { files, number }) => {
			const found: { e: Element; name: string; value: number }[] = [];
			for (const e of top.querySelectorAll("*")) {
				const text = e.textContent ?? "";
				const named = files.filter((f) => text.includes(f.file));
				if (named.length !== 1) continue;
				const [{ name, file }] = named;
				const rest = text
					.replaceAll(`runner/test/${file}`, " ")
					.replaceAll(file, " ");
				const m = new RegExp(number).exec(rest);
				if (m) found.push({ e, name, value: Number(m[1]) });
			}
			// Of nested ones only the innermost.
			return found
				.filter((x) => !found.some((y) => y !== x && x.e.contains(y.e)))
				.map(({ name, value }) => ({ name, value }));
		},
		{
			files: names.map((name) => ({ name, file: flakyFileName(name) })),
			number,
		},
	);
}

export const flakyCounts = (row: Locator, names: string[]) =>
	numbersOf(row, names, COUNT);
export const flakySeconds = (row: Locator, names: string[]) =>
	numbersOf(row, names, SECONDS);

/** The e2e suite's total time in seconds. Assumed: "total" next to "33 s" or "1m 5s". */
export function flakyTotal(shown: string): number {
	const time = String.raw`(?:(\d+)\s*m(?:in)?\s*)?${SECONDS}`;
	const text = shown.replace(/\be2e\b/gi, "");
	const m =
		new RegExp(String.raw`total\D{0,40}${time}`, "i").exec(text) ??
		new RegExp(String.raw`${time}\D{0,20}total`, "i").exec(text);
	assert.ok(m, `the e2e total time in: ${shown}`);
	return Number(m[1] ?? 0) * 60 + Number(m[2]);
}
