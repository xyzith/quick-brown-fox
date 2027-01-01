/** The mascot on a page in Chromium: a world where she works, her logo, and where her shadow lies. */
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { repoDevice, repoRunner } from "./repo-world.ts";
import { loadsWorld, newTicket } from "./ticket-loads.ts";
import { sleep, waitFor } from "./util.ts";

/** A world with one running ticket, so that she is at work. */
export async function atWork() {
	const w = await loadsWorld();
	await repoRunner(w);
	const device = await repoDevice(w);
	await waitFor(() => device.isOnline("nova"), "the device sees nova");
	const id = await newTicket(w, "a lamp");
	w.tickets.start(id, randomUUID(), "nova");
	return { w, id };
}

export const herLogo = (p: Page) =>
	p.getByRole("button", { name: "Brom Fox", exact: true });

/** Her shadow's edges in px of her 560x800 picture, y down from its top. */
export interface Shadow {
	left: number;
	right: number;
	top: number;
	bottom: number;
}
export const middleOf = ({ top, bottom }: Shadow) => (top + bottom) / 2;

/** Notes the shadow's edges at every frame she is on screen, in window.shadowSeen. */
const NOTE_SHADOW = `window.shadowSeen = [];
(function note() {
	const box = document.querySelector("fox-mascot .mascot")?.getBoundingClientRect();
	const s = document.querySelector("fox-mascot .mascot-shadow")?.getBoundingClientRect();
	if (box?.width && s?.width) {
		const px = 560 / box.width;
		window.shadowSeen.push({
			left: (s.left - box.left) * px,
			right: (s.right - box.left) * px,
			top: (s.top - box.top) * px,
			bottom: (s.bottom - box.top) * px,
		});
	}
	requestAnimationFrame(note);
})()`;

/** From the next load of `p` on, `shadowUntil` can tell where the shadow lies. */
export const noteShadow = (p: Page) => p.addInitScript(NOTE_SHADOW);

/**
 * Every frame's shadow until it lies still, as wide as she needs when she
 * sits (with her legs and tail beside her) or only as wide as her feet.
 */
export async function shadowUntil(p: Page, how: "sits" | "stands") {
	const seen: Shadow[] = [];
	await waitFor(
		async () => {
			await sleep(500);
			const now = (await p.evaluate("window.shadowSeen.splice(0)")) as Shadow[];
			seen.push(...now);
			const last = now.at(-1);
			return (
				last &&
				now.length > 1 &&
				last.right - last.left > 300 === (how === "sits") &&
				JSON.stringify(now[0]) === JSON.stringify(last)
			);
		},
		`she ${how} and her shadow lies still`,
		60_000,
	);
	return seen;
}
