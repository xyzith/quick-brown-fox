import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, describe, test } from "node:test";
import {
	DeviceConn,
	type Envelope,
	generateSigningKey,
	pairCode,
	type SigningKey,
	signEnvelope,
} from "@fox/shared";
import { pair } from "../src/pair-cli.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Control } from "../src/runner/control.ts";
import type { Runner } from "../src/runner.ts";
import { waitFor } from "./fixtures/util.ts";

describe("taking back a pairing request", () => {
	let dir: string;
	let control: Control;
	let runnerKey: SigningKey;
	let device: SigningKey;
	let paired: string[];
	let sent: { type: string; body: unknown }[];
	let said: string[];
	let typeCode: (code: string) => void;
	let cli: Promise<boolean>;
	const dirs: string[] = [];

	const request = async (key: SigningKey) =>
		signEnvelope(key, "pair.request", { pub: key.pub, name: "phone" });
	const cancel = (key: SigningKey) => signEnvelope(key, "pair.cancel", {});

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "pair-cancel-"));
		dirs.push(dir);
		runnerKey = await generateSigningKey({ extractable: false });
		device = await generateSigningKey({ extractable: false });
		paired = [];
		sent = [];
		said = [];
		const paths = { stateDir: dir, configDir: dir } as RunnerPaths;
		control = new Control({
			key: runnerKey,
			o: { paths },
			sandbox: { socketDir: join(dir, "box") },
			log: () => {},
			devices: { add: async (pub: string) => void paired.push(pub) },
			devicesTaken: () => {},
			sendTo: async (_conn: string, type: string, body: unknown) =>
				void sent.push({ type, body }),
		} as unknown as Runner);
		await mkdir(join(dir, "box"));
		await control.listenControl(0);
		cli = pair(controlSocket(paths), {
			ask: () =>
				new Promise((resolve) => {
					typeCode = resolve;
				}),
			say: (l) => said.push(l),
		});
		await waitFor(() => said.length === 1, "the window is open");
		await control.onPairRequest("c1", await request(device));
		await waitFor(() => said.length === 2, "the request is shown");
	});
	afterEach(() => control.close());
	after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true }))));

	test("by its own device: the window closes and its code pairs nothing", async () => {
		await control.onPairCancel(await cancel(device));
		assert.equal(await cli, false);
		assert.match(said.at(-1) ?? "", /cancelled in the browser/);
		typeCode(await pairCode(device.pub, runnerKey.pub));
		assert.deepEqual(paired, []);
		assert.deepEqual(sent, []);
	});

	test("by another key, or with a forged signature: the request still waits and pairs", async () => {
		const other = await generateSigningKey({ extractable: false });
		const forged: Envelope = {
			...(await cancel(other)),
			from: device.kid,
		};
		await control.onPairCancel(await cancel(other));
		await control.onPairCancel(forged);
		typeCode(await pairCode(device.pub, runnerKey.pub));
		assert.equal(await cli, true);
		assert.deepEqual(paired, [device.pub]);
	});
});

describe("DeviceConn.pair with a signal", () => {
	test("aborting it sends a signed pair.cancel to that runner and rejects; it can pair again", async () => {
		const runnerKey = await generateSigningKey({ extractable: false });
		const conn = new DeviceConn(
			await generateSigningKey({ extractable: false }),
		);
		const out: { env: Envelope; to: string }[] = [];
		conn.attach((d) => out.push(JSON.parse(d)));
		conn.runners = [
			{ id: "nova", name: "Nova", online: true, runnerPub: runnerKey.pub },
		] as DeviceConn["runners"];

		const stop = new AbortController();
		const first = await conn.pair("phone", "nova", stop.signal);
		stop.abort();
		await assert.rejects(first.done, { name: "AbortError" });
		await waitFor(() => out.length === 2, "the cancel is sent");
		assert.deepEqual(
			out.map((f) => [f.env.type, f.to]),
			[
				["pair.request", "nova"],
				["pair.cancel", "nova"],
			],
		);

		const second = await conn.pair("phone", "nova");
		await conn.receive(
			JSON.stringify({
				t: "evt",
				env: await signEnvelope(runnerKey, "pair.ok", {
					device: conn.key.kid,
					runnerPub: runnerKey.pub,
				}),
			}),
		);
		assert.equal(await second.done, runnerKey.pub);
	});
});
