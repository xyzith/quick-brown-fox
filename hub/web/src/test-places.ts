import type {
	DeviceConn,
	RepoTests,
	TestPlace,
} from "../../../shared/src/index.ts";
import { type Api, api } from "./api.ts";
import { el, reconcile, setText, showText } from "./dom.ts";
import type { ToastFeed } from "./toast-feed.ts";

/** One repo's row: its switch and what its cells say. */
interface Row {
	tr: HTMLTableRowElement;
	box: HTMLInputElement;
	cells: { where: HTMLElement; why: HTMLElement }[];
}

const COLUMNS = ["Claude cloud", "Daily test", "Ticket e2e", "Ticket unit"];

/**
 * <fox-test-places>: the Tests tab's table, a row per repo: the switch that
 * sends its daily test and ticket e2e to the Claude cloud (stored on click,
 * unsigned), and where each kind of its tests would run now, with the reason
 * when that is not the cloud though switched on, or nowhere. The hub works
 * all of it out by the rules it hands tests out by
 * (`GET /admin/api/daily/places`); nothing is judged here. `<fox-daily>`
 * sets `conn` and `toasts` and calls `load()`.
 */
export class FoxTestPlaces extends HTMLElement {
	conn!: DeviceConn;
	toasts!: ToastFeed;
	readonly #api: Api = api("/admin/api/daily/places");
	readonly #reposApi: Api = api("/admin/api/repos");
	#built = false;
	#loads = 0;
	readonly #body = el("tbody");
	readonly #rows = new Map<string, Row>();

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.hidden = true;
		this.replaceChildren(
			el(
				"div.ability-scroll",
				{ tabindex: "0", role: "region", "aria-label": "Where tests run" },
				el(
					"table",
					{},
					el(
						"thead",
						{},
						el(
							"tr",
							{},
							...["Repo", ...COLUMNS].map((c) => el("th", { scope: "col" }, c)),
						),
					),
					this.#body,
				),
			),
		);
	}

	/** The tab's load failure is this table's: a good read must not wipe a failed Make draft's. */
	#failed = false;

	/** Reads the table again; only the newest answer is shown. */
	async load() {
		const n = ++this.#loads;
		try {
			const { places } = await this.#api<{ places: RepoTests[] }>("GET");
			if (n === this.#loads) this.#render(places);
		} catch (e) {
			if (n !== this.#loads) return;
			this.#failed = true;
			this.toasts.failure((e as Error).message);
			return;
		}
		if (n !== this.#loads || !this.#failed) return;
		this.#failed = false;
		this.toasts.failure("");
	}

	#render(places: RepoTests[]) {
		this.hidden = places.length === 0;
		for (const name of this.#rows.keys())
			if (!places.some((p) => p.repo === name)) this.#rows.delete(name);
		reconcile(
			this.#body,
			places.map((p) => {
				const row = this.#rows.get(p.repo) ?? this.#row(p.repo);
				this.#rows.set(p.repo, row);
				// The hub's word, except while a change is being saved.
				if (!row.box.disabled) row.box.checked = p.cloud;
				[p.daily, p.e2e, p.unit].forEach((place, i) => {
					setText(row.cells[i].where, this.#where(place));
					showText(row.cells[i].why, place.why ?? "");
				});
				return row.tr;
			}),
		);
	}

	#row(repo: string): Row {
		const box = el("input", {
			type: "checkbox",
			"aria-label": `Claude cloud: ${repo}`,
		});
		box.onchange = () => void this.#save(repo, box);
		const cells = [0, 1, 2].map(() => ({
			where: el("div"),
			why: el("div.sub"),
		}));
		const tr = el(
			"tr",
			{},
			el("th", { scope: "row" }, repo),
			el("td", {}, box),
			...cells.map((c) => el("td", {}, c.where, c.why)),
		);
		return { tr, box, cells };
	}

	/** Stores the switch (a failure puts it back), then shows what the hub has. */
	async #save(repo: string, box: HTMLInputElement) {
		box.disabled = true;
		try {
			await this.#reposApi("PUT", `/${encodeURIComponent(repo)}/cloud`, {
				cloud: box.checked,
			});
			this.toasts.error("");
		} catch (e) {
			box.checked = !box.checked;
			this.toasts.error((e as Error).message);
		}
		box.disabled = false;
		await this.load();
	}

	#where({ cloud, runners }: TestPlace): string {
		if (cloud !== undefined)
			return `Claude cloud, sent by ${this.conn.nameOf(cloud)}`;
		return (
			runners
				.map((r) => this.conn.nameOf(r.id) + (r.offline ? " (offline)" : ""))
				.join(", ") || "Does not run"
		);
	}
}

customElements.define("fox-test-places", FoxTestPlaces);

declare global {
	interface HTMLElementTagNameMap {
		"fox-test-places": FoxTestPlaces;
	}
}
