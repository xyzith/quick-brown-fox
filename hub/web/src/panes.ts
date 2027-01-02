import "./chat.ts";
import "./concepts-tab.ts";
import "./daily.ts";
import { el } from "./dom.ts";
import "./reports-tab.ts";
import "./repos-tab.ts";
import "./runners.ts";
import "./tickets.ts";
import "./usage.ts";

/** Each tab's element, by the tab's name in the route. */
export const tabPanes = () => ({
	chat: el("fox-chat"),
	tickets: el("fox-tickets"),
	runners: el("fox-runners"),
	daily: el("fox-daily"),
	usage: el("fox-usage"),
	repos: el("fox-repos"),
	concepts: el("fox-concepts"),
	reports: el("fox-reports"),
});
