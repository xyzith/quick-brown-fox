/**
 * FOX-352: a manual step's note shows as markdown in the ticket's detail (the
 * bug the owner reported). One hub, runner and paired page in headless
 * Chromium; the ticket is written through the hub's store.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type { Locator, Page } from "playwright";
import { closeBrowser } from "./fixtures/browser.ts";
import { manualItem } from "./fixtures/manual-steps.ts";
import {
	type RepoWorld,
	repoRunner,
	repoSetup,
	repoTeardown,
} from "./fixtures/repo-world.ts";
import {
	gotoTicket,
	loadsWorld,
	pageAtTicket,
} from "./fixtures/ticket-loads.ts";
import { ticketHead } from "./fixtures/tickets-ui.ts";

const OPTS = { timeout: 60_000 };
/** For something the page shows at once when it works. */
const SHORT = { timeout: 5000 };

let w: RepoWorld;
let page: Page;

before(async () => {
	await repoSetup("fox-e2e-ticket-markdown-", { web: true });
	w = await loadsWorld();
	await repoRunner(w);
	page = await pageAtTicket(w, ticket("Opened first"));
}, OPTS);
after(async () => {
	await repoTeardown();
	await closeBrowser();
});

/** A draft; its id. */
function ticket(title: string) {
	return w.tickets.create(
		{
			title,
			repo: "other-repo",
			story: "As the owner I want it.",
			acceptance: ["Given it, When I look, Then it is there"],
			weight: "light",
		},
		"user",
	).id;
}

/** A manual step with this note; its id. */
function step(id: number, note: string, by: "user" | `session:${string}`) {
	const t = w.tickets.addManualStep(id, { title: "By hand", note }, by);
	return t.manualSteps[t.manualSteps.length - 1].id;
}

/** The paired page at ticket `id`. */
async function open(id: number) {
	await gotoTicket(page, id);
	await ticketHead(page, id).waitFor(SHORT);
}

/** The formatted pieces `scope` shows, and its text as the owner reads it. */
async function look(scope: Locator) {
	const texts = async (css: string) =>
		(await scope.locator(css).allInnerTexts()).map((x) => x.trim());
	return {
		text: (await scope.allInnerTexts()).join("\n"),
		code: await texts("code:not(pre code)"),
		blocks: await texts("pre"),
		headings: await texts("h1, h2, h3, h4, h5, h6"),
		numbered: await texts("ol > li"),
	};
}

/** No backtick, fence, ##, ** or list marker is left in what `where` shows. */
function assertNoMarkers(where: string, text: string) {
	const left = /`+|\*\*|^\s*(?:#{1,6}|-|\d+\.)\s/m.exec(text);
	assert.ok(
		!left,
		`${where} shows the markdown marker ${JSON.stringify(left?.[0])} as text: ${JSON.stringify(text)}`,
	);
}

/** `where` shows each of `want` as a `kind`. */
function assertShows(
	where: string,
	kind: string,
	got: string[],
	...want: string[]
) {
	for (const x of want)
		assert.ok(
			got.includes(x),
			`${where} shows ${JSON.stringify(x)} as ${kind}; it has ${JSON.stringify(got)}`,
		);
}

test(
	"a manual step's note, the session's and the owner's, shows inline code, a code block, a heading and a numbered list without their markers [FOX-352 AC1]",
	OPTS,
	async () => {
		const id = ticket("Steps in markdown");
		const note = [
			"## Restart it",
			"",
			"Log in with `ssh example-host` first.",
			"",
			"```bash",
			"systemctl --user restart example",
			"```",
			"",
			"1. Open the page",
			"2. Look at the log",
		].join("\n");
		const steps = [step(id, note, `session:${randomUUID()}`)];
		steps.push(step(id, note, "user"));
		await open(id);
		for (const mid of steps) {
			const where = `manual step ${mid}`;
			const l = await look(manualItem(page, mid));
			assertNoMarkers(where, l.text);
			assertShows(where, "inline code", l.code, "ssh example-host");
			assertShows(
				where,
				"a code block",
				l.blocks,
				"systemctl --user restart example",
			);
			assertShows(where, "a heading", l.headings, "Restart it");
			assert.deepEqual(l.numbered, ["Open the page", "Look at the log"]);
		}
	},
);
