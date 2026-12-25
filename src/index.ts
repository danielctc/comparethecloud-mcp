import { isJsonContentType } from '@modelcontextprotocol/server';
import { createMcpHandler } from 'agents/mcp/server';
import { Effect, Schema, type Exit } from 'effect';
import { version } from '../package.json';
import { SITE_URL, TIERS, type Caller, type Env, type Tier } from './env';
import { decodeUtf8, readBytesUpTo, type BodyTooLarge, type BodyUnreadable } from './core/body';
import { connectorRanges } from './core/connectors';
import type { Cidr } from './core/ip';
import { authorise, recheck, type AuthDecision } from './core/keys';
import { callsIn, CONTACT_URL, enforceQuota, refundQuota, REFUSALS, settleLookup, type RpcId, type Usage } from './core/limits';
import { METADATA_PATH, metadataUrl, oauthEnabled, protectedResourceMetadata, REQUIRED_SCOPE, RESOURCE_PATH } from './core/oauth';
import { registerSafely } from './core/registration';
import { landing, PAGE_STYLE_CSP_HASH, registrationFailure, registrationForm, registrationSuccess } from './html';
import { createServer } from './mcp';

export { QuotaCounter } from './core/quota';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id, X-CTC-Tier, X-RateLimit-Policy, Retry-After',
};
const securityHeaders = {
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()',
};
const html = (body: string, status = 200) => new Response(body, {
  status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    'Content-Security-Policy': `default-src 'none'; style-src ${PAGE_STYLE_CSP_HASH}; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
    'X-Frame-Options': 'DENY', 'Cross-Origin-Opener-Policy': 'same-origin' },
});
const tierHeaders = (tier: Tier) => ({ ...cors, 'Cache-Control': 'no-store, no-transform', 'X-CTC-Tier': tier, 'X-RateLimit-Policy': TIERS[tier].policy });
const anonymousHeaders = tierHeaders('anonymous');
/** /auth/mcp also exposes WWW-Authenticate so a browser-based client can read where to sign in; /mcp uses
 *  tierHeaders without it. */
const signInHeaders = (headers: Record<string, string>) =>
  ({ ...headers, 'Access-Control-Expose-Headers': `${cors['Access-Control-Expose-Headers']}, WWW-Authenticate` });
/** RFC 6750 and RFC 9728: a 401 from /auth/mcp names its metadata, which names ctc-auth. */
const challenge = (env: Env, headers: Record<string, string>, error?: 'invalid_token') => {
  const errorParam = error === undefined ? '' : `, error="${error}"`;
  return Response.json({ error: error ?? 'unauthorized' }, { status: 401,
    headers: { ...headers, 'WWW-Authenticate': `Bearer resource_metadata="${metadataUrl(env)}"${errorParam}` } });
};
/** RFC 6750 section 3.1: a valid token without the scope these tools need. Only /auth/mcp adds the challenge. */
const scopeRefusal = (env: Env, headers: Record<string, string>, signIn: boolean) => {
  const challengeHeader = `Bearer error="insufficient_scope", scope="${REQUIRED_SCOPE}", resource_metadata="${metadataUrl(env)}"`;
  return Response.json({ error: 'insufficient_scope', scope: REQUIRED_SCOPE },
    { status: 403, headers: signIn ? { ...headers, 'WWW-Authenticate': challengeHeader } : headers });
};
const apiError = (status: number, error: string, headers: Record<string, string>, extra: Record<string, unknown> = {}) =>
  Response.json({ error, ...extra }, { status, headers });
/** Parse the browser Origin, if any; null means absent, false means malformed. */
const browserOrigin = (request: Request): URL | null | false => {
  const header = request.headers.get('Origin');
  if (header === null) return null;
  try {
    const origin = new URL(header);
    return ['https:', 'http:'].includes(origin.protocol) && origin.origin === header ? origin : false;
  } catch {
    return false;
  }
};
const decorate = (response: Response, headers: Record<string, string>) => {
  const wrapped = new Response(response.body, response);
  for (const [key, value] of Object.entries(headers)) wrapped.headers.set(key, value);
  return wrapped;
};
/** Discovery documents under /.well-known: the MCP card and the OpenAI plugin-directory domain check. */
const wellKnown = (path: string, method: string, env: Env): Response | null => {
  if (path === METADATA_PATH && oauthEnabled(env)) {
    if (method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (method === 'GET' || method === 'HEAD') {
      return Response.json(protectedResourceMetadata(env), { headers: { ...cors, 'Cache-Control': 'public, max-age=300' } });
    }
  }
  if (path === '/.well-known/mcp.json' && method === 'GET') return Response.json({
    name: 'Compare the Cloud', description: 'Read-only UK B2B technology directory, articles, news and opinion.',
    endpoint: `${env.PUBLIC_ORIGIN}/mcp`, transport: 'streamable-http', auth: 'optional bearer key',
    register: `${env.PUBLIC_ORIGIN}/register`, docs: 'https://github.com/danielctc/comparethecloud-mcp',
    privacy: `${SITE_URL}/privacy-policy`, contact: `${SITE_URL}/contact`,
    ...(oauthEnabled(env) ? {
      signed_in_endpoint: `${env.PUBLIC_ORIGIN}${RESOURCE_PATH}`, signed_in_auth: 'oauth',
      oauth_protected_resource: metadataUrl(env),
    } : {}),
  });
  if (path === '/.well-known/openai-apps-challenge' && (method === 'GET' || method === 'HEAD')) {
    // The portal's domain check: the exact token as plain text, never cached, so a rotated secret shows at once.
    if (!env.OPENAI_APPS_CHALLENGE) return new Response(null, { status: 404 });
    return new Response(method === 'HEAD' ? null : env.OPENAI_APPS_CHALLENGE,
      { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
  }
  return null;
};
/** The answer for a caller authorise turned away: on the deny list, an unknown key, or over the minute rate. */
const refusal = (decision: AuthDecision, headers: Record<string, string>, env: Env) => {
  const register = `${env.PUBLIC_ORIGIN}/register`;
  if (decision.status === 403) return apiError(403, 'denied', headers, { contact: CONTACT_URL });
  if (decision.status !== 429) return apiError(decision.status, decision.error ?? 'error', headers, { register });
  const retryAfter = TIERS[decision.caller.tier].window;
  return apiError(429, decision.error ?? 'rate_limited', { ...headers, 'Retry-After': String(retryAfter) },
    { retry_after: retryAfter, register, contact: CONTACT_URL });
};
/** How long an admitted caller has to finish its upload before it gets 408. */
const UPLOAD_DEADLINE_MS = 10_000;
/** Single-message JSON POST body cap (64 KiB). */
const MAX_REQUEST_BODY_SIZE = 64 * 1024;
class BatchNotSupported extends Schema.TaggedError<BatchNotSupported>()('BatchNotSupported', {}) {}
class DenyListUnavailable extends Schema.TaggedError<DenyListUnavailable>()('DenyListUnavailable', {}) {}
const hasJsonBody = (request: Request) => request.method === 'POST' && isJsonContentType(request.headers.get('Content-Type'));
let cachedPublicOrigin: string | undefined;
let cachedPublicHostname: string | undefined;
const publicHostname = (origin: string): string => {
  if (origin !== cachedPublicOrigin) {
    cachedPublicHostname = new URL(origin).hostname;
    cachedPublicOrigin = origin;
  }
  return cachedPublicHostname!;
};
const EMPTY_BODY = new Uint8Array(0);
/** A JSON POST's raw body bytes, read once the caller is admitted, within the upload deadline. The handler
 *  receives a reconstructed Request carrying the exact same bytes and signal so the stream is never cloned.
 *  Too large or unreadable is judged in meter. */
type Body = Exit.Exit<Uint8Array, BodyTooLarge | BodyUnreadable>;
const readBody = Effect.fn('readBody')(function* (request: Request, isJsonPost: boolean): Effect.fn.Return<Body | 'timed_out'> {
  return yield* (isJsonPost ? readBytesUpTo(request.body, MAX_REQUEST_BODY_SIZE) : Effect.succeed(EMPTY_BODY)).pipe(
    Effect.exit,
    Effect.timeoutOrElse({ duration: UPLOAD_DEADLINE_MS, orElse: () => Effect.succeed('timed_out' as const) }),
  );
});
/** Spend this request's tool calls or resource reads on the caller's daily quota. Gives a Response when the
 *  request must not go through, otherwise the raw body bytes and the time its lookups' not-found slots were
 *  reserved at, if any. JSON-RPC batch arrays are rejected with HTTP 400 before any quota reservation or
 *  upstream fetch. Only tools/call and resources/read spend, so initialise, tools/list and resources/list never
 *  touch the counter, and neither does a body the transport will refuse as not JSON. */
const meter = Effect.fn('meter')(function* (
  body: Body, env: Env, decision: AuthDecision, headers: Record<string, string>,
): Effect.fn.Return<Response | { bytes: Uint8Array; usage: Usage; reservedAt?: number }> {
  const { caller } = decision;
  const outcome = yield* Effect.gen(function* () {
    // A body too large to read cannot be counted, so it is refused rather than served uncounted.
    const bytes = yield* body;
    const calls = callsIn(decodeUtf8(bytes));
    // Reject JSON-RPC batch arrays before any Durable Object quota reservation or deny-list check.
    if (calls.batch) return yield* new BatchNotSupported({});
    // With the deny list unreadable, only a request that runs no tool or resource read goes on: any
    // tools/call or resources/read is a 503, as it would be for any other storage failure.
    if (decision.denyListUnchecked && calls.usage.toolCalls > 0) return yield* new DenyListUnavailable({});
    return { bytes, calls, verdict: yield* enforceQuota(env, caller, calls.usage) };
  }).pipe(
    Effect.catchTags({
      BodyTooLarge: () => Effect.succeed('too_large' as const),
      BatchNotSupported: () => Effect.succeed('batch_not_supported' as const),
      DenyListUnavailable: () => Effect.succeed(null),
    }),
    Effect.catchCause(() => Effect.succeed(null)),
  );
  if (outcome === 'too_large') return apiError(413, 'payload_too_large', headers);
  if (outcome === 'batch_not_supported') {
    return Response.json(
      { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Batch requests are not supported.' } },
      { status: 400, headers },
    );
  }
  if (!outcome) return apiError(503, 'service_unavailable', headers);
  const { bytes, calls, verdict } = outcome;
  if (verdict.ok) return { bytes, usage: calls.usage, reservedAt: verdict.reservedAt };
  // A JSON-RPC error, so an MCP client shows the message; HTTP 429 and Retry-After stay for everything else.
  const error = (id: RpcId | null) => ({ jsonrpc: '2.0', id, error: { code: -32000, message: REFUSALS[verdict.quota].message,
    data: { error: 'quota_exceeded', quota: verdict.quota, retry_after: verdict.retryAfter, contact: REFUSALS[verdict.quota].contact } } });
  return Response.json(error(calls.ids[0] ?? null),
    { status: 429, headers: { ...headers, 'Retry-After': String(verdict.retryAfter) } });
});
/** Run an admitted, metered request through the MCP handler. */
const serve = async (request: Request, env: Env, ctx: ExecutionContext, admitted: {
  path: string; origin: URL | null; caller: Caller; headers: Record<string, string>; usage: Usage; reservedAt?: number;
}) => {
  const { path, origin, caller, headers, usage, reservedAt } = admitted;
  let dispatched = 0;
  const handler = createMcpHandler(() => createServer({ env, bucket: caller.bucket, waitUntil: promise => ctx.waitUntil(promise),
    onDispatch: () => { dispatched += 1; },
    // Settled after the reply rather than before it: the count never changes what this caller receives. Only a
    // lookup that reserved a slot (connector addresses never do) or a call owed a refund needs the counter.
    onSettle: ({ lookup, missed, refund }) => {
      const reserved = lookup ? reservedAt : undefined;
      const owed = refund.providerProfiles + refund.contentReads > 0;
      if (reserved === undefined && !owed) return Effect.void;
      return Effect.sync(() => ctx.waitUntil(Effect.runPromise(settleLookup(env, caller, missed, reserved, owed ? refund : undefined))));
    } }), {
    route: path, corsOptions: false,
    maxRequestBodySize: MAX_REQUEST_BODY_SIZE,
    // This public, cookie-free API accepts every valid HTTP(S) browser origin.
    allowedOriginHostnames: origin ? [origin.hostname] : [],
    allowedHostnames: [publicHostname(env.PUBLIC_ORIGIN), 'localhost', '127.0.0.1', '[::1]'],
  });
  try {
    const response = await handler(request, env, ctx);
    // The transport validates the request (headers and JSON-RPC message) before it dispatches anything,
    // and answers a refusal with a 4xx. A refused request ran no tool, so its charge comes back.
    if (response.status >= 400 && response.status < 500 && dispatched === 0 && usage.toolCalls > 0) {
      ctx.waitUntil(Effect.runPromise(refundQuota(env, caller, usage, reservedAt)));
    }
    return decorate(response, headers);
  } catch {
    return apiError(500, 'internal_error', headers);
  }
};
/** An MCP endpoint: /mcp, open to all, or /auth/mcp, the sign-in address, which never answers without a token.
 *  /auth/mcp adds its challenge to the exposed headers; /mcp keeps the shared ones untouched. */
const mcpEndpoint = async (request: Request, env: Env, ctx: ExecutionContext, path: string, signIn: boolean): Promise<Response> => {
  const routeHeaders = (headers: Record<string, string>) => signIn ? signInHeaders(headers) : headers;
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: routeHeaders(anonymousHeaders) });
  // Shape checks first: a malformed Origin is refused before any KV read or rate-limit token is spent.
  const origin = browserOrigin(request);
  if (origin === false) return apiError(403, 'invalid_origin', routeHeaders(anonymousHeaders));
  // RFC 6750 3.1: a request with no bearer token, including a Basic or empty header, gets the plain challenge.
  if (signIn && !/^Bearer /i.test(request.headers.get('Authorization') ?? '')) return challenge(env, routeHeaders(anonymousHeaders));
  const waitUntil = (promise: Promise<unknown>) => ctx.waitUntil(promise);
  /** An authorisation step; null when it could not be finished. */
  const decide = (step: (connectors: readonly Cidr[]) => Effect.Effect<AuthDecision, unknown>) =>
    Effect.runPromise(connectorRanges(env, waitUntil).pipe(Effect.flatMap(step), Effect.catchCause(() => Effect.succeed(null))));
  // Nothing was verified when authorisation itself failed, so report the anonymous tier.
  const unavailable = () => apiError(503, 'service_unavailable', routeHeaders(anonymousHeaders));
  /** The answer for a caller turned away, or null when it may go on. */
  const turnedAway = (decision: AuthDecision): Response | null => {
    const headers = routeHeaders(tierHeaders(decision.caller.tier));
    if (signIn && decision.status === 401) return challenge(env, headers, 'invalid_token');
    if (decision.error === 'insufficient_scope') return scopeRefusal(env, headers, signIn);
    return decision.status === 200 ? null : refusal(decision, headers, env);
  };
  // Admission comes from the headers alone (minute rate, deny list, credential), so a caller refused for any of
  // them never has a byte of its upload read.
  const admitted = await decide(connectors => authorise(request, env, connectors, waitUntil));
  if (!admitted) return unavailable();
  const refused = turnedAway(admitted);
  if (refused) return refused;
  const { caller } = admitted;
  const headers = routeHeaders(tierHeaders(caller.tier));
  const isJsonPost = hasJsonBody(request);
  const body = await Effect.runPromise(readBody(request, isJsonPost));
  if (body === 'timed_out') return apiError(408, 'request_timeout', headers);
  // The credential again once the upload is in, so a grant withdrawn or a key revoked while it arrived stops the
  // request before any tool runs. A request with no body had nothing to wait for.
  const decision = isJsonPost ? await decide(connectors => recheck(request, env, connectors, admitted, waitUntil)) : admitted;
  if (!decision) return unavailable();
  const refusedAfterUpload = turnedAway(decision);
  if (refusedAfterUpload) return refusedAfterUpload;
  const metered = await Effect.runPromise(meter(body, env, decision, headers));
  if (metered instanceof Response) return metered;
  const { bytes, usage, reservedAt } = metered;
  const forwarded = isJsonPost
    ? new Request(request.url, { method: request.method, headers: request.headers, body: bytes, signal: request.signal })
    : request;
  return serve(forwarded, env, ctx, { path, origin, caller, headers, usage, reservedAt });
};
const route = async (request: Request, env: Env, ctx: ExecutionContext): Promise<Response> => {
  const path = new URL(request.url).pathname;
  // /auth/mcp exists only with OAuth on; otherwise it is the plain 404 it is today.
  if (path === '/mcp' || (path === RESOURCE_PATH && oauthEnabled(env))) return mcpEndpoint(request, env, ctx, path, path === RESOURCE_PATH);
  if (path === '/health' && request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (path === '/health' && request.method === 'GET') {
    return Response.json({ ok: true, version, upstream: env.SITE_ORIGIN }, { headers: cors });
  }
  if (path === '/' && request.method === 'GET') return html(landing(env.PUBLIC_ORIGIN, oauthEnabled(env)));
  if (path === '/register' && request.method === 'GET') return html(registrationForm());
  if (path === '/register' && request.method === 'POST') {
    const outcome = await Effect.runPromise(registerSafely(request, env));
    if (outcome.sent) return html(registrationSuccess());
    return html(outcome.status >= 500 ? registrationFailure() : registrationForm('message' in outcome ? outcome.message : ''), outcome.status);
  }
  const discovery = wellKnown(path, request.method, env);
  if (discovery) return discovery;
  if (['/logo.png', '/logo-512.png', '/logo-400.png', '/favicon.ico', '/apple-touch-icon.png', '/walkthrough.mp4'].includes(path) && request.method === 'GET') {
    if (path === '/logo.png') {
      const alias = new URL(request.url);
      alias.pathname = '/logo-512.png';
      return env.ASSETS.fetch(new Request(alias, request));
    }
    return env.ASSETS.fetch(request);
  }
  return apiError(404, 'not_found', {});
};
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return decorate(await route(request, env, ctx), securityHeaders);
  },
} satisfies ExportedHandler<Env>;
