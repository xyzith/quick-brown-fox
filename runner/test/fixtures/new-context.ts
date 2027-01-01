import { type BrowserContext, chromium } from "playwright";

/** Runs `prepare` on every context of the browsers launched from now on, before its opener gets it. */
export function onNewContext(
	prepare: (context: BrowserContext) => Promise<void>,
) {
	const launch = chromium.launch.bind(chromium);
	chromium.launch = async (options) => {
		const browser = await launch(options);
		const newContext = browser.newContext.bind(browser);
		browser.newContext = async (o) => {
			const context = await newContext(o);
			await prepare(context);
			return context;
		};
		return browser;
	};
}
