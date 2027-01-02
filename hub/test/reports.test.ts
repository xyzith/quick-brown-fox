import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { listReports, readReport } from "../src/reports.ts";

let tmp: string;
let dir: string;

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-reports-"));
	dir = join(tmp, "reports");
	await mkdir(join(dir, "beta", "deeper"), { recursive: true });
	await mkdir(join(tmp, "elsewhere"));
	await symlink(join(tmp, "elsewhere"), join(dir, "alpha"));
	await symlink(join(tmp, "gone"), join(dir, "dangling"));
	await writeFile(join(tmp, "outside.md"), "secret");
	await writeFile(join(dir, "loose.md"), "secret");
	await writeFile(join(dir, "beta", "deeper", "2026-01-09.md"), "secret");
	await writeFile(join(dir, "beta", "notes.txt"), "secret");
	await symlink(join(tmp, "outside.md"), join(dir, "beta", "linked.md"));
	await writeFile(join(dir, "beta", "2026-01-01.md"), "beta one");
	await writeFile(join(dir, "beta", "2026-01-02.md"), "beta two");
	await writeFile(join(tmp, "elsewhere", "2026-01-02.md"), "alpha two");
	await writeFile(join(tmp, "elsewhere", "Plan.md"), "the plan");
});

after(() => rm(tmp, { recursive: true }));

test("reports newest first, one day's by source; other .md files are pages", async () => {
	assert.deepEqual(await listReports(dir), {
		reports: [
			{ source: "alpha", date: "2026-01-02" },
			{ source: "beta", date: "2026-01-02" },
			{ source: "beta", date: "2026-01-01" },
		],
		pages: [{ source: "alpha", name: "Plan" }],
	});
});

test("no folder, or none set: no reports", async () => {
	const none = { reports: [], pages: [] };
	assert.deepEqual(await listReports(join(tmp, "missing")), none);
	assert.deepEqual(await listReports(undefined), none);
});

test("only what is listed can be read", async () => {
	assert.equal(await readReport(dir, "alpha", "2026-01-02"), "alpha two");
	assert.equal(await readReport(dir, "alpha", "Plan"), "the plan");
	for (const [source, name] of [
		["..", "outside"],
		[".", "loose"],
		["beta/deeper", "2026-01-09"],
		["beta", "../../outside"],
		["beta", "linked"],
		["beta", "notes.txt"],
		["beta", "2026-01-03"],
	] as const)
		assert.equal(await readReport(dir, source, name), undefined, name);
});
