import { Clock, Effect, Schema } from 'effect';
import type { Env, Caller } from '../env';
import { anonymousBucket, inRanges, type Cidr } from './ip';
import { QUOTAS, type LimitProfile } from './limits';
import { AddressDenied, identifyBearer, oauthEnabled, type AuthUnavailable, type WaitUntil } from './oauth';

export const KeyRecord = Schema.Struct({
  name: Schema.String, email: Schema.String, org: Schema.String, use: Schema.String,
  createdAt: Schema.String, tier: Schema.Literal('registered'),
  status: Schema.Literals(['active', 'revoked']),
});
export type KeyRecord = typeof KeyRecord.Type;
export class StorageError extends Schema.TaggedError<StorageError>()('StorageError', {}) {}
export class CorruptRecord extends Schema.TaggedError<CorruptRecord>()('CorruptRecord', { key: Schema.String }) {}
export const storage = <A>(operation: () => Promise<A>) => Effect.tryPromise({
  try: operation, catch: () => new StorageError({}),
});
export const hashKey = Effect.fn('hashKey')(function* (key: string) {
  const digest = yield* storage(() => crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
});
/** Read a JSON record from KV: null when missing, CorruptRecord when unreadable, so a limiter never fails open. */
export const readJson = Effect.fn('readJson')(function* <S extends Schema.Top>(env: Env, key: string, schema: S) {
  const raw = yield* storage(() => env.MCP_KEYS.get(key));
  if (raw === null) return null;
  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(raw).pipe(
    Effect.mapError(() => new CorruptRecord({ key })),
  );
});
/** A corrupt key record reads as "no such key" (a 401); a storage failure still propagates (a 503). */
export const readKey = (env: Env, hash: string) => readJson(env, `key:${hash}`, KeyRecord).pipe(
  Effect.catchTag('CorruptRecord', () => Effect.succeed(null)),
);
export const writeKey = (env: Env, hash: string, record: KeyRecord) =>
  storage(() => env.MCP_KEYS.put(`key:${hash}`, JSON.stringify(record)));

export const generateKey = Effect.sync(() => {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let key = 'ctc_';
  while (key.length < 44) {
    const bytes = crypto.getRandomValues(new Uint8Array(64));
    for (const byte of bytes) {
      if (byte < 248 && key.length < 44) key += alphabet[byte % 62];
    }
  }
  return key;
});

/** `denyListUnchecked`: the deny list could not be read. The request may go on only if it runs no tool, so a
 *  KV outage does not take down initialise and tools/list, nor let a denied caller call tools. */
export type AuthDecision = {
  caller: Caller;
  status: number;
  error?: string;
  denyListUnchecked?: true;
  address: string;
  addressLimits: LimitProfile;
};
/** True when any of the buckets is on the KV deny list. Read on every request, so a ban needs no deploy. */
/** True or false, or 'unknown' when KV could not be read. That is logged for the alert job, and the caller
 *  decides: only requests that run no tool may go on unchecked (see `denyListUnchecked`). */
const denied = (env: Env, buckets: readonly string[]) => Effect.forEach(
  [...new Set(buckets)], bucket => storage(() => env.MCP_KEYS.get(`deny:${bucket}`)), { concurrency: 'unbounded' },
).pipe(
  Effect.map(entries => entries.some(entry => entry !== null)),
  Effect.catchTag('StorageError', () => Effect.sync(() => { console.error('deny_list_unavailable'); return 'unknown' as const; })),
);
export type IpDenyStatus = 'denied' | 'allowed' | 'unavailable';
/** Check `deny:ip:<address>` in KV before expensive auth or registration work. */
export const checkIpDenied = Effect.fn('checkIpDenied')(function* (env: Env, address: string): Effect.fn.Return<IpDenyStatus> {
  const bucket = address.startsWith('ip:') ? address : `ip:${address}`;
  const status = yield* denied(env, [bucket]);
  return status === true ? 'denied' : status === false ? 'allowed' : 'unavailable';
});
/** Under 60 seconds, matching OAuth introspection caching so a revoked key is refused within a minute. */
const LEGACY_KEY_CACHE_MS = 59_000;
const MAX_CACHED_KEYS = 5_000;
type LegacyKeyCache = Map<string, { bucket: string | null; until: number }>;
const legacyKeyCache: LegacyKeyCache = new Map();
/** Tests start each case with an empty isolate. */
export const resetLegacyKeyCache = () => { legacyKeyCache.clear(); };
const rememberLegacyKey = (hash: string, bucket: string | null, now: number) => {
  if (legacyKeyCache.size >= MAX_CACHED_KEYS) {
    for (const [stale, entry] of legacyKeyCache) if (entry.until <= now) legacyKeyCache.delete(stale);
    if (legacyKeyCache.size >= MAX_CACHED_KEYS) legacyKeyCache.delete(legacyKeyCache.keys().next().value ?? '');
  }
  legacyKeyCache.delete(hash);
  legacyKeyCache.set(hash, { bucket, until: now + LEGACY_KEY_CACHE_MS });
};

/** A credential's quota bucket, or why it gets none. The quota belongs to the person, not the key. */
type Credential =
  | { bucket: string; addressChecked?: true }
  | { status: 401 | 403 | 429; error: 'invalid_key' | 'insufficient_scope' | 'denied' | 'rate_limited' };
const invalid: Credential = { status: 401, error: 'invalid_key' };
const credentialBucket = Effect.fnUntraced(function* (env: Env, header: string, { address, addressLimits }: { address: string; addressLimits: LimitProfile }, checkDeny = true, waitUntil?: WaitUntil): Effect.fn.Return<Credential, StorageError | AuthUnavailable> {
  const match = /^Bearer (ctc_[A-Za-z0-9]{40})$/i.exec(header);
  if (!match && oauthEnabled(env)) {
    // An OAuth access token or a dashboard key, both vouched for by ctc-auth: the bucket is the user. Each
    // introspection cache miss costs ctc-auth a lookup, so misses are metered: per address, at the address's own
    // minute rate, for credentials any string can reach; per user for a JWT, whose signature already held.
    // The IP deny list runs only after the rate limiter admits a cache miss or a due JWKS fetch, so a flood is
    // cut off before any KV read while banned addresses still cannot drive traffic to ctc-auth. If KV cannot be
    // read, addressChecked stays false so authorise marks denyListUnchecked (keeping initialise/tools/list up
    // and refusing tool calls with 503).
    let addressChecked = false;
    const ensureAddressAllowed = Effect.gen(function* () {
      if (!checkDeny || addressChecked) return;
      const ipStatus = yield* checkIpDenied(env, address);
      if (ipStatus === 'denied') return yield* new AddressDenied({});
      if (ipStatus === 'allowed') addressChecked = true;
    });
    const spend = (limiter: RateLimit, key: string) => storage(() => limiter.limit({ key })).pipe(
      Effect.flatMap(rate => rate.success ? ensureAddressAllowed.pipe(Effect.as(true)) : Effect.succeed(false)),
    );
    const meters = {
      address: spend(env[QUOTAS[addressLimits].binding], `introspect:${address}`),
      user: (sub: string) => spend(env.RL_INTROSPECT, `u:${sub}`),
      jwks: spend(env[QUOTAS[addressLimits].binding], `jwks:${address}`),
    };
    return yield* identifyBearer(env, header, meters, waitUntil).pipe(
      Effect.map((verdict): Credential => verdict.kind === 'user'
        ? (addressChecked ? { bucket: `u:${verdict.sub}`, addressChecked: true } : { bucket: `u:${verdict.sub}` })
        : verdict.kind === 'insufficient_scope' ? { status: 403, error: 'insufficient_scope' } : invalid),
      Effect.catchTag('AddressDenied', () => Effect.succeed<Credential>({ status: 403, error: 'denied' })),
      Effect.catchTag('IntrospectionThrottled', () => Effect.succeed<Credential>({ status: 429, error: 'rate_limited' })),
    );
  }
  if (!match || !match[1].startsWith('ctc_')) return invalid;
  const hash = yield* hashKey(match[1]);
  const now = yield* Clock.currentTimeMillis;
  const cached = legacyKeyCache.get(hash);
  if (cached && cached.until > now) return cached.bucket !== null ? { bucket: cached.bucket } : invalid;
  const rate = yield* storage(() => env[QUOTAS[addressLimits].binding].limit({ key: `key:${address}` }));
  if (!rate.success) return { status: 429, error: 'rate_limited' };
  const addressDenied = checkDeny ? yield* checkIpDenied(env, address) : 'unavailable';
  if (addressDenied === 'denied') return { status: 403, error: 'denied' };
  const record = yield* readKey(env, hash);
  // Re-registering mints another key but no extra allowance. The bucket keeps the `k:` prefix: www accepts
  // `k:` and `ip:` forwarded caller keys (`u:` once W1 ships).
  const bucket = record && record.status === 'active' ? `k:${yield* hashKey(record.email.trim().toLowerCase())}` : null;
  rememberLegacyKey(hash, bucket, now);
  if (bucket === null) return invalid;
  return addressDenied === 'allowed' ? { bucket, addressChecked: true } : { bucket };
});
/** The address bucket: an IPv4 address or an IPv6 /64. A published connector address keeps it as its bucket but
 *  gets the connector limits, because many people share it. */
const addressOf = (request: Request, connectors: readonly Cidr[]) => {
  const ip = request.headers.get('CF-Connecting-IP');
  return { address: anonymousBucket(ip), addressLimits: ip !== null && inRanges(ip, connectors) ? 'connector' as const : 'anonymous' as const };
};
export const authorise = Effect.fn('authorise')(function* (request: Request, env: Env, connectors: readonly Cidr[], waitUntil?: WaitUntil): Effect.fn.Return<AuthDecision, StorageError | AuthUnavailable> {
  const header = request.headers.get('Authorization');
  const { address, addressLimits } = addressOf(request, connectors);
  const caller: Caller = header !== null
    ? { tier: 'registered', limits: 'registered', bucket: '' }
    : { tier: 'anonymous', limits: addressLimits, bucket: address };
  const base = { caller, address, addressLimits };
  let addressChecked = false;
  if (header !== null) {
    const credential = yield* credentialBucket(env, header, { address, addressLimits }, true, waitUntil);
    if ('status' in credential) return { ...base, ...credential };
    caller.bucket = credential.bucket;
    addressChecked = credential.addressChecked === true;
  }
  // The limiter runs first because it is the cheaper check: a flood is cut off at the minute rate without a
  // KV read per request. The address deny entry also covers keyed callers.
  const limiter = env[QUOTAS[caller.limits].binding];
  const rate = yield* storage(() => limiter.limit({ key: caller.bucket }));
  if (!rate.success) return { ...base, status: 429, error: 'rate_limited' };
  const deny = yield* denied(env, addressChecked ? [caller.bucket] : [caller.bucket, address]);
  if (deny === true) return { ...base, status: 403, error: 'denied' };
  return deny === 'unknown' ? { ...base, status: 200, denyListUnchecked: true } : { ...base, status: 200 };
});
/** Default upload duration at or above which an authenticated JSON POST runs post-upload credential recheck. */
export const DEFAULT_RECHECK_THRESHOLD_MS = 1_000;
/** Upload duration threshold in milliseconds, falling back to the default when unset or invalid. */
export const recheckThreshold = (env: Env): number => {
  const raw = env.RECHECK_THRESHOLD_MS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_RECHECK_THRESHOLD_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_RECHECK_THRESHOLD_MS;
};
/** An admitted caller's credential, checked again once a slow upload has arrived, so a grant withdrawn or a key
 *  revoked while the body came in is refused before any tool runs. Only the credential is rechecked: the minute
 *  rate, deny list and address classification were settled on admission, and spending the rate again would charge
 *  the caller twice. */
export const recheck = Effect.fn('recheck')(function* (request: Request, env: Env, admitted: AuthDecision, waitUntil?: WaitUntil): Effect.fn.Return<AuthDecision, StorageError | AuthUnavailable> {
  const header = request.headers.get('Authorization');
  if (header === null) return admitted;
  const credential = yield* credentialBucket(env, header, { address: admitted.address, addressLimits: admitted.addressLimits }, false, waitUntil);
  const base = { caller: admitted.caller, address: admitted.address, addressLimits: admitted.addressLimits };
  if ('status' in credential) return { ...base, ...credential };
  return credential.bucket === admitted.caller.bucket ? admitted : { ...base, ...invalid };
});
