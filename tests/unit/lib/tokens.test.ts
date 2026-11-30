import { describe, expect, it } from 'vitest';
import { DENSE_CHARS_PER_TOKEN, estimateTokens, LATIN_CHARS_PER_TOKEN, truncateToTokens } from '@/lib/tokens';

describe('estimateTokens', () => {
  it('counts English at the Latin rate', () => {
    const text = 'a'.repeat(350);
    expect(estimateTokens(text)).toBe(Math.ceil(350 / LATIN_CHARS_PER_TOKEN));
    expect(estimateTokens('')).toBe(0);
  });

  it('counts Devanagari far denser than English, so Hindi budgets are not underestimated', () => {
    const hindi = 'किसान सलाह सेवा';
    const letters = hindi.replace(/\s/g, '').length;
    expect(estimateTokens(hindi)).toBe(Math.ceil(2 / LATIN_CHARS_PER_TOKEN + letters / DENSE_CHARS_PER_TOKEN));
    expect(estimateTokens(hindi)).toBeGreaterThan(estimateTokens('a'.repeat(hindi.length)));
  });

  it('counts digits and punctuation at the Latin rate', () => {
    expect(estimateTokens('1,234.56 — ok!')).toBe(Math.ceil(14 / LATIN_CHARS_PER_TOKEN));
  });
});

describe('truncateToTokens', () => {
  it('returns text within the limit unchanged', () => {
    expect(truncateToTokens('short text', 100)).toBe('short text');
  });

  it('cuts to the limit, at a paragraph end where one is near', () => {
    const text = `${'First paragraph words. '.repeat(10)}\n\n${'Second paragraph words. '.repeat(40)}`;
    const cut = truncateToTokens(text, 100);
    expect(estimateTokens(cut)).toBeLessThanOrEqual(100);
    expect(cut.endsWith('words.')).toBe(true);
    expect(cut.length).toBeGreaterThan(200);
  });

  it("is '' for a zero limit", () => {
    expect(truncateToTokens('anything', 0)).toBe('');
  });
});
