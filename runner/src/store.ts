import {
	chmod,
	mkdir,
	readFile,
	rename,
	unlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	DEFAULT_RETENTION_DAYS,
	type DeviceList,
	type DeviceListState,
	deviceListState,
	exportPrivateJwk,
	followDeviceLists,
	generateSigningKey,
	importPrivateJwk,
	importPublicKey,
	isRetentionDays,
	keyId,
	type ListedDevice,
	type SigningKey,
} from "@fox/shared";
import { oneAtATime } from "./accept.ts";

export interface PairedDevice extends ListedDevice {
	kid: string;
}

/** devices.json; an older one is the bare device array. */
interface DevicesFile extends DeviceListState {
	devices: PairedDevice[];
}

export async function writePrivate(path: string, data: string) {
	const tmp = `${path}.${process.pid}.tmp`;
	try {
		await writeFile(tmp, data, { mode: 0o600 });
		await rename(tmp, path);
	} catch (e) {
		await unlink(tmp).catch(() => {});
		throw e;
	}
}

export async function readJson<T>(path: string): Promise<T | undefined> {
	try {
		return JSON.parse(await readFile(path, "utf8")) as T;
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw e;
	}
}

export async function ensurePrivateDir(dir: string) {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await chmod(dir, 0o700);
}

/** The runner's own key: created once, kept in configDir/runner-key.json (0600). */
export async function loadOrCreateRunnerKey(
	configDir: string,
): Promise<SigningKey> {
	await ensurePrivateDir(configDir);
	const path = join(configDir, "runner-key.json");
	const saved = await readJson<JsonWebKey>(path);
	if (saved) return importPrivateJwk(saved);
	const fresh = await generateSigningKey({ extractable: true });
	await writePrivate(
		path,
		JSON.stringify(await exportPrivateJwk(fresh.privateKey)),
	);
	return importPrivateJwk(await exportPrivateJwk(fresh.privateKey));
}

const listState = ({
	version,
	digest,
	devices,
}: DevicesFile): DeviceListState => ({
	version,
	digest,
	devices: devices.map(({ pub, name, pairedAt }) => ({ pub, name, pairedAt })),
});

/** Paired device public keys, in configDir/devices.json. Only these may send commands. */
export class DeviceStore {
	readonly #path: string;
	#state: DevicesFile = { version: 0, digest: null, devices: [] };
	#keys = new Map<string, CryptoKey>();
	/** Lists the hub sent that are newer than ours: a pairing may make them count. */
	#offered: DeviceList[] = [];

	private constructor(configDir: string) {
		this.#path = join(configDir, "devices.json");
	}

