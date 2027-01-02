// A claude whose answer to `initialize` comes only after it has exited.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";

const [line] = await once(createInterface({ input: process.stdin }), "line");
const answer = JSON.stringify({
	type: "control_response",
	response: {
		subtype: "success",
		request_id: JSON.parse(line).request_id,
		response: { commands: [{ name: "last-line" }] },
	},
});
// The pid is gone only once the runner has reaped it, so has seen its exit.
const script =
	'while kill -0 "$1" 2>/dev/null; do sleep 0.05; done; sleep 0.3; printf "%s\\n" "$2"';
spawn("sh", ["-c", script, "sh", process.pid, answer], {
	detached: true,
	stdio: ["ignore", "inherit", "ignore"],
}).unref();
process.exit(0);
