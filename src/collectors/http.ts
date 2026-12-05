// Thin HTTP layer shared by all collectors. Collectors receive a Fetcher, so tests can
// replay recorded responses and production code passes api.asUser().requestJira etc.

export interface HttpResponse {
  status: number;
  ok: boolean;
  json(): Promise<any>;
  headers?: { get(name: string): string | null };
}

/** Fetches a path relative to the product base (e.g. "/rest/api/3/..."). */
export type Fetcher = (path: string) => Promise<HttpResponse>;

export class HttpError extends Error {
  constructor(public readonly status: number, public readonly path: string) {
    super(`HTTP ${status} for ${path}`);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** GET JSON with retry on 429/5xx (exponential backoff, honouring Retry-After). */
export async function getJson(
  fetcher: Fetcher,
  path: string,
  opts: { retries?: number; baseDelayMs?: number } = {},
): Promise<any> {
  const retries = opts.retries ?? 5;
  const base = opts.baseDelayMs ?? 500;
  for (let attempt = 0; ; attempt++) {
    const res = await fetcher(path);
    if (res.ok) return res.json();
    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || attempt >= retries) throw new HttpError(res.status, path);
    const retryAfter = Number(res.headers?.get('Retry-After'));
    const delay = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : base * 2 ** attempt;
    await sleep(Math.min(delay, 10_000));
  }
}

/** True for statuses that mean "exists but you may not see it". */
export const isHiddenStatus = (e: unknown) => e instanceof HttpError && (e.status === 403 || e.status === 404);

/** Encode a query-string value. Forge's route tag does this too; collectors use plain strings so they stay testable. */
export const q = (v: string | number) => encodeURIComponent(String(v));
