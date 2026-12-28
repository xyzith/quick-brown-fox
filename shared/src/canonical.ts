/**
 * Deterministic JSON: object keys sorted at every depth, no whitespace.
 * This is the exact byte string that gets signed, so sender and receiver
 * must agree on it after a JSON round trip. Undefined object values are
 * dropped (as JSON.stringify does); anything JSON cannot carry throws.
 */
export function canonicalJson(value: unknown): string {
	if (value === null) return "null";
	switch (typeof value) {
		case "string":
		case "boolean":
			return JSON.stringify(value);
		case "number":
			if (!Number.isFinite(value)) throw new Error("non-finite number");
			return JSON.stringify(value);
		case "object": {
			if (Array.isArray(value)) {
				return `[${value
					.map((v) => {
						if (v === undefined) throw new Error("undefined in array");
						return canonicalJson(v);
					})
					.join(",")}]`;
			}
			const obj = value as Record<string, unknown>;
			const keys = Object.keys(obj)
				.filter((k) => obj[k] !== undefined)
				.sort();
			return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
		}
		default:
			throw new Error(`cannot serialize ${typeof value}`);
	}
}
