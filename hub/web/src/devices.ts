import {
	type DeviceList,
	dateTimeText,
	type ListedDevice,
	type SignedByDevice,
} from "../../../shared/src/index.ts";
import { api } from "./api.ts";
import type { BrowserConn } from "./conn.ts";
import { BusyKeys, busyUntil, el, setText } from "./dom.ts";
import { codeText } from "./join.ts";
import { loadDevices, saveDevices, savePaired } from "./keystore.ts";
import { emitErrors } from "./runner-command.ts";
import {
	type DeviceSurvey,
	JoinEnded,
	SharedDevices,
	signedLines,
	type WaitingBrowser,
} from "./shared-devices.ts";
import { emit } from "./ticket-util.ts";

/** <fox-devices>: the shared device list, the browsers waiting to join it, and this browser's own way in. */
export class FoxDevices extends HTMLElement {
	#conn?: BrowserConn;
	#shared?: SharedDevices;
	#off?: () => void;
	#built = false;
	/** What a refresh depends on, as of the last one. */
	#seen = "";
	readonly #out = new BusyKeys();
	readonly #state = el("p.sub");
	readonly #waitingTitle = el("h4", {}, "Waiting for approval");
	readonly #waiting = el("ul.runner-list");
	readonly #list = el("ul.runner-list");
	readonly #create = el("button", {});
	readonly #join = el("fox-join");
	readonly #dialog = el("dialog.pair-dialog.devices-dialog");

