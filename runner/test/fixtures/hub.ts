/**
 * The e2e hub and what talks to it (FOX-79): a real hub app on loopback
 * behind the fake Access login, the paired device (the browser stand-in), a
 * runner swap the device watches, and a session's init line. Import them
 * from here; do not copy them into a test file.
 */
import type { AddressInfo } from "node:net";
import type { SessionHistory, SigningKey } from "@fox/shared";
import { serve } from "@hono/node-server";
import { type AppDeps, createApp } from "../../../hub/src/app.ts";
import type { HubConfig } from "../../../hub/src/config.ts";
import { DeviceClient } from "../../src/devtools/device.ts";
import type { Runner } from "../../src/runner.ts";
import { accessKeyPair, OWNER, ownerHeaders, TEAM } from "./access.ts";
import { waitFor } from "./util.ts";

/** The hub config of the fake Access login: the team, the owner, the auds. */
const ACCESS_CONFIG: HubConfig = {
	issuer: TEAM,
	aud: { hub: "aud-hub", admin: "aud-admin" },
	owners: [OWNER],
	runner: { aud: "aud-runner" },
};

export interface TestHub {
	made: ReturnType<typeof createApp>;
	relay: ReturnType<typeof createApp>["relay"];
	server: ReturnType<typeof serve>;
	port: number;
	/** http://127.0.0.1:<port> */
	http: string;
	/** ws://127.0.0.1:<port> */
	base: string;
}

/**
 * createApp with `deps` (config: ACCESS_CONFIG, accessKey: the fake Access
 * key, unless given), served on loopback; resolves once it listens.
 * `listenPort` (default 0: any free one) lets a restarted hub take its old port.
 */
export async function startHub(
	deps: Omit<AppDeps, "config" | "accessKey"> &
		Partial<Pick<AppDeps, "config" | "accessKey">>,
	listenPort = 0,
): Promise<TestHub> {
	const made = createApp({
		config: ACCESS_CONFIG,
		accessKey: (await accessKeyPair()).publicKey,
		...deps,
	});
	const server = serve({
		fetch: made.app.fetch,
		hostname: "127.0.0.1",
		port: listenPort,
	});
	made.injectWebSocket(server);
	await new Promise((r) => server.once("listening", r));
	const port = (server.address() as AddressInfo).port;
	return {
		made,
		relay: made.relay,
		server,
		port,
		http: `http://127.0.0.1:${port}`,
		base: `ws://127.0.0.1:${port}`,
	};
}

/** The owner's device on `base`'s /admin/ws, once it sees the runner online. */
export async function connectDevice(
	base: string,
	key: SigningKey,
	runnerPub?: string,
) {
	const d = await DeviceClient.connect(
		`${base}/admin/ws`,
		await ownerHeaders(),
		key,
		runnerPub ? [{ id: "nova", pub: runnerPub }] : [],
	);
	await waitFor(() => d.isOnline("nova"), "device sees the runner online");
	return d;
}

/**
 * Stops `prev`, starts `next` in its place and waits until `d` has seen the
 * runner go and come back; returns `next`. On a failure after `next`
 * started it stops `next` too, so nothing is left running.
 */
export async function restartTo(
	prev: Runner | undefined,
	next: Runner,
	d: DeviceClient,
) {
	await prev?.stop();
	await waitFor(() => !d.isOnline("nova"), "device sees the runner go");
	await next.start();
	try {
		await waitFor(() => d.isOnline("nova"), "device sees the runner back");
	} catch (e) {
		await next.stop();
		throw e;
	}
	return next;
}

/** A session's init line (its first event: argv, cwd, FOX_ env), once written. */
export function sessionInit<
	T = { argv: string[]; cwd: string; foxEnv: Record<string, string> },
>(device: DeviceClient, sessionId: string, ms?: number): Promise<T> {
	return waitFor(
		async () =>
			(
				await device.request<SessionHistory, "session.history">(
					"session.history",
					{ sessionId, fromSeq: 0 },
				)
			).events[0]?.event as T | undefined,
		`init of ${sessionId}`,
		ms,
	);
}
