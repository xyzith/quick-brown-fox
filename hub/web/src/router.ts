/**
 * The page's hash routes (FOX-27): `#/chat`, `#/chat/new` (the New chat
 * form, FOX-139), `#/chat/<sessionId>`,
 * `#/tickets`, `#/tickets/FOX-<id>`, `#/tickets/followups` (FOX-362), `#/runners`, `#/daily` (FOX-70), `#/usage` (FOX-98),
 * `#/repos`, `#/repos/<name>` (FOX-128), `#/concepts`, `#/concepts/<id>`
 * (FOX-138). `<fox-app>` parses
 * `location.hash` and hands the result to the tab; clicks write it back
 * (links are plain `<a href="#/…">`). No hash, or one we do not know, is the
 * 對話 tab. The hub never sees any of it.
 *
 * A ticket is written FOX-42 like everywhere else (FOX-66); `#/tickets/42` and
 * `#/tickets/fox-42` still open it, and readRoute rewrites them in place.
 */

import { parseTicketId, ticketRef } from "../../../shared/src/index.ts";

export type Route =
	| { tab: "chat"; session?: string; compose?: true }
	| { tab: "tickets"; ticket?: number; followups?: true }
	| { tab: "runners" }
	| { tab: "daily" }
	| { tab: "usage" }
	| { tab: "repos"; repo?: string }
	| { tab: "concepts"; concept?: number };

export function parseRoute(hash: string): Route {
	const parts = hash.replace(/^#\/?/, "").split("/");
	const [tab, arg] = parts.map((p) => {
		try {
			return decodeURIComponent(p);
		} catch {
			return p;
		}
	});
	if (tab === "tickets") {
		if (arg === "followups") return { tab, followups: true };
		const ticket = arg ? parseTicketId(arg) : undefined;
		return ticket === undefined ? { tab } : { tab, ticket };
	}
	if (tab === "repos") return arg ? { tab, repo: arg } : { tab };
	if (tab === "concepts")
		return /^\d+$/.test(arg ?? "") ? { tab, concept: Number(arg) } : { tab };
	if (tab === "runners" || tab === "daily" || tab === "usage") return { tab };
	if (arg === "new") return { tab: "chat", compose: true };
	return arg ? { tab: "chat", session: arg } : { tab: "chat" };
}

export function routeHash(r: Route): string {
	if (r.tab === "repos")
		return r.repo ? `#/repos/${encodeURIComponent(r.repo)}` : "#/repos";
	if (r.tab === "concepts")
		return r.concept === undefined ? "#/concepts" : `#/concepts/${r.concept}`;
	if (r.tab === "tickets" && r.followups) return "#/tickets/followups";
	if (r.tab === "tickets")
		return r.ticket === undefined
			? "#/tickets"
			: `#/tickets/${ticketRef(r.ticket)}`;
	if (r.tab === "runners" || r.tab === "daily" || r.tab === "usage")
		return `#/${r.tab}`;
	if (r.compose) return "#/chat/new";
	return r.session ? `#/chat/${encodeURIComponent(r.session)}` : "#/chat";
}

/**
 * Where a tab's button goes once `r` was open: back to it, but Concepts, and
 * Tickets after the follow-ups, always to their list.
 */
export const tabHash = (r: Route): string =>
	r.tab === "concepts" || (r.tab === "tickets" && r.followups)
		? routeHash({ tab: r.tab })
		: routeHash(r);

/**
 * The address's route, for `<fox-app>` on load and on `hashchange`. A ticket
 * written another way (`#/tickets/42`, `fox-42`) is rewritten to its FOX-42
 * form in place: replaceState, so no extra back step and no second
 * hashchange. Anything else is left as it is.
 */
export function readRoute(): Route {
	const r = parseRoute(location.hash);
	if (r.tab === "tickets" && r.ticket !== undefined) {
		const h = routeHash(r);
		if (h !== location.hash) history.replaceState(history.state, "", h);
	}
	return r;
}

export const ticketHref = (id: number) =>
	routeHash({ tab: "tickets", ticket: id });
export const followupsHref = routeHash({ tab: "tickets", followups: true });
export const sessionHref = (id: string) =>
	routeHash({ tab: "chat", session: id });
export const conceptHref = (id: number) =>
	routeHash({ tab: "concepts", concept: id });

/**
 * Go to `hash`: a new history entry, and `hashchange` tells `<fox-app>`.
 * Already there: nothing happens (callers that must re-show do it themselves).
 * `replace`: in place of the current entry, so back skips the page left.
 */
export function navigate(hash: string, replace = false): boolean {
	if (location.hash === hash) return false;
	if (replace) location.replace(hash);
	else location.hash = hash;
	return true;
}
