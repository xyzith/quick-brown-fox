import assert from "node:assert/strict";
import { test } from "node:test";
import {
	badProposal,
	deployScriptPrompt,
	MAX_DEPLOY_SCRIPT,
	MAX_PROPOSAL_NOTE,
} from "../src/index.ts";

test("deployScriptPrompt: when the script runs and the current one, fenced", () => {
	const script = "#!/bin/bash\nset -e\n./ship.sh\n";
	const p = deployScriptPrompt("other-repo", script, "abcd1234");
	assert.match(p, /other-repo/);
	assert.match(p, /FOX_TICKET/);
	assert.match(p, /repo deploy propose/);
	const [, between] = p.split(/^==== .*abcd1234.* ====$/m);
	assert.equal(between?.trim(), script.trim());
	assert.match(deployScriptPrompt("other-repo", " \n"), /no deploy script yet/);
});

test("badProposal: both the script and the note, within their size", () => {
	const ok = { script: "echo hi", note: "Deploys nowhere" };
	assert.equal(badProposal(ok), undefined);
	assert.match(badProposal({ ...ok, script: " " }) ?? "", /script is empty/);
	assert.match(badProposal({ script: "x" }) ?? "", /note is empty/);
	const long = (n: number) => "x".repeat(n + 1);
	assert.ok(badProposal({ ...ok, script: long(MAX_DEPLOY_SCRIPT) }));
	assert.ok(badProposal({ ...ok, note: long(MAX_PROPOSAL_NOTE) }));
});
