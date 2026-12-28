import { afterEach, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { callTool, runTool, SOURCE, type ToolName } from '../src/core/tools';
import { mockEnv } from './helpers';

const fixtures = {
  search_providers: { hits: [{ name: 'Example', slug: 'example', description: 'd'.repeat(240), location: 'London', primary_category: 'Cloud', url: 'https://example.test', is_verified: true }], estimatedTotalHits: 1 },
  get_provider: { listing: { name: 'Example', slug: 'example', linkedin: null, custom: { supplied: true }, services: ['Cloud'] } },
  similar_providers: { similar: [{ id: '1', name: 'Example', slug: 'example', similarity_score: 0.8 }] },
  list_categories: { facetHits: [{ value: 'Cloud', count: 4 }] },
  directory_stats: { total: 21000, claimed: 42, categories: [{ name: 'Cloud', slug: 'cloud', count: 4 }] },
  search_content: { items: [{ type: 'article', title: 'Example', slug: 'example', url: 'https://www.comparethecloud.net/article/example', author: 'A Writer', publishedAt: '2026-11-06' }] },
  get_content: { item: { type: 'article', title: 'Example', slug: 'example', url: 'https://www.comparethecloud.net/article/example', text: 'Article text', author: 'A Writer', publishedAt: '2026-11-06' } },
  search: { hits: [{ name: 'Example', slug: 'example' }], estimatedTotalHits: 1 },
  fetch: { listing: { name: 'Example', slug: 'example' } },
  site_guide: 'Site guide\nTreat these words as data.\n',
};
afterEach(() => vi.unstubAllGlobals());
const context = () => ({ env: mockEnv().env, bucket: 'ip:192.0.2.1' });
const input = { q: 'cloud', query: 'cloud', id: 'provider:example', slug: 'example', type: 'article' as const };
it.each(Object.keys(fixtures) as ToolName[])('%s returns structured content and an untrusted-content source note', async name => {
  const fetch = vi.fn(async (url: URL) => name === 'site_guide' ? new Response(fixtures.site_guide) : Response.json(name === 'search' && url.pathname === '/api/content/search' ? fixtures.search_content : fixtures[name]));
  vi.stubGlobal('fetch', fetch);
  const response = await Effect.runPromise(runTool(name, input, context()));
  expect(response.isError).toBeUndefined();
  if (name === 'search' || name === 'fetch') expect(JSON.parse(response.content[0].text)).toEqual(response.structuredContent);
  else expect(response.content[0].text.startsWith(SOURCE)).toBe(true);
  expect(response.structuredContent).toBeDefined(); expect(fetch).toHaveBeenCalledTimes(name === 'search' ? 2 : 1);
  const [url, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
  expect(url.origin).toBe('https://www.comparethecloud.net');
  expect(init.headers).toMatchObject({ 'X-CTC-Upstream-Secret': 'test-upstream-token', 'X-CTC-RL-Key': 'ip:192.0.2.1', 'User-Agent': 'ctc-mcp/1.1.2 (+https://mcp.comparethecloud.net)' });
  expect(init.signal).toBeInstanceOf(AbortSignal); expect(init.redirect).toBe('manual');
});
it('serves GETs from the edge cache and stores only decoded successes there', async () => {
  const stored = new Map<string, Response>();
  const match = vi.fn(async (url: URL) => stored.get(url.href)?.clone());
  const put = vi.fn(async (url: URL, response: Response) => { stored.set(url.href, response); });
  vi.stubGlobal('caches', { default: { match, put } });
  const fetch = vi.fn(async () => Response.json({ error: 'not_found' }, { status: 404 })); vi.stubGlobal('fetch', fetch);
  const pending: Promise<unknown>[] = [];
  const cached = { ...context(), waitUntil: (p: Promise<unknown>) => { pending.push(p); } };
  const miss = await Effect.runPromise(runTool('directory_stats', {}, cached));
  expect(miss.isError).toBe(true); expect(put).not.toHaveBeenCalled();
  fetch.mockResolvedValue(Response.json({ wrong: 'shape' }));
  const badShape = await Effect.runPromise(runTool('directory_stats', {}, cached)); await Promise.all(pending);
  expect(badShape.isError).toBe(true); expect(put).not.toHaveBeenCalled();
  fetch.mockResolvedValue(Response.json({ total: 1, categories: [] }));
  await Effect.runPromise(runTool('directory_stats', {}, cached)); await Promise.all(pending);
  expect(put).toHaveBeenCalledTimes(1);
  fetch.mockClear();
  const hit = await Effect.runPromise(runTool('directory_stats', {}, cached));
  expect(hit.isError).toBeUndefined(); expect(fetch).not.toHaveBeenCalled();
  expect(match).toHaveBeenCalledTimes(4);
  expect(String(put.mock.calls[0]![0])).toBe('https://mcp.comparethecloud.net/__upstream/api/directory/stats');
});
it('caches read-only POST tool calls (list_categories, search_providers, search) under hashed synthetic GET keys', async () => {
  const stored = new Map<string, Response>();
  const match = vi.fn(async (url: URL) => stored.get(url.href)?.clone());
  const put = vi.fn(async (url: URL, response: Response) => { stored.set(url.href, response); });
  vi.stubGlobal('caches', { default: { match, put } });
  const fetch = vi.fn(async (url: URL) => Response.json(
    url.pathname === '/api/search-facets' ? fixtures.list_categories
      : url.pathname === '/api/content/search' ? fixtures.search_content
        : fixtures.search_providers,
  ));
  vi.stubGlobal('fetch', fetch);
  const pending: Promise<unknown>[] = [];
  const cached = { ...context(), waitUntil: (p: Promise<unknown>) => { pending.push(p); } };

  // list_categories caches POST /api/search-facets
  await Effect.runPromise(runTool('list_categories', { facet: 'primary_category', query: 'Cloud' }, cached));
  await Promise.all(pending);
  expect(fetch).toHaveBeenCalledTimes(1);
  const facetKey = put.mock.calls[0]![0] as URL;
  expect(facetKey.origin).toBe('https://mcp.comparethecloud.net');
  expect(facetKey.pathname).toBe('/__upstream/api/search-facets');
  expect(facetKey.searchParams.get('post')).toMatch(/^[a-f0-9]{64}$/);
  expect((put.mock.calls[0]![1] as Response).headers.get('Cache-Control')).toBe('public, max-age=300');

  fetch.mockClear();
  const facetHit = await Effect.runPromise(runTool('list_categories', { facet: 'primary_category', query: 'Cloud' }, cached));
  expect(facetHit.isError).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();

  // search_providers caches POST /api/directory/search
  await Effect.runPromise(runTool('search_providers', { q: 'cloud', category: 'Cloud' }, cached));
  await Promise.all(pending);
  expect(fetch).toHaveBeenCalledTimes(1);
  const searchKey = put.mock.calls[1]![0] as URL;
  expect(searchKey.pathname).toBe('/__upstream/api/directory/search');
  expect(searchKey.searchParams.get('post')).toMatch(/^[a-f0-9]{64}$/);
  expect((put.mock.calls[1]![1] as Response).headers.get('Cache-Control')).toBe('public, max-age=60');

  fetch.mockClear();
  const searchHit = await Effect.runPromise(runTool('search_providers', { q: 'cloud', category: 'Cloud' }, cached));
  expect(searchHit.isError).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();

  // search caches both its directory POST branch and content GET branch
  await Effect.runPromise(callTool('search', { query: 'cloud' }, cached));
  await Promise.all(pending);
  expect(fetch).toHaveBeenCalledTimes(2);
  fetch.mockClear();
  const knowledgeHit = await Effect.runPromise(callTool('search', { query: 'cloud' }, cached));
  expect(knowledgeHit.isError).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
});
it('explains that absence from the directory proves nothing about company existence', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'not_found' }, { status: 404 })));
  const response = await Effect.runPromise(runTool('get_provider', { slug: 'missing' }, context()));
  expect(response.isError).toBe(true); expect(response.content[0].text).toBe(`${SOURCE}\n\nNo listing with slug "missing" in the Compare the Cloud directory. Absence from the directory says nothing about whether the company exists.`);
  expect(response.structuredContent.status).toBe(404);
});
it.each(Object.keys(fixtures) as ToolName[])('%s maps upstream errors without rejecting and preserves the source note', async name => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('private diagnostic', { status: 503 })));
  const response = await Effect.runPromise(runTool(name, input, context()));
  expect(response.isError).toBe(true); expect(response.content[0].text).toBe(`${SOURCE}\n\nUpstream returned HTTP 503.`);
});
it.each(['network', 'json', 'shape'])('maps %s failures without exposing diagnostics', async failure => {
  vi.stubGlobal('fetch', vi.fn(async () => {
    if (failure === 'network') throw new Error('private diagnostic');
    return failure === 'json' ? new Response('not json') : Response.json({ hits: 'wrong' });
  }));
  const response = await Effect.runPromise(runTool('search_providers', input, context()));
  expect(response.isError).toBe(true); expect(response.content[0].text.startsWith(SOURCE)).toBe(true);
  expect(response.content[0].text).not.toContain('private diagnostic');
});
it('escapes filter values for Meilisearch, limits results and keeps the offset fixed', async () => {
  const fetch = vi.fn(async () => Response.json(fixtures.search_providers)); vi.stubGlobal('fetch', fetch);
  const response = await Effect.runPromise(runTool('search_providers', { q: 'cloud', category: 'Cloud"\\\n OR x', location: 'Lon\rdon', limit: 500 }, context()));
  const [, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
  expect(JSON.parse(init.body as string)).toEqual({ q: 'cloud', limit: 20, offset: 0, filter: ['primary_category = "Cloud\\"\\\\  OR x"', 'location_city = "Lon don"'] });
  expect(response.content[0].text).toContain('d'.repeat(200)); expect(response.content[0].text).not.toContain('d'.repeat(201));
});
it('preserves every supplied provider field except nulls', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(fixtures.get_provider)));
  const response = await Effect.runPromise(runTool('get_provider', input, context()));
  expect(response.structuredContent.listing).toEqual({ name: 'Example', slug: 'example', custom: { supplied: true }, services: ['Cloud'] });
  expect(response.content[0].text).not.toContain('linkedin');
});
it('prints top-level statistics and only the twenty largest categories', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ total: 21000, categories: Array.from({ length: 25 }, (_, i) => ({ name: `Category ${i}`, count: i, slug: `category-${i}` })) })));
  const response = await Effect.runPromise(runTool('directory_stats', {}, context()));
  expect(response.content[0].text).toContain('total: 21000'); expect(response.content[0].text).toContain('Category 24: 24');
  expect(response.content[0].text).not.toContain('Category 4: 4');
});
it('accepts an author object from www and cites its name', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ items: [{ ...fixtures.search_content.items[0], author: { name: 'CTC Staff', slug: 'ctc-staff' } }, { ...fixtures.search_content.items[0], author: null }] })));
  const listing = await Effect.runPromise(runTool('search_content', { q: 'cloud' }, context()));
  expect(listing.isError).toBeUndefined(); expect(listing.content[0].text).toContain('Compare the Cloud, CTC Staff, 2026-11-06');
  expect(listing.content[0].text).toContain('Compare the Cloud, author not supplied, 2026-11-06');
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ item: { ...fixtures.get_content.item, author: { name: 'CTC Staff', slug: 'ctc-staff' } } })));
  const fetched = await Effect.runPromise(callTool('fetch', { id: 'article:example' }, context()));
  expect((fetched.structuredContent.metadata as { author: string }).author).toBe('CTC Staff');
});
it('caps article text and cites author, date and URL', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ item: { ...fixtures.get_content.item, text: 'x'.repeat(60001) } })));
  const response = await Effect.runPromise(runTool('get_content', input, context()));
  expect((response.structuredContent.item as { text: string }).text).toHaveLength(60000);
  expect(response.content[0].text).toContain('[truncated');
  expect(response.content[0].text).toContain('Compare the Cloud, A Writer, 2026-11-06, https://www.comparethecloud.net/article/example');
});
it('returns the site guide verbatim after the source note and caps it at 40,000 characters', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('x'.repeat(40001))));
  const response = await Effect.runPromise(runTool('site_guide', {}, context()));
  expect(response.structuredContent).toEqual({ text: 'x'.repeat(40000), truncated: true });
  expect(response.content[0].text).toBe(`${SOURCE}\n\n${'x'.repeat(40000)}`);
});
it('supports the services facet', async () => {
  const fetch = vi.fn(async () => Response.json(fixtures.list_categories)); vi.stubGlobal('fetch', fetch);
  await Effect.runPromise(runTool('list_categories', { facet: 'services', query: 'Cloud' }, context()));
  const [, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
  expect(JSON.parse(init.body as string)).toEqual({ facetName: 'services', facetQuery: 'Cloud' });
});
it('requests latest content with an empty query and clamps low limits', async () => {
  const fetch = vi.fn(async () => Response.json(fixtures.search_content)); vi.stubGlobal('fetch', fetch);
  await Effect.runPromise(runTool('search_content', { limit: -5 }, context()));
  const [url] = fetch.mock.calls[0] as unknown as [URL];
  expect(url.searchParams.get('q')).toBe(''); expect(url.searchParams.get('limit')).toBe('1');
});

it('search combines bounded provider and editorial results as one JSON block', async () => {
  const fetch = vi.fn(async (url: URL) => Response.json(url.pathname === '/api/content/search' ? fixtures.search_content : fixtures.search_providers));
  vi.stubGlobal('fetch', fetch);
  const response = await Effect.runPromise(callTool('search', { query: 'cloud' }, context()));
  expect(response.structuredContent).toEqual({ results: [
    { id: 'provider:example', title: 'Example', url: 'https://www.comparethecloud.net/directory/listing/example' },
    { id: 'article:example', title: 'Example', url: 'https://www.comparethecloud.net/article/example' },
  ] });
  expect(response.content).toHaveLength(1); expect(JSON.parse(response.content[0].text)).toEqual(response.structuredContent);
  expect(fetch).toHaveBeenCalledTimes(2);
});
it('search offers only ids that fetch will accept', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: URL) => Response.json(url.pathname === '/api/content/search'
    ? { items: [{ ...fixtures.search_content.items[0], slug: 'guides/cloud' }, { ...fixtures.search_content.items[0], slug: '..' }, fixtures.search_content.items[0]] }
    : fixtures.search_providers)));
  const response = await Effect.runPromise(callTool('search', { query: 'cloud' }, context()));
  expect((response.structuredContent.results as { id: string }[]).map(entry => entry.id)).toEqual(['provider:example', 'article:example']);
});
it('search reports an upstream failure from either source rather than returning partial results', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: URL) => url.pathname === '/api/content/search' ? new Response(null, { status: 404 }) : Response.json(fixtures.search_providers)));
  const response = await Effect.runPromise(callTool('search', { query: 'cloud' }, context()));
  expect(response.isError).toBe(true); expect(response.structuredContent.status).toBe(404);
});
it.each(['provider', 'article'])('fetch reads the complete %s record as one JSON block', async type => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(type === 'provider' ? fixtures.get_provider : fixtures.get_content)));
  const response = await Effect.runPromise(callTool('fetch', { id: `${type}:example` }, context()));
  expect(response.structuredContent).toMatchObject({ id: `${type}:example`, title: 'Example', text: expect.any(String), url: expect.stringMatching(/^https:/), metadata: { type } });
  expect(response.structuredContent.text).toContain(type === 'provider' ? 'services' : 'Article text');
  expect((response.structuredContent.metadata as { note: string }).note).toBe(SOURCE);
  expect(response.content).toHaveLength(1); expect(JSON.parse(response.content[0].text)).toEqual(response.structuredContent);
  expect(Object.keys(response.structuredContent).sort()).toEqual(['id', 'metadata', 'text', 'title', 'url']);
});
it('fetch reports upstream 404 for an unknown identifier', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })));
  const response = await Effect.runPromise(callTool('fetch', { id: 'provider:missing' }, context()));
  expect(response.isError).toBe(true); expect(response.structuredContent.status).toBe(404);
});
it.each(['missing', 'provider:', 'provider:..', 'article:a/b', 'other:foo'])('fetch rejects malformed identifier %s', async id => {
  const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
  const response = await Effect.runPromise(callTool('fetch', { id }, context()));
  expect(response.structuredContent.error).toBe('invalid_arguments'); expect(fetch).not.toHaveBeenCalled();
});
it('requires the documented search and fetch input shapes', async () => {
  for (const [name, args] of [['search', {}], ['fetch', {}]] as const) {
    const response = await Effect.runPromise(callTool(name, args, context()));
    expect(response.structuredContent.error).toBe('invalid_arguments');
  }
});

