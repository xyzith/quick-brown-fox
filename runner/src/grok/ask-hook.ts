/**
 * Grok's PreToolUse hook for `ask_user_question` (headless Grok has nobody to
 * ask): hands the question to the session's adapter over its socket, waits for
 * the owner's answer and gives it to Grok as the reason the call was refused,
 * which Grok reads as the tool's result and goes on from.
 */
import { connect } from "node:net";
import { text } from "node:stream/consumers";

/** Env of a Grok run: the adapter's socket. */
const socket = process.env.FOX_GROK_ASK;
const call = await text(process.stdin);
if (socket) {
	const c = connect(socket);
	// The end of our half is the end of the question; the answer comes back.
	c.end(call);
	const reason = await text(c);
	process.stdout.write(JSON.stringify({ decision: "deny", reason }));
}
