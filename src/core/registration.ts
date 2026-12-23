import { DateTime, Effect, Schema } from 'effect';
import { SITE_URL, TIERS, type Env } from '../env';
import { escapeHtml } from '../html';
import { readUpTo } from './body';
import { anonymousBucket } from './ip';
import { checkIpDenied, CorruptRecord, generateKey, hashKey, storage, writeKey, type KeyRecord, type StorageError } from './keys';
import { QuotaUnavailable } from './limits';
import type { RegistrationVerdict } from './quota';
import { EMAIL_PATTERN } from './shared';

const length = (min: number, max: number) => Schema.String.check(Schema.isMinLength(min), Schema.isMaxLength(max));
const KeyHash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const EmailKeyValue = Schema.Union([KeyHash, Schema.fromJsonString(Schema.Array(KeyHash))]);
const readEmailHashes = Effect.fn('readEmailHashes')(function* (env: Env, key: string) {
  const raw = yield* storage(() => env.MCP_KEYS.get(key));
  if (raw === null) return [] as readonly string[];
  const parsed = yield* Schema.decodeUnknownEffect(EmailKeyValue)(raw).pipe(
    Effect.mapError(() => new CorruptRecord({ key })),
  );
  return typeof parsed === 'string' ? [parsed] : parsed;
});
const Registration = Schema.Struct({
  name: length(2, 80),
  email: length(3, 254).check(Schema.isPattern(EMAIL_PATTERN)),
  org: length(0, 200), use: length(10, 500), terms: Schema.Literal(true),
});
export class RegistrationError extends Schema.TaggedError<RegistrationError>()('RegistrationError', {
  status: Schema.Number, message: Schema.String,
}) {}
const SEND_FAILED = 'Could not send, try again later.';
const UNAVAILABLE = 'Registration is temporarily unavailable, try again later.';
const CROSS_ORIGIN = 'Cross-origin registration requests are not allowed.';
const TOO_MANY = 'Too many registrations. Please check your inbox for a key we have already sent, or try again in an hour.';
const MAX_FORM_BYTES = 16_384;
const REGISTRATION_WINDOW_MS = 3_600_000;
const REGISTRATION_IP_LIMIT = 5;
const REGISTRATION_EMAIL_LIMIT = 3;
const tooLarge = () => new RegistrationError({ status: 413, message: 'The registration form is too large.' });
/** Read the form up to a byte cap, so a chunked request without Content-Length is bounded as well. */
const readBounded = (request: Request, max: number) => readUpTo(request.body, max).pipe(
  Effect.mapError(error => error._tag === 'BodyTooLarge' ? tooLarge() : new RegistrationError({ status: 400, message: 'Could not read the registration form.' })),
);
const sendFailed = () => new RegistrationError({ status: 500, message: SEND_FAILED });

/** Require a matching Origin header, or Sec-Fetch-Site: same-origin when Origin is absent or null. */
const verifyOrigin = Effect.fn('verifyOrigin')(function* (request: Request, env: Env) {
  const allowed = yield* Effect.sync(() => {
    let expected: string;
    try {
      expected = new URL(env.PUBLIC_ORIGIN).origin;
    } catch {
      return false;
    }
    const secFetchSite = request.headers.get('Sec-Fetch-Site')?.trim().toLowerCase() ?? null;
    if (secFetchSite !== null && secFetchSite !== 'same-origin') return false;
    const origin = request.headers.get('Origin');
    if (origin !== null && origin !== 'null') return origin === expected;
    return secFetchSite === 'same-origin';
  });
  if (!allowed) return yield* new RegistrationError({ status: 403, message: CROSS_ORIGIN });
});

const consumeRegistrationLimit = Effect.fn('consumeRegistrationLimit')(function* (
  env: Env, bucket: string, windowMs: number, limit: number,
): Effect.fn.Return<RegistrationVerdict, QuotaUnavailable> {
  return yield* Effect.tryPromise({
    try: async (): Promise<RegistrationVerdict> => await env.QUOTA.getByName(bucket).consumeRegistration(windowMs, limit),
    catch: () => new QuotaUnavailable({}),
  });
});

const sendKey = Effect.fn('sendKey')(function* (env: Env, email: string, key: string) {
  const endpoint = `${env.PUBLIC_ORIGIN}/mcp`;
  const cursor = JSON.stringify({ mcpServers: { comparethecloud: {
    url: endpoint, headers: { Authorization: `Bearer ${key}` },
  } } }, null, 2);
  const text = `Your Compare the Cloud MCP key: ${key}\n\nEndpoint: ${endpoint}\n\nClaude Code:\nclaude mcp add --transport http comparethecloud ${endpoint} --header "Authorization: Bearer ${key}"\n\nCursor JSON (.cursor/mcp.json), also suitable for clients accepting MCP JSON configuration:\n${cursor}\n\nCodex CLI:\ncodex mcp add comparethecloud --url ${endpoint} --bearer-token-env-var CTC_MCP_KEY\nSet CTC_MCP_KEY to your key in your shell environment.\n\nLimit: ${TIERS.registered.limit} requests/min. Keep your key private.\nHelp: ${SITE_URL}/contact`;
  const response = yield* Effect.tryPromise({
    try: () => fetch('https://api.resend.com/emails', {
      method: 'POST', signal: AbortSignal.timeout(10_000), redirect: 'manual',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.RESEND_FROM, to: [email], subject: 'Your Compare the Cloud MCP key',
        text, html: `<html lang="en-GB"><body style="font-family:system-ui;color:#0F172A;background:#FFFFFF"><h1>Your Compare the Cloud MCP key</h1><pre style="white-space:pre-wrap;overflow-wrap:anywhere">${escapeHtml(text)}</pre></body></html>`,
      }),
    }),
    catch: () => sendFailed(),
  });
  if (!response.ok) {
    const detail = yield* Effect.tryPromise({ try: () => response.text(), catch: () => sendFailed() });
    console.error('resend_failed', response.status, detail.slice(0, 300));
    return yield* sendFailed();
  }
});

