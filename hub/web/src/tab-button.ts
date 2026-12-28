import { el, icon } from "./dom.ts";
import type { Route } from "./router.ts";

export type Tab = Route["tab"];

/** Each tab's name and Lucide icon, in the tab bar's order. */
const TABS: Record<Tab, [label: string, icon: string]> = {
	chat: ["Chat", "message-square"],
	tickets: ["Tickets", "ticket"],
	runners: ["Runners", "server"],
	daily: ["Daily tests", "calendar-check"],
	usage: ["Usage", "chart-column"],
	repos: ["Repos", "folder-git-2"],
	concepts: ["Concepts", "lightbulb"],
};

export const TAB_NAMES = Object.keys(TABS) as Tab[];

/** A tab bar button (FOX-139): its icon alone; the name is the aria-label and the tooltip. */
export function tabButton(tab: Tab, open: boolean): HTMLButtonElement {
	const [label, image] = TABS[tab];
	return el(
		`button.icon${open ? ".active" : ""}`,
		{ "aria-label": label, title: label, "aria-current": open && "page" },
		icon(image),
	);
}
