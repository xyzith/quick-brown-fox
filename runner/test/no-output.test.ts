import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { SessionManager } from "../src/sessions.ts";
import { emptyHomeSandbox } from "./fixtures/box.ts";

let tmp = "";
after(() => rm(tmp, { recursive: true, force: true }));

test("a session whose claude never started has no output; any other read error still throws (FOX-389)", async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-no-output-"));
	const id = "00000000-0000-4000-8000-000000000001";
	const dir = join(tmp, "sessions", id);
	await mkdir(dir, { recursive: true });
	const sm = new SessionManager(
		tmp,
		() => ({ bin: "false" }),
		{ event: () => {}, exit: () => {} },
		{ sandbox: emptyHomeSandbox() },
	);
	assert.equal(await sm.refused(id), false);
	assert.equal(await sm.lastResult(id), undefined);
	assert.deepEqual(await sm.ownerImages(id), []);
	assert.equal((await sm.usage(id)).usd, 0);

	await mkdir(join(dir, "out.jsonl"));
	await assert.rejects(sm.refused(id), { code: "EISDIR" });
	await assert.rejects(sm.lastResult(id), { code: "EISDIR" });
	await assert.rejects(sm.ownerImages(id), { code: "EISDIR" });
	await assert.rejects(sm.usage(id), { code: "EISDIR" });
});
