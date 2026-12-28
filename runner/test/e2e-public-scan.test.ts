/**
 * FOX-281: nothing that names the owner's machines is left in the repo. Scans
 * every file git tracks or would track, its name and its lines. What it looks
 * for is written in pieces, so this file needs no exemption.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { assertNoHits, scanRepo } from "./fixtures/util.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** The two machine names and the old project name, lower case. */
const ONE = ["na", "vi"].join("");
const TWO = ["p", "i"].join("");
const OLD = `${ONE}${"hub"}`;

const cap = (s: string) => s[0].toUpperCase() + s.slice(1);

/**
 * The words of the identifiers in `text`: split at `_`, `-`, digits and case
 * changes. A plural of an abbreviation ("PIDs") is one word.
 */
const words = (text: string) =>
	text.match(/[A-Z]{2,}s(?![a-z])|[A-Z]+(?![a-z])|[A-Z]?[a-z]+/g) ?? [];

/** The first name is no part of any word but navigate and its relatives. */
const FIRST = new RegExp(`${ONE}(?!gat)`, "i");
/** The second is far too short for that: only a word of its own (or its plural). */
const SECOND = new RegExp(`^${TWO}s?$`, "i");

const machineName = (line: string) =>
	FIRST.test(line) || words(line).some((w) => SECOND.test(w));
const oldName = (line: string) => line.toLowerCase().includes(OLD);

/** A home dir on Linux, macOS or Windows, but for plainly made-up users. */
const HOME =
	/(?:\/home\/|\/Users\/|\/mnt\/[a-z]\/Users\/|\b[A-Z]:\\+Users\\+)([A-Za-z0-9._-]+)/g;
const MADE_UP_USER =
	/^(x|user|username|you|me|someone|owner|example|\.\.\.|…)$/i;
const homePath = (line: string) =>
	[...line.matchAll(HOME)].some((m) => !MADE_UP_USER.test(m[1]));

/** RFC 1918 and 100.64/10. */
const privateIp = (line: string) =>
	[
		...line.matchAll(
			/(?<![\d.])(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}(?![\d.])/g,
		),
	].some((m) => {
		const [a, b] = [Number(m[1]), Number(m[2])];
		return (
			a === 10 ||
			(a === 172 && b >= 16 && b <= 31) ||
			(a === 192 && b === 168) ||
			(a === 100 && b >= 64 && b <= 127)
		);
	});

/** An email at a domain someone could own; `git@host:` is an ssh URL. */
const email = (line: string) =>
	[
		...line.matchAll(
			/([A-Za-z0-9._%+-]+)@((?:[A-Za-z0-9-]+\.)+[A-Za-z]+)(?![A-Za-z0-9-])/g,
		),
	].some(
		([, user, domain]) =>
			!/^(git|ssh)$/.test(user) &&
			!/(^|\.)example(\.[a-z]+)?$|\.(invalid|test|localhost)$|^[a-z]\.[a-z]$/i.test(
				domain,
			),
	);

const none = (what: string, found: (line: string) => boolean) =>
	assertNoHits(what, scanRepo(ROOT, found));

/** `found` says yes to each of `yes` and no to each of `no`. */
function judges(found: (line: string) => boolean, yes: string[], no: string[]) {
	for (const s of yes) assert.ok(found(s), `should be found: ${s}`);
	for (const s of no) assert.ok(!found(s), `should not be found: ${s}`);
}

test("the scan finds the names inside identifiers and file names, and leaves ordinary words, made-up values and ssh URLs alone [FOX-281 AC1]", () => {
	const [A, B] = [cap(ONE), cap(TWO)];
	judges(
		machineName,
		[
			`on ${ONE.toUpperCase()} and`,
			`const ${ONE}Key = 1`,
			`${ONE.toUpperCase()}_CN`,
			`only${A}`,
			`${ONE}-old-1`,
			`${ONE}s`,
			`the ${B}, too`,
			`"${TWO}"`,
			`${TWO}Up()`,
			`re${B}`,
			`OLD_${TWO.toUpperCase()}_CN`,
			`runner/test/e2e-${TWO}.test.ts`,
			`${TWO}2`,
			`${B}-2`,
			`在${B}上`,
		],
		[
			"navigate navigator.userAgent navigation-2 page.navigates",
			"pick pid PIDs PINs api API_KEY apiUsage pipe pipefail EPIPE",
			"copies spin Picker RunnerPin topic APIs",
		],
	);
	judges(
		oldName,
		[OLD, OLD.toUpperCase(), `${cap(OLD)}-Ticket`, `x${OLD}y`],
		["the hub navigates", "github"],
	);
	judges(
		homePath,
		[
			`/${"home"}/alice/work`,
			`/${"Users"}/alice`,
			`/mnt/c/${"Users"}/alice/x`,
			`C:\\${"Users"}\\alice`,
		],
		["/home/x/work", "$HOME/work", "~/work", "/srv/home", "the /home page"],
	);
	judges(
		privateIp,
		[
			["10", "0.0.5"],
			["172", "16.3.4"],
			["172", "31.0.1"],
			["192", "168.0.20"],
			["100", "64.0.1"],
			["100", "127.9.9"],
		].map((p) => `at ${p.join(".")}:22`),
		["127.0.0.1", "0.0.0.0", "192.0.2.10", "172.32.0.1", "100.128.0.1"],
	);
	judges(
		email,
		[
			["alice", "gmail.com"],
			["a.b+c", "mail.corp.io"],
		].map((p) => p.join("@")),
		[
			"owner@example.com",
			"t@example.invalid",
			"a@b.c",
			"git@github.com:someone/fox.git",
			"typescript@7.0.2",
			"@fox/shared",
		],
	);
});

test("no file, by its name or its text, has either of the two machine names [FOX-281 AC1]", () => {
	none("machine names", machineName);
});

test("no file, by its name or its text, has the old project name [FOX-281 AC1]", () => {
	none("the old project name", oldName);
});

test("no file has a real home path, a private network address or an email of a real domain [FOX-281 AC1]", () => {
	none("home paths", homePath);
	none("private addresses", privateIp);
	none("emails", email);
});
