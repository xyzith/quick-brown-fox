import { el, icon } from "./dom.ts";

/**
 * A pane's way back to its tab's list (FOX-273): the arrow alone; the name is
 * the aria-label and the tooltip. app.css shows it on a phone only, but in
 * the Repos and Reports tabs always.
 */
export function backButton(onclick: () => void): HTMLButtonElement {
	return Object.assign(
		el(
			"button.back.small.icon",
			{ "aria-label": "List", title: "List" },
			icon("chevron-left"),
		),
		{ onclick },
	);
}
