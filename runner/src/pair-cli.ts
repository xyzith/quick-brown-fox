import { createConnection } from "node:net";
import { createInterface } from "node:readline/promises";
import type { ControlIn, ControlOut } from "./runner/control.ts";

export interface PairIo {
	/** Ask the user for the code shown in the browser. */
	ask(prompt: string): Promise<string>;
	say(line: string): void;
}

/**
 * `fox-runner pair`: attaches to the running runner's control socket and
 * opens a pairing window. Resolves true once a device is paired.
 */
export function pair(socketPath: string, io: PairIo): Promise<boolean> {
	return new Promise((resolve, reject) => {
		const sock = createConnection(socketPath);
		let buf = "";
		let paired = false;
		const send = (m: ControlIn) => sock.write(`${JSON.stringify(m)}\n`);
		const askCode = async () =>
			send({ t: "code", code: await io.ask("Code shown in the browser: ") });

		sock.setEncoding("utf8");
		sock.on("connect", () => send({ t: "pair" }));
		sock.on("error", (e) =>
			reject(new Error(`cannot reach runner at ${socketPath}: ${e.message}`)),
		);
		sock.on("close", () => resolve(paired));
		sock.on("data", (chunk: string) => {
			buf += chunk;
			for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
				const m = JSON.parse(buf.slice(0, nl)) as ControlOut;
				buf = buf.slice(nl + 1);
				switch (m.t) {
					case "waiting":
						io.say(
							`Runner ${m.runnerKid}. Waiting for a pairing request from the browser…`,
						);
						break;
					case "request":
						io.say(`Pairing request from "${m.name}" (${m.kid}).`);
						void askCode();
						break;
					case "wrong":
						io.say(`Wrong code, ${m.left} attempt(s) left.`);
						void askCode();
						break;
					case "paired":
						paired = true;
						io.say(`Paired "${m.name}" (${m.kid}).`);
						break;
					case "closed":
						if (!paired) io.say(`Pairing closed: ${m.reason}`);
						break;
				}
			}
		});
	});
}

export function terminalIo(): PairIo & { close(): void } {
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	return {
		ask: (p) => rl.question(p),
		say: (l) => console.log(l),
		close: () => rl.close(),
	};
}
