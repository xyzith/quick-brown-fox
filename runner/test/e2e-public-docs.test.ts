/**
 * FOX-281: the two files a stranger reads first, README.md and LICENSE.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");
const flat = (text: string) => text.replace(/\s+/g, " ").trim();

const MIT = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

/** README.md's sentences and list items, each on one line, without markup. */
const statements = () =>
	read("README.md")
		.split(/\n\s*\n|\n\s*(?=[-*|#]|\d+\. )/)
		.flatMap((block) =>
			flat(block.replace(/[*`_]/g, "")).split(/(?<=[.!?:]) /),
		);

function states(what: string, ...all: RegExp[]) {
	assert.ok(
		statements().some((s) => all.every((re) => re.test(s))),
		`README.md does not say in one sentence that ${what}`,
	);
}

test("LICENSE is the whole MIT license, held by the contributors [FOX-281 AC8]", () => {
	const text = flat(read("LICENSE"));
	const [, head] = /^(.*?) Permission is hereby/.exec(text) ?? [];
	assert.match(
		head ?? text.slice(0, 200),
		/^(The )?MIT License( \(MIT\))? Copyright (\(c\)|©) (\d{4} )?Quick Brown Fox contributors$/,
	);
	assert.equal(text.slice(head?.length).trim(), flat(MIT));
});

test("README says Cloudflare Access is required and that sessions run with the runner account's full permissions [FOX-281 AC8]", () => {
	states(
		"Cloudflare Access is required",
		/Cloudflare Access/i,
		/\b(required?|requires|requirement|mandatory|must|needs?)\b/i,
	);
	states(
		"sessions have the runner account's full permissions",
		/\bsessions?\b/i,
		/\bfull\b.*\b(permissions?|rights|access)\b/i,
		/\b(account|user)\b/i,
	);
});

test("README covers the requirements, installing the hub and a runner, and the deploy settings [FOX-281 AC8]", () => {
	const text = read("README.md");
	for (const [what, re] of Object.entries({
		Linux: /\bLinux\b/,
		systemd: /\bsystemd\b/,
		"Node 22": /\bNode(\.js)? 22\b/i,
		"the claude CLI": /\bclaude`? (code )?CLI\b/i,
		"the hub's env example": /hub\/\.env\.example/,
		"the hub's env file": /\.config\/fox\.env/,
		"deploying the hub": /deploy\/deploy\.sh/,
		"the runner's env file": /\.config\/fox-runner\/env/,
		"the runner's unit": /fox-runner\.service/,
		HUB_URL: /\bHUB_URL\b/,
		"the service token's id": /\bCF_ACCESS_CLIENT_ID\b/,
		"the service token's secret": /\bCF_ACCESS_CLIENT_SECRET\b/,
		DEPLOY_HOST: /\bDEPLOY_HOST\b/,
		DEPLOY_DIR: /\bDEPLOY_DIR\b/,
		DEPLOY_NODE_BIN: /\bDEPLOY_NODE_BIN\b/,
	}))
		assert.match(text, re, `README.md covers ${what}`);
	assert.match(
		text,
		/^\s*HUB_URL=wss:\/\/[\w.-]+\/runner\/ws$/m,
		"the example HUB_URL is the socket a runner dials",
	);
	const link = '<a href="README.zh-TW.md">繁體中文</a>';
	assert.doesNotMatch(
		text.replace(link, ""),
		/[\u3040-\u30ff\u4e00-\u9fff]/,
		"it is English but for the link to the Chinese version",
	);
});
