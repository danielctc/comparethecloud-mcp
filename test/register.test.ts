import { afterEach, describe, expect, it, vi } from 'vitest';
import { createExecutionContext } from './helpers';
import { Effect } from 'effect';
import worker from '../src/index';
import { hashKey } from '../src/core/keys';
import { mockEnv, registrationRequest } from './helpers';

afterEach(() => vi.unstubAllGlobals());
describe('registration', () => {
  it('returns the success page for a honeypot without touching KV or sending email', async () => {
    const { env, values, get, put } = mockEnv();
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    const response = await worker.fetch(registrationRequest({ website: 'https://example.test' }), env, createExecutionContext());
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('Check your email');
    expect(values.size).toBe(0); expect(get).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it('emails exactly once, stores only the hash, and never displays the key', async () => {
    const { env, values, put } = mockEnv();
    const fetch = vi.fn(async () => Response.json({ id: 'email-id' })); vi.stubGlobal('fetch', fetch);
    const response = await worker.fetch(registrationRequest({ email: 'Person@Example.test' }), env, createExecutionContext());
    expect(response.status).toBe(200); expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.resend.com/emails');
    const email = JSON.parse(init.body as string);
    const key = email.text.match(/ctc_[A-Za-z0-9]{40}/)[0];
    const hash = await Effect.runPromise(hashKey(key));
    expect(email.to).toEqual(['person@example.test']);
    expect(email.subject).toBe('Your Compare the Cloud MCP key');
    expect(email.text).toContain('600 requests/min'); expect(email.html).toContain(key);
    expect(JSON.parse(values.get('email:person@example.test')!)).toEqual([hash]);
    expect(JSON.parse(values.get(`key:${hash}`)!)).toMatchObject({ status: 'active', tier: 'registered', name: 'Test Person' });
    expect(JSON.stringify([...values])).not.toContain(key);
    expect(await response.text()).not.toContain(key);
    expect(put.mock.calls.find(([name]) => name.startsWith('reg:'))?.[2]).toMatchObject({ expirationTtl: 3600 });
  });
  it('refuses an oversized chunked form before reading it all', async () => {
    const { env, put } = mockEnv();
    const body = new ReadableStream<Uint8Array>({
      start(controller) { for (let i = 0; i < 20; i += 1) controller.enqueue(new TextEncoder().encode('a'.repeat(1024))); controller.close(); },
    });
    const request = new Request('https://mcp.comparethecloud.net/register', { method: 'POST', body, duplex: 'half',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'CF-Connecting-IP': '192.0.2.1' } } as RequestInit);
    const response = await worker.fetch(request, env, createExecutionContext());
    expect(response.status).toBe(413); expect(put).not.toHaveBeenCalled();
  });
  it('keeps the old key active and preserves every issued hash on re-registration', async () => {
    const { env, values } = mockEnv();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ id: 'email-id' })));
    await worker.fetch(registrationRequest(), env, createExecutionContext());
    const [oldHash] = JSON.parse(values.get('email:person@example.test')!) as string[];
    await worker.fetch(registrationRequest(), env, createExecutionContext());
    const hashes = JSON.parse(values.get('email:person@example.test')!) as string[];
    expect(hashes).toHaveLength(2);
    expect(new Set(hashes).size).toBe(2);
    expect(hashes[0]).toBe(oldHash);
    for (const hash of hashes) expect(JSON.parse(values.get(`key:${hash}`)!)).toMatchObject({ status: 'active' });
    expect([...values.keys()].filter(key => key.startsWith('key:'))).toHaveLength(2);
  });
  it('upgrades a legacy single-hash email record to a JSON array on re-registration', async () => {
    const { env, values } = mockEnv();
    const legacyHash = 'a'.repeat(64);
    values.set('email:person@example.test', legacyHash);
    values.set(`key:${legacyHash}`, JSON.stringify({
      name: 'Test Person', email: 'person@example.test', org: 'Example Ltd', use: 'Existing key',
      createdAt: '2026-11-06T12:00:00.000Z', tier: 'registered', status: 'active',
    }));
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ id: 'email-id' })));
    const response = await worker.fetch(registrationRequest(), env, createExecutionContext());
    expect(response.status).toBe(200);
    const hashes = JSON.parse(values.get('email:person@example.test')!) as string[];
    expect(hashes).toHaveLength(2);
    expect(hashes[0]).toBe(legacyHash);
    expect(hashes[1]).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.parse(values.get(`key:${hashes[1]}`)!)).toMatchObject({ status: 'active' });
  });
  it('saves the new hash on the email list before calling the email provider', async () => {
    const { env, values } = mockEnv();
    let hashesDuringSend: string[] | undefined;
    vi.stubGlobal('fetch', vi.fn(async () => {
      const stored = values.get('email:person@example.test');
      hashesDuringSend = stored ? JSON.parse(stored) as string[] : undefined;
      return Response.json({ id: 'email-id' });
    }));
    const response = await worker.fetch(registrationRequest(), env, createExecutionContext());
    expect(response.status).toBe(200);
    expect(hashesDuringSend).toHaveLength(1);
    expect(hashesDuringSend![0]).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.parse(values.get('email:person@example.test')!)).toEqual(hashesDuringSend);
  });
  it.each(['http', 'network'])('revokes a new key and keeps its hash on the email list after an email %s failure', async failure => {
    const { env, values } = mockEnv();
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (failure === 'network') throw new Error('email failed');
      return new Response('unavailable', { status: 503 });
    }));
    const response = await worker.fetch(registrationRequest(), env, createExecutionContext());
    expect(response.status).toBe(500); expect(await response.text()).toContain('Could not send, try again later');
    const keyEntries = [...values.entries()].filter(([name]) => name.startsWith('key:'));
    expect(keyEntries).toHaveLength(1);
    const failedHash = keyEntries[0]![0].slice('key:'.length);
    expect(JSON.parse(keyEntries[0]![1])).toMatchObject({ status: 'revoked' });
    expect(JSON.parse(values.get('email:person@example.test')!)).toEqual([failedHash]);
  });
  it('keeps the revoked hash on the email list when re-registration email delivery fails', async () => {
    const { env, values } = mockEnv();
    let shouldFail = false;
    vi.stubGlobal('fetch', vi.fn(async () => shouldFail ? new Response('unavailable', { status: 503 }) : Response.json({ id: 'email-id' })));
    expect((await worker.fetch(registrationRequest(), env, createExecutionContext())).status).toBe(200);
    const [firstHash] = JSON.parse(values.get('email:person@example.test')!) as string[];
    shouldFail = true;
    const failed = await worker.fetch(registrationRequest(), env, createExecutionContext());
    expect(failed.status).toBe(500);
    expect(JSON.parse(values.get(`key:${firstHash}`)!)).toMatchObject({ status: 'active' });
    const otherKey = [...values.entries()].find(([name]) => name.startsWith('key:') && name !== `key:${firstHash}`);
    expect(otherKey).toBeDefined();
    const failedHash = otherKey![0].slice('key:'.length);
    expect(JSON.parse(otherKey![1])).toMatchObject({ status: 'revoked' });
    expect(JSON.parse(values.get('email:person@example.test')!)).toEqual([firstHash, failedHash]);
  });
  it('revokes the new key and does not send email when saving the email list fails', async () => {
    const { env, values, put } = mockEnv();
    const basePut = put.getMockImplementation()!;
    put.mockImplementation(async (name, value, options) => {
      if (name === 'email:person@example.test') throw new Error('kv write failed');
      return basePut(name, value, options);
    });
    const fetch = vi.fn(async () => Response.json({ id: 'email-id' })); vi.stubGlobal('fetch', fetch);
    const response = await worker.fetch(registrationRequest(), env, createExecutionContext());
    expect(response.status).toBe(500);
    expect(fetch).not.toHaveBeenCalled();
    const keyEntries = [...values.entries()].filter(([name]) => name.startsWith('key:'));
    expect(keyEntries).toHaveLength(1);
    expect(JSON.parse(keyEntries[0]![1])).toMatchObject({ status: 'revoked' });
    expect(values.get('email:person@example.test')).toBeUndefined();
  });
  it('fails closed with 503 when an existing email hash record is corrupt', async () => {
    const { env, values } = mockEnv();
    values.set('email:person@example.test', 'corrupt-value');
    const fetch = vi.fn(async () => Response.json({ id: 'email-id' })); vi.stubGlobal('fetch', fetch);
    const response = await worker.fetch(registrationRequest(), env, createExecutionContext());
    expect(response.status).toBe(503);
    expect(fetch).not.toHaveBeenCalled();
    expect([...values.keys()].filter(name => name.startsWith('key:'))).toHaveLength(0);
  });
  it.each<Record<string, string>>([{ name: 'A' }, { name: 'a'.repeat(81) }, { email: 'bad' }, { use: 'short' }, { use: 'a'.repeat(501) }])('rejects invalid details %j', async details => {
    const { env, values } = mockEnv(); const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    const response = await worker.fetch(registrationRequest(details), env, createExecutionContext());
    expect(response.status).toBe(400); expect(values.size).toBe(0); expect(fetch).not.toHaveBeenCalled();
  });
  it('requires agreement to the terms', async () => {
    const { env } = mockEnv();
    const original = registrationRequest(); const form = new URLSearchParams(await original.text()); form.delete('terms');
    const request = new Request(original.url, { method: 'POST', headers: original.headers, body: form.toString() });
    expect((await worker.fetch(request, env, createExecutionContext())).status).toBe(400);
  });
  it('allows five registrations per IP then returns 429 without sending a sixth email', async () => {
    const { env } = mockEnv(); const fetch = vi.fn(async () => Response.json({ id: 'email-id' })); vi.stubGlobal('fetch', fetch);
    for (let i = 0; i < 5; i++) expect((await worker.fetch(registrationRequest(), env, createExecutionContext())).status).toBe(200);
    expect((await worker.fetch(registrationRequest(), env, createExecutionContext())).status).toBe(429);
    expect(fetch).toHaveBeenCalledTimes(5);
  });
  it('counts registrations per IPv6 /64, so rotating addresses inside one network buys nothing', async () => {
    const { env } = mockEnv(); vi.stubGlobal('fetch', vi.fn(async () => Response.json({ id: 'email-id' })));
    const from = (ip: string) => { const request = registrationRequest(); request.headers.set('CF-Connecting-IP', ip); return request; };
    for (let i = 1; i <= 5; i++) expect((await worker.fetch(from(`2001:db8:5:5::${i}`), env, createExecutionContext())).status).toBe(200);
    expect((await worker.fetch(from('2001:db8:5:5::99'), env, createExecutionContext())).status).toBe(429);
    expect((await worker.fetch(from('2001:db8:5:6::1'), env, createExecutionContext())).status).toBe(200);
  });
  it('accepts a fresh registration after the fixed window expires', async () => {
    const { env, values } = mockEnv();
    values.set('reg:192.0.2.1', JSON.stringify({ count: 5, expiresAt: 0 }));
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ id: 'email-id' })));
    expect((await worker.fetch(registrationRequest(), env, createExecutionContext())).status).toBe(200);
  });
  it('refuses a banned IPv4 address with 403 before reading reg:, writing keys, or emailing', async () => {
    const { env, values, get, put } = mockEnv();
    values.set('deny:ip:192.0.2.1', 'abuse ban');
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    const response = await worker.fetch(registrationRequest(), env, createExecutionContext());
    expect(response.status).toBe(403);
    expect(await response.text()).toContain('Access from this network is not permitted.');
    expect(get.mock.calls.map(([key]) => key)).toEqual(['deny:ip:192.0.2.1']);
    expect(put).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect([...values.keys()]).toEqual(['deny:ip:192.0.2.1']);
  });
  it('refuses a banned IPv6 /64 prefix with 403 without minting a key or emailing', async () => {
    const { env, values, put } = mockEnv();
    values.set('deny:ip:2001:db8:5:5::', 'abuse ban');
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    const request = registrationRequest();
    request.headers.set('CF-Connecting-IP', '2001:db8:5:5::42');
    const response = await worker.fetch(request, env, createExecutionContext());
    expect(response.status).toBe(403);
    expect(put).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it('fails closed with 503 when the KV deny list cannot be read', async () => {
    const { env, get, put } = mockEnv();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    get.mockRejectedValue(new Error('KV unavailable'));
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    const response = await worker.fetch(registrationRequest(), env, createExecutionContext());
    expect(response.status).toBe(503);
    expect(put).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith('deny_list_unavailable');
  });
});
