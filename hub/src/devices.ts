import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	type DeviceList,
	deviceListSigner,
	isDeviceList,
	isJoinRequest,
	type JoinRequest,
	usableKeys,
} from "@fox/shared";

const MAX_JOINS = 10;
/** Unbounded, one junk list could use up every later version number. */
const MAX_VERSION_STEP = 1000;

export class DeviceListError extends Error {
	readonly status: 400 | 409;
	constructor(message: string, status: 400 | 409 = 400) {
		super(message);
		this.status = status;
	}
}

/** Every version of the shared device list as signed, and the browsers asking to join (memory only). */
export class DeviceListStore {
	readonly #db: DatabaseSync;
	readonly #joins = new Map<string, JoinRequest>();

	constructor(path: string) {
		if (path !== ":memory:") {
			mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
			chmodSync(dirname(path), 0o700);
		}
		this.#db = new DatabaseSync(path);
		this.#db.exec(`
			PRAGMA journal_mode = WAL;
			CREATE TABLE IF NOT EXISTS device_lists (
				version INTEGER PRIMARY KEY,
				list TEXT NOT NULL
			);
		`);
	}

	/** Oldest first. */
	lists(): DeviceList[] {
		return this.#db
			.prepare("SELECT list FROM device_lists ORDER BY version")
			.all()
			.map((r) => JSON.parse(r.list as string));
	}

	/** The runners and pages decide what to trust; this only keeps junk out. */
	async add(list: unknown): Promise<DeviceList> {
		if (!isDeviceList(list)) throw new DeviceListError("Not a device list");
		if (!(await usableKeys(list.body.devices)))
			throw new DeviceListError("A device on the list has an unusable key");
		const last = this.lists().at(-1);
		const signers = [...(last?.body.devices ?? []), ...list.body.devices];
		if (!(await deviceListSigner(list, signers)))
			throw new DeviceListError("The device list is not signed by a device");
		const { version } = list.body;
		if (version > (last?.body.version ?? 0) + MAX_VERSION_STEP)
			throw new DeviceListError("The device list version is too high");
		const added = this.#db
			.prepare(
				`INSERT INTO device_lists (version, list) SELECT ?, ?
				WHERE ? > (SELECT coalesce(max(version), 0) FROM device_lists)`,
			)
			.run(version, JSON.stringify(list), version);
		if (!added.changes)
			throw new DeviceListError(
				"The device list changed meanwhile; look at it again",
				409,
			);
		for (const d of list.body.devices) this.#joins.delete(d.pub);
		return list;
	}

	joins(): JoinRequest[] {
		return [...this.#joins.values()];
	}

	join(request: unknown): void {
		if (!isJoinRequest(request)) throw new DeviceListError("Bad join request");
		const { pub, name } = request;
		this.#joins.delete(pub);
		const [oldest] = this.#joins.keys();
		if (oldest && this.#joins.size >= MAX_JOINS) this.#joins.delete(oldest);
		this.#joins.set(pub, { pub, name });
	}
}
