import { el, icon } from "./dom.ts";
import { foxTheme, toggleTheme } from "./theme.ts";

/** The header's switch between the Plain and the Fox theme (FOX-288); pressed = Fox. */
export function themeButton(): HTMLButtonElement {
	const b = el(
		"button.icon.theme",
		{ "aria-label": "Fox theme", title: "Fox theme" },
		icon("palette"),
	);
	const sync = () => b.setAttribute("aria-pressed", String(foxTheme()));
	b.onclick = () => {
		toggleTheme();
		sync();
	};
	sync();
	return b;
}
