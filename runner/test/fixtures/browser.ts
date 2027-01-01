/**
 * Shared fixture for front-end e2e tests in a real headless Chromium
 * (FOX-24): build the web UI, point a page at a test hub with the fake
 * Access JWT as an extra HTTP header (it rides on the /admin/ws upgrade too),
 * collect console errors (CSP violations included), and pair the page with a
 * runner the way the owner does it.
 *
 * Browser tests run on every runner, NOVA and the Rho alike (FOX-71): a missing
 * Chromium fails each browser test with INSTALL_HINT, never skips it.
 */
import { execFile } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type {
	Browser,
	BrowserContext,
	ConsoleMessage,
	Locator,
	Page,
} from "playwright";
import type { WebDirs } from "../../../hub/src/app.ts";
import { pair } from "../../src/pair-cli.ts";
import { waitFor } from "./util.ts";

export const INSTALL_HINT =
	"Playwright 的 Chromium 沒裝：cd runner && npx playwright install chromium";

const HUB = fileURLToPath(new URL("../../../hub/", import.meta.url));

/** Where the web build goes; fill it with `buildWeb` before opening a page. */
export async function webDirs(): Promise<WebDirs> {
	return {
		distDir: await mkdtemp(join(tmpdir(), "fox-web-")),
		assetsDir: join(HUB, "web", "assets"),
	};
}

/** `tsc -p hub/tsconfig.web.json` into `web.distDir` (not hub/dist/web, so parallel runs do not race). */
export async function buildWeb(web: WebDirs) {
	const tsc = fileURLToPath(
		new URL("../../../node_modules/typescript/bin/tsc", import.meta.url),
	);
	await promisify(execFile)(
		process.execPath,
		[tsc, "-p", join(HUB, "tsconfig.web.json"), "--outDir", web.distDir],
		{ cwd: HUB },
	);
}

let launched: Promise<Browser> | undefined;
/** One headless Chromium per test file; a failed launch fails every caller with INSTALL_HINT. */
export function launchBrowser(): Promise<Browser> {
	launched ??= (async () => {
		const { chromium } = await import("playwright");
		try {
			return await chromium.launch();
		} catch (e) {
			const m = (e as Error).message;
			if (/Executable doesn't exist|playwright install/i.test(m))
				throw new Error(`${INSTALL_HINT}\n${m.split("\n")[0]}`);
			throw e;
		}
	})();
	return launched;
}
export async function closeBrowser() {
	const b = await launched?.catch(() => undefined);
	launched = undefined;
	await b?.close();
}

export interface AdminPage {
	context: BrowserContext;
	page: Page;
	/** Console errors and uncaught page errors, in order. */
	errors: string[];
}

/**
 * A fresh browser profile (new context: empty IndexedDB and localStorage)
 * on `${http}/admin`. `headers` is called now; call `refreshHeaders` when a
 * test runs long enough for the JWT to expire.
 */
export async function openAdmin(
	http: string,
	headers: () => Promise<Record<string, string>>,
): Promise<AdminPage & { refreshHeaders(): Promise<void> }> {
	const browser = await launchBrowser();
	const context = await browser.newContext({
		baseURL: http,
		extraHTTPHeaders: await headers(),
	});
	const page = await context.newPage();
	const errors = watchErrors(page);
	// 信任新的 Rho 金鑰 asks confirm(); Playwright would dismiss it.
	page.on("dialog", (d) => void d.accept());
	await page.goto("/admin");
	return {
		context,
		page,
		errors,
		refreshHeaders: async () => context.setExtraHTTPHeaders(await headers()),
	};
}

/** Collects console errors (Chromium logs CSP violations there) and page errors. */
function watchErrors(page: Page): string[] {
	const errors: string[] = [];
	page.on("console", (m: ConsoleMessage) => {
		if (m.type() === "error") errors.push(`console: ${m.text()}`);
	});
	page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
	return errors;
}

/**
 * Pairs the page with the runner on `controlSocket`, playing the owner:
 * opens the pairing window (`fox-runner pair`), names the device,
 * presses 開始配對 and types the code the page shows into the terminal.
 * The runner must be approved as NOVA and online (the button waits for it).
 */
export async function pairInPage(
	page: Page,
	controlSocket: string,
	name = "Playwright",
	/** On the unpaired page with several runners online: the one to pick (its id, FOX-106). */
	runner?: string,
) {
	const said: string[] = [];
	let codeShown!: (c: string) => void;
	const code = new Promise<string>((r) => {
		codeShown = r;
	});
	const cli = pair(controlSocket, {
		ask: () => code,
		say: (l) => said.push(l),
	});
	const end = Date.now() + 10_000;
	while (!said.some((l) => l.startsWith("Runner"))) {
		if (Date.now() > end) throw new Error("pairing window did not open");
		await new Promise((r) => setTimeout(r, 20));
	}
	const card = page.locator("fox-pair");
	if (runner) {
		// The select shows only while two or more runners are online, and a Runner tab's card has none.
		const pairsWith = () =>
			card.evaluate((c) => (c as unknown as { runner: string }).runner);
		const option = card.locator(`option[value="${runner}"]`);
		await waitFor(
			async () => (await pairsWith()) === runner || (await option.count()) > 0,
			`the page knows ${runner} is online`,
		);
		if ((await pairsWith()) !== runner)
			await card.getByLabel("Runner").selectOption(runner);
	}
	await card.getByLabel("Device name").fill(name);
	const start = card.getByRole("button", { name: "Pair", exact: true });
	await start.click({ timeout: 10_000 });
	const shown = await card.locator(".code").textContent();
	codeShown((shown ?? "").replace(/\s+/g, ""));
	const ok = await cli;
	if (!ok) throw new Error(`pairing failed: ${said.join(" / ")}`);
	// The runner is done before the page is: only now has the page kept its pin.
	await card.locator(".code").waitFor({ state: "hidden" });
}

/** Paste `file` into `box` the way a browser does (a ClipboardEvent). */
export async function pasteImage(
	box: Locator,
	file: { name: string; mimeType: string; buffer: Buffer },
) {
	await box.evaluate(
		(ta, f) => {
			const dt = new DataTransfer();
			dt.items.add(
				new File(
					[Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0))],
					f.name,
					{
						type: f.type,
					},
				),
			);
			ta.dispatchEvent(
				new ClipboardEvent("paste", {
					clipboardData: dt,
					bubbles: true,
					cancelable: true,
				}),
			);
		},
		{
			name: file.name,
			type: file.mimeType,
			b64: file.buffer.toString("base64"),
		},
	);
}

/**
 * Opens a runner card's Details dialog (FOX-165: everything but the name,
 * online, the claude login and the auto-start state is in it) and resolves
 * to the open dialog; one already open is returned as is. `card` is the
 * `fox-runner-card` or its `article.runner-card`. The dialog is modal: press
 * Escape before using the rest of the page.
 */
export async function runnerDetails(card: Locator): Promise<Locator> {
	const dialog = card.locator("dialog.runner-dialog");
	if (!(await dialog.isVisible()))
		await card
			.getByRole("button", { name: "Details", exact: true })
			.click({ timeout: 10_000 });
	await dialog.waitFor({ state: "visible", timeout: 5000 });
	return dialog;
}
