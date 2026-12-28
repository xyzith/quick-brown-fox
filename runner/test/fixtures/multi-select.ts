/**
 * Test handles on one <fox-multi-select> (FOX-52): its box (the
 * combobox), the tags shown in it, the 「+N」, and the option list.
 */
import type { Locator } from "playwright";

export const msBox = (ms: Locator) => ms.getByRole("combobox");
/** Opens or closes the list with a click on the box (on its arrow: its middle may be a tag's ×). */
export const msClick = (ms: Locator) => ms.locator(".ms-arrow").click();
/** The labels of the tags shown in the box, in order (<fox-tag>s since FOX-60; their text is the label). */
export const msTags = (ms: Locator) => ms.locator("fox-tag").allTextContents();
/** The 「+N」 after the tags ("" when every chosen one has a tag). */
export const msMore = async (ms: Locator) => {
	const more = ms.locator(".ms-more");
	return (await more.isVisible()) ? ((await more.textContent()) ?? "") : "";
};
export const msList = (ms: Locator) => ms.getByRole("listbox");
export const msOption = (ms: Locator, label: string) =>
	ms.getByRole("option", { name: label, exact: true });
/** Every option's label, in order. */
export const msOptions = (ms: Locator) =>
	ms.locator("[role=option] .ms-label").allTextContents();
/** The chosen options' labels, in option order. */
export const msSelected = (ms: Locator) =>
	ms.locator('[role=option][aria-selected="true"] .ms-label').allTextContents();
/** A tag's ×. */
export const msRemove = (ms: Locator, label: string) =>
	ms.getByRole("button", { name: `Remove ${label}`, exact: true });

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
