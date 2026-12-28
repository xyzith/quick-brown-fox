import { test } from "node:test";
import { assertNoOwnHelpers } from "./fixtures/own-helpers.ts";

test("no e2e file or e2e-main module defines a function runner/test/fixtures/ exports", async () => {
	await assertNoOwnHelpers();
});
