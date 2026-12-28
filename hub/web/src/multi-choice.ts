/**
 * The choice rules of <fox-multi-select> (FOX-52), DOM-free so the
 * filters' load code and unit tests share them.
 */

/** One choice of a <fox-multi-select>. */
export interface MultiOption<V extends string = string> {
	value: V;
	label: string;
	/** Choosing it drops every other choice; choosing another drops it. */
	exclusive?: boolean;
}

/** `values`' known ones, in option order; an exclusive one present stands alone. */
export function normalizeChoices<V extends string>(
	options: readonly MultiOption<V>[],
	values: readonly unknown[],
): V[] {
	const known = options.filter((o) => values.includes(o.value));
	const alone = known.find((o) => o.exclusive);
	return (alone ? [alone] : known).map((o) => o.value);
}

/** `values` with `v` switched: on, an exclusive one goes alone and any other drops the exclusive ones. */
export function toggleChoice<V extends string>(
	options: readonly MultiOption<V>[],
	values: readonly V[],
	v: V,
): V[] {
	const exclusive = (x: V) => options.some((o) => o.value === x && o.exclusive);
	if (values.includes(v)) return values.filter((x) => x !== v);
	if (exclusive(v)) return [v];
	return normalizeChoices(options, [...values.filter((x) => !exclusive(x)), v]);
}