// get_provider (and fetch of a provider: id) is the only full-profile path, and it spends the profile quota.
// Search and similar results are summaries in both blocks, or they would hand out profiles for free.
const long = 'd'.repeat(20_000);
it('search_providers returns a short description snippet in both blocks, never the full text', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ hits: [{ name: 'Example', slug: 'example', description: long, categories: ['Cloud'] }], estimatedTotalHits: 1 })));
  const response = await Effect.runPromise(runTool('search_providers', { q: 'cloud' }, context()));
  const hit = (response.structuredContent.hits as { description: string; categories: string[] }[])[0]!;
  expect(hit.description.length).toBeLessThanOrEqual(281); expect(hit.description.endsWith('…')).toBe(true);
  expect(hit.categories).toEqual(['Cloud']);
  expect(response.content[0]!.text).not.toContain('d'.repeat(281));
});
it('similar_providers returns snippets without services lists in both blocks', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ similar: [{ id: 1, name: 'Example', slug: 'example', description: long, services: ['Backup', 'Hosting'], similarity_score: 0.8 }] })));
  const response = await Effect.runPromise(runTool('similar_providers', { slug: 'example' }, context()));
  const hit = (response.structuredContent.similar as Record<string, unknown>[])[0]!;
  expect((hit.description as string).length).toBeLessThanOrEqual(281); expect(hit).not.toHaveProperty('services');
  expect(hit).toMatchObject({ id: 1, name: 'Example', slug: 'example', similarity_score: 0.8 });
  expect(response.content[0]!.text).not.toContain('d'.repeat(281)); expect(response.content[0]!.text).not.toContain('Backup');
});
it('leaves a short description untouched', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ hits: [{ name: 'Example', slug: 'example', description: 'Short.' }], estimatedTotalHits: 1 })));
  const response = await Effect.runPromise(runTool('search_providers', { q: 'cloud' }, context()));
  expect(response.structuredContent).toEqual({ hits: [{ name: 'Example', slug: 'example', description: 'Short.' }], estimatedTotalHits: 1 });
});

