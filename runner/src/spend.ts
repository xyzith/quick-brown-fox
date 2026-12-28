import { WEIGHT } from "./quota-log.ts";
import { addCost } from "./sessions.ts";

/**
 * What a claude has spent as it goes (FOX-196). claude only says a turn's
 * cost at its end, and a ticket session's turn runs for hours, so the turn
 * in flight is estimated from its responses and corrected by the real cost
 * once that comes.
 */

/**
 * USD per million weighted tokens (WEIGHT; the output counted in characters)
 * until a turn's real cost taught better: measured on Opus turns.
 */
const DEFAULT_RATE = 5;
const RATE_MIN = 0.05;
const RATE_MAX = 25;
/** A turn estimated below this says too little about the rates. */
const LEARN_FROM_USD = 0.25;

/** The estimate's rate per model, corrected by every finished turn (memory only). */
export class SpendRates {
	readonly #rates = new Map<string, number>();

	of(model: string): number {
		return this.#rates.get(model) ?? DEFAULT_RATE;
	}

	/** A turn of `models` estimated at `estimate` cost `actual`: halfway there (as a factor). */
	learn(models: Iterable<string>, estimate: number, actual: number) {
		if (estimate < LEARN_FROM_USD || actual <= 0) return;
		const factor = Math.sqrt(actual / estimate);
		for (const m of models)
			this.#rates.set(
				m,
				Math.min(RATE_MAX, Math.max(RATE_MIN, this.of(m) * factor)),
			);
	}
}

interface AssistantEvent {
	type?: unknown;
	total_cost_usd?: unknown;
	message?: {
		id?: unknown;
		model?: unknown;
		usage?: Record<string, unknown>;
		content?: unknown;
	};
}

const count = (v: unknown) => (typeof v === "number" && v > 0 ? v : 0);

/** Characters a content block took to write; the thinking kept back shows only as its signature. */
function written(content: unknown): number {
	if (!Array.isArray(content)) return 0;
	let n = 0;
	for (const b of content as Record<string, unknown>[]) {
		for (const k of ["text", "thinking", "signature"] as const) {
			const v = b?.[k];
			if (typeof v === "string") n += v.length;
		}
		if (b?.type === "tool_use") n += JSON.stringify(b.input ?? {}).length;
	}
	return n;
}

/** One claude process: `last` = the total its session had reported before. */
export class SpendMeter {
	readonly #rates: SpendRates;
	readonly #cost: { total: number; last: number };
	#open = 0;
	readonly #ids = new Set<unknown>();
	readonly #models = new Set<string>();

	constructor(rates: SpendRates, last = 0) {
		this.#rates = rates;
		this.#cost = { total: 0, last };
	}

	/** The estimated cost of the turn in flight. */
	get open(): number {
		return this.#open;
	}

	/** → the USD this event adds; below 0 when a turn cost less than estimated. */
	push(event: unknown): number {
		const e = event as AssistantEvent | null;
		const counted = this.#cost.total + this.#open;
		if (e?.type === "assistant") this.#response(e);
		else if (e?.type === "result") {
			const before = this.#cost.total;
			addCost(this.#cost, e.total_cost_usd);
			this.#rates.learn(this.#models, this.#open, this.#cost.total - before);
			this.#open = 0;
			this.#ids.clear();
			this.#models.clear();
		} else return 0;
		return this.#cost.total + this.#open - counted;
	}

	#response(e: AssistantEvent) {
		const m = e.message;
		const model = String(m?.model ?? "");
		// `<synthetic>`: claude's own line, no request behind it.
		if (!m?.usage || model.startsWith("<")) return;
		let weighted = written(m.content) * WEIGHT.output;
		// One event per content block, all with the response's own usage.
		if (!this.#ids.has(m.id)) {
			this.#ids.add(m.id);
			weighted +=
				count(m.usage.input_tokens) * WEIGHT.input +
				count(m.usage.cache_creation_input_tokens) * WEIGHT.cacheWrite +
				count(m.usage.cache_read_input_tokens) * WEIGHT.cacheRead;
		}
		this.#models.add(model);
		this.#open += (weighted * this.#rates.of(model)) / 1e6;
	}
}

/**
 * What an agent's sessions spent since the runner started. `value` never goes
 * down, since the hub takes a lower one for a restarted runner: what was
 * estimated too high comes off what is spent next, in whichever session.
 */
export class SpentTotal {
	#real = 0;
	#shown = 0;

	add(usd: number) {
		this.#real += usd;
		this.#shown = Math.max(this.#shown, this.#real);
	}

	get value(): number {
		return this.#shown;
	}
}