	set conn(c: BrowserConn) {
		this.#off?.();
		this.#conn = c;
		this.#shared = new SharedDevices(c, api("/admin/api/devices"), {
			load: loadDevices,
			save: saveDevices,
		});
		this.#off = c.onDevices(() => void this.refresh());
		this.statusChanged();
	}

	connectedCallback() {
		if (!this.#built) {
			this.#built = true;
			this.#join.ask = (name) => this.#act((s) => s.ask(name));
			this.#join.confirm = () =>
				this.#act(async (s) => {
					if (await s.confirm()) await this.#joined();
				});
			this.#create.onclick = () =>
				void busyUntil(
					this.#create,
					this.#act(async (s) => this.#showSurvey(await s.survey())),
				);
			this.append(
				el("h3", {}, "Devices"),
				this.#state,
				this.#waitingTitle,
				this.#waiting,
				this.#list,
				el("div.wt-row", {}, this.#create),
				this.#join,
			);
			this.#render();
		}
		void this.refresh();
	}

	disconnectedCallback() {
		this.#dialog.close();
	}

	/** Refreshes once the link or the runners that can be read changed. */
	statusChanged() {
		const c = this.#conn;
		if (!c) return;
		const usable = c.runners.filter((r) => c.usable(r.id)).map((r) => r.id);
		const seen = JSON.stringify([c.connected, usable]);
		if (seen === this.#seen) return;
		this.#seen = seen;
		void this.refresh();
	}

	async refresh() {
		if (!this.isConnected) return;
		await this.#act(async (s) => {
			if (await s.refresh()) await this.#joined();
		}, false);
	}

	/** For a runner that is about to pair with this browser. */
	async newest(): Promise<DeviceList | undefined> {
		const joined = await this.#shared?.refresh().catch((e: Error) => {
			if (!(e instanceof JoinEnded)) throw e;
			emitErrors(this, [e]);
			return false;
		});
		if (joined) {
			await this.#joined();
			throw new Error("This browser is on the shared device list now");
		}
		return this.#shared?.list;
	}

	async #joined() {
		await savePaired();
		emit(this, "fox-joined", undefined);
	}

	/** Never rejects: the tab's toast says what failed; `clear`: and nothing once it worked. */
	async #act(f: (s: SharedDevices) => Promise<void>, clear = true) {
		if (!this.#shared) return;
		try {
			await f(this.#shared);
			if (clear) emitErrors(this, []);
		} catch (e) {
			emitErrors(this, [e as Error]);
		}
		this.#render();
	}

	#render() {
		const s = this.#shared;
		if (!s || !this.#built) return;
		const { status, waiting, devices } = s;
		setText(
			this.#state,
			{
				none: "No shared device list yet. Create it once, in a browser that is paired with every runner: from then on a new browser needs one approval here, and a new runner one pairing.",
				listed:
					"Every runner takes commands from these devices. A new browser asks to join on its own page and shows up here.",
				outside:
					"This browser does not follow the newest shared device list. If it is paired with every runner, add it from the runners; else have a browser on the list approve it.",
			}[status],
		);
		this.#waitingTitle.hidden = !waiting.length;
		this.#waiting.replaceChildren(...waiting.map((w) => this.#waitingRow(w)));
		this.#list.replaceChildren(
			...devices.map((d) => this.#row(d, status === "listed")),
		);
		this.#create.hidden = status === "listed";
		setText(
			this.#create,
			status === "none" ? "Create shared list" : "Add from the runners",
		);
		this.#join.hidden = status !== "outside" && !s.asking;
		this.#join.asking = s.asking;
	}

	#waitingRow(w: WaitingBrowser) {
		const { pub, name } = w.request;
		const approve = el("button.primary", {}, "Approve");
		const key = `approve:${pub}`;
		this.#out.mark(key, approve);
		approve.onclick = () =>
			void this.#out.run(
				key,
				approve,
				this.#act((s) => s.approve(w)),
			);
		return el(
			"li.card",
			{ "data-join": pub },
			el("strong", {}, name),
			el("div.code.join-code", {}, codeText(w.code)),
			el(
				"p.sub",
				{},
				"Approve only if the new browser shows exactly this code.",
			),
			approve,
		);
	}

	#row(d: ListedDevice, canRemove: boolean) {
		const own = d.pub === this.#conn?.key.pub;
		const remove = el("button.small.danger", {}, "Remove");
		const key = `remove:${d.pub}`;
		this.#out.mark(key, remove);
		remove.onclick = () =>
			void this.#out.run(
				key,
				remove,
				this.#act(async (s) => this.#showRemove(d, await s.signedBy(d.pub))),
			);
		return el(
			"li.device-row",
			{ "data-device": d.pub },
			el("strong", {}, d.name),
			el(
				"span.sub",
				{},
				`${own ? "this browser · " : ""}since ${dateTimeText(d.pairedAt)}`,
			),
			...(own || !canRemove ? [] : [remove]),
		);
	}

	#showSurvey(survey: DeviceSurvey) {
		const { missing, next, left } = survey;
		const line = (d: ListedDevice) =>
			`${d.name}, since ${dateTimeText(d.pairedAt)}`;
		if (missing.length)
			return this.#show(
				"Not every runner could be read",
				[
					"The shared list needs the devices of every runner, or it would leave some out. Bring these online and pair this browser with them first (or revoke them):",
				],
				missing.map((m) => `${m.name}: ${m.why}`),
			);
		this.#show(
			"Shared device list",
			[
				"These devices are paired with at least one runner. Once you confirm, every runner takes commands from all of them. Check that you know each one.",
			],
			next.devices.map(line),
			el("button.primary", {}, "Create list"),
			(s) => s.create(survey),
			left.length
				? [
						el(
							"p",
							{},
							"Not added: these are only on runners that do not have the shared list yet, and may have been removed from it. To keep using one, press Request to join in that browser.",
						),
						el(
							"ul",
							{},
							...left.map((d) =>
								el("li", {}, `${line(d)}, on ${d.runners.join(", ")}`),
							),
						),
					]
				: [],
		);
	}

	#showRemove(d: ListedDevice, signed: SignedByDevice) {
		const lines = signedLines(signed);
		this.#show(
			`Remove ${d.name}?`,
			[
				"No runner takes its commands any more. To come back it has to ask to join again.",
				lines.length
					? "What it signed stops being valid until you sign it again in this browser:"
					: "Nothing it signed is in use.",
			],
			lines,
			el("button.danger", {}, "Remove device"),
			(s) => s.remove(d.pub),
		);
	}

	#show(
		title: string,
		texts: string[],
		items: string[],
		confirm?: HTMLButtonElement,
		run?: (s: SharedDevices) => Promise<void>,
		more: HTMLElement[] = [],
	) {
		const dialog = this.#dialog;
		const cancel = el("button", {}, confirm ? "Cancel" : "Close");
		cancel.onclick = () => dialog.close();
		if (confirm && run)
			confirm.onclick = () =>
				void busyUntil(confirm, this.#act(run)).then(() => dialog.close());
		dialog.replaceChildren(
			el("h2", {}, title),
			...texts.map((t) => el("p", {}, t)),
			el("ul", {}, ...items.map((i) => el("li", {}, i))),
			...more,
			el("div.wt-row", {}, ...(confirm ? [confirm] : []), cancel),
		);
		dialog.onclose = () => dialog.remove();
		this.append(dialog);
		dialog.showModal();
	}
}

customElements.define("fox-devices", FoxDevices);

declare global {
	interface HTMLElementTagNameMap {
		"fox-devices": FoxDevices;
	}
	interface HTMLElementEventMap {
		"fox-joined": CustomEvent<undefined>;
	}
}
