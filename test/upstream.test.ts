import { afterEach, expect, it, vi } from 'vitest';
import { Effect, Exit, Schema } from 'effect';
import { requestUpstream, upstreamJson } from '../src/core/upstream';
import { mockEnv } from './helpers';

const Payload = Schema.Struct({ ok: Schema.Boolean, tag: Schema.String });

const createEdgeCache = () => {
  const stored = new Map<string, Response>();
  const match = vi.fn(async (url: URL) => stored.get(url.href)?.clone());
  const put = vi.fn(async (url: URL, response: Response) => { stored.set(url.href, response); });
  vi.stubGlobal('caches', { default: { match, put } });
  return { stored, match, put };
};

const createContext = () => {
  const pending: Promise<unknown>[] = [];
  return {
    context: { env: mockEnv().env, bucket: 'ip:192.0.2.1', waitUntil: (promise: Promise<unknown>) => { pending.push(promise); } },
    flush: () => Promise.all(pending),
  };
};

afterEach(() => vi.unstubAllGlobals());

it('bypasses caches.default for POST requests without an explicit cacheTtlSeconds opt-in', async () => {
  const { match, put } = createEdgeCache();
  const fetch = vi.fn(async () => Response.json({ ok: true, tag: 'live' }));
  vi.stubGlobal('fetch', fetch);
  const { context, flush } = createContext();

  const first = await Effect.runPromise(upstreamJson(context, '/api/mutate', Payload, { action: 'create' }));
  await flush();
  const second = await Effect.runPromise(upstreamJson(context, '/api/mutate', Payload, { action: 'create' }, { cacheTtlSeconds: 0 }));
  await flush();
  const third = await Effect.runPromise(upstreamJson(context, '/api/mutate', Payload, { action: 'create' }, { cacheTtlSeconds: -10 }));
  await flush();

  expect(first).toEqual({ ok: true, tag: 'live' });
  expect(second).toEqual({ ok: true, tag: 'live' });
  expect(third).toEqual({ ok: true, tag: 'live' });
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(match).not.toHaveBeenCalled();
  expect(put).not.toHaveBeenCalled();
});

it('canonicalises JSON bodies so equivalent key orders share one SHA-256 cache key and distinct bodies or queries do not collide', async () => {
  const { match, put } = createEdgeCache();
  let calls = 0;
  const fetch = vi.fn(async () => Response.json({ ok: true, tag: `call-${++calls}` }));
  vi.stubGlobal('fetch', fetch);
  const { context, flush } = createContext();

  const a = await Effect.runPromise(upstreamJson(
    context, '/api/directory/search', Payload,
    { q: 'cloud', nested: { b: 2, a: 1 }, ignored: undefined, limit: 8 },
    { cacheTtlSeconds: 60 },
  ));
  await flush();
  const b = await Effect.runPromise(upstreamJson(
    context, '/api/directory/search', Payload,
    { limit: 8, nested: { a: 1, b: 2 }, q: 'cloud' },
    { cacheTtlSeconds: 60 },
  ));
  await flush();
  // Different body produces a distinct key.
  const c = await Effect.runPromise(upstreamJson(
    context, '/api/directory/search', Payload,
    { limit: 8, nested: { a: 1, b: 3 }, q: 'cloud' },
    { cacheTtlSeconds: 60 },
  ));
  await flush();
  // Same body with a different query string produces a distinct key.
  const d = await Effect.runPromise(upstreamJson(
    context, '/api/directory/search?version=2', Payload,
    { limit: 8, nested: { a: 1, b: 2 }, q: 'cloud' },
    { cacheTtlSeconds: 60 },
  ));
  await flush();

  expect(a.tag).toBe('call-1');
  expect(b.tag).toBe('call-1');
  expect(c.tag).toBe('call-2');
  expect(d.tag).toBe('call-3');
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(match).toHaveBeenCalledTimes(4);
  expect(put).toHaveBeenCalledTimes(3);

  const [key1, key2, key3] = put.mock.calls.map(call => call[0] as URL);
  expect(key1!.origin).toBe('https://mcp.comparethecloud.net');
  expect(key1!.pathname).toBe('/__upstream/api/directory/search');
  expect(key1!.searchParams.get('post')).toMatch(/^[a-f0-9]{64}$/);
  expect(key1!.href).not.toBe(key2!.href);
  expect(key1!.href).not.toBe(key3!.href);
  expect(key3!.searchParams.get('version')).toBe('2');
  expect(key3!.searchParams.get('post')).toBe(key1!.searchParams.get('post'));
});

