import {
	type DeviceConn,
	type DeviceList,
	type DeviceListBody,
	type DeviceListState,
	deviceListDigest,
	deviceListState,
	followDeviceLists,
	isDeviceList,
	type JoinRequest,
	joinCode,
	keyId,
	type ListedDevice,
	MAX_DEVICE_NAME,
	type SignedByDevice,
	signDeviceList,
	ticketRef,
} from "../../../shared/src/index.ts";
import type { Api } from "./api.ts";
import { STATUS } from "./ticket-util.ts";

const READ_MS = 8000;
const EMPTY: DeviceListState = { version: 0, digest: null, devices: [] };

export interface SavedDevices {
	/** The versions that lead to the newest one this browser verified, oldest first. */
	lists: DeviceList[];
	ask?: Ask;
}

/** Where this browser keeps them. */
export interface DevicesKeeper {
	load(): Promise<SavedDevices | undefined>;
	save(saved: SavedDevices): Promise<unknown>;
}

/** This browser's request to join is over, without an approval. */
export class JoinEnded extends Error {}

export interface WaitingBrowser {
	request: JoinRequest;
	code: string;
}

/** What every runner trusts now, and the shared list that would hold all of it. */
export interface DeviceSurvey {
	/** Runners that could not be asked; no list can be signed until there are none. */
	missing: { name: string; why: string }[];
	next: Omit<DeviceListBody, "v">;
	/** Only on runners with no list yet, though there is one: perhaps removed from it. */
	left: (ListedDevice & { runners: string[] })[];
}

type Conn = Pick<
	DeviceConn,
	| "key"
	| "runners"
	| "nameOf"
	| "isOnline"
	| "usable"
	| "paired"
	| "maybePaired"
	| "read"
>;

interface Ask {
	request: JoinRequest;
	/** The list the shown code covers; absent while there is no shared list. */
	root?: DeviceListState;
	code?: string;
	/** The owner saw the same code in the paired browser. */
	confirmed?: boolean;
}

const AGAIN: Record<string, string> = {
	ready: "Move it back to draft and Approve it again",
	running: "Its tests will be refused; Unblock it once it gets blocked",
};

/** What stops being valid with a device's signatures, one line each. */
export function signedLines(signed: SignedByDevice): string[] {
	return [
		...signed.repos.map((r) => `Settings of repo ${r}: Save them again`),
		...(signed.weekly ? ["Weekly check settings: Save them again"] : []),
		...signed.tickets.map(
			(t) =>
				`${ticketRef(t.id)} ${t.title} (${STATUS[t.status]}): ${AGAIN[t.status]}`,
		),
	];
}

/** This browser's side of the shared device list; the hub only stores and relays it. */
export class SharedDevices {
	readonly #conn: Conn;
	readonly #api: Api;
	readonly #keeper: DevicesKeeper;
	#loaded = false;
	/** Up to the version `#state` is. */
	#lists: DeviceList[] = [];
	#state = EMPTY;
	#offered: DeviceList[] = [];
	#offeredDigest: string | null = null;
	#waiting: WaitingBrowser[] = [];
	#ask?: Ask;
	/** Runners known to follow a shared list, or being asked. */
	readonly #started = new Set<string>();
	readonly #codes = new Map<string, Promise<string>>();
	#turn: Promise<unknown> = Promise.resolve();

	constructor(conn: Conn, api: Api, keeper: DevicesKeeper) {
		this.#conn = conn;
		this.#api = api;
		this.#keeper = keeper;
	}

	get devices(): readonly ListedDevice[] {
		return this.#state.devices;
	}

	get waiting(): readonly WaitingBrowser[] {
		return this.#waiting;
	}

	/** This browser's own request to join, while it waits. */
	get asking(): { code?: string; confirmed?: boolean } | undefined {
		return this.#ask;
	}

	/** `outside`: there is a list, but this browser is not on its newest version. */
	get status(): "none" | "listed" | "outside" {
		if (!this.#newest && !this.#state.version) return "none";
		return this.#has(this.#state) && !this.#behind ? "listed" : "outside";
	}

	/** Takes what the hub has now; resolves true when this browser's request was just approved. */
	async refresh(): Promise<boolean> {
		const joined = await this.#inTurn(() => this.#refresh());
		void this.#startRunners();
		return joined;
	}

	/** The newest list this browser verified. */
	get list(): DeviceList | undefined {
		return this.#lists.at(-1);
	}

	ask(name: string): Promise<void> {
		return this.#inTurn(async () => {
			const request = { pub: this.#conn.key.pub, name };
			await this.#api("POST", "/joins", request);
			await this.#setAsk({ request });
			await this.#refresh();
		});
	}

