/**
 * FOX-281, what a stranger's install needs around the real hub and runner
 * processes: a loopback stand-in for Cloudflare Access (its certs endpoint,
 * and the proxy that adds the login's JWT) and a checkout of the repo's files
 * with one single commit and no history.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, symlinkSync } from "node:fs";
import {
	createServer,
	request as httpRequest,
	type IncomingMessage,
} from "node:http";
import { type AddressInfo, connect } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { exportJWK } from "jose";
import { accessKeyPair, jwt, OWNER } from "./access.ts";
import { git, repoFiles, waitFor } from "./util.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

export interface AccessStandIn {
	/** Its address: the Access team domain and the hub's public one at once. */
	url: string;
	/** The lines of the runner's env file that go with it. */
	runnerEnv: string[];
	/** The hub env's Access values that go with it. */
	hubEnv: Record<string, string>;
	/** The port the hub listens on, once it is known. */
	hubPort: number;
	close(): void;
}

/** The service token the stand-in lets through to /runner. */
const SERVICE_TOKEN = { id: "example-id", secret: "example-secret" };

/**
 * Everyone who opens it is logged in as the owner; /runner/ws wants
 * SERVICE_TOKEN's headers. Signs with accessKeyPair and serves its certs.
 */
export async function accessStandIn(): Promise<AccessStandIn> {
	const { publicKey } = await accessKeyPair();
	const certs = JSON.stringify({
		keys: [{ ...(await exportJWK(publicKey)), alg: "RS256", use: "sig" }],
	});
	/** The request's headers as the hub gets them; none = refused at the door. */
	const through = async (req: IncomingMessage) => {
		const {
			"cf-access-client-id": id,
			"cf-access-client-secret": secret,
			"cf-access-jwt-assertion": _,
			...headers
		} = req.headers;
		const path = new URL(req.url ?? "/", self.url).pathname;
		let token: string;
		if (path.startsWith("/runner")) {
			if (id !== SERVICE_TOKEN.id || secret !== SERVICE_TOKEN.secret) return;
			token = await jwt({ common_name: "runner.access" }, "aud-runner", {
				iss: self.url,
			});
		} else
			token = await jwt(
				{ email: OWNER },
				path.startsWith("/admin") ? "aud-admin" : "aud-hub",
				{ iss: self.url },
			);
		return { ...headers, "cf-access-jwt-assertion": token };
	};
	const server = createServer(async (req, res) => {
		if (req.url === "/cdn-cgi/access/certs") {
			res.setHeader("Content-Type", "application/json").end(certs);
			return;
		}
		const headers = await through(req);
		if (!headers) {
			res.writeHead(403).end();
			return;
		}
		const up = httpRequest(
			{
				host: "127.0.0.1",
				port: self.hubPort,
				method: req.method,
				path: req.url,
				headers,
			},
			(r) => {
				res.writeHead(r.statusCode ?? 502, r.headers);
				r.pipe(res);
			},
		);
		up.on("error", () => {
			if (!res.headersSent) res.writeHead(502);
			res.end();
		});
		req.pipe(up);
	});
	server.on("upgrade", async (req, socket, head) => {
		socket.on("error", () => {});
		const headers = await through(req);
		if (!headers) {
			socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
			return;
		}
		const up = connect(self.hubPort, "127.0.0.1", () => {
			const lines = Object.entries(headers).map(([k, v]) => `${k}: ${v}`);
			up.write(`GET ${req.url} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
			up.write(head);
			up.pipe(socket);
			socket.pipe(up);
		});
		up.on("error", () => socket.destroy());
		up.on("close", () => socket.destroy());
		socket.on("close", () => up.destroy());
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const { port } = server.address() as AddressInfo;
	const self: AccessStandIn = {
		url: `http://127.0.0.1:${port}`,
		runnerEnv: [
			`HUB_URL=ws://127.0.0.1:${port}/runner/ws`,
			`CF_ACCESS_CLIENT_ID=${SERVICE_TOKEN.id}`,
			`CF_ACCESS_CLIENT_SECRET=${SERVICE_TOKEN.secret}`,
		],
		hubEnv: {
			ACCESS_TEAM_DOMAIN: `http://127.0.0.1:${port}`,
			ACCESS_AUD_HUB: "aud-hub",
			ACCESS_AUD_ADMIN: "aud-admin",
			ACCESS_AUD_RUNNER: "aud-runner",
			OWNER_EMAILS: OWNER,
		},
		hubPort: 0,
		close: () => {
			server.close();
			server.closeAllConnections();
		},
	};
	return self;
}

/** The port in a hub process's "listening on" line; undefined before it. */
export const listeningPort = (out: string): number | undefined => {
	const m = /listening on http:\/\/\S*:(\d+)/.exec(out);
	return m ? Number(m[1]) : undefined;
};

/** Runs a unit's command as systemd would, in a process group of its own; what it printed. */
export function startUnit(
	cmd: string,
	args: string[],
	cwd: string,
	env: Record<string, string>,
) {
	const child = spawn(cmd, args, {
		cwd,
		env,
		detached: true,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let out = "";
	for (const s of [child.stdout, child.stderr])
		s.on("data", (b: Buffer) => {
			out += b.toString();
		});
	let ended = false;
	const over = () => {
		ended = true;
	};
	child.once("close", over);
	child.once("error", (e) => {
		out += e.message;
		over();
	});
	const signal = (s: NodeJS.Signals) => {
		try {
			if (child.pid) process.kill(-child.pid, s);
		} catch {}
	};
	const stop = async () => {
		signal("SIGTERM");
		await waitFor(() => ended, `${cmd} stopped`, 10_000).catch(() =>
			signal("SIGKILL"),
		);
	};
	return { out: () => out, ended: () => ended, stop };
}

/** The port the hub that `startUnit` started listens on, once it does. */
export const hubPortOf = (hub: ReturnType<typeof startUnit>) =>
	waitFor(
		() => {
			assert.ok(!hub.ended(), `the hub ended:\n${hub.out()}`);
			return listeningPort(hub.out());
		},
		"the hub listens",
		60_000,
	);

/** Copies every file git tracks or would track to `dir`. */
export function copyRepoFiles(dir: string) {
	for (const f of repoFiles(ROOT)) {
		mkdirSync(dirname(join(dir, f)), { recursive: true });
		cpSync(join(ROOT, f), join(dir, f));
	}
}

/**
 * Every file git tracks or would track, copied to `dir` as a new repo with
 * one commit. Its node_modules links this checkout's packages, the
 * workspaces' own to the copy.
 */
export function singleCommitCheckout(dir: string): string {
	copyRepoFiles(dir);
	git(dir, "init", "-q", "-b", "main");
	git(dir, "add", ".");
	git(dir, "commit", "-qm", "Quick Brown Fox");
	const from = join(ROOT, "node_modules");
	const to = join(dir, "node_modules");
	mkdirSync(join(to, "@fox"), { recursive: true });
	for (const name of readdirSync(from))
		if (name !== "@fox") symlinkSync(join(from, name), join(to, name));
	for (const name of ["hub", "runner", "shared"])
		symlinkSync(join(dir, name), join(to, "@fox", name));
	return dir;
}
