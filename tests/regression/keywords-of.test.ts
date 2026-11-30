import { describe, expect, it } from 'vitest';
import { keywordsOf } from '@/lib/text-chunks';

// Regression repro for lib/text-chunks.ts keywordsOf (the keyword half of
// hybrid search). The original-document regressions that used to live beside
// it went with the source-document fallback, which no longer exists.

describe('keywordsOf', () => {
  it('BUG-10: keeps Devanagari words whole (vowel signs are \\p{M}, not \\p{L})', () => {
    expect(keywordsOf('किसान सलाह')).toEqual(expect.arrayContaining(['किसान', 'सलाह']));
  });
});