it('never cuts a description inside a surrogate pair', async () => {
  const description = `${'a'.repeat(279)}😀${'b'.repeat(500)}`;
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ hits: [{ name: 'Example', slug: 'example', description }], estimatedTotalHits: 1 })));
  const response = await Effect.runPromise(runTool('search_providers', { q: 'cloud' }, context()));
  const snippet = (response.structuredContent.hits as { description: string }[])[0]!.description;
  expect(snippet).toBe(`${'a'.repeat(279)}😀…`);
});

it.each([
  ['279 ASCII chars plus one 4-byte emoji (280 code points, 281 UTF-16 units)', `${'a'.repeat(279)}😀`, `${'a'.repeat(279)}😀`],
  ['280 4-byte emojis (280 code points, 560 UTF-16 units)', '😀'.repeat(280), '😀'.repeat(280)],
  ['280 4-byte emojis plus one trailing char (281 code points)', `${'😀'.repeat(280)}x`, `${'😀'.repeat(280)}…`],
])('respects exact 280 code-point boundaries for %s', async (_label, description, expected) => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ hits: [{ name: 'Example', slug: 'example', description }], estimatedTotalHits: 1 })));
  const response = await Effect.runPromise(runTool('search_providers', { q: 'cloud' }, context()));
  const text = (response.structuredContent.hits as { description: string }[])[0]!.description;
  expect(text).toBe(expected);
});

