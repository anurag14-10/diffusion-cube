import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSupabaseMock, type SupabaseMock } from '../../helpers/supabase-mock';

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }));
vi.mock('@/lib/errors', () => ({ logError: vi.fn() }));

import { createAdminClient } from '@/lib/supabase/admin';
import { logError } from '@/lib/errors';
import { documentChunks } from '@/lib/text-chunks';
import { estimateTokens } from '@/lib/tokens';
import { TOKEN_BUDGETS } from '@/lib/retrieval-budgets';
import { fitsWhole, identitySection, isIdentityHeading, openingOf, outlineOf, writeUpGrounding } from '@/lib/write-up-search';
import { documentSections } from '@/lib/text-chunks';

// 40 lessons of ~250 tokens under one ## section, the way real pathways
// keep their micro-innovations. Lesson 31 is about the telephony vendor;
// lesson 12 about consent, in words BM25 can't see from "permission".
const lesson = (n: number) => {
  if (n === 31) return `**31. Choosing the telephony partner**\n- Decision: We picked Exotel as the telephony vendor after a trial.\n- Why: ${'calls stayed up in rural areas. '.repeat(25)}`;
  if (n === 12) return `**12. Asking farmers first**\n- Decision: Consent is recorded on the first call.\n- Why: ${'trust grows from being asked. '.repeat(25)}`;
  return `**${n}. Lesson ${n} on field operations**\n- Decision: ${'Train extension workers in batches. '.repeat(22)}`;
};
const CONTENT = [
  '---\ntitle: Maha\nsector: Agriculture\n---',
  '# Maha\n\nA phone advisory service for farmers.',
  '## Section 1 — Pathway identity\n\n### Key facts\n\nOne million callers.',
  `## Section 3 — Micro-innovations\n\n### Persona\n\n${Array.from({ length: 20 }, (_, i) => lesson(i + 1)).join('\n\n---\n\n')}\n\n### Solution\n\n${Array.from({ length: 20 }, (_, i) => lesson(i + 21)).join('\n\n---\n\n')}`,
  '## Source Trace\n\nsecret.pdf',
].join('\n\n');
const DOC = { slug: 'maha', title: 'MAHA', content: CONTENT, contributor_org: 'Org', created_at: '2026-02-01T00:00:00Z' };
const BUDGET = 3_000;

const chunkText = (needle: string) => documentChunks(CONTENT).find((c) => c.text.includes(needle))!.text;

let admin: SupabaseMock;
let nearest: unknown[] = [];
const vector = vi.fn(async (): Promise<string | null> => '[0.1,0.2]');

beforeEach(() => {
  nearest = [];
  admin = createSupabaseMock({ rpc: { match_pathway_doc_chunks: () => ({ data: nearest }) } });
  vi.mocked(createAdminClient).mockReturnValue(admin.client);
  vi.mocked(logError).mockReset();
  vector.mockClear();
});

