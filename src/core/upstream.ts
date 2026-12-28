import { Effect, Schema } from 'effect';
import { version } from '../../package.json';
import type { Env } from '../env';

export class UpstreamError extends Schema.TaggedError<UpstreamError>()('UpstreamError', {
  status: Schema.Number,
  message: Schema.String,
}) {}

export interface UpstreamContext {
  env: Env;
  bucket: string;
  /** Keeps a cache write alive after the response is sent; absent in tests. */
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Called as each tool call starts, so the Worker knows whether the transport dispatched anything. */
  onDispatch?: () => void;
  /** Settles a finished tool call: its lookup's not-found reservation (counting a miss) and, for a call that
   *  served nothing, its profile or content charge. Never fails. Absent in tests. */
  onSettle?: (settlement: { lookup: boolean; missed: boolean; refund: { providerProfiles: number; contentReads: number } }) => Effect.Effect<void>;
}

export interface UpstreamRequestOptions {
  /** Opt-in edge cache TTL in seconds for read-only POST requests. Mutating POSTs must omit this. */
  readonly cacheTtlSeconds?: number;
}

// A service-binding fetch bypasses the Cloudflare edge cache, so GETs and explicit opt-in read-only POSTs
// are cached here. GETs honour the www Cache-Control header directly; cacheable POSTs preserve upstream
// Cache-Control when it permits caching and fall back to a short bounded TTL when www omits it.
const edgeCache = (): Cache | undefined => (globalThis as { caches?: CacheStorage }).caches?.default;

/** Deterministic JSON serialisation with sorted object keys so equivalent POST bodies share one cache key. */
const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if ('toJSON' in value && typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    return canonicalJson((value as { toJSON: () => unknown }).toJSON());
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => (item === undefined || typeof item === 'function' || typeof item === 'symbol' ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  const entries = Object.entries(value)
    .filter(([, entry]) => entry !== undefined && typeof entry !== 'function' && typeof entry !== 'symbol')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`;
};

const sha256Hex = (text: string) => Effect.promise(async () => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
});

const cacheDirectives = (header: string | null) =>
  (header ?? '').split(',').map(part => part.trim().toLowerCase()).filter(Boolean);

const forbidsCaching = (response: Response) => {
  if (response.headers.has('Set-Cookie')) return true;
  if ((response.headers.get('Vary') ?? '').split(',').some(token => token.trim() === '*')) return true;
  return cacheDirectives(response.headers.get('Cache-Control')).some(directive =>
    directive === 'no-store'
    || directive === 'private' || directive.startsWith('private=')
    || directive === 'no-cache' || directive.startsWith('no-cache=')
    || /^(?:s-)?max-age\s*=\s*0+$/.test(directive),
  );
};

const hasPositiveMaxAge = (header: string | null) =>
  cacheDirectives(header).some(directive => /^(?:s-)?max-age\s*=\s*[1-9]\d*$/.test(directive));

const withCacheControl = (response: Response, value: string) => {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
};

export const requestUpstream = Effect.fn('requestUpstream')(function* (
  context: UpstreamContext, path: string, body?: unknown, options?: UpstreamRequestOptions,
) {
  const url = new URL(path, context.env.SITE_ORIGIN);
  const postCacheTtl = body !== undefined
    && options?.cacheTtlSeconds !== undefined
    && Number.isFinite(options.cacheTtlSeconds)
    && Math.floor(options.cacheTtlSeconds) > 0
    ? Math.floor(options.cacheTtlSeconds)
    : undefined;
  const cache = body === undefined || postCacheTtl !== undefined ? edgeCache() : undefined;
  const payload = body === undefined ? undefined : postCacheTtl !== undefined ? canonicalJson(body) : JSON.stringify(body);
  // Keyed under this Worker's own hostname on a path it never serves, so an entry can never be confused
  // with the www zone's own CDN cache for the same public URL.
  const cacheKey = new URL(`/__upstream${url.pathname}${url.search}`, context.env.PUBLIC_ORIGIN);
  if (cache && payload !== undefined) {
    cacheKey.searchParams.append('post', yield* sha256Hex(payload));
  }
  const cached = cache ? yield* Effect.promise(() => cache.match(cacheKey).catch(() => undefined)) : undefined;
  if (cached) return { response: cached, remember: () => undefined, forget: () => undefined };
  // Through the service binding: a plain fetch to the same zone would skip the www Worker.
  const response = yield* Effect.tryPromise({
    try: () => context.env.SITE.fetch(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'User-Agent': `ctc-mcp/${version} (+https://mcp.comparethecloud.net)`,
        'X-CTC-Upstream-Secret': context.env.UPSTREAM_SECRET,
        'X-CTC-RL-Key': context.bucket,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: payload,
      signal: AbortSignal.timeout(10_000),
      redirect: 'manual',
    }),
    catch: () => new UpstreamError({ status: 0, message: 'Upstream request failed or timed out.' }),
  });
  if (!response.ok) {
    yield* Effect.promise(() => response.body?.cancel().catch(() => undefined) ?? Promise.resolve());
    return yield* new UpstreamError({ status: response.status, message: `Upstream returned HTTP ${response.status}.` });
  }
  // A success is stored only once the caller has accepted its body: a 200 with the wrong shape (a site
  // mid-deploy, for example) must never be served for the whole TTL. `remember` stores, `forget` discards.
  const cacheable = cache !== undefined && (postCacheTtl === undefined || !forbidsCaching(response));
  const copy = cacheable ? response.clone() : null;
  const remember = () => {
    if (!cache || !copy) return;
    const toStore = postCacheTtl !== undefined && !hasPositiveMaxAge(copy.headers.get('Cache-Control'))
      ? withCacheControl(copy, `public, max-age=${postCacheTtl}`)
      : copy;
    context.waitUntil?.(cache.put(cacheKey, toStore).catch(() => undefined));
  };
  const forget = () => { void copy?.body?.cancel().catch(() => undefined); };
  return { response, remember, forget };
});

