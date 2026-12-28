import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { hiddenReason } from "./events.ts";

/** How much of the end of Grok's own log is searched for a hidden reason. */
const LOG_TAIL = 4 * 1024 * 1024;

function logTail(home: string): string {
	const file = join(home, "logs", "unified.jsonl");
	if (!existsSync(file)) return "";
	const fd = openSync(file, "r");
	try {
		const { size } = fstatSync(fd);
		const buf = Buffer.alloc(Math.min(size, LOG_TAIL));
		readSync(fd, buf, 0, buf.length, size - buf.length);
		return buf.toString("utf8");
	} finally {
		closeSync(fd);
	}
}

/** Why a run of `session` failed: its error, or what Grok only wrote to its log. */
export const failureReason = (
	home: string,
	session: string,
	error: string,
	since: number,
): string =>
	(error.includes("retry_deadline") &&
		hiddenReason(logTail(home), session, since)) ||
	error;
