/**
 * Test handles on one <fox-multi-select> (FOX-52): its box (the
 * combobox), the tags shown in it, the 「+N」, and the option list.
 */
import type { Locator } from "playwright";

const msBox = (ms: Locator) => ms.getByRole("combobox");
/** Opens or closes the list with a click on the box (on its arrow: its middle may be a tag's ×). */
const msClick = (ms: Locator) => ms.locator(".ms-arrow").click();
const msList = (ms: Locator) => ms.getByRole("listbox");
const msOption = (ms: Locator, label: string) =>
	ms.getByRole("option", { name: label, exact: true });

/** Opens the list (if closed) and clicks each option in turn. */
export async function msPick(ms: Locator, ...labels: string[]) {
	if (!(await msList(ms).isVisible())) await msClick(ms);
	await msList(ms).waitFor();
	for (const l of labels) await msOption(ms, l).click();
}

/** Toggles each option in turn, then closes the list (Esc). */
export async function msToggle(ms: Locator, ...labels: string[]) {
	await msPick(ms, ...labels);
	await msBox(ms).press("Escape");
}