const decoders = new WeakMap<object, (input: unknown) => Effect.Effect<unknown, unknown>>();
const decoderFor = <S extends Schema.Constraint>(schema: S) => {
  let decode = decoders.get(schema);
  if (!decode) {
    decode = Schema.decodeUnknownEffect(schema) as (input: unknown) => Effect.Effect<unknown, unknown>;
    decoders.set(schema, decode);
  }
  return decode as ReturnType<typeof Schema.decodeUnknownEffect<S>>;
};

export const upstreamJson = Effect.fn('upstreamJson')(function* <S extends Schema.Constraint>(
  context: UpstreamContext, path: string, schema: S, body?: unknown, options?: UpstreamRequestOptions,
) {
  const { response, remember, forget } = yield* requestUpstream(context, path, body, options);
  const value = yield* Effect.tryPromise({
    try: () => response.json(),
    catch: () => new UpstreamError({ status: 0, message: 'Upstream returned invalid JSON.' }),
  }).pipe(Effect.tapError(() => Effect.sync(forget)));
  return yield* decoderFor(schema)(value).pipe(
    Effect.mapError(() => new UpstreamError({ status: 0, message: 'Upstream returned an unexpected response shape.' })),
    Effect.tapError(() => Effect.sync(forget)),
    Effect.tap(() => Effect.sync(remember)),
  );
});

/** Cut text at a limit and say so; the one truncation rule for every tool. */
export const truncate = (text: string, max: number) => ({ text: text.slice(0, max), truncated: text.length > max });

// The site guide is cached like every other GET, for as long as www says (an hour at the time of writing).
export const siteGuide = Effect.fn('siteGuide')(function* (context: UpstreamContext) {
  const { response, remember, forget } = yield* requestUpstream(context, '/llms.txt');
  const text = yield* Effect.tryPromise({
    try: () => response.text(),
    catch: () => new UpstreamError({ status: 0, message: 'Could not read the site guide.' }),
  }).pipe(Effect.tapError(() => Effect.sync(forget)), Effect.tap(() => Effect.sync(remember)));
  return truncate(text, 40_000);
});
