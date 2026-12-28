import { DeviceConn, type RunnerPin, type SigningKey } from "@fox/shared";
import WebSocket from "ws";

/**
 * Stand-in for the browser (/admin/ws) over the `ws` package. The protocol
 * logic is the shared DeviceConn the web UI uses; this only owns the socket.
 */
export class DeviceClient extends DeviceConn {
	#ws!: WebSocket;

	static async connect(
		url: string,
		headers: Record<string, string>,
		key: SigningKey,
		pins: RunnerPin[] = [],
	) {
		const client = new DeviceClient(key, pins);
		const ws = new WebSocket(url, { headers });
		client.#ws = ws;
		// Listen before open: the hub's first frame can arrive right after it.
		ws.on("message", (data) => void client.receive(data.toString("utf8")));
		ws.on("close", () => client.attach(undefined));
		await new Promise<void>((resolve, reject) => {
			ws.once("open", () => resolve());
			ws.once("error", reject);
			ws.once("unexpected-response", (_q, res) =>
				reject(new Error(`HTTP ${res.statusCode}`)),
			);
		});
		client.attach((data) => ws.send(data));
		return client;
	}

	close() {
		this.#ws.close();
	}
}
