/**
 * FOX-85: builds the icon sprite hub/web/assets/icons.svg from the list
 * hub/web/icons.txt (one `lucide:<name>` per line) with Iconify's build-time
 * packages (@iconify-json/lucide, @iconify/utils; devDependencies only).
 * The sprite is committed: run this by hand after changing the list.
 *
 *   npx tsx hub/scripts/icons.ts [--list FILE] [--out FILE] [--check]
 *
 * `--check` writes nothing and exits 1 when the sprite is not what the list
 * gives (list changed without regenerating, or the file edited by hand).
 */
import { readFile, writeFile } from "node:fs/promises";
import { argv, exit, stderr } from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { getIconData, iconToSVG } from "@iconify/utils";
import { icons } from "@iconify-json/lucide";

const PREFIX = "lucide:";
const LIST = fileURLToPath(new URL("../web/icons.txt", import.meta.url));
const OUT = fileURLToPath(new URL("../web/assets/icons.svg", import.meta.url));

/** The list's icon names (no prefix); throws on a line that is not `lucide:<name>`. */
export function parseList(text: string): string[] {
	const names: string[] = [];
	for (const [i, raw] of text.split("\n").entries()) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		if (!line.startsWith(PREFIX))
			throw new Error(`line ${i + 1}: "${line}" is not ${PREFIX}<name>`);
		names.push(line.slice(PREFIX.length));
	}
	return names;
}

/** The sprite: one `<symbol id="<name>">` per icon, viewBox and body as Iconify gives them. */
export function renderSprite(names: string[]): string {
	const symbols = [...new Set(names)].map((name) => {
		const data = getIconData(icons, name);
		if (!data) throw new Error(`no Lucide icon "${name}"`);
		const { attributes, body } = iconToSVG(data);
		return `<symbol id="${name}" viewBox="${attributes.viewBox}">${body}</symbol>`;
	});
	return `<svg xmlns="http://www.w3.org/2000/svg">\n${symbols.join("\n")}\n</svg>\n`;
}

async function main() {
	const { values } = parseArgs({
		args: argv.slice(2),
		options: {
			list: { type: "string", default: LIST },
			out: { type: "string", default: OUT },
			check: { type: "boolean", default: false },
		},
	});
	const sprite = renderSprite(parseList(await readFile(values.list, "utf8")));
	if (!values.check) {
		await writeFile(values.out, sprite);
		return;
	}
	const now = await readFile(values.out, "utf8").catch(() => undefined);
	if (now !== sprite) {
		stderr.write(
			`${values.out} does not match ${values.list}: run npx tsx hub/scripts/icons.ts\n`,
		);
		exit(1);
	}
}

if (argv[1] && fileURLToPath(import.meta.url) === argv[1]) {
	main().catch((e: unknown) => {
		stderr.write(`${e instanceof Error ? e.message : e}\n`);
		exit(1);
	});
}
