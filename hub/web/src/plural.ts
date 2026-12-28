/**
 * A count with its noun in English (FOX-88): "1 decision", "2 decisions".
 * `many` for irregular plurals; the default adds "s".
 */
export function plural(n: number, one: string, many = `${one}s`): string {
	return `${n} ${n === 1 ? one : many}`;
}