	static async open(configDir: string): Promise<DeviceStore> {
		await ensurePrivateDir(configDir);
		const s = new DeviceStore(configDir);
		const saved = await readJson<PairedDevice[] | DevicesFile>(s.#path);
		if (!saved) return s;
		const state = Array.isArray(saved)
			? { version: 0, digest: null, devices: saved }
			: saved;
		// Never trust a kid the file claims; derive it.
		for (const d of state.devices)
			if ((await keyId(d.pub)) !== d.kid)
				throw new Error(`devices.json: kid mismatch for ${d.name}`);
		s.#keys = await keysOf(state.devices);
		s.#state = state;
		return s;
	}

	get list(): readonly PairedDevice[] {
		return this.#state.devices;
	}

	get state(): DeviceListState {
		return listState(this.#state);
	}

	/** What a paired browser reads: `state` less the devices already refused whose removal is not written yet. */
	get accepted(): DeviceListState {
		const devices = this.#state.devices.filter((d) => this.#keys.has(d.kid));
		return listState({ ...this.#state, devices });
	}

	key(kid: string): CryptoKey | undefined {
		return this.#keys.get(kid);
	}

	/** Resolves once every list offered so far is adopted or refused. */
	async settled(): Promise<void> {
		await oneAtATime(this.#path, async () => {});
	}

	/** A list from the hub: adopted only if the devices trusted now lead to it. */
	offer(list: DeviceList): Promise<DeviceList[]> {
		return oneAtATime(this.#path, () => {
			// The hub sends every version again on each connect.
			if (!this.#offered.some((l) => isDeepStrictEqual(l, list)))
				this.#offered.push(list);
			return this.#follow(this.state);
		});
	}

	/** The terminal code vouches for the device, so the newest list it verified (`list`) replaces an older one. */
	add(pub: string, name: string, list?: DeviceList): Promise<DeviceList[]> {
		return oneAtATime(this.#path, async () => {
			const newer = list && list.body.version > this.#state.version;
			const base = newer ? await deviceListState(list) : this.state;
			const listed = newer && base.devices.some((d) => d.pub === pub);
			const pairedAt = new Date().toISOString();
			const devices = listed
				? base.devices
				: [
						...base.devices.filter((d) => d.pub !== pub),
						{ pub, name, pairedAt },
					];
			const adopted = await this.#follow({ ...base, devices }, true);
			return newer ? [list, ...adopted] : adopted;
		});
	}

	/** With no list yet, takes the newest one a device trusted here verified. */
	start(list: DeviceList): Promise<DeviceList[]> {
		return oneAtATime(this.#path, async () => {
			if (this.#state.version > 0) return [];
			return [list, ...(await this.#follow(await deviceListState(list), true))];
		});
	}

	async #follow(from: DeviceListState, changed = false): Promise<DeviceList[]> {
		const { state, adopted } = await followDeviceLists(from, this.#offered);
		if (changed || adopted.length > 0) await this.#save(state);
		this.#offered = this.#offered.filter(
			(l) => l.body.version > this.#state.version,
		);
		return adopted;
	}

	async #save(state: DeviceListState) {
		const devices: PairedDevice[] = [];
		for (const d of state.devices)
			devices.push({ kid: await keyId(d.pub), ...d });
		const keys = await keysOf(devices);
		const { version, digest } = state;
		const next: DevicesFile = { version, digest, devices };
		// A removed device must be refused even when the write fails.
		for (const kid of this.#keys.keys())
			if (!keys.has(kid)) this.#keys.delete(kid);
		await writePrivate(this.#path, `${JSON.stringify(next, null, 2)}\n`);
		this.#state = next;
		this.#keys = keys;
	}
}

async function keysOf(devices: readonly PairedDevice[]) {
	const keys = new Map<string, CryptoKey>();
	for (const d of devices) keys.set(d.kid, await importPublicKey(d.pub));
	return keys;
}

type UsedMap = Record<string, { ticket: number; at: string; why: string }>;

/**
 * Start authorization ids already spent, in stateDir/used-auths.json (0600).
 * An id is marked (and on disk) before claude spawns, so a crash mid-start
 * cannot make one grant start twice.
 */
export class UsedAuths {
	readonly #path: string;
	#used: UsedMap = {};

	private constructor(stateDir: string) {
		this.#path = join(stateDir, "used-auths.json");
	}

	static async open(stateDir: string): Promise<UsedAuths> {
		await ensurePrivateDir(stateDir);
		const u = new UsedAuths(stateDir);
		u.#used = (await readJson<UsedMap>(u.#path)) ?? {};
		return u;
	}

	has(id: string): boolean {
		return Object.hasOwn(this.#used, id);
	}

	/** Marks `id` used; false if it already was. */
	async use(id: string, ticket: number, why: string): Promise<boolean> {
		if (this.has(id)) return false;
		this.#used[id] = { ticket, at: new Date().toISOString(), why };
		await writePrivate(this.#path, `${JSON.stringify(this.#used, null, 1)}\n`);
		return true;
	}
}

/**
 * A set of session ids in a stateDir file (0600) that must outlive a
 * restart: planners closed while the hub did not hear of it
 * (closed-planners.json, sent again on connect) and planners to interrupt and
 * close (close-when-idle.json).
 */
export class IdSetFile {
	readonly #path: string;
	#ids = new Set<string>();
	#saved: Promise<void> = Promise.resolve();

	private constructor(path: string) {
		this.#path = path;
	}

	static async open(stateDir: string, file: string): Promise<IdSetFile> {
		await ensurePrivateDir(stateDir);
		const c = new IdSetFile(join(stateDir, file));
		const saved = await readJson<unknown>(c.#path);
		if (Array.isArray(saved))
			c.#ids = new Set(saved.filter((x) => typeof x === "string"));
		return c;
	}

	get ids(): string[] {
		return [...this.#ids];
	}

	add(id: string): Promise<void> {
		if (this.#ids.has(id)) return Promise.resolve();
		this.#ids.add(id);
		return this.#save();
	}

	delete(id: string): Promise<void> {
		if (!this.#ids.delete(id)) return Promise.resolve();
		return this.#save();
	}

	/**
	 * Writes one at a time, each with the set as it is then; a failed
	 * write is reported to its caller and does not stop later ones.
	 */
	#save(): Promise<void> {
		const data = JSON.stringify([...this.#ids]);
		const next = this.#saved
			.catch(() => {})
			.then(() => writePrivate(this.#path, data));
		this.#saved = next;
		return next;
	}
}

export interface Settings {
	/** The hub's scheduler may start approved tickets. Default on. */
	autoStart: boolean;
	/** Days an archived session is kept (FOX-108); 0 = never cleaned. */
	retentionDays: number;
	/**
	 * Preparing for the machine's shutdown (FOX-262) since the boot `bootId`:
	 * a start in another boot ends it. `sessions` = the ticket sessions asked
	 * to stop.
	 */
	shutdown?: { bootId: string; sessions: string[] };
	/** Sessions that preparation stopped, still to be told to go on. */
	goOn?: string[];
	/**
	 * Pausing for the runner's update (FOX-416). `autoStart` = as it was before;
	 * `sessions` = the ticket sessions asked to stop.
	 */
	update?: { autoStart: boolean; sessions: string[] };
	/** Sessions that pause stopped, still to be told to go on. */
	goOnUpdated?: string[];
}

const strings = (v: unknown) =>
	Array.isArray(v) && v.every((s) => typeof s === "string") ? v : undefined;

/** Runner settings the owner changes with signed commands: stateDir/settings.json (0600). */
export class SettingsStore {
	readonly #path: string;
	#s: Settings = { autoStart: true, retentionDays: DEFAULT_RETENTION_DAYS };

	private constructor(stateDir: string) {
		this.#path = join(stateDir, "settings.json");
	}

	static async open(stateDir: string): Promise<SettingsStore> {
		await ensurePrivateDir(stateDir);
		const st = new SettingsStore(stateDir);
		const saved = await readJson<Partial<Settings>>(st.#path);
		if (typeof saved?.autoStart === "boolean")
			st.#s.autoStart = saved.autoStart;
		if (isRetentionDays(saved?.retentionDays))
			st.#s.retentionDays = saved.retentionDays;
		const sessions = strings(saved?.shutdown?.sessions);
		if (typeof saved?.shutdown?.bootId === "string" && sessions)
			st.#s.shutdown = { bootId: saved.shutdown.bootId, sessions };
		const goOn = strings(saved?.goOn);
		if (goOn) st.#s.goOn = goOn;
		const paused = strings(saved?.update?.sessions);
		if (typeof saved?.update?.autoStart === "boolean" && paused)
			st.#s.update = { autoStart: saved.update.autoStart, sessions: paused };
		const goOnUpdated = strings(saved?.goOnUpdated);
		if (goOnUpdated) st.#s.goOnUpdated = goOnUpdated;
		return st;
	}

	get value(): Readonly<Settings> {
		return this.#s;
	}

	/** In force at once; written in call order, so no overlapping set is lost. */
	async set(patch: Partial<Settings>) {
		const next = { ...this.#s, ...patch };
		this.#s = next;
		await oneAtATime(this.#path, () =>
			writePrivate(this.#path, `${JSON.stringify(next, null, 2)}\n`),
		);
	}
}
