/**
 * The one HTTP path of the web UI: JSON calls to /admin/api/*. Sends
 * `X-Fox: 1` (the hub's CSRF gate on writes), JSON bodies, and turns a
 * non-2xx answer into an Error carrying the hub's `error` text (and `status`).
 * No browser globals at import time: Node tests import views that use it.
 */

export type Fetch = (path: string, init: RequestInit) => Promise<Response>;

export interface ApiOptions {
	/** Defaults to the page's fetch; tests point it at their own hub. */
	fetch?: Fetch;
	/** Sees every response before its body is read (e.g. the version header). */
	onResponse?: (res: Response) => void;
	/** Leave `apiHooks` out (the Access session's own reads). */
	quiet?: boolean;
	/** fetch's `redirect` (default follow); "manual" makes a redirect an error with status 0. */
	redirect?: RequestRedirect;
}

/**
 * Every api() call (but `quiet` ones) tells these (FOX-53): `sent`
 * before the request goes out (a promise it returns is awaited first),
 * `answered` with the response status. <fox-app> points them at its
 * AccessSession.
 */
export const apiHooks: {
	sent?: () => Promise<void> | undefined;
	answered?: (status: number) => void;
} = {};

export type Api = <T = unknown>(
	method: string,
	path?: string,
	body?: unknown,
) => Promise<T>;

/** A caller for `base` (e.g. "/admin/api/tickets"); `path` is appended to it. */
export function api(base: string, opts: ApiOptions = {}): Api {
	return async <T>(method: string, path = "", body?: unknown) => {
		const f = opts.fetch ?? ((p, init) => fetch(p, init));
		const hooks = opts.quiet ? {} : apiHooks;
		await hooks.sent?.();
		const res = await f(`${base}${path}`, {
			method,
			headers: {
				"X-Fox": "1",
				// Access answers an expired login with 401, not a redirect.
				"X-Requested-With": "XMLHttpRequest",
				...(body !== undefined && { "Content-Type": "application/json" }),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
			redirect: opts.redirect,
		});
		opts.onResponse?.(res);
		hooks.answered?.(res.status);
		const j = await res.json().catch(() => ({}));
		if (!res.ok)
			throw Object.assign(
				new Error((j as { error?: string }).error ?? `HTTP ${res.status}`),
				{ status: res.status },
			);
		return j as T;
	};
}

/** `p`, or a rejection once `ms` passed (the timer is cleared either way). */
export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		p,
		new Promise<never>((_, no) => {
			timer = setTimeout(() => no(new Error("timeout")), ms);
		}),
	]).finally(() => clearTimeout(timer));
}
