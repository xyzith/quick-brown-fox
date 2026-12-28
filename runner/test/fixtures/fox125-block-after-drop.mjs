// FOX-125 AC1 (preload, `--import`): the first time a `ws` socket is
// terminated (HubClient drops a hub that does not answer its pings), the
// event loop is blocked ~1s, as on a loaded machine, between the drop and
// the redial.
import { WebSocket } from "ws";

const BLOCK_MS = Number(process.env.FOX125_BLOCK_MS ?? 1000);
const terminate = WebSocket.prototype.terminate;
let done = false;
WebSocket.prototype.terminate = function (...args) {
	const r = terminate.apply(this, args);
	if (!done) {
		done = true;
		const end = Date.now() + BLOCK_MS;
		while (Date.now() < end) {}
	}
	return r;
};
