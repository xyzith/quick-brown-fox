/**
 * FOX-85: the Lucide icon sprite made at build time from hub/web/icons.txt
 * (hub/scripts/icons.ts), its check, the web-rules check against Unicode
 * icon characters in hub/web/src, and the docs. Runs only in
 * .fox/test-e2e (a *.e2e.ts, not a hub unit test).
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
	appendFile,
	cp,
	mkdtemp,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { getIconData, iconToSVG } from "@iconify/utils";
import { icons } from "@iconify-json/lucide";
import { renderSprite } from "../scripts/icons.ts";
import {
	checkIconChars,
	checkUtils,
	entries,
	readMd,
	UTILS_MD,
	WEB_MD,
} from "./web-rules.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SCRIPT = "hub/scripts/icons.ts";
const LIST = "hub/web/icons.txt";
const SPRITE = "hub/web/assets/icons.svg";
/** The icons the FOX-85 places use. */
const USED = [
	"chevron-left",
	"image-plus",
	"refresh-cw",
	"x",
	"chevron-down",
	"chevron-up",
	"check",
];

interface Run {
	code: number;
	stdout: string;
	stderr: string;
}
/** `npx tsx hub/scripts/icons.ts …args` from the repo root. */
const gen = (...args: string[]) =>
	new Promise<Run>((resolve) => {
		execFile(
			"npx",
			["tsx", SCRIPT, ...args],
			{ cwd: ROOT },
			(err, stdout, stderr) => {
				const code = err
					? typeof (err as { code?: unknown }).code === "number"
						? (err as { code: number }).code
						: 1
					: 0;
				resolve({ code, stdout, stderr });
			},
		);
	});

interface IconSymbol {
	id: string;
	viewBox: string;
	body: string;
}
/** The sprite's root check and its <symbol>s, in order. */
function symbols(svg: string): IconSymbol[] {
	assert.match(
		svg,
		/^\s*(<\?xml[^>]*>\s*)?<svg\b[^>]*\bxmlns="http:\/\/www\.w3\.org\/2000\/svg"/,
		"an <svg xmlns> root",
	);
	const out: IconSymbol[] = [];
	for (const m of svg.matchAll(/<symbol\b([^>]*)>([\s\S]*?)<\/symbol>/g)) {
		const attr = (n: string) =>
			new RegExp(`\\b${n}="([^"]*)"`).exec(m[1])?.[1] ?? "";
		out.push({ id: attr("id"), viewBox: attr("viewBox"), body: m[2] });
	}
	return out;
}
/** What @iconify/utils gives for a Lucide icon. */
function lucide(name: string) {
	const data = getIconData(icons, name);
	assert.ok(data, `lucide:${name} exists`);
	const r = iconToSVG(data);
	return { viewBox: r.attributes.viewBox, body: r.body };
}
/** The names in an icon list text (no prefix; blank and # lines skipped). */
const listNames = (text: string) =>
	text
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l && !l.startsWith("#"))
		.map((l) => l.replace(/^lucide:/, ""));