	/** The owner saw the same code in the paired browser; resolves like `refresh`. */
	async confirm(): Promise<boolean> {
		await this.#inTurn(async () => {
			if (this.#ask?.code)
				await this.#setAsk({ ...this.#ask, confirmed: true });
		});
		return this.refresh();
	}

	approve({ request }: WaitingBrowser): Promise<void> {
		const { pub, name } = request;
		const pairedAt = new Date().toISOString();
		return this.#change((devices) => [
			...devices.filter((d) => d.pub !== pub),
			{ pub, name, pairedAt },
		]);
	}

	remove(pub: string): Promise<void> {
		return this.#change((devices) => devices.filter((d) => d.pub !== pub));
	}

	async signedBy(pub: string): Promise<SignedByDevice> {
		return this.#api("GET", `/${await keyId(pub)}/signed`);
	}

	async survey(): Promise<DeviceSurvey> {
		const runners = this.#conn.runners.filter((r) => !r.revoked);
		if (!runners.length) throw new Error("No runners to read devices from");
		const missing: DeviceSurvey["missing"] = [];
		const states: (DeviceListState & { runner: string })[] = [];
		await Promise.all(
			runners.map(async ({ id }) => {
				try {
					if (!this.#conn.isOnline(id)) throw new Error("offline");
					if (!this.#conn.usable(id)) throw new Error("its key changed");
					const state = await this.#read(id);
					if (!this.#conn.maybePaired(id) && this.#news(state))
						throw new Error("pair it with this browser first");
					states.push({ ...state, runner: this.#conn.nameOf(id) });
				} catch (e) {
					const why = (e as Error).message;
					missing.push({
						name: this.#conn.nameOf(id),
						why:
							why === "unknown-key" ? "not paired with this browser yet" : why,
					});
				}
			}),
		);
		const top = states.reduce<DeviceListState>(
			(a, b) => (b.version >= a.version ? b : a),
			this.#state,
		);
		// A runner behind the newest version may still have a removed device.
		const devices = new Map<string, ListedDevice>();
		for (const s of [top, ...states])
			for (const { pub, name, pairedAt } of s.devices)
				if (
					!devices.has(pub) &&
					(s.version === top.version ||
						(s.version === 0 && pub === this.#conn.key.pub))
				)
					devices.set(pub, {
						pub,
						name: name.slice(0, MAX_DEVICE_NAME) || "browser",
						pairedAt,
					});
		const left = new Map<string, DeviceSurvey["left"][number]>();
		for (const s of states.filter((s) => s.version === 0))
			for (const d of s.devices.filter((d) => !devices.has(d.pub))) {
				const on = left.get(d.pub)?.runners ?? [];
				left.set(d.pub, { ...d, runners: [...on, s.runner] });
			}
		const last = this.#newest?.body.version ?? 0;
		return {
			missing,
			next: {
				version: Math.max(last, top.version) + 1,
				prev: top.digest,
				devices: [...devices.values()],
			},
			left: [...left.values()],
		};
	}

	/** Signs what the owner saw in the survey. */
	create({ missing, next }: DeviceSurvey): Promise<void> {
		return this.#inTurn(async () => {
			if (missing.length) throw new Error("Some runners could not be read");
			await this.#publish(next);
		});
	}

	get #newest(): DeviceList | undefined {
		return this.#offered.at(-1);
	}

	get #behind(): boolean {
		const newest = this.#newest?.body.version ?? 0;
		return (
			newest > 0 &&
			newest >= this.#state.version &&
			this.#offeredDigest !== this.#state.digest
		);
	}

	/** Whether `state` could add devices this browser has not verified. */
	#news(state: DeviceListState): boolean {
		return (
			state.version === 0 ||
			(state.version >= this.#state.version &&
				state.digest !== this.#state.digest)
		);
	}

	#has(state: Pick<DeviceListState, "devices">): boolean {
		return state.devices.some((d) => d.pub === this.#conn.key.pub);
	}

	#inTurn<T>(f: () => Promise<T>): Promise<T> {
		const p = this.#turn.then(f);
		this.#turn = p.catch(() => {});
		return p;
	}

	/** A runner paired before this browser was listed cannot follow a list others sign. */
	async #startRunners() {
		const list = this.list;
		if (!list || this.status !== "listed") return;
		const ids = this.#conn.runners
			.map((r) => r.id)
			.filter((id) => this.#conn.maybePaired(id) && this.#conn.isOnline(id))
			.filter((id) => !this.#started.has(id));
		for (const id of ids) this.#started.add(id);
		await Promise.all(
			ids.map((id) =>
				this.#read(id, list).catch(() => this.#started.delete(id)),
			),
		);
	}

	#read(id: string, list?: DeviceList): Promise<DeviceListState> {
		return this.#conn.read<DeviceListState, "runner.devices">(
			"runner.devices",
			list ? { list } : {},
			id,
			READ_MS,
		);
	}

	async #keep(list: DeviceList) {
		const known = new Map<string | null, DeviceList>();
		for (const l of [...this.#lists, ...this.#offered])
			known.set(await deviceListDigest(l.body), l);
		const lists = [list];
		for (
			let before = known.get(list.body.prev);
			before;
			before = known.get(before.body.prev)
		)
			lists.unshift(before);
		await this.#keeper.save({ lists, ask: this.#ask });
		this.#lists = lists;
		this.#state = await deviceListState(list);
	}

	async #setAsk(ask?: Ask) {
		await this.#keeper.save({ lists: this.#lists, ask });
		this.#ask = ask;
	}

	async #refresh(): Promise<boolean> {
		if (!this.#loaded) {
			const saved = await this.#keeper.load();
			this.#lists = saved?.lists ?? [];
			if (this.list) this.#state = await deviceListState(this.list);
			if (saved?.ask?.request.pub === this.#conn.key.pub) this.#ask = saved.ask;
			this.#loaded = true;
		}
		const { lists, joins } = await this.#api<{
			lists: DeviceList[];
			joins: JoinRequest[];
		}>("GET");
		await this.#offer(lists.filter(isDeviceList));
		await this.#follow();
		const joined = await this.#followAsk(joins);
		await this.#readWaiting(joins);
		return joined;
	}

	async #offer(lists: DeviceList[]) {
		this.#offered = lists.sort((a, b) => a.body.version - b.body.version);
		this.#offeredDigest = this.#newest
			? await deviceListDigest(this.#newest.body)
			: null;
	}

	async #advance() {
		const { adopted } = await followDeviceLists(this.#state, this.#offered);
		const last = adopted.at(-1);
		if (last) await this.#keep(last);
	}

	async #follow() {
		await this.#advance();
		if (this.#behind) await this.#followRunners();
		else {
			// The hub was restored from an older backup.
			const newest = this.#newest?.body.version ?? 0;
			const lost = this.#lists.filter((l) => l.body.version > newest);
			for (const list of lost) await this.#api("POST", "", { list });
			if (lost.length) await this.#offer([...this.#offered, ...lost]);
		}
	}

	/** Takes the version the runners paired with this browser are on. */
	async #followRunners() {
		const ids = this.#conn.runners
			.filter((r) => this.#conn.paired(r.id))
			.map((r) => r.id);
		const reads = await Promise.allSettled(ids.map((id) => this.#read(id)));
		const states = reads
			.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []))
			.filter((s) => s.version > this.#state.version)
			.sort((a, b) => b.version - a.version);
		const top = states[0];
		if (!top) return;
		for (const list of this.#offered)
			if ((await deviceListState(list)).digest === top.digest) {
				await this.#keep(list);
				await this.#advance();
				return;
			}
	}

	async #followAsk(joins: readonly JoinRequest[]): Promise<boolean> {
		const ask = this.#ask;
		const newest = this.#newest;
		if (!ask) return false;
		if (ask.root && newest) {
			const { state, adopted } = await followDeviceLists(
				ask.root,
				this.#offered,
			);
			const last = adopted.at(-1);
			if (last && this.#has(state)) {
				// Until the owner compared the code, the list may be the hub's own.
				if (!ask.confirmed) return false;
				this.#ask = undefined;
				await this.#keep(last);
				return true;
			}
			// Never start over from another list by itself: the owner may have
			// compared the code already, and would not see it change.
			if (newest.body.version > state.version) {
				await this.#setAsk();
				throw new JoinEnded("The device list changed; request to join again");
			}
			if (last) await this.#showCode(ask, state);
		} else if (newest) await this.#showCode(ask, await deviceListState(newest));
		if (!joins.some((j) => j.pub === ask.request.pub)) {
			await this.#setAsk();
			throw new JoinEnded("The hub dropped the request; request to join again");
		}
		return false;
	}

	async #showCode(ask: Ask, root: DeviceListState) {
		const code = await this.#code(ask.request, root.digest as string);
		await this.#setAsk({ ...ask, root, code });
	}

	async #readWaiting(joins: readonly JoinRequest[]) {
		const { digest } = this.#state;
		if (this.status !== "listed" || digest === null) {
			this.#waiting = [];
			return;
		}
		this.#waiting = await Promise.all(
			joins
				.filter((j) => j.pub !== this.#conn.key.pub)
				.map(async (request) => ({
					request,
					code: await this.#code(request, digest),
				})),
		);
	}

	#code(join: JoinRequest, digest: string): Promise<string> {
		const key = JSON.stringify([join.pub, join.name, digest]);
		const code = this.#codes.get(key) ?? joinCode(join, digest);
		this.#codes.set(key, code);
		return code;
	}

	#change(edit: (now: ListedDevice[]) => ListedDevice[]): Promise<void> {
		return this.#inTurn(async () => {
			if (this.status !== "listed")
				throw new Error("This browser is not on the newest device list");
			const { version, digest, devices } = this.#state;
			await this.#publish({
				version: version + 1,
				prev: digest,
				devices: edit(devices),
			});
		});
	}

	async #publish(next: Omit<DeviceListBody, "v">) {
		const list = await signDeviceList(this.#conn.key, next);
		await this.#api("POST", "", { list });
		if (this.#has(next)) this.#ask = undefined;
		await this.#keep(list);
		await this.#refresh();
	}
}
