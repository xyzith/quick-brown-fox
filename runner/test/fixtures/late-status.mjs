/**
 * Preload (NODE_OPTIONS=--import) that makes a runner's first status reach
 * the hub late (FOX-275): on each socket to /runner/ws, status frames wait
 * from the first one until LATE_STATUS_MS later, then go out in order. The
 * runner sends that first status once the hub has it online, so the page
 * and devices see it online without one meanwhile. Only the process running
 * the test file LATE_STATUS_FILE is touched.
 *
 * LATE_STATUS_LOG: gets one JSON line per socket when its held frames go
 *   out ({waited, days}: ms held, each frame's retentionDays), so the
 *   caller can tell that the delay was applied.
 */
import { appendFileSync } from "node:fs";

const {
	LATE_STATUS_FILE: file,
	LATE_STATUS_MS: ms,
	LATE_STATUS_LOG: log,
} = process.env;

if (file && log && process.argv[1]?.endsWith(`/${file}`)) {
	const { WebSocket } = await import("ws");
	const { send } = WebSocket.prototype;
	/** Each runner socket's held frames; undefined once they went out. */
	const held = new Map();
	WebSocket.prototype.send = function (data, ...rest) {
		// The hub's own sockets have no url.
		const f =
			this.url?.endsWith("/runner/ws") && typeof data === "string"
				? JSON.parse(data)
				: undefined;
		if (f?.t !== "status") return send.call(this, data, ...rest);
		if (!held.has(this)) {
			held.set(this, []);
			const since = performance.now();
			setTimeout(() => {
				const frames = held.get(this);
				held.set(this, undefined);
				const waited = performance.now() - since;
				const days = frames.map((x) => JSON.parse(x).retentionDays);
				appendFileSync(log, `${JSON.stringify({ waited, days })}\n`);
				if (this.readyState === WebSocket.OPEN)
					for (const x of frames) send.call(this, x);
			}, Number(ms));
		}
		const queue = held.get(this);
		if (queue) queue.push(data);
		else send.call(this, data, ...rest);
	};
}
