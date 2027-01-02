import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ReportList } from "@fox/shared";

const DATE = /^\d{4}-\d{2}-\d{2}$/;

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** What is in `dir`; nothing when it is missing or no folder. */
async function entries(dir: string) {
	try {
		return await readdir(dir, { withFileTypes: true });
	} catch (e) {
		const { code } = e as NodeJS.ErrnoException;
		if (code === "ENOENT" || code === "ENOTDIR") return [];
		throw e;
	}
}

/** The reports in the subfolders of `dir` (each a source, may be a link), read anew each time; no `dir` = none. */
export async function listReports(
	dir: string | undefined,
): Promise<ReportList> {
	const list: ReportList = { reports: [], pages: [] };
	if (!dir) return list;
	for (const { name: source } of await entries(dir))
		for (const file of await entries(join(dir, source))) {
			if (!file.isFile() || !file.name.endsWith(".md")) continue;
			const name = file.name.slice(0, -".md".length);
			if (DATE.test(name)) list.reports.push({ source, date: name });
			else list.pages.push({ source, name });
		}
	list.reports.sort(
		(a, b) => byText(b.date, a.date) || byText(a.source, b.source),
	);
	list.pages.sort(
		(a, b) => byText(a.source, b.source) || byText(a.name, b.name),
	);
	return list;
}

/** The text of a listed report or page; undefined when none is listed so: no path is made from names that are not. */
export async function readReport(
	dir: string | undefined,
	source: string,
	name: string,
): Promise<string | undefined> {
	if (!dir) return undefined;
	const { reports, pages } = await listReports(dir);
	const listed = [
		...reports.map((r) => ({ source: r.source, name: r.date })),
		...pages,
	].find((r) => r.source === source && r.name === name);
	return (
		listed && readFile(join(dir, listed.source, `${listed.name}.md`), "utf8")
	);
}
