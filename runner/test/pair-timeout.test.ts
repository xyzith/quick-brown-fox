import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, mock, test } from "node:test";
import {
	generateSigningKey,
	PAIR_TIMEOUT_MS,
	pairCode,
	type SigningKey,
	signEnvelope,
} from "@fox/shared";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Control } from "../src/runner/control.ts";
import type { Runner } from "../src/runner.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

let dir: string;
let control: Control;
let runnerKey: SigningKey;
let device: SigningKey;
let paired: string[];
let sent: { type: string; body: unknown }[];
/** Holds `devices.add` until it is called. */
let added: PromiseWithResolvers<void> | undefined;
let out: string;
let send: (m: object) => void;
let hangUp: () => void;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "pair-timeout-"));
	runnerKey = await generateSigningKey({ extractable: false });
	device = await generateSigningKey({ extractable: false });
	paired = [];
	sent = [];
	added = undefined;
	out = "";
	const paths = { stateDir: dir, configDir: dir } as RunnerPaths;
	control = new Control({
		key: runnerKey,
		o: { paths },
		sandbox: { socketDir: join(dir, "box") },
		log: () => {},
		devicesTaken: () => {},
		devices: {
			add: async (pub: string) => {
				paired.push(pub);
				await added?.promise;
			},
		},
		sendTo: async (_conn: string, type: string, body: unknown) =>
			void sent.push({ type, body }),
	} as unknown as Runner);
	await mkdir(join(dir, "box"));
	await control.listenControl(0);
	// Half open: it can still write after the runner ended its side.
	const sock = createConnection({
		path: controlSocket(paths),
		allowHalfOpen: true,
	});
	sock.setEncoding("utf8").on("data", (d: string) => {
		out += d;
	});
	send = (m) => sock.write(`${JSON.stringify(m)}\n`);
	hangUp = () => sock.destroy();
	send({ t: "pair" });
	await waitFor(() => out.includes("waiting"), "the window is open");
	mock.timers.enable({ apis: ["setTimeout"] });
	await control.onPairRequest(
		"c1",
		await signEnvelope(device, "pair.request", {
			pub: device.pub,
			name: "phone",
		}),
	);
});

afterEach(async () => {
	mock.timers.reset();
	hangUp();
	control.close();
	await rm(dir, { recursive: true });
});

const code = () => pairCode(device.pub, runnerKey.pub);

test("a request waits its whole time, then its window closes and a code still on its way pairs nothing", async () => {
	mock.timers.tick(PAIR_TIMEOUT_MS - 1);
	assert.equal(sent.length, 0);
	mock.timers.tick(1);
	send({ t: "code", code: await code() });
	mock.timers.reset();
	await waitFor(() => out.includes("closed"), "the window closes");
	await sleep(100);
	assert.match(out, /timed out/);
	assert.deepEqual(paired, []);
	assert.deepEqual(
		sent.map((m) => m.type),
		["pair.error"],
	);
});

test("the time running out while the right code is being saved does not undo the pairing", async () => {
	added = Promise.withResolvers();
	send({ t: "code", code: await code() });
	while (!paired.length) await new Promise((r) => setImmediate(r));
	mock.timers.tick(PAIR_TIMEOUT_MS);
	added.resolve();
	mock.timers.reset();
	await waitFor(() => out.includes("closed"), "the window closes");
	assert.match(out, /"paired"/);
	assert.doesNotMatch(out, /timed out/);
	assert.deepEqual(
		sent.map((m) => m.type),
		["pair.ok"],
	);
});