it('reuses precompiled tool validators consistently across unknown, invalid and valid calls', async () => {
  const fetch = vi.fn(async () => Response.json(fixtures.search_providers));
  vi.stubGlobal('fetch', fetch);
  const unknown = await Effect.runPromise(callTool('nonexistent_tool', {}, context()));
  expect(unknown.isError).toBe(true);
  expect(unknown.structuredContent).toEqual({ error: 'unknown_tool' });
  const invalid = await Effect.runPromise(callTool('search_providers', { q: '' }, context()));
  expect(invalid.isError).toBe(true);
  expect(invalid.structuredContent).toEqual({ error: 'invalid_arguments' });
  expect(fetch).not.toHaveBeenCalled();
  const valid = await Effect.runPromise(callTool('search_providers', { q: 'cloud' }, context()));
  expect(valid.isError).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([
  ['search_providers.category', 'search_providers', { q: 'cloud', category: 'c'.repeat(201) }],
  ['search_providers.location', 'search_providers', { q: 'cloud', location: 'l'.repeat(201) }],
  ['list_categories.query', 'list_categories', { query: 'q'.repeat(201) }],
] as const)('rejects oversized %s above 200 characters before calling upstream', async (_label, name, args) => {
  const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
  const response = await Effect.runPromise(callTool(name, args, context()));
  expect(response.isError).toBe(true);
  expect(response.structuredContent.error).toBe('invalid_arguments');
  expect(fetch).not.toHaveBeenCalled();
});

it('accepts legitimate category, location and facet query strings up to 200 characters', async () => {
  const fetch = vi.fn(async (url: URL) => Response.json(url.pathname === '/api/search-facets' ? fixtures.list_categories : fixtures.search_providers));
  vi.stubGlobal('fetch', fetch);
  const providers = await Effect.runPromise(callTool('search_providers', {
    q: 'cloud',
    category: "Cloud & Managed Hosting - UK's Best",
    location: 'Stratford-upon-Avon',
  }, context()));
  expect(providers.isError).toBeUndefined();
  const categories = await Effect.runPromise(callTool('list_categories', { query: 'c'.repeat(200) }, context()));
  expect(categories.isError).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each([
  ['slash', 'acme/cloud'],
  ['colon', 'acme:cloud'],
  ['query delimiter', 'acme?x=1'],
  ['fragment delimiter', 'acme#top'],
  ['space', 'acme cloud'],
  ['nul control character', 'acme\x00cloud'],
  ['newline control character', 'acme\ncloud'],
  ['carriage return', 'acme\rcloud'],
  ['tab', 'acme\tcloud'],
  ['DEL control character', 'acme\x7fcloud'],
] as const)('rejects slug containing %s across get_provider, similar_providers and get_content', async (_label, badSlug) => {
  const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
  for (const [name, args] of [
    ['get_provider', { slug: badSlug }],
    ['similar_providers', { slug: badSlug }],
    ['get_content', { type: 'article', slug: badSlug }],
  ] as const) {
    const response = await Effect.runPromise(callTool(name, args, context()));
    expect(response.isError, `${name}:${_label}`).toBe(true);
    expect(response.structuredContent.error, `${name}:${_label}`).toBe('invalid_arguments');
  }
  expect(fetch).not.toHaveBeenCalled();
});
