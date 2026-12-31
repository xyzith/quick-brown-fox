import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { generateSigningKey, type RunnerId } from "@fox/shared";
import type { Page } from "playwright";
import { pair } from "../src/pair-cli.ts";
import { controlSocket } from "../src/paths.ts";
import { ownerHeaders } from "./fixtures/access.ts";
import {
	closeBrowser,
	openAdmin,
	pairInPage,
	runnerDetails,
} from "./fixtures/browser.ts";
import {
	type FinishWorld,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

const SPARES = 12;
const DEVICE = "Pair dialog browser";
const VIEWPORT = { width: 1400, height: 900 };

let w: FinishWorld;
let admin: Awaited<ReturnType<typeof openAdmin>> | undefined;
let page: Page;

before(() => finishSetup("fox-e2e-pair-dialog-", { web: true }));

beforeEach(async () => {
	w = await finishWorld();
	const spares: RunnerId[] = [];
	for (let i = 1; i <= SPARES; i++) {
		const { pub } = await generateSigningKey();
		spares.push(w.runners.add(pub, `Spare ${i}`).id);
	}
	w.runners.setOrder(["nova", ...spares, "rho"]);
	await finishRunner(w, "nova");
	await finishRunner(w, "rho");
	admin = await openAdmin(w.http, ownerHeaders);
	page = admin.page;
	page.setDefaultTimeout(5000);
	await page.setViewportSize(VIEWPORT);
	await pairInPage(page, controlSocket(w.paths.nova), "Playwright", "nova");
	await page
		.locator("nav.tabs")
		.getByRole("link", { name: "Runners", exact: true })
		.click();
	await cardOf("rho").waitFor();
});

afterEach(async () => {
	await admin?.context.close();
	admin = undefined;
	await finishTeardown();
});

after(closeBrowser);

const cardOf = (id: RunnerId) =>
	page.locator(`article.runner-card[data-runner="${id}"]`);

async function openPairing(id: RunnerId) {
	const details = await runnerDetails(cardOf(id));
	await details.getByRole("button", { name: "Pair with this browser" }).click();
	await page.locator("fox-pair").waitFor({ state: "attached" });
}

/** Where the pairing card is now, read without scrolling to it. */
const look = () =>
	page.evaluate(() => {
		const card = document.querySelector("fox-pair");
		const dialog = card?.closest("dialog");
		const box = (dialog ?? card?.firstElementChild)?.getBoundingClientRect();
		const focus = document.activeElement;
		return {
			modal: dialog?.matches(":modal") ?? false,
			box: box && {
				top: Math.round(box.top),
				left: Math.round(box.left),
				bottom: Math.round(box.bottom),
				right: Math.round(box.right),
			},
			heading: card?.querySelector("h2")?.textContent ?? "",
			focus:
				focus instanceof HTMLInputElement && card?.contains(focus)
					? focus.labels?.[0]?.textContent?.trim()
					: `<${focus?.localName}> outside the card's boxes`,
			detailsOpen: document.querySelectorAll("dialog.runner-dialog[open]")
				.length,
		};
	});

async function assertInDialog(name: string) {
	const now = await look();
	assert.ok(
		now.modal,
		`the pairing card of ${name} is not in an open modal dialog (it is at ${JSON.stringify(now.box)})`,
	);
	assert.ok(
		now.heading.includes(name),
		`the dialog's heading names ${name}: "${now.heading}"`,
	);
}

async function dialogGone(ms = 3000) {
	const end = performance.now() + ms;
	while ((await look()).modal && performance.now() < end) await sleep(50);
	return !(await look()).modal;
}

/** The terminal running `fox-runner pair`; `type` answers its oldest question. */
async function terminal(id: RunnerId) {
	const said: string[] = [];
	const asked: ((code: string) => void)[] = [];
	const t = {
		said,
		closed: false,
		paired: () => said.some((l) => l.startsWith("Paired")),
		request: () =>
			waitFor(() => asked.length > 0, "a pairing request at the runner", 5000),
		type: (code: string) => asked.shift()?.(code),
	};
	pair(controlSocket(w.paths[id]), {
		ask: () => new Promise((r) => asked.push(r)),
		say: (l) => said.push(l),
	})
		.catch((e: Error) => said.push(e.message))
		.finally(() => {
			t.closed = true;
		});
	await waitFor(
		() => said.some((l) => l.startsWith("Runner")),
		"the pairing window",
		5000,
	);
	return t;
}

const pressPair = async () => {
	const card = page.locator("fox-pair");
	await card.getByLabel("Device name").fill(DEVICE);
	await card.getByRole("button", { name: "Pair", exact: true }).click();
};

const shownCode = async () =>
	((await page.locator("fox-pair .code").textContent()) ?? "").replace(
		/\s+/g,
		"",
	);

const devicesOf = async (id: RunnerId) =>
	(
		JSON.parse(
			await readFile(join(w.paths[id].configDir, "devices.json"), "utf8"),
		) as { name: string }[]
	).map((d) => d.name);

const cancelButton = () =>
	page
		.locator("dialog[open]", { has: page.locator("fox-pair") })
		.getByRole("button", { name: "Cancel", exact: true });

const WAYS = ["Cancel", "Esc"] as const;

test("scrolled to the last runner's card, its Pair with this browser opens the pairing card in a modal dialog, whole in view, focus in Device name [FOX-343 AC1]", async () => {
	const last = page.locator("article.runner-card").last();
	assert.equal(await last.getAttribute("data-runner"), "rho");
	await last.evaluate((e) => e.scrollIntoView({ block: "end" }));
	const top = await page
		.locator("fox-runners")
		.evaluate((e) => e.firstElementChild?.getBoundingClientRect().bottom);
	assert.ok(
		top !== undefined && top < 0,
		`the tab is scrolled, its top out of view (bottom of its first part: ${top})`,
	);

	await openPairing("rho");
	const now = await look();
	assert.equal(now.detailsOpen, 0, "the Details dialog closed");
	const b = now.box;
	assert.ok(
		b &&
			b.top >= 0 &&
			b.left >= 0 &&
			b.bottom <= VIEWPORT.height &&
			b.right <= VIEWPORT.width &&
			b.bottom > b.top,
		`the pairing card is not whole in the ${VIEWPORT.width}x${VIEWPORT.height} view: ${JSON.stringify(b)}`,
	);
	await assertInDialog("Rho");
	assert.equal(now.focus, "Device name", "focus is in Device name");
});

for (const way of WAYS)
	test(`${way} while the code shows cancels the pairing: the code typed after it pairs nothing, and the same runner pairs again without a reload [FOX-343 AC5]`, async () => {
		const before = await devicesOf("rho");
		let cli = await terminal("rho");
		await openPairing("rho");
		await pressPair();
		const code = await shownCode();
		await cli.request();

		const hasCancel = (await cancelButton().count()) > 0;
		if (way === "Esc") await page.keyboard.press("Escape");
		else if (hasCancel) await cancelButton().click();
		await dialogGone();
		// The cancel still has to reach the runner through the hub.
		await sleep(1000);
		cli.type(code);
		await sleep(1500);
		assert.ok(
			!cli.paired(),
			`the code typed after ${way}${way === "Cancel" && !hasCancel ? " (no such button)" : ""} still paired the browser: ${cli.said.at(-1)}`,
		);
		assert.deepEqual(await devicesOf("rho"), before, "no device was added");
		if (way === "Cancel") assert.ok(hasCancel, "the dialog has Cancel");
		assert.ok(await dialogGone(0), `${way} closed the dialog`);

		if (cli.closed) cli = await terminal("rho");
		await openPairing("rho");
		await assertInDialog("Rho");
		await pressPair();
		const again = await shownCode();
		await cli.request();
		cli.type(again);
		await waitFor(() => cli.closed, "the terminal ends", 5000);
		assert.ok(cli.paired(), cli.said.join(" / "));
		assert.ok(await dialogGone(), "the dialog closed by itself");
		assert.deepEqual(await devicesOf("rho"), [...before, DEVICE]);
	});

test("leaving the tab while the code shows cancels the pairing, and back on the tab the dialog opens again [FOX-343 AC5]", async () => {
	const before = await devicesOf("rho");
	const cli = await terminal("rho");
	await openPairing("rho");
	await pressPair();
	const code = await shownCode();
	await cli.request();

	await page.goBack();
	await page.locator("fox-runners").waitFor({ state: "detached" });
	// The cancel still has to reach the runner through the hub.
	await sleep(1000);
	cli.type(code);
	await sleep(1500);
	assert.ok(
		!cli.paired(),
		`the code typed after leaving still paired the browser: ${cli.said.at(-1)}`,
	);
	assert.deepEqual(await devicesOf("rho"), before, "no device was added");

	await page.goForward();
	await cardOf("nova").waitFor();
	await openPairing("nova");
	await assertInDialog("NOVA");
});
