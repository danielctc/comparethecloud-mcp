import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Deferred, Effect, Exit, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { mcpEndpoint } from '../src/index';
import { authorise, DEFAULT_RECHECK_THRESHOLD_MS, hashKey, recheck, resetLegacyKeyCache, type KeyRecord } from '../src/core/keys';
import { parseCidr } from '../src/core/ip';
import { resetConnectorCache } from '../src/core/connectors';
import { resetOAuthCaches } from '../src/core/oauth';
import { CLIENT, routeFetch, testAuthServer, type TestAuthServer } from './auth-server';
import { createExecutionContext, mockEnv } from './helpers';

const origin = 'https://mcp.comparethecloud.net';
const search = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name: 'search_providers', arguments: { q: 'cloud' } },
});
const keyRecord: KeyRecord = {
  name: 'Test Person',
  email: 'person@example.test',
  org: '',
  use: 'A research assistant',
  createdAt: '2026-11-06T12:00:00.000Z',
  tier: 'registered',
  status: 'active',
};
const legacyKey = `ctc_${'a'.repeat(40)}`;

const upstream = vi.fn(async (_input: URL | string, _init?: RequestInit) =>
  Response.json({ hits: [{ name: 'Example', slug: 'example', location: 'London' }], estimatedTotalHits: 1 }));

let server: TestAuthServer;

const setup = () => {
  const mocked = mockEnv();
  mocked.env.OAUTH_ENABLED = 'true';
  mocked.env.CTC_MCP_CLIENT_ID = CLIENT.id;
  mocked.env.CTC_MCP_CLIENT_SECRET = CLIENT.secret;
  return mocked;
};

const headersFor = (token?: string, contentType = 'application/json') => {
  const headers = new Headers({
    'Content-Type': contentType,
    Accept: 'application/json, text/event-stream',
    'Mcp-Protocol-Version': '2025-11-25',
    Host: 'mcp.comparethecloud.net',
    'CF-Connecting-IP': '192.0.2.20',
  });
  if (token !== undefined) headers.set('Authorization', `Bearer ${token}`);
  return headers;
};

/** Build a streaming JSON POST request whose body waits for `finish()` once `readBody` starts pulling chunks. */
const controlledUpload = (options: { path?: string; token?: string; payload?: string; contentType?: string } = {}) => {
  const bytes = new TextEncoder().encode(options.payload ?? search);
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let pulled = false;
  const started = Deferred.makeUnsafe<void>();
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      // Enqueue the first chunk up front to satisfy the default highWaterMark of 1, so pull() only runs once
      // readBody has started consuming the stream (after admission and timeout registration).
      c.enqueue(bytes.slice(0, 16));
    },
    pull() {
      if (pulled) return;
      pulled = true;
      Deferred.doneUnsafe(started, Exit.void);
    },
  });
  const request = new Request(`${origin}${options.path ?? '/auth/mcp'}`, {
    method: 'POST',
    headers: headersFor(options.token, options.contentType),
    body,
    duplex: 'half',
  } as RequestInit);
  const finish = () => {
    controller?.enqueue(bytes.slice(16));
    controller?.close();
  };
  return { request, started, finish };
};

/** Run an Effect under TestClock initialised to the current wall timestamp so JWT exp claims remain valid. */
const runWithTestClock = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.now());
      return yield* effect;
    }).pipe(Effect.provide(TestClock.layer())),
  );

