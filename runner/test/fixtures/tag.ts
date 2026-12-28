/**
 * Test handles on <fox-tag> (FOX-60): wait until every tag's own stylesheet
 * (a <link> in its shadow root, loaded on its own) is in, then read what a
 * tag looks like.
 */
import type { Locator, Page } from "playwright";

// Strings: tsx would wrap a function's inner arrows in its __name helper.
const ALL_TAGS = `(() => {
	const all = [];
	const walk = (root) => {
		for (const e of root.querySelectorAll("*")) {
			if (e.localName === "fox-tag") all.push(e);
			if (e.shadowRoot) walk(e.shadowRoot);
		}
	};
	walk(document);
	return all;
})()`;

/** Every <fox-tag> on the page (in shadow roots too) has its stylesheet loaded. */
export const tagsReady = (page: Page) =>
	page.waitForFunction(
		`${ALL_TAGS}.every((t) => t.shadowRoot && t.shadowRoot.querySelector("link") && t.shadowRoot.querySelector("link").sheet)`,
	);

/** The number of elements with class tag, badge or runner-tag in the page's own DOM. */
export const oldTagCount = (page: Page) =>
	page.evaluate(
		() => document.querySelectorAll(".tag, .badge, .runner-tag").length,
	);

export type TagLook = {
	name: string;
	mode: string | undefined;
	text: string;
	color: string;
	border: string;
	borderWidth: string;
	background: string;
	display: string;
	width: number;
};

/** What the tag `l` is and how it looks (computed on the host). */
export const tagLook = (l: Locator): Promise<TagLook> =>
	l.evaluate((e) => {
		const s = getComputedStyle(e);
		return {
			name: e.localName,
			mode: e.shadowRoot?.mode,
			text: e.textContent ?? "",
			color: s.color,
			border: s.borderTopColor,
			borderWidth: s.borderTopWidth,
			background: s.backgroundColor,
			display: s.display,
			width: e.getBoundingClientRect().width,
		};
	});

/** The computed colour of `var(name)`, or of `name` itself when it is no variable. */
export const colorOf = (page: Page, name: string) =>
	page.evaluate((v) => {
		const probe = document.createElement("span");
		probe.style.color = v.startsWith("--") ? `var(${v})` : v;
		document.body.append(probe);
		const c = getComputedStyle(probe).color;
		probe.remove();
		return c;
	}, name);
