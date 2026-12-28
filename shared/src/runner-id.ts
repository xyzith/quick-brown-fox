/**
 * A runner at the hub (FOX-106): the id of its pairing record, stable for
 * that record (derived from its key). Every runner works alike; the
 * owner's order and limits decide who gets what, and each finishes what it
 * ran (FOX-68). Its display name is the record's, which the owner may change.
 */
export type RunnerId = string;

export const isRunnerId = (v: unknown): v is RunnerId =>
	typeof v === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/.test(v);