describe('writeUpGrounding', () => {
  it('sends a write-up that fits the budget whole, Source Trace removed, without searching', async () => {
    const small = { ...DOC, content: '# Maha\n\nShort.\n\n## Source Trace\n\nsecret.pdf' };
    const u = await writeUpGrounding(small, { searchText: 'vendor', vector, budget: BUDGET });
    expect(u.mode).toBe('whole');
    expect(u.text).toContain('# Pathway: maha');
    expect(u.text).toContain('Contributed by: Org');
    expect(u.text).toContain('First published: 2026-02-01');
    expect(u.text).not.toMatch(/source trace|secret\.pdf/i);
    expect(vector).not.toHaveBeenCalled();
    expect(admin.rpc).not.toHaveBeenCalled();
    expect(fitsWhole(small, BUDGET)).toBe(true);
    expect(fitsWhole(DOC, BUDGET)).toBe(false);
  });

  it('past the budget: the header, outline, and the passages the question needs, widened to the whole lesson', async () => {
    const u = await writeUpGrounding(DOC, { searchText: 'which telephony vendor', vector, budget: BUDGET });
    expect(u.mode).toBe('passages');
    expect(u.tokens).toBeLessThanOrEqual(BUDGET + 50);
    expect(u.text).toContain('sector: Agriculture');
    expect(u.text).toContain('A phone advisory service for farmers.');
    expect(u.text).toContain('## Outline of the full write-up');
    expect(u.text).toContain('Persona: 1. Lesson 1 on field operations');
    expect(u.text).toContain('the parts of this write-up that best match the latest question');
    // The whole lesson, from its title to its last line, under its sub-heading.
    expect(u.text).toContain('### Solution\n\n**31. Choosing the telephony partner**');
    expect(u.text).toContain('calls stayed up in rural areas. calls stayed up in rural areas.');
    expect(u.text).not.toMatch(/source trace|secret\.pdf/i);
    expect(u.top[0]).toContain('Exotel');
    expect(admin.rpc).toHaveBeenCalledWith('match_pathway_doc_chunks', { query_embedding: '[0.1,0.2]', pathway_slug: 'maha', match_count: 30 });
  });

  it('finds by meaning what keywords miss: the vector half ranks a passage sharing no word with the question', async () => {
    nearest = [{ section: 'Section 3 — Micro-innovations', chunk_index: 9, text: chunkText('Consent is recorded'), similarity: 0.8 }];
    const u = await writeUpGrounding(DOC, { searchText: 'did they get permission', vector, budget: BUDGET });
    expect(u.text).toContain('**12. Asking farmers first**');
    expect(u.top[0]).toContain('Consent is recorded');
  });

  it('ranks a passage both halves like above one only BM25 likes', async () => {
    nearest = [
      { section: 'S', chunk_index: 0, text: chunkText('Consent is recorded'), similarity: 0.9 },
      { section: 'S', chunk_index: 1, text: chunkText('We picked Exotel'), similarity: 0.8 },
    ];
    const u = await writeUpGrounding(DOC, { searchText: 'telephony vendor', vector, budget: BUDGET });
    expect(u.top[0]).toContain('Exotel');
  });

  it('searches by keywords alone when the vector search fails, and logs it', async () => {
    admin = createSupabaseMock({ rpc: { match_pathway_doc_chunks: { error: { message: 'no such function' } } } });
    vi.mocked(createAdminClient).mockReturnValue(admin.client);
    const u = await writeUpGrounding(DOC, { searchText: 'telephony vendor', vector, budget: BUDGET });
    expect(u.text).toContain('We picked Exotel');
    expect(logError).toHaveBeenCalledWith('lib/write-up-search', expect.anything(), expect.objectContaining({ step: 'semantic passages' }));
  });

  it('ignores a stored passage the current cut no longer produces (stale index)', async () => {
    nearest = [{ section: 'S', chunk_index: 0, text: 'A passage from an older version of the write-up.', similarity: 0.99 }];
    const u = await writeUpGrounding(DOC, { searchText: 'telephony vendor', vector, budget: BUDGET });
    expect(u.text).not.toContain('older version');
    expect(u.text).toContain('We picked Exotel');
  });

  it('an overview question gets the opening of every section, with no search', async () => {
    const u = await writeUpGrounding(DOC, { searchText: 'tell me about maha', vector, budget: BUDGET, scope: 'overview' });
    expect(u.mode).toBe('overview');
    expect(u.text).toContain('## Section 1 — Pathway identity');
    expect(u.text).toContain('## Section 3 — Micro-innovations');
    expect(u.tokens).toBeLessThanOrEqual(BUDGET + 50);
    expect(admin.rpc).not.toHaveBeenCalled();
  });

  it('falls back to the overview when nothing matches', async () => {
    const u = await writeUpGrounding(DOC, { searchText: 'quantum blockchain', vector: async () => null, budget: BUDGET });
    expect(u.mode).toBe('overview');
  });

  it("'minimal' + allowWhole false: a name line and the passages only, even for a write-up that would fit", async () => {
    const small = { ...DOC, content: '# Maha\n\nIntro.\n\n## Section 3\n\n**1. Telephony**\nWe picked Exotel as the telephony vendor.' };
    const u = await writeUpGrounding(small, { searchText: 'telephony vendor', vector: async () => null, budget: 800, header: 'minimal', allowWhole: false });
    expect(u.mode).toBe('passages');
    expect(u.text).toBe('#### From the write-up of "MAHA" (maha)\n\n## Section 3\n\n**1. Telephony**\nWe picked Exotel as the telephony vendor.');
  });

  it('skips a lesson already in the prompt, and adds nothing when that was the only match', async () => {
    const exotel = chunkText('We picked Exotel');
    const u = await writeUpGrounding(DOC, {
      searchText: 'telephony vendor',
      vector: async () => null,
      budget: 800,
      header: 'minimal',
      allowWhole: false,
      exclude: [exotel.slice(exotel.indexOf('**31.'))],
    });
    expect(u.text).toBe('');
  });

  it('never goes over the budget, however many passages match', async () => {
    for (const budget of [1_200, 2_000, 4_000]) {
      const u = await writeUpGrounding(DOC, { searchText: 'train extension workers batches', vector: async () => null, budget });
      expect(estimateTokens(u.text)).toBeLessThanOrEqual(budget + 50);
    }
  });
});

