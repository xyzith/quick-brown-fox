/**
 * `load`, never twice at once (FOX-296): asked while one runs, it runs once
 * more after it, however often it was asked. Each caller's promise is that of
 * a run begun after it asked, so what it then shows is no older than that.
 */
export function oneAtATime(load: () => Promise<void>): () => Promise<void> {
	let running: Promise<void> | undefined;
	let next: Promise<void> | undefined;
	const run = () => {
		next = undefined;
		running = load().finally(() => {
			running = undefined;
		});
		return running;
	};
	return () => {
		if (next) return next;
		if (!running) return run();
		next = running.then(run, run);
		return next;
	};
}