beforeEach(async () => {
  resetOAuthCaches();
  resetLegacyKeyCache();
  resetConnectorCache();
  upstream.mockClear();
  server = await testAuthServer();
  vi.stubGlobal('fetch', routeFetch(server, upstream));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('post-upload credential recheck duration gate', () => {
  it('defaults the recheck threshold to 1,000 ms', () => {
    expect(DEFAULT_RECHECK_THRESHOLD_MS).toBe(1_000);
  });

  it('skips recheck for a fast OAuth JWT POST upload below the threshold', async () => {
    const { env } = setup();
    const token = await server.mint();
    const digestSpy = vi.spyOn(crypto.subtle, 'digest');
    const upload = controlledUpload({ token });

    const response = await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(mcpEndpoint(upload.request, env, createExecutionContext(), true));
      yield* Deferred.await(upload.started);
      // Even if the token is revoked and caches are cleared, an upload finishing below 1,000 ms skips recheck.
      server.revoked.add(token);
      resetOAuthCaches();
      yield* TestClock.adjust('999 millis');
      upload.finish();
      return yield* Fiber.join(fiber);
    }));

    expect(response.status).toBe(200);
    await response.text();
    // Only one introspection and one SHA-256 token digest occurred (during admission).
    expect(server.introspections).toHaveLength(1);
    expect(digestSpy).toHaveBeenCalledTimes(1);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it('skips recheck for a fast legacy API key POST upload below the threshold', async () => {
    const { env, values, get } = setup();
    const hash = await Effect.runPromise(hashKey(legacyKey));
    values.set(`key:${hash}`, JSON.stringify(keyRecord));
    const upload = controlledUpload({ path: '/mcp', token: legacyKey });

    const response = await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(mcpEndpoint(upload.request, env, createExecutionContext(), false));
      yield* Deferred.await(upload.started);
      // Revoke the key and drop the isolate cache; a fast upload still skips recheck.
      values.set(`key:${hash}`, JSON.stringify({ ...keyRecord, status: 'revoked' }));
      resetLegacyKeyCache();
      yield* TestClock.adjust('999 millis');
      upload.finish();
      return yield* Fiber.join(fiber);
    }));

    expect(response.status).toBe(200);
    await response.text();
    expect(get.mock.calls.filter(([k]) => k === `key:${hash}`)).toHaveLength(1);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it('runs recheck for a slow OAuth JWT upload at the threshold and refuses a revoked token with 401', async () => {
    const { env } = setup();
    const token = await server.mint();
    const upload = controlledUpload({ token });

    const response = await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(mcpEndpoint(upload.request, env, createExecutionContext(), true));
      yield* Deferred.await(upload.started);
      server.revoked.add(token);
      resetOAuthCaches();
      yield* TestClock.adjust('1000 millis');
      upload.finish();
      return yield* Fiber.join(fiber);
    }));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'invalid_token' });
    expect(server.introspections).toHaveLength(2);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('runs recheck for a slow OAuth JWT upload at the threshold and refuses lost scope with 403', async () => {
    const { env } = setup();
    const token = await server.mint();
    const upload = controlledUpload({ token });

    const response = await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(mcpEndpoint(upload.request, env, createExecutionContext(), true));
      yield* Deferred.await(upload.started);
      server.records.set(token, { ...server.decode(token), active: true, token_type: 'Bearer', scope: 'openid email' });
      resetOAuthCaches();
      yield* TestClock.adjust('1000 millis');
      upload.finish();
      return yield* Fiber.join(fiber);
    }));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'insufficient_scope', scope: 'mcp:read' });
    expect(server.introspections).toHaveLength(2);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('runs recheck for a slow legacy API key upload at the threshold and refuses a revoked key with 401', async () => {
    const { env, values, get } = setup();
    const hash = await Effect.runPromise(hashKey(legacyKey));
    values.set(`key:${hash}`, JSON.stringify(keyRecord));
    const upload = controlledUpload({ path: '/mcp', token: legacyKey });

    const response = await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(mcpEndpoint(upload.request, env, createExecutionContext(), false));
      yield* Deferred.await(upload.started);
      values.set(`key:${hash}`, JSON.stringify({ ...keyRecord, status: 'revoked' }));
      resetLegacyKeyCache();
      yield* TestClock.adjust('1000 millis');
      upload.finish();
      return yield* Fiber.join(fiber);
    }));

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: 'invalid_key' });
    expect(get.mock.calls.filter(([k]) => k === `key:${hash}`)).toHaveLength(2);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('honours a configured RECHECK_THRESHOLD_MS and falls back on invalid values', async () => {
    const runWithThreshold = async (threshold: string, adjustMs: number) => {
      const { env } = setup();
      env.RECHECK_THRESHOLD_MS = threshold;
      const token = await server.mint({ jti: `${threshold}-${adjustMs}` });
      const upload = controlledUpload({ token });
      const response = await runWithTestClock(Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(mcpEndpoint(upload.request, env, createExecutionContext(), true));
        yield* Deferred.await(upload.started);
        server.revoked.add(token);
        resetOAuthCaches();
        yield* TestClock.adjust(adjustMs);
        upload.finish();
        return yield* Fiber.join(fiber);
      }));
      return response.status;
    };

    expect(await runWithThreshold('500', 499)).toBe(200);
    expect(await runWithThreshold('500', 500)).toBe(401);
    expect(await runWithThreshold('not-a-number', 999)).toBe(200);
    expect(await runWithThreshold('-50', 1_000)).toBe(401);
  });

  it('reuses admission address and addressLimits in recheck without re-reading CF-Connecting-IP', async () => {
    const { env } = setup();
    const token = await server.mint();
    const upload = controlledUpload({ token });
    const headerGetSpy = vi.spyOn(upload.request.headers, 'get');

    const response = await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(mcpEndpoint(upload.request, env, createExecutionContext(), true));
      yield* Deferred.await(upload.started);
      yield* TestClock.adjust('1000 millis');
      upload.finish();
      return yield* Fiber.join(fiber);
    }));

    expect(response.status).toBe(200);
    await response.text();
    const ipLookups = headerGetSpy.mock.calls.filter(([name]) => name.toLowerCase() === 'cf-connecting-ip');
    expect(ipLookups).toHaveLength(1);
    // Rate limit is still only spent once on admission, not again during recheck.
    expect(env.RL_KEY.limit).toHaveBeenCalledTimes(1);
  });

  it('preserves connector addressLimits when recheck is called directly', async () => {
    const { env } = setup();
    const opaque = 'opaqueAccessToken0123456789abcdefABCDEF';
    server.records.set(opaque, {
      active: true,
      sub: 'user_456',
      aud: [`${origin}/auth/mcp`],
      iss: 'https://auth.comparethecloud.net',
      client_id: 'chatgpt',
      azp: 'chatgpt',
      exp: Math.floor(Date.now() / 1_000) + 600,
      token_type: 'Bearer',
      scope: 'openid mcp:read',
    });
    const req = new Request(`${origin}/auth/mcp`, {
      method: 'POST',
      headers: new Headers({
        'Content-Type': 'application/json',
        Authorization: `Bearer ${opaque}`,
        'CF-Connecting-IP': '160.79.104.10',
      }),
      body: search,
    });
    const connectors = [parseCidr('160.79.104.0/24')!];
    const admitted = await Effect.runPromise(authorise(req, env, connectors));
    expect(admitted.address).toBe('ip:160.79.104.10');
    expect(admitted.addressLimits).toBe('connector');

    const headerGetSpy = vi.spyOn(req.headers, 'get');
    resetOAuthCaches();
    const rechecked = await Effect.runPromise(recheck(req, env, admitted));
    expect(rechecked.status).toBe(200);
    expect(headerGetSpy.mock.calls.filter(([name]) => name.toLowerCase() === 'cf-connecting-ip')).toHaveLength(0);
    // Connector addressLimits uses RL_KEY rather than RL_ANON for opaque introspection metering.
    expect(env.RL_KEY.limit).toHaveBeenCalledWith({ key: 'introspect:ip:160.79.104.10' });
    expect(env.RL_ANON.limit).not.toHaveBeenCalled();
  });

  it('skips recheck for anonymous slow uploads and non-JSON requests', async () => {
    const { env } = setup();
    const anonUpload = controlledUpload({ path: '/mcp' });
    const anonResponse = await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(mcpEndpoint(anonUpload.request, env, createExecutionContext(), false));
      yield* Deferred.await(anonUpload.started);
      yield* TestClock.adjust('2000 millis');
      anonUpload.finish();
      return yield* Fiber.join(fiber);
    }));
    expect(anonResponse.status).toBe(200);
    expect(server.introspections).toHaveLength(0);

    const token = await server.mint();
    const plainReq = new Request(`${origin}/auth/mcp`, {
      method: 'POST',
      headers: headersFor(token, 'text/plain'),
      body: 'not json',
    });
    const plainResponse = await runWithTestClock(mcpEndpoint(plainReq, env, createExecutionContext(), true));
    expect(plainResponse.status).toBe(415);
    expect(server.introspections).toHaveLength(1);
  });

  it('still returns HTTP 408 when an upload exceeds UPLOAD_DEADLINE_MS (10,000 ms)', async () => {
    const { env } = setup();
    const token = await server.mint();
    const upload = controlledUpload({ token });

    const response = await runWithTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(mcpEndpoint(upload.request, env, createExecutionContext(), true));
      yield* Deferred.await(upload.started);
      yield* TestClock.adjust('10000 millis');
      return yield* Fiber.join(fiber);
    }));

    expect(response.status).toBe(408);
    expect(await response.json()).toEqual({ error: 'request_timeout' });
    expect(upstream).not.toHaveBeenCalled();
  });
});
