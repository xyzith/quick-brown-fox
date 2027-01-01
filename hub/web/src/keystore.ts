import {
	type DeviceList,
	generateSigningKey,
	type RunnerId,
	type RunnerPin,
	type SigningKey,
} from "../../../shared/src/index.ts";
import type { BrowserConn } from "./conn.ts";
import type { SavedDevices } from "./shared-devices.ts";

/**
 * Device key and pinned runner keys, in IndexedDB. The private key is a
 * non-extractable CryptoKey: the page can sign with it, nothing can read it out.
 */
const DB = "fox";
const STORE = "kv";
function open(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const req = indexedDB.open(DB, 1);
		req.onupgradeneeded = () => req.result.createObjectStore(STORE);
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}

async function tx<T>(
	mode: IDBTransactionMode,
	fn: (s: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
	const db = await open();
	try {
		return await new Promise<T>((resolve, reject) => {
			const req = fn(db.transaction(STORE, mode).objectStore(STORE));
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => reject(req.error);
		});
	} finally {
		db.close();
	}
}

const get = <T>(k: string) => tx<T | undefined>("readonly", (s) => s.get(k));
const put = (k: string, v: unknown) => tx("readwrite", (s) => s.put(v, k));

export async function loadOrCreateDeviceKey(): Promise<SigningKey> {
	const saved = await get<SigningKey>("deviceKey");
	if (saved?.privateKey) return saved;
	const key = await generateSigningKey();
	await put("deviceKey", key);
	return key;
}

/**
 * The runner keys this page trusts (FOX-106: every runner alike) and
 * whether it has paired with a runner.
 */
export async function loadPins(): Promise<{
	pins: RunnerPin[];
	paired: boolean;
}> {
	return {
		pins: (await get<RunnerPin[]>("pins")) ?? [],
		paired: (await get<boolean>("paired")) === true,
	};
}

export const savePins = (pins: RunnerPin[]) => put("pins", pins);
/** This page paired with a runner (its pairing card no longer shows). */
export const savePaired = () => put("paired", true);

/** The shared device list as this page verified it, and its own request to join. */
export const loadDevices = () => get<SavedDevices>("devices");
export const saveDevices = (saved: SavedDevices) => put("devices", saved);

/** The Runner tab pairs any runner (FOX-59); keys are kept by onPins. */
export const pairAndSave =
	(conn: BrowserConn, newest: () => Promise<DeviceList | undefined>) =>
	async (name: string, runner: RunnerId, signal?: AbortSignal) => {
		const { code, done } = await conn.pair(
			name,
			runner,
			signal,
			await newest(),
		);
		const save = (pub: string) => savePaired().then(() => pub);
		return { code, done: done.then(save) };
	};
