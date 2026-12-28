// FOX-125 AC2 (preload, via NODE_OPTIONS so it reaches the claude children):
// in fake-claude only, the first `result` of a session whose prompt starts
// with "second" (and every line after it) is held ~8s, as on a machine
// where processes and I/O are crowded. Other processes are untouched.
if (process.argv.some((a) => a.endsWith("fake-claude.mjs"))) {
	const HOLD_MS = Number(process.env.FOX125_HOLD_MS ?? 8000);
	const write = process.stdout.write.bind(process.stdout);
	let held = null;
	let fired = false;
	process.stdout.write = (chunk, ...rest) => {
		if (held) {
			held.push([chunk, rest]);
			return true;
		}
		const s = String(chunk);
		if (
			!fired &&
			s.includes('"type":"result"') &&
			s.includes('"result":"echo: second')
		) {
			fired = true;
			held = [[chunk, rest]];
			setTimeout(() => {
				const q = held;
				held = null;
				for (const [c, r] of q) write(c, ...r);
			}, HOLD_MS);
			return true;
		}
		return write(chunk, ...rest);
	};
}
