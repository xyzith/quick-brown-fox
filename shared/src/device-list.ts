import { toBase64Url } from "./b64.ts";
import { canonicalJson } from "./canonical.ts";
import {
	CLOCK_SKEW_MS,
	type Envelope,
	isEnvelope,
	signEnvelope,
	verifySignature,
} from "./envelope.ts";
import { importPublicKey, keyId, type SigningKey } from "./keys.ts";
import { base32 } from "./pair.ts";
import type { TicketStatus } from "./tickets.ts";

/** The shared list of paired browsers, one signed version per change. */
export const DEVICE_LIST_TYPE = "devices.list";
const MAX_DEVICES = 100;
export const MAX_DEVICE_NAME = 64;
const MAX_PUB = 200;
const JOIN_CODE_CHARS = 16;
const JOIN_CODE_ROUNDS = 600_000;

export interface ListedDevice {
	/** Raw P-256 public key, base64url. */
	pub: string;
	name: string;
	pairedAt: string;
}

export interface DeviceListBody {
	v: 1;
	version: number;
	/** deviceListDigest of the version this one replaces; null for the first. */
	prev: string | null;
	devices: ListedDevice[];
}

export type DeviceList = Envelope<typeof DEVICE_LIST_TYPE, DeviceListBody>;

/** What a runner or a page holds: the newest version it verified. */
export interface DeviceListState {
	/** 0 = no shared list yet. */
	version: number;
	digest: string | null;
	devices: ListedDevice[];
}

/** A browser asking to join, as the hub passes it on (never trusted). */
export interface JoinRequest {
	pub: string;
	name: string;
}

/** What stops being valid when a device leaves the list. */
export interface SignedByDevice {
	repos: string[];
	weekly: boolean;
	/** Only those whose stored authorization is still needed. */
	tickets: { id: number; title: string; status: TicketStatus }[];
}

const isObject = (x: unknown): x is Record<string, unknown> =>
	typeof x === "object" && x !== null && !Array.isArray(x);

const isText = (x: unknown, max: number): x is string =>
	typeof x === "string" && x.length > 0 && x.length <= max;

export function isJoinRequest(x: unknown): x is JoinRequest {
	return (
		isObject(x) && isText(x.pub, MAX_PUB) && isText(x.name, MAX_DEVICE_NAME)
	);
}

function isListedDevice(x: unknown): x is ListedDevice {
	return (
		isObject(x) &&
		Object.keys(x).length === 3 &&
		isText(x.pairedAt, 40) &&
		isJoinRequest(x)
	);
}

/** Shape check only: neither the signature nor who signed it. */
export function isDeviceList(x: unknown): x is DeviceList {
	if (!isEnvelope(x) || x.type !== DEVICE_LIST_TYPE || !isObject(x.body))
		return false;
	const b = x.body;
	return (
		Object.keys(b).length === 4 &&
		b.v === 1 &&
		Number.isSafeInteger(b.version) &&
		(b.version as number) > 0 &&
		(b.prev === null || isText(b.prev, 64)) &&
		Array.isArray(b.devices) &&
		b.devices.length > 0 &&
		b.devices.length <= MAX_DEVICES &&
		b.devices.every(isListedDevice) &&
		new Set(b.devices.map((d) => d.pub)).size === b.devices.length
	);
}

export async function deviceListDigest(body: DeviceListBody): Promise<string> {
	const bytes = new TextEncoder().encode(canonicalJson(body));
	return toBase64Url(
		new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
	);
}

export async function deviceListState(
	list: DeviceList,
): Promise<DeviceListState> {
	const { version, devices } = list.body;
	return { version, digest: await deviceListDigest(list.body), devices };
}

/** Whether `list` is well signed by one of `devices`; returns that device. */
export async function deviceListSigner<D extends ListedDevice>(
	list: DeviceList,
	devices: readonly D[],
): Promise<D | undefined> {
	for (const d of devices)
		if ((await keyId(d.pub)) === list.from)
			return (await verifySignature(list, await importPublicKey(d.pub)))
				? d
				: undefined;
	return undefined;
}

/** The versions of `offered` that `state` adopts, one after the other. */
export async function followDeviceLists(
	state: DeviceListState,
	offered: readonly DeviceList[],
): Promise<{ state: DeviceListState; adopted: DeviceList[] }> {
	let now = state;
	const adopted: DeviceList[] = [];
	const inOrder = [...offered].sort((a, b) => a.body.version - b.body.version);
	for (const list of inOrder) {
		if (list.body.version <= now.version) continue;
		if (now.digest !== null && list.body.prev !== now.digest) continue;
		const signer = await deviceListSigner(list, now.devices);
		if (!signer) continue;
		// With no list yet nothing says how old this one is, so one signed
		// before its signer was paired here could bring a removed device back.
		if (
			now.digest === null &&
			!(list.ts >= Date.parse(signer.pairedAt) - CLOCK_SKEW_MS)
		)
			continue;
		if (!(await usableKeys(list.body.devices))) continue;
		now = await deviceListState(list);
		adopted.push(list);
	}
	return { state: now, adopted };
}

export async function usableKeys(
	devices: readonly ListedDevice[],
): Promise<boolean> {
	try {
		for (const d of devices) await importPublicKey(d.pub);
		return true;
	} catch {
		return false;
	}
}

export function signDeviceList(
	key: SigningKey,
	next: Omit<DeviceListBody, "v">,
): Promise<DeviceList> {
	const { version, prev } = next;
	const devices = next.devices.map(({ pub, name, pairedAt }) => ({
		pub,
		name,
		pairedAt,
	}));
	return signEnvelope(key, DEVICE_LIST_TYPE, { v: 1, version, prev, devices });
}

/** Covers the list too, so a hub cannot give the new browser a made-up one; slow against a search for a second key. */
export async function joinCode(
	join: JoinRequest,
	listDigest: string,
): Promise<string> {
	const text = new TextEncoder();
	const input = canonicalJson({
		pub: join.pub,
		name: join.name,
		list: listDigest,
	});
	const key = await crypto.subtle.importKey(
		"raw",
		text.encode(input),
		"PBKDF2",
		false,
		["deriveBits"],
	);
	const bits = await crypto.subtle.deriveBits(
		{
			name: "PBKDF2",
			hash: "SHA-256",
			salt: text.encode("fox-join-v1"),
			iterations: JOIN_CODE_ROUNDS,
		},
		key,
		JOIN_CODE_CHARS * 5,
	);
	return base32(new Uint8Array(bits), JOIN_CODE_CHARS);
}