describe('identity section (docs/features/response-groups/)', () => {
  // Section 1 holds more than the even share an overview gives each section.
  const BIG_IDENTITY = CONTENT.replace(
    '### Key facts\n\nOne million callers.',
    `${'| Population served | Smallholder farmers across Maharashtra |\n'.repeat(60)}\n### Key facts\n\nOne million callers, as of 2026.`
  );

  it('recognises the identity heading', () => {
    expect(isIdentityHeading('Section 1 — Pathway identity')).toBe(true);
    expect(isIdentityHeading('1. Pathway Identity')).toBe(true);
    expect(isIdentityHeading('Section 3 — Micro-innovations')).toBe(false);
    expect(isIdentityHeading('Section 10 — Other')).toBe(false);
  });

  it('identitySection returns Section 1 within its budget, and "" when there is none', () => {
    expect(identitySection(CONTENT, 500)).toContain('One million callers.');
    expect(identitySection(CONTENT, 500)).not.toContain('Exotel');
    expect(estimateTokens(identitySection(BIG_IDENTITY, 200))).toBeLessThanOrEqual(210);
    expect(identitySection(BIG_IDENTITY, 200)).toMatch(/\[…\]$/);
    expect(identitySection('# Maha\n\nNo sections here.', 500)).toBe('');
  });

  it('openingOf returns the opening paragraph', () => {
    expect(openingOf(CONTENT, 200)).toBe('A phone advisory service for farmers.');
  });

  it('an overview carries the whole identity section, not just its opening share', async () => {
    const u = await writeUpGrounding({ ...DOC, content: BIG_IDENTITY }, { searchText: 'x', vector, budget: BUDGET, scope: 'overview' });
    expect(u.mode).toBe('overview');
    expect(u.text).toContain('One million callers, as of 2026.');
    // Document order is kept: the opening, then Section 1, then the rest.
    expect(u.text.indexOf('A phone advisory service')).toBeLessThan(u.text.indexOf('One million callers'));
    expect(u.text.indexOf('One million callers')).toBeLessThan(u.text.indexOf('## Section 3'));
    expect(estimateTokens(u.text)).toBeLessThanOrEqual(BUDGET + 50);
  });
});

describe('outlineOf', () => {
  it('lists sections, sub-sections and lesson titles, and drops the titles when over its budget', () => {
    const outline = outlineOf(documentSections(CONTENT));
    expect(outline).toContain('- Section 1 — Pathway identity — Key facts');
    expect(outline).toContain('Persona: 1. Lesson 1 on field operations; 2. Lesson 2');
    expect(outline).toContain(' | Solution: 21. Lesson 21');

    const many = `## Section 3\n\n### Persona\n\n${Array.from({ length: 400 }, (_, i) => `**${i + 1}. A fairly long lesson title number ${i + 1}**\nBody.`).join('\n\n')}`;
    const short = outlineOf(documentSections(many));
    expect(short).toBe('- Section 3 — Persona');
    expect(estimateTokens(short)).toBeLessThanOrEqual(TOKEN_BUDGETS.outline);
  });
});
