import assert from "node:assert/strict";
import { test } from "node:test";
import { oneAtATime } from "../web/src/one-at-a-time.ts";

/** A load whose every run waits for its `ends[i]()` or `fails[i]()`. */
function held() {
	const ends: (() => void)[] = [];
	const fails: ((e: Error) => void)[] = [];
	const load = oneAtATime(
		() =>
			new Promise<void>((ok, no) => {
				ends.push(ok);
				fails.push(no);
			}),
	);
	return { load, ends, fails };
}

test("asked while one runs, it runs once more after it, whose end the askers wait for", async () => {
	const { load, ends } = held();
	const first = load();
	const later = [load(), load(), load()];
	let done = false;
	void later[0].then(() => {
		done = true;
	});
	assert.equal(ends.length, 1);
	ends[0]();
	await first;
	await new Promise(setImmediate);
	assert.equal(ends.length, 2);
	assert.equal(done, false);
	ends[1]();
	await Promise.all(later);
	void load();
	assert.equal(ends.length, 3);
});

test("a run that fails does not keep the next from starting", async () => {
	const { load, ends, fails } = held();
	const first = load();
	const next = load();
	fails[0](new Error("no hub"));
	await assert.rejects(first, /no hub/);
	await new Promise(setImmediate);
	assert.equal(ends.length, 2);
	ends[1]();
	await next;
});