export const register = Effect.fn('register')(function* (request: Request, env: Env) {
  yield* verifyOrigin(request, env);
  if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('application/x-www-form-urlencoded')) {
    return yield* new RegistrationError({ status: 415, message: 'Please submit the registration form.' });
  }
  if (Number(request.headers.get('Content-Length') ?? 0) > MAX_FORM_BYTES) return yield* tooLarge();
  const raw = yield* readBounded(request, MAX_FORM_BYTES);
  const form = new URLSearchParams(raw);
  if (form.get('website')) return { status: 200, sent: true };
  const details = yield* Schema.decodeUnknownEffect(Registration)({
    name: (form.get('name') ?? '').trim(), email: (form.get('email') ?? '').trim().toLowerCase(),
    org: (form.get('org') ?? '').trim(), use: (form.get('use') ?? '').trim(), terms: form.has('terms'),
  }).pipe(Effect.mapError(() => new RegistrationError({
    status: 400, message: 'Enter a name (2–80 characters), a valid work email and your intended use (10–500 characters), and agree to the terms and privacy policy.',
  })));
  // Per IPv4 address or IPv6 /64, checked against the deny list and serialised in QuotaCounter so concurrent callers cannot overspend.
  const address = anonymousBucket(request.headers.get('CF-Connecting-IP'));
  const ipStatus = yield* checkIpDenied(env, address);
  if (ipStatus === 'denied') {
    return yield* new RegistrationError({ status: 403, message: 'Access from this network is not permitted.' });
  }
  if (ipStatus === 'unavailable') {
    return yield* new RegistrationError({ status: 503, message: UNAVAILABLE });
  }
  const ipVerdict = yield* consumeRegistrationLimit(env, `reg:${address}`, REGISTRATION_WINDOW_MS, REGISTRATION_IP_LIMIT);
  if (!ipVerdict.ok) return yield* new RegistrationError({ status: 429, message: TOO_MANY });
  const emailHash = yield* hashKey(details.email);
  const emailVerdict = yield* consumeRegistrationLimit(env, `reg:email:${emailHash}`, REGISTRATION_WINDOW_MS, REGISTRATION_EMAIL_LIMIT);
  if (!emailVerdict.ok) return yield* new RegistrationError({ status: 429, message: TOO_MANY });
  const clock = yield* DateTime.now;
  // Re-registering issues an additional key and leaves earlier keys active: the form proves nothing about
  // who owns the address, so revoking here would let anyone lock a user out. Revocation is operator-only,
  // and email:<email> keeps every issued hash so revocation can disable them all.
  const emailKey = `email:${details.email}`;
  const existingHashes = yield* readEmailHashes(env, emailKey);
  const key = yield* generateKey;
  const hash = yield* hashKey(key);
  const createdAt = DateTime.formatIso(clock);
  const record: KeyRecord = { name: details.name, email: details.email, org: details.org, use: details.use,
    createdAt, tier: 'registered', status: 'active' };
  const hashes = existingHashes.includes(hash) ? existingHashes : [...existingHashes, hash];
  yield* writeKey(env, hash, record);
  yield* storage(() => env.MCP_KEYS.put(emailKey, JSON.stringify(hashes))).pipe(
    Effect.andThen(sendKey(env, details.email, key)),
    Effect.catch(error => writeKey(env, hash, { ...record, status: 'revoked' }).pipe(
      Effect.andThen(Effect.fail(error)),
    )),
  );
  return { status: 200, sent: true };
});

export const registerSafely = Effect.fn('registerSafely')(function* (request: Request, env: Env) {
  return yield* register(request, env).pipe(
    Effect.catch((error: RegistrationError | QuotaUnavailable | CorruptRecord | StorageError) => {
      if (error._tag === 'RegistrationError') return Effect.succeed({ status: error.status, sent: false, message: error.message });
      console.error('register_failed', error._tag, error._tag === 'CorruptRecord' ? error.key : '');
      if (error._tag === 'CorruptRecord' || error._tag === 'QuotaUnavailable') {
        return Effect.succeed({ status: 503, sent: false, message: UNAVAILABLE });
      }
      return Effect.succeed({ status: 500, sent: false, message: SEND_FAILED });
    }),
    Effect.catchCause(() => Effect.succeed({ status: 500, sent: false, message: SEND_FAILED })),
  );
});
