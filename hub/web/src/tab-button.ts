import { el, icon } from "./dom.ts";
import { type Route, routeHash } from "./router.ts";

export type Tab = Route["tab"];

/** Each tab's name and Lucide icon, in the tab bar's order. */
const TABS: Record<Tab, [label: string, icon: string]> = {
	chat: ["Chat", "message-square"],
	tickets: ["Tickets", "ticket"],
	runners: ["Runners", "server"],
	daily: ["Tests", "calendar-check"],
	usage: ["Usage", "chart-column"],
	repos: ["Repos", "folder-git-2"],
	concepts: ["Concepts", "lightbulb"],
	reports: ["Reports", "newspaper"],
};

export const TAB_NAMES = Object.keys(TABS) as Tab[];

/**
 * A tab bar entry (FOX-139): its icon alone; the name is the aria-label and
 * the tooltip. A real link to the tab's home (FOX-306), so the browser can
 * open it in a new tab; a plain click (or Enter) calls `onOpen` instead.
 */
export function tabButton(
	tab: Tab,
	open: boolean,
	onOpen: () => void,
): HTMLAnchorElement {
	const [label, image] = TABS[tab];
	const a = el(
		open ? "a.active" : "a",
		{
			href: routeHash({ tab }),
			"aria-label": label,
			title: label,
			"aria-current": open && "page",
		},
		icon(image),
	);
	a.onclick = (e) => {
		if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
		e.preventDefault();
		onOpen();
	};
	return a;
}
