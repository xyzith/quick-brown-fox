/**
 * The page's theme (FOX-288): Plain, or Fox as `data-theme="fox"` on <html>,
 * kept in this browser's localStorage. The page's head loads this module with
 * blocking="render", so the first frame already has the stored theme: import
 * nothing here.
 */
const THEME_KEY = "fox.theme";
const root = document.documentElement;

export const foxTheme = () => root.dataset.theme === "fox";

/** Switches to the other theme, keeps it, and fires `fox-theme` on window. */
export function toggleTheme() {
	const fox = !foxTheme();
	localStorage.setItem(THEME_KEY, fox ? "fox" : "plain");
	apply(fox);
	window.dispatchEvent(new Event("fox-theme"));
}

function apply(fox: boolean) {
	if (fox) root.dataset.theme = "fox";
	else delete root.dataset.theme;
}

apply(localStorage.getItem(THEME_KEY) === "fox");
