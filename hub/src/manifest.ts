import { APP_NAME } from "@fox/shared";

/** app.css's `--bg` in hex: the installed window's background and title bar, and the page's theme-color. */
export const THEME_COLOR = "#141413";

/**
 * The icons' directory under /admin/assets, whose files are cached for good.
 * Not the build version: Chrome takes a new icon URL for a new icon and asks
 * the owner about it, so bump it when the PNGs change, and only then.
 */
const ICONS = "/admin/assets/icons-4";

/** The page's favicon: the same mascot on a transparent background. */
export const FAVICON = `${ICONS}/favicon-48.png`;

const icon = (
	size: number,
	purpose: "any" | "maskable",
	name: string = purpose,
) => ({
	src: `${ICONS}/app-${name}-${size}.png`,
	sizes: `${size}x${size}`,
	type: "image/png",
	purpose,
});

/** /admin's web app manifest (FOX-137). Paths only, no domain. */
export const manifest = {
	id: "/admin",
	name: APP_NAME,
	short_name: APP_NAME,
	start_url: "/admin",
	scope: "/admin",
	display: "standalone",
	background_color: THEME_COLOR,
	theme_color: THEME_COLOR,
	icons: [
		icon(192, "any"),
		icon(512, "any"),
		// A manifest cannot name a splash screen icon, but the size can choose it
		// (FOX-265): for both uses Chrome on Android takes the smallest maskable
		// icon that is big enough, about 83dp on the home screen and 128dp on the
		// splash screen. At densities 2.625 to 4 that is 218-332 px and 336-512 px,
		// so 332 is the home screen's (opaque, as launchers want) and 512 the
		// splash screen's, transparent to show no box on background_color. It has
		// to stay "maskable": Chrome takes an "any" icon only if there is none.
		icon(192, "maskable"),
		icon(332, "maskable"),
		icon(512, "maskable", "splash"),
	],
};
