/** Tiny DOM helper: el("div.a.b", {attr}, ...children). Text goes in as text, never HTML. */
export function el<K extends keyof HTMLElementTagNameMap>(
	spec: K | `${K}.${string}`,
	attrs: Record<string, string | boolean> = {},
	...children: (Node | string | null | undefined | false)[]
): HTMLElementTagNameMap[K] {
	const [tag, ...classes] = spec.split(".");
	const node = document.createElement(tag as K);
	if (classes.length) node.className = classes.join(" ");
	for (const [k, v] of Object.entries(attrs)) {
		if (v === false) continue;
		node.setAttribute(k, v === true ? "" : v);
	}
	for (const c of children) if (c) node.append(c);
	return node;
}

/** The build version in this page's own module URLs (/admin/static/<v>/…). */
export function pageVersion(): string | undefined {
	return /\/admin\/static\/([^/]+)\//.exec(import.meta.url)?.[1];
}

/** A `<link rel=stylesheet>` to `hub/web/assets/<file>` at this build's versioned /admin/assets/<v>/ path (for a shadow root, FOX-57). */
export function stylesheet(file: string): HTMLLinkElement {
	return el("link", {
		rel: "stylesheet",
		href: `/admin/assets/${pageVersion()}/${file}`,
	});
}

const SVG_NS = "http://www.w3.org/2000/svg";

/**
 * A Lucide icon (FOX-85) from the sprite hub/web/assets/icons.svg, which
 * hub/scripts/icons.ts builds from hub/web/icons.txt: `<svg class="icon"
 * aria-hidden="true"><use href="…/icons.svg#<name>">`. Drawn in
 * `currentColor`; works in light and shadow DOM (the href is absolute).
 * A button with only an icon needs its own `aria-label`.
 */
export function icon(name: string): SVGSVGElement {
	const svg = document.createElementNS(SVG_NS, "svg");
	svg.setAttribute("class", "icon");
	svg.setAttribute("aria-hidden", "true");
	// 1em square before a shadow root's stylesheet loads (its CSS overrides
	// this); without a size an svg starts at 300x150 and the box jumps.
	svg.setAttribute("width", "1em");
	svg.setAttribute("height", "1em");
	const use = document.createElementNS(SVG_NS, "use");
	use.setAttribute("href", `/admin/assets/${pageVersion()}/icons.svg#${name}`);
	svg.append(use);
	return svg;
}

/** Sets `n`'s text only when it differs (no needless DOM write). */
export function setText(n: Element, text: string) {
	if (n.textContent !== text) n.textContent = text;
}

/** Sets `n`'s text and hides it while there is none. */
export function showText(n: Element, text: string) {
	setText(n, text);
	(n as HTMLElement).hidden = !text;
}

/**
 * Makes `parent`'s children exactly `children`, in order, without detaching
 * a node that is already in place: kept nodes (an input being typed in) keep
 * their text and focus; new ones go in around them, stale ones are removed.
 */
export function reconcile(
	parent: Element,
	children: (Node | string | null | undefined | false)[],
) {
	const want = children
		.filter((c): c is Node | string => !!c)
		.map((c) => (typeof c === "string" ? document.createTextNode(c) : c));
	const keep = new Set(want);
	for (const n of [...parent.childNodes]) if (!keep.has(n)) n.remove();
	let at: ChildNode | null = parent.firstChild;
	for (const n of want) {
		if (n === at) at = at.nextSibling;
		else parent.insertBefore(n, at);
	}
}

/**
 * Marks `button` busy (FOX-84: `aria-busy="true"` + `disabled`; app.css
 * draws a spinner on it) until `work` settles, then puts its `disabled`
 * back as it was. Returns `work`, so a caller can still await it or catch.
 */
export function busyUntil<T>(
	button: HTMLButtonElement,
	work: Promise<T>,
): Promise<T> {
	const was = button.disabled;
	button.setAttribute("aria-busy", "true");
	button.disabled = true;
	const done = () => {
		button.removeAttribute("aria-busy");
		button.disabled = was;
	};
	work.then(done, done);
	return work;
}

/** An event whose listener may hand back the work it started (`answer`). */
type Answerable = Event & { work?: Promise<unknown> };

/**
 * Fires a bubbling CustomEvent and returns what its listener started
 * (`answer(e, promise)`), so the button that fired it can show busy until
 * the request ends (FOX-84); a resolved promise when no listener answered.
 */
export function request<T>(
	from: HTMLElement,
	type: string,
	detail: T,
): Promise<unknown> {
	const e: Answerable = new CustomEvent<T>(type, { detail, bubbles: true });
	from.dispatchEvent(e);
	return e.work ?? Promise.resolve();
}

/** Hands `work` back to the element that fired `e` with `request`. */
export function answer(e: Event, work: Promise<unknown>) {
	(e as Answerable).work = work;
}

/**
 * Requests still out, by key (FOX-84), for an element that rebuilds its
 * buttons on every render: a button made for a key whose request is out
 * shows busy too (`mark`), so a re-render mid-request never draws it idle.
 */
export class BusyKeys {
	readonly #out = new Map<string, Promise<unknown>>();

	/** Notes `work` under `key` until it settles; returns it. */
	track<T>(key: string, work: Promise<T>): Promise<T> {
		this.#out.set(key, work);
		const end = () => {
			if (this.#out.get(key) === work) this.#out.delete(key);
		};
		work.then(end, end);
		return work;
	}

	/** The request still out under `key`, if any. */
	get(key: string): Promise<unknown> | undefined {
		return this.#out.get(key);
	}

	/** `busyUntil(button, work)`, noted under `key`. */
	run<T>(key: string, button: HTMLButtonElement, work: Promise<T>): Promise<T> {
		return busyUntil(button, this.track(key, work));
	}

	/** Shows `button` busy while `key`'s request is out; returns it. */
	mark<B extends HTMLButtonElement>(key: string, button: B): B {
		const work = this.#out.get(key);
		if (work && button.getAttribute("aria-busy") !== "true")
			busyUntil(button, work).catch(() => {});
		return button;
	}
}