async function withTmp(f: (dir: string) => Promise<void>) {
	const dir = await mkdtemp(join(tmpdir(), "fox-icons-"));
	try {
		await f(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

test("the generator writes exactly the listed Lucide icons (comments and blank lines skipped), each symbol's viewBox and body as @iconify/utils gives them; renderSprite gives the same text [FOX-85 AC1]", () =>
	withTmp(async (dir) => {
		const list = join(dir, "icons.txt");
		const out = join(dir, "icons.svg");
		await writeFile(
			list,
			"# test list\nlucide:chevron-left\n\nlucide:x\n# lucide:check\nlucide:image\n",
		);
		const r = await gen("--list", list, "--out", out);
		assert.equal(r.code, 0, r.stderr);
		const svg = await readFile(out, "utf8");
		const syms = symbols(svg);
		assert.deepEqual(
			syms.map((s) => s.id),
			["chevron-left", "x", "image"],
			"the listed icons, no more, no less",
		);
		for (const s of syms) {
			const want = lucide(s.id);
			assert.equal(s.viewBox, want.viewBox, `${s.id} viewBox`);
			assert.equal(s.body, want.body, `${s.id} body`);
		}
		assert.equal(svg, renderSprite(["chevron-left", "x", "image"]));
	}));

test("the repo's sprite holds exactly hub/web/icons.txt's icons, the used ones among them, each as @iconify-json/lucide has it [FOX-85 AC1]", async () => {
	const names = listNames(await readFile(join(ROOT, LIST), "utf8"));
	for (const n of USED) assert.ok(names.includes(n), `${n} listed`);
	for (const l of (await readFile(join(ROOT, LIST), "utf8")).split("\n"))
		if (l.trim() && !l.trim().startsWith("#"))
			assert.match(l.trim(), /^lucide:[a-z0-9-]+$/, `a Lucide name: ${l}`);
	const syms = symbols(await readFile(join(ROOT, SPRITE), "utf8"));
	assert.deepEqual(
		syms.map((s) => s.id),
		names,
	);
	for (const s of syms) {
		const want = lucide(s.id);
		assert.equal(s.viewBox, want.viewBox, `${s.id} viewBox`);
		assert.equal(s.body, want.body, `${s.id} body`);
	}
});

test("--check passes for the repo and for a fresh output; fails (non-zero, a message, nothing written) once the list changes or the output is edited by hand [FOX-85 AC2]", async () => {
	const repo = await gen("--check");
	assert.equal(
		repo.code,
		0,
		`the repo's sprite matches its list: ${repo.stderr}`,
	);
	await withTmp(async (dir) => {
		const list = join(dir, "icons.txt");
		const out = join(dir, "icons.svg");
		await writeFile(list, "lucide:x\nlucide:check\n");
		assert.equal((await gen("--list", list, "--out", out)).code, 0);
		const made = await readFile(out, "utf8");
		const ok = await gen("--list", list, "--out", out, "--check");
		assert.equal(ok.code, 0, ok.stderr);

		// The list changed, the sprite not made again.
		await appendFile(list, "lucide:image\n");
		const listed = await gen("--list", list, "--out", out, "--check");
		assert.notEqual(listed.code, 0, "a list change without regenerating fails");
		assert.ok(listed.stderr.trim(), "it says why on stderr");
		assert.equal(await readFile(out, "utf8"), made, "--check writes nothing");

		// Back to the old list, then the output edited by hand.
		await writeFile(list, "lucide:x\nlucide:check\n");
		assert.equal((await gen("--list", list, "--out", out, "--check")).code, 0);
		const hand = made.replace('stroke-width="2"', 'stroke-width="3"');
		assert.notEqual(hand, made, "the edit changes the file");
		await writeFile(out, hand);
		const edited = await gen("--list", list, "--out", out, "--check");
		assert.notEqual(edited.code, 0, "a hand-edited sprite fails");
		assert.ok(edited.stderr.trim(), "it says why on stderr");

		// A symbol removed by hand fails too.
		await writeFile(
			out,
			made.replace(/<symbol id="check"[\s\S]*?<\/symbol>/, ""),
		);
		assert.notEqual(
			(await gen("--list", list, "--out", out, "--check")).code,
			0,
		);
	});
});

const ICON_CHARS = [
	"‹",
	"›",
	"✕",
	"×",
	"▾",
	"▴",
	"✓",
	"✔",
	"✖",
	"✗",
	"▸",
	"▹",
	"◂",
	"▼",
	"▲",
	"▶",
	"◀",
];

test("checkIconChars: hub/web/src has no Unicode icon characters; one put in code or a comment fails, naming the file and the character [FOX-85 AC7]", async () => {
	assert.deepEqual(await checkIconChars(ROOT), []);
	await withTmp(async (dir) => {
		await cp(join(ROOT, "hub/web/src"), join(dir, "hub/web/src"), {
			recursive: true,
		});
		await writeFile(
			join(dir, "hub/web/src/zz-icon.ts"),
			'export const back = "‹ 清單";\n',
		);
		const one = await checkIconChars(dir);
		assert.equal(one.length, 1, one.join("\n"));
		assert.match(one[0], /zz-icon\.ts/);
		assert.match(one[0], /‹/);
		for (const ch of ICON_CHARS) {
			await writeFile(
				join(dir, "hub/web/src/zz-icon.ts"),
				`// a comment with ${ch} in it\nexport const n = 1;\n`,
			);
			const p = await checkIconChars(dir);
			assert.equal(p.length, 1, `${ch}: ${p.join("\n")}`);
			assert.ok(p[0].includes("zz-icon.ts"), `${ch}: names the file`);
			assert.ok(p[0].includes(ch), `${ch}: names the character`);
		}
		// Two in a nested file: one problem each.
		await rm(join(dir, "hub/web/src/zz-icon.ts"));
		await writeFile(
			join(dir, "hub/web/src/tag.ts"),
			`${await readFile(join(ROOT, "hub/web/src/tag.ts"), "utf8")}\nconst a = "×";\nconst b = "▾";\n`,
		);
		const two = await checkIconChars(dir);
		assert.equal(two.length, 2, two.join("\n"));
		assert.ok(two.every((p) => p.includes("tag.ts")));
	});
});

test("web.md has the icon rules (Lucide only, edit hub/web/icons.txt and regenerate with hub/scripts/icons.ts, no runtime iconify), web-utils.md lists icon in hub/web/src/dom.ts, assets has the Lucide licence [FOX-85 AC8]", async () => {
	const web = await readMd(ROOT, WEB_MD);
	assert.match(web, /Lucide/);
	assert.ok(web.includes("hub/web/icons.txt"), "web.md names the list");
	assert.ok(web.includes("hub/scripts/icons.ts"), "web.md names the script");
	assert.match(web, /iconify-icon/, "web.md rules out <iconify-icon>");
	const utils = await readMd(ROOT, UTILS_MD);
	const icon = entries(utils).find((e) => e.name === "icon");
	assert.ok(icon, "web-utils.md has an icon entry");
	assert.match(icon.fields.get("檔案") ?? "", /hub\/web\/src\/dom\.ts/);
	assert.deepEqual(await checkUtils(ROOT), []);
	const lic = join(ROOT, "hub/web/assets/LICENSE-lucide.txt");
	assert.ok((await stat(lic)).size > 0);
	const text = await readFile(lic, "utf8");
	assert.match(text, /Lucide/i);
	assert.match(text, /ISC/);
});

test("the sprite has no fixed colour: every fill and stroke is currentColor or none, no color or style attribute [FOX-85 AC5]", async () => {
	const svg = await readFile(join(ROOT, SPRITE), "utf8");
	assert.ok(symbols(svg).length >= USED.length, "the sprite has its icons");
	for (const m of svg.matchAll(/\b(fill|stroke)="([^"]*)"/g))
		assert.match(m[2], /^(currentColor|none)$/, `${m[1]}="${m[2]}"`);
	assert.doesNotMatch(svg, /\s(color|style)="/, "no color or style attribute");
	assert.match(svg, /currentColor/);
});
