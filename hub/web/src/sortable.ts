/**
 * Reordering a list's rows by hand (FOX-165, FOX-178): dragged by their
 * `.grip` with the pointer, or moved with ↑ / ↓ while focused by Tab. The
 * rows move in the DOM; what the order means is the owner element's.
 */
import { reconcile } from "./dom.ts";

export interface SortableOptions<R extends HTMLElement> {
	list: HTMLElement;
	/** Selector of a row (a direct child of the list). */
	row: string;
	/** Selector of what holds a row's focus: the row, or its one card. */
	focus: string;
	/** The owner moved a row: the rows in their new order. */
	moved(rows: R[]): void;
	/** A drag ended or a key moved a row: draw the rows in their order. */
	redraw(): void;
}

export class Sortable<R extends HTMLElement> {
	readonly #o: SortableOptions<R>;
	/** The row being dragged by its grip, and its pointer. */
	#drag?: { row: R; pointer: number };
	/** A row focused by a click, not by Tab: its arrow keys scroll the page. */
	#clicked?: Element;

	constructor(o: SortableOptions<R>) {
		this.#o = o;
		const { list } = o;
		// A focus a pointer press brings (in the same task) is a click's.
		let pressing = false;
		list.addEventListener("pointerdown", (e) => {
			pressing = true;
			setTimeout(() => {
				pressing = false;
			});
			this.#grab(e);
		});
		list.addEventListener("focusin", (e) => {
			this.#clicked = pressing ? (e.target as Element) : undefined;
		});
		list.addEventListener("pointermove", (e) => this.#dragTo(e));
		list.addEventListener("pointerup", (e) => this.#drop(e, true));
		list.addEventListener("pointercancel", (e) => this.#drop(e, false));
		list.addEventListener("keydown", (e) => this.#key(e));
	}

	/**
	 * Puts `rows` in the list in this order; `fixed` (default the row that
	 * holds the focus) is never moved, which would blur it: the others go
	 * around. A drag in progress owns the order until it ends.
	 */
	place(
		rows: R[],
		fixed = rows.find((r) => r.contains(document.activeElement)),
	) {
		if (this.#drag) return;
		if (!fixed) return reconcile(this.#o.list, rows);
		const i = rows.indexOf(fixed);
		placeAround(fixed, rows.slice(0, i), rows.slice(i + 1));
	}

	#rows(): R[] {
		return [...this.#o.list.children] as R[];
	}

	/** Only a row's grip starts a drag (the rest of it scrolls on touch). */
	#grab(e: PointerEvent) {
		const grip = (e.target as Element).closest(".grip");
		const row = grip?.closest<R>(this.#o.row);
		// One drag at a time: a second finger does not take it over.
		if (!grip || !row || e.button !== 0 || this.#drag) return;
		e.preventDefault();
		grip.setPointerCapture(e.pointerId);
		row.classList.add("dragging");
		this.#drag = { row, pointer: e.pointerId };
	}

	#dragTo(e: PointerEvent) {
		const d = this.#drag;
		if (!d || e.pointerId !== d.pointer) return;
		// Goes before the first other row whose middle is below the pointer.
		const others = this.#rows().filter((r) => r !== d.row);
		let at = others.findIndex((r) => {
			const b = r.getBoundingClientRect();
			return e.clientY <= b.top + b.height / 2;
		});
		if (at < 0) at = others.length;
		placeAround(d.row, others.slice(0, at), others.slice(at));
	}

	#drop(e: PointerEvent, save: boolean) {
		const d = this.#drag;
		if (!d || e.pointerId !== d.pointer) return;
		this.#drag = undefined;
		d.row.classList.remove("dragging");
		// A cancelled drag (an OS gesture) saves nothing: the rows go back.
		if (save) this.#o.moved(this.#rows());
		this.#o.redraw();
	}

	/** ↑ / ↓ on a row focused by Tab swaps it with its neighbour. */
	#key(e: KeyboardEvent) {
		const step = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0;
		const target = e.target as Element;
		const row = target.closest<R>(this.#o.row);
		if (
			!step ||
			!row ||
			e.altKey ||
			e.ctrlKey ||
			e.metaKey ||
			e.shiftKey ||
			target === this.#clicked ||
			!target.matches(this.#o.focus)
		)
			return;
		e.preventDefault();
		const rows = this.#rows();
		const i = rows.indexOf(row);
		const j = i + step;
		if (j < 0 || j >= rows.length) return;
		[rows[i], rows[j]] = [rows[j], rows[i]];
		this.#o.moved(rows);
		this.#o.redraw();
	}
}

/** Puts `before` and `after` (in order) around `fixed`, which stays where it is. */
function placeAround(fixed: Element, before: Element[], after: Element[]) {
	// Only the others move, and only those out of place.
	let at = fixed;
	for (const n of before.toReversed()) {
		if (at.previousElementSibling !== n) at.before(n);
		at = n;
	}
	at = fixed;
	for (const n of after) {
		if (at.nextElementSibling !== n) at.after(n);
		at = n;
	}
}
