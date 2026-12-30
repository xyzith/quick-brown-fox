import type { DailyCloudRun } from "../../../shared/src/index.ts";
import { el } from "./dom.ts";

/** The tests ran in the Claude cloud (FOX-278, FOX-322), linked to the session when known. */
export const cloudMark = ({ url }: DailyCloudRun) =>
	url
		? el(
				"a.daily-cloud",
				{ href: url, target: "_blank", rel: "noreferrer" },
				"Claude cloud",
			)
		: el("span.daily-cloud", {}, "Claude cloud");
