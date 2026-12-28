/** Type guards for untrusted JSON (stream-json events). */
export type Obj = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj =>
	typeof v === "object" && v !== null && !Array.isArray(v);
export const str = (v: unknown): string | undefined =>
	typeof v === "string" ? v : undefined;
export const num = (v: unknown): number | undefined =>
	typeof v === "number" && Number.isFinite(v) ? v : undefined;
/** A non-negative integer (a line number). */
export const count = (v: unknown): v is number =>
	typeof v === "number" && Number.isInteger(v) && v >= 0;
