import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRoute, routeHash, tabHash } from "../web/src/router.ts";

test("parseRoute: every route, and anything else is the 對話 tab", () => {
	assert.deepEqual(parseRoute(""), { tab: "chat" });
	assert.deepEqual(parseRoute("#"), { tab: "chat" });
	assert.deepEqual(parseRoute("#/chat"), { tab: "chat" });
	assert.deepEqual(parseRoute("#/chat/abc-1"), {
		tab: "chat",
		session: "abc-1",
	});
	assert.deepEqual(parseRoute("#/chat/new"), { tab: "chat", compose: true });
	assert.deepEqual(parseRoute("#/tickets"), { tab: "tickets" });
	assert.deepEqual(parseRoute("#/tickets/x"), { tab: "tickets" });
	assert.deepEqual(parseRoute("#/runners"), { tab: "runners" });
	assert.deepEqual(parseRoute("#/daily"), { tab: "daily" });
	assert.deepEqual(parseRoute("#/nope"), { tab: "chat" });
	assert.deepEqual(parseRoute("#/chat/%E0%A4"), {
		tab: "chat",
		session: "%E0%A4",
	});
});

test("parseRoute: a ticket id is FOX-12, fox-12 or the old 12 (FOX-66)", () => {
	for (const id of ["FOX-12", "fox-12", "Fox-12", "12"])
		assert.deepEqual(parseRoute(`#/tickets/${id}`), {
			tab: "tickets",
			ticket: 12,
		});
	for (const id of ["0", "FOX-0", "FOX-", "FOX-1x", "-3", "1.5"])
		assert.deepEqual(parseRoute(`#/tickets/${id}`), { tab: "tickets" }, id);
});

test("routeHash writes a ticket as FOX-<id> (FOX-66)", () => {
	assert.equal(routeHash({ tab: "tickets", ticket: 7 }), "#/tickets/FOX-7");
	assert.equal(routeHash(parseRoute("#/tickets/7")), "#/tickets/FOX-7");
	assert.equal(routeHash(parseRoute("#/tickets/fox-7")), "#/tickets/FOX-7");
});

test("routeHash round-trips", () => {
	for (const h of [
		"#/chat",
		"#/chat/new",
		"#/chat/abc-1",
		"#/tickets",
		"#/tickets/FOX-7",
		"#/tickets/followups",
		"#/runners",
		"#/daily",
		"#/repos",
		"#/repos/app",
		"#/repos/app/docs",
		"#/repos/app/docs/lore/a%20b.md",
		"#/repos/app/characters/ash",
		"#/repos/app/art",
	])
		assert.equal(routeHash(parseRoute(h)), h);
});

test("a repo's pages: a document's path keeps its slashes, an unknown page is the settings", () => {
	assert.deepEqual(parseRoute("#/repos/app/docs/lore/a%20b.md"), {
		tab: "repos",
		repo: "app",
		section: "docs",
		item: "lore/a b.md",
	});
	assert.deepEqual(parseRoute("#/repos/app/docs/"), {
		tab: "repos",
		repo: "app",
		section: "docs",
	});
	assert.deepEqual(parseRoute("#/repos/app/nope/x"), {
		tab: "repos",
		repo: "app",
	});
});

test("a concept's route is its number; anything else is the list (FOX-138)", () => {
	assert.deepEqual(parseRoute("#/concepts"), { tab: "concepts" });
	assert.deepEqual(parseRoute("#/concepts/12"), {
		tab: "concepts",
		concept: 12,
	});
	assert.deepEqual(parseRoute("#/concepts/x"), { tab: "concepts" });
	assert.equal(routeHash({ tab: "concepts", concept: 12 }), "#/concepts/12");
	assert.equal(routeHash({ tab: "concepts" }), "#/concepts");
});

test("a report's route names its source and file; the tab's button leads to the newest", () => {
	const r = { tab: "reports", source: "a b/c", name: "2031-01-02" } as const;
	assert.equal(routeHash(r), "#/reports/a%20b%2Fc/2031-01-02");
	assert.deepEqual(parseRoute(routeHash(r)), r);
	const list = parseRoute("#/reports/list");
	assert.deepEqual(list, { tab: "reports", list: true });
	assert.equal(routeHash(list), "#/reports/list");
	const named = { tab: "reports", source: "list", name: "x" } as const;
	assert.deepEqual(parseRoute(routeHash(named)), named);
	assert.deepEqual(parseRoute("#/reports/nope"), { tab: "reports" });
	assert.equal(tabHash(r), "#/reports");
	assert.equal(tabHash(list), "#/reports");
});

test("the follow-ups are a page of the Tickets tab, whose button opens the list (FOX-362)", () => {
	const r = parseRoute("#/tickets/followups");
	assert.deepEqual(r, { tab: "tickets", followups: true });
	assert.equal(tabHash(r), "#/tickets");
	assert.equal(tabHash(parseRoute("#/tickets/7")), "#/tickets/FOX-7");
});
