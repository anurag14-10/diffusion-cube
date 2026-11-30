import { describe, expect, it } from 'vitest';
import { bm25Rank, chunkText, documentChunks, documentSections, keywordsOf, rrfFuse, stem } from '@/lib/text-chunks';
import { EMBED_CHUNK_CHARS, EMBED_CHUNK_TOKENS, GTE_CHARS_PER_TOKEN } from '@/lib/retrieval-budgets';
import { chunkText as seedChunkText } from '@/lib/seed';

const DOC = `---
title: Maha
description: secret frontmatter
---

# MahaVISTAAR

Intro line.

## Section 1 — Pathway identity

Scale: 1.2 million farmers.

## Section 3 — Micro-innovations

**1. Sign an MoU**
- **Dimension:** Institution

## Source Trace

| src-01 · mou.pdf | Unit 1 | Primary |
`;

describe('documentChunks', () => {
  it('cuts the document by section, each passage headed by its section, without frontmatter or Source Trace', () => {
    const chunks = documentChunks(DOC);
    expect(chunks.map((c) => c.section)).toEqual(['MahaVISTAAR', 'Section 1 — Pathway identity', 'Section 3 — Micro-innovations']);
    expect(chunks.map((c) => c.chunk_index)).toEqual([0, 1, 2]);
    expect(chunks[1].text).toBe('Section 1 — Pathway identity\nScale: 1.2 million farmers.');
    const all = chunks.map((c) => c.text).join('\n');
    expect(all).not.toMatch(/secret frontmatter|mou\.pdf|Source Trace/);
  });

  it('splits a long section into passages that stay within the size, each keeping the heading', () => {
    const long = `## Section 2 — Gaps\n\n${'A gap sentence here. '.repeat(300)}`;
    const chunks = documentChunks(long, 800);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.text.startsWith('Section 2 — Gaps\n')).toBe(true);
      expect(c.text.length).toBeLessThanOrEqual(800);
    }
  });

  it('is empty for an empty document', () => {
    expect(documentChunks('---\ntitle: x\n---\n')).toEqual([]);
  });
});

describe('keywords', () => {
  it('drops stop words and duplicates', () => {
    expect(keywordsOf('Which telephony vendor did they choose for the vendor?')).toEqual(['telephony', 'vendor', 'choose']);
  });

  it('folds simple English suffixes, and leaves other scripts and short words alone', () => {
    expect(['farmers', 'selected', 'policies', 'searches', 'farming', 'process', 'status', 'किसानों', 'data'].map(stem)).toEqual([
      'farmer', 'select', 'policy', 'search', 'farm', 'process', 'status', 'किसानों', 'data',
    ]);
  });
});

describe('bm25Rank', () => {
  it('ranks passages sharing the rarer question words first, and leaves out ones sharing none', () => {
    const passages = [
      'The vendor was late with the invoice.',
      'They chose a telephony vendor after a pilot.',
      'Nothing relevant here.',
      'The vendor, the vendor, the vendor.',
    ];
    const ranked = bm25Rank(passages, 'Which telephony vendor did they choose?');
    expect(ranked[0].index).toBe(1);
    expect(ranked.map((r) => r.index)).not.toContain(2);
  });

  it('matches across plural and tense ("farmers" meets "farmer")', () => {
    expect(bm25Rank(['A helpline for every farmer.', 'Crop prices.'], 'farmers helplines').map((r) => r.index)).toEqual([0]);
  });

  it('keeps Devanagari words whole', () => {
    expect(bm25Rank(['किसान सलाह सेवा', 'मौसम'], 'किसान').map((r) => r.index)).toEqual([0]);
  });

  it('is empty for a question of stop words only, or no passages', () => {
    expect(bm25Rank(['anything at all'], 'what is the')).toEqual([]);
    expect(bm25Rank([], 'vendor')).toEqual([]);
  });
});

describe('rrfFuse', () => {
  it('puts what both rankings like above what only one ranks first', () => {
    const fused = rrfFuse([
      ['a', 'b', 'c'],
      ['b', 'd', 'e'],
    ]).map((f) => f.key);
    expect(fused[0]).toBe('b');
    expect(fused.slice(1, 3)).toEqual(['a', 'd']);
    expect(fused).toHaveLength(5);
  });

  it('keeps a single ranking in its order', () => {
    expect(rrfFuse([[], ['x', 'y']]).map((f) => f.key)).toEqual(['x', 'y']);
  });
});

describe('documentSections', () => {
  const UNITS = `# Maha\n\nIntro.\n\n## Section 3 — Micro-innovations\n\n### Persona\n\n**1. First lesson**\n- Do: A.\n\n---\n\n**2. Second lesson**\n- Do: B.\n\n### Solution\n\n**3. Third lesson**\n- Do: C.`;

  it('names the same passages documentChunks stores, with their place in the section', () => {
    const sections = documentSections(UNITS);
    const flat = sections.flatMap((s) => s.chunks.map((c) => ({ section: s.heading, chunk_index: c.chunk_index, text: c.text })));
    expect(flat).toEqual(documentChunks(UNITS));
    for (const s of sections) {
      for (const c of s.chunks) expect(c.text.endsWith(s.text.slice(c.start, c.end).trim())).toBe(true);
    }
  });

  it('finds each lesson and sub-heading as its own block', () => {
    const s = documentSections(UNITS)[1];
    expect(s.marks.map((m) => `${m.kind}:${m.text}`)).toEqual([
      'heading:Persona', 'title:1. First lesson', 'title:2. Second lesson', 'heading:Solution', 'title:3. Third lesson',
    ]);
    const blocks = s.blocks.map((b) => s.text.slice(b.start, b.end).trim());
    expect(blocks).toContain('**1. First lesson**\n- Do: A.');
    expect(blocks.some((b) => b.startsWith('**2. Second lesson**'))).toBe(true);
  });
});

it('embeds passages of about EMBED_CHUNK_TOKENS gte-small tokens', () => {
  expect(EMBED_CHUNK_CHARS).toBe(EMBED_CHUNK_TOKENS * GTE_CHARS_PER_TOKEN);
  for (const c of chunkText('A sentence of filler text. '.repeat(400))) expect(c.length).toBeLessThanOrEqual(EMBED_CHUNK_CHARS);
});

it('the seed script still gets the same chunkText', () => {
  expect(seedChunkText).toBe(chunkText);
});