it('sets bounded public Cache-Control when upstream omits it, preserves cacheable upstream directives, and skips uncacheable responses', async () => {
  const { put } = createEdgeCache();
  const { context, flush } = createContext();

  // 1. Upstream omits Cache-Control -> wrapped with bounded public max-age.
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true, tag: 'default-ttl' })));
  await Effect.runPromise(upstreamJson(context, '/api/directory/search', Payload, { q: 'one' }, { cacheTtlSeconds: 60 }));
  await flush();
  expect((put.mock.calls[0]![1] as Response).headers.get('Cache-Control')).toBe('public, max-age=60');

  // 2. Upstream sends cacheable Cache-Control -> preserved verbatim.
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(
    { ok: true, tag: 'upstream-ttl' },
    { headers: { 'Cache-Control': 'public, max-age=180, stale-while-revalidate=30' } },
  )));
  await Effect.runPromise(upstreamJson(context, '/api/directory/search', Payload, { q: 'two' }, { cacheTtlSeconds: 60 }));
  await flush();
  expect((put.mock.calls[1]![1] as Response).headers.get('Cache-Control')).toBe('public, max-age=180, stale-while-revalidate=30');

  // 3. Upstream forbids caching or sets a cookie -> never stored.
  const forbiddenHeaders: Record<string, string>[] = [
    { 'Cache-Control': 'private, max-age=60' },
    { 'Cache-Control': 'no-store' },
    { 'Cache-Control': 'no-cache' },
    { 'Cache-Control': 'public, max-age=0' },
    { 'Set-Cookie': 'session=abc; HttpOnly' },
    { Vary: '*' },
  ];
  for (const [index, headers] of forbiddenHeaders.entries()) {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true, tag: `skip-${index}` }, { headers })));
    await Effect.runPromise(upstreamJson(context, '/api/directory/search', Payload, { q: `skip-${index}` }, { cacheTtlSeconds: 60 }));
    await flush();
  }
  expect(put).toHaveBeenCalledTimes(2);
});

it('discards schema-invalid and invalid-JSON 200 POST responses and cancels cloned bodies without caching', async () => {
  const { put } = createEdgeCache();
  const { context, flush } = createContext();

  const cancelBadJson = vi.fn(async () => undefined);
  const badJsonResponse = new Response('not-json', { status: 200 });
  vi.spyOn(badJsonResponse, 'clone').mockReturnValue({ body: { cancel: cancelBadJson } } as unknown as Response);
  vi.stubGlobal('fetch', vi.fn(async () => badJsonResponse));
  const badJson = await Effect.runPromiseExit(upstreamJson(context, '/api/directory/search', Payload, { q: 'bad-json' }, { cacheTtlSeconds: 60 }));
  await flush();
  expect(Exit.isFailure(badJson)).toBe(true);
  expect(cancelBadJson).toHaveBeenCalledTimes(1);

  const cancelBadShape = vi.fn(async () => undefined);
  const badShapeResponse = Response.json({ ok: 'nope' });
  vi.spyOn(badShapeResponse, 'clone').mockReturnValue({ body: { cancel: cancelBadShape } } as unknown as Response);
  vi.stubGlobal('fetch', vi.fn(async () => badShapeResponse));
  const badShape = await Effect.runPromiseExit(upstreamJson(context, '/api/directory/search', Payload, { q: 'bad-shape' }, { cacheTtlSeconds: 60 }));
  await flush();
  expect(Exit.isFailure(badShape)).toBe(true);
  expect(cancelBadShape).toHaveBeenCalledTimes(1);
  expect(put).not.toHaveBeenCalled();
});

it('degrades silently to live SITE.fetch when cache.match or cache.put fails', async () => {
  vi.stubGlobal('caches', {
    default: {
      match: vi.fn(async () => { throw new Error('cache read failed'); }),
      put: vi.fn(async () => { throw new Error('cache write failed'); }),
    },
  });
  const fetch = vi.fn(async () => Response.json({ ok: true, tag: 'live-fallback' }));
  vi.stubGlobal('fetch', fetch);
  const { context, flush } = createContext();

  const data = await Effect.runPromise(upstreamJson(context, '/api/directory/search', Payload, { q: 'cloud' }, { cacheTtlSeconds: 60 }));
  await flush();
  expect(data).toEqual({ ok: true, tag: 'live-fallback' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('cancels response.body on every non-OK upstream response before failing with UpstreamError', async () => {
  const cancel404 = vi.fn(async () => undefined);
  const cancel503 = vi.fn(async () => { throw new Error('stream already closed'); });
  const responses = [
    { ok: false, status: 404, body: { cancel: cancel404 } } as unknown as Response,
    { ok: false, status: 503, body: { cancel: cancel503 } } as unknown as Response,
    new Response(null, { status: 500 }),
  ];
  vi.stubGlobal('fetch', vi.fn(async () => responses.shift()!));
  const { context } = createContext();

  for (const expectedStatus of [404, 503, 500]) {
    const exit = await Effect.runPromiseExit(requestUpstream(context, '/api/directory/search', { q: 'cloud' }, { cacheTtlSeconds: 60 }));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = exit.cause.reasons[0];
      expect(error).toMatchObject({ _tag: 'Fail', error: { _tag: 'UpstreamError', status: expectedStatus } });
    }
  }
  expect(cancel404).toHaveBeenCalledTimes(1);
  expect(cancel503).toHaveBeenCalledTimes(1);
});
