import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CONTENT_TYPES, EMAIL_PATTERN, sha256Hex } from '../src/core/shared';
import { isValidKnowledgeId } from '../src/core/tool-input';

describe('shared helpers', () => {
  it('computes lowercase SHA-256 hex digests', async () => {
    expect(await sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(await sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('exports the expected editorial content types', () => {
    expect(CONTENT_TYPES).toEqual(['article', 'news', 'opinion']);
  });

  it('validates knowledge IDs and rejects dot segments', () => {
    expect(isValidKnowledgeId('provider:acme-cloud')).toBe(true);
    expect(isValidKnowledgeId('article:my-slug')).toBe(true);
    expect(isValidKnowledgeId('news:breaking-story')).toBe(true);
    expect(isValidKnowledgeId('opinion:viewpoint')).toBe(true);
    expect(isValidKnowledgeId('provider:.')).toBe(false);
    expect(isValidKnowledgeId('article:..')).toBe(false);
    expect(isValidKnowledgeId('provider:a/b')).toBe(false);
    expect(isValidKnowledgeId('unknown:slug')).toBe(false);
  });

  it('keeps scripts/revoke-key.mjs email regex aligned with EMAIL_PATTERN', () => {
    const script = readFileSync(resolve(process.cwd(), 'scripts/revoke-key.mjs'), 'utf8');
    const match = /!\/(.+?)\/\.test\(email\)/.exec(script);
    expect(match?.[1]).toBe(EMAIL_PATTERN.source);
  });
});
