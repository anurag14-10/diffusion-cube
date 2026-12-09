import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSupabaseMock, type SupabaseMock } from '../../helpers/supabase-mock';
import { fakeToolUseMessage } from '../../helpers/anthropic-mock';

const anthropic = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = { create: anthropic.create };
  },
}));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }));
vi.mock('@/lib/embeddings', () => ({ embedTexts: vi.fn(), toPgVector: (v: number[]) => `[${v.join(',')}]` }));
vi.mock('@/lib/ai-usage', () => ({ recordAiUsage: vi.fn() }));
vi.mock('@/lib/errors', () => ({ logError: vi.fn() }));
vi.mock('@/lib/pathway-store', async (orig) => ({
  ...(await orig<typeof import('@/lib/pathway-store')>()),
  listPublished: vi.fn(),
  getPublishedDocuments: vi.fn(),
}));

import { createAdminClient } from '@/lib/supabase/admin';
import { embedTexts } from '@/lib/embeddings';
import { recordAiUsage } from '@/lib/ai-usage';
import { getPublishedDocuments, listPublished, type PublishedCard } from '@/lib/pathway-store';
import {
  buildGrounding, classifyQuery, CLASSIFIER_MODEL, groupPatterns, matchContext, openPathwayGrounding, reconcile, RELAX_BELOW_PATHWAYS, type UnitHit,
} from '@/lib/retrieval';
import {
  BROAD_DEEP_PATHWAYS, BROAD_UNITS_PER_PATHWAY, DISCOVERY_EXTRA_PATHWAYS, DISCOVERY_FULL_PATHWAYS, DISCOVERY_LESSONS_PER_PATHWAY, SEARCH_QUERY_CHARS, TOKEN_BUDGETS,
} from '@/lib/retrieval-budgets';
import { estimateTokens } from '@/lib/tokens';

const card = (slug: string, sector = 'Agriculture'): PublishedCard => ({
  slug, title: slug.toUpperCase(), description: '', category: '', sector, stage: '', location: '', tags: [], contributor_org: null, created_at: '2026-01-01',
});
const PUBLISHED = [card('maha'), card('blue-dots', 'Health'), card('naya', 'Legal')];

function unit(slug: string, n: number, over: Partial<UnitHit> = {}): UnitHit {
  return {
    id: `${slug}-u0${n}`, pathway_id: `p-${slug}`, slug, pathway_title: slug.toUpperCase(), sector: null, unit_number: n,
    title: `Unit ${n}`, unit_type: 'Failure and Fix', dimension: 'institution', sub_category: 'institution-B', stage: 'Pilot',
    applies_when: '', fails_when: '', body: `**${n}. Body of ${slug} ${n}**`, score: 1, ...over,
  };
}

const doc = (slug: string, content = `# ${slug} doc\n\n## Source Trace\n\nsecret.pdf`) => ({
  slug, title: slug.toUpperCase(), content, contributor_org: 'Org', created_at: '2026-02-01T00:00:00Z',
});

// A write-up well over TOKEN_BUDGETS.specificOne: 60 lessons of ~250 tokens,
// one of them about the telephony vendor.
const LONG_WRITE_UP = [
  '---\ntitle: Maha\n---',
  '# Maha\n\nA phone advisory service for farmers.',
  '## Section 1 — Pathway identity\n\nKey facts about the deployment.',
  '## Section 3 — Micro-innovations\n\n### Solution',
  ...Array.from({ length: 60 }, (_, i) =>
    i === 41
      ? `**${i + 1}. Choosing the telephony partner**\n- Decision: We picked Exotel as the telephony vendor after a two-week trial.\n- Why: ${'reliable calls in rural areas. '.repeat(25)}\n\n---`
      : `**${i + 1}. Lesson ${i + 1} about field operations**\n- Decision: ${'Train the extension workers in batches. '.repeat(22)}\n\n---`
  ),
  '## Source Trace\n\nsecret.pdf',
].join('\n\n');

let admin: SupabaseMock;
let units: UnitHit[] = [];
let docChunks: unknown[] = [];

function msgs(text: string) {
  return [{ role: 'user', content: text }];
}

// Original source documents never reach a prompt: nothing reads
// pathway_sources or searches their passages, and no source text appears.
function expectNoOriginals(text: string) {
  expect(text).not.toMatch(/source document|original documents/i);
  expect(admin.rpc).not.toHaveBeenCalledWith('match_source_chunks', expect.anything());
  expect(admin.ops('pathway_sources')).toHaveLength(0);
}

function classifierSays(input: Record<string, unknown>) {
  anthropic.create.mockResolvedValue(fakeToolUseMessage(input, CLASSIFIER_MODEL));
}

beforeEach(() => {
  units = [];
  docChunks = [];
  admin = createSupabaseMock({
    rpc: {
      match_pathway_units: () => ({ data: units }),
      match_pathway_doc_chunks: () => ({ data: docChunks }),
    },
  });
  vi.mocked(createAdminClient).mockReturnValue(admin.client);
  vi.mocked(listPublished).mockResolvedValue(PUBLISHED);
  vi.mocked(getPublishedDocuments).mockImplementation(async (slugs: string[]) => slugs.map((s) => doc(s)));
  vi.mocked(embedTexts).mockReset();
  vi.mocked(embedTexts).mockResolvedValue([[0.1, 0.2]]);
  anthropic.create.mockReset();
  vi.mocked(recordAiUsage).mockReset();
});

describe('classifyQuery', () => {
  it('calls Haiku with forced tool use, thinking off and low effort, and records usage', async () => {
    classifierSays({ kind: 'patterns', pathway_slugs: [], dimension: 'institution', stage: 'Pilot', unit_types: ['Failure and Fix'], search_text: 'what goes wrong at pilot' });
    const c = await classifyQuery({ messages: msgs('What usually goes wrong at Pilot on the institution side?'), surface: 'analyse', published: PUBLISHED });
    expect(c).toEqual({ kind: 'patterns', group: 'compare', slugs: [], dimension: 'institution', stage: 'Pilot', unitTypes: ['Failure and Fix'], searchText: 'what goes wrong at pilot', fromModel: true });
    const req = anthropic.create.mock.calls[0][0];
    expect(req.model).toBe('claude-haiku-5-5');
    expect(req.thinking).toEqual({ type: 'disabled' });
    expect(req.output_config).toEqual({ effort: 'low' });
    expect(req.tool_choice).toEqual({ type: 'tool', name: 'route_question' });
    expect(req.tools[0].input_schema.properties.pathway_slugs.items.enum).toEqual(['maha', 'blue-dots', 'naya']);
    expect(recordAiUsage).toHaveBeenCalledWith(expect.objectContaining({ mode: 'retrieval-classify', ok: true }));
  });

  it('keeps only published slugs, and turns a "specific" with none into "broad"', async () => {
    classifierSays({ kind: 'specific', pathway_slugs: ['ghost'], search_text: 'x' });
    const c = await classifyQuery({ messages: msgs('Tell me about Ghost'), surface: 'explore-overview', published: PUBLISHED });
    expect(c.kind).toBe('broad');
    expect(c.slugs).toEqual([]);
  });

  it('sends only the last six turns, each capped at TOKEN_BUDGETS.classifierTurn', async () => {
    classifierSays({ kind: 'broad', pathway_slugs: [], search_text: 'x' });
    const long = Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `turn${i} ` + 'y '.repeat(10_000) }));
    await classifyQuery({ messages: long, surface: 'analyse', published: PUBLISHED });
    const prompt = anthropic.create.mock.calls[0][0].messages[0].content as string;
    expect(prompt).not.toContain('turn3 ');
    expect(prompt).toContain('turn4 ');
    expect(estimateTokens(prompt)).toBeLessThan(6 * TOKEN_BUDGETS.classifierTurn + 600);
  });

  it.each([
    ['analyse', 'situation'],
    ['explore-overview', 'broad'],
  ] as const)('falls back to the %s default (%s) when Haiku fails, without throwing', async (surface, kind) => {
    anthropic.create.mockRejectedValue(new Error('overloaded'));
    const c = await classifyQuery({ messages: msgs('hello there'), surface, published: PUBLISHED });
    expect(c).toMatchObject({ kind, searchText: 'hello there', fromModel: false });
    expect(recordAiUsage).toHaveBeenCalledWith(expect.objectContaining({ mode: 'retrieval-classify', ok: false }));
  });

  it('falls back on an invalid kind or no tool call', async () => {
    classifierSays({ kind: 'gossip', pathway_slugs: [], search_text: 'x' });
    expect((await classifyQuery({ messages: msgs('q'), surface: 'analyse', published: PUBLISHED })).fromModel).toBe(false);
    anthropic.create.mockResolvedValue({ model: CLASSIFIER_MODEL, usage: {}, content: [{ type: 'text', text: 'no' }] });
    expect((await classifyQuery({ messages: msgs('q'), surface: 'analyse', published: PUBLISHED })).fromModel).toBe(false);
  });

  it("never calls Haiku for a document or in the contributor's chat", async () => {
    expect((await classifyQuery({ messages: msgs('q'), surface: 'document', published: PUBLISHED })).kind).toBe('situation');
    expect((await classifyQuery({ messages: msgs('q'), surface: 'contribute', published: PUBLISHED })).kind).toBe('situation');
    expect(anthropic.create).not.toHaveBeenCalled();
  });

  it('with a pathway open, takes only the search text and scope from Haiku and stays on that pathway', async () => {
    classifierSays({ kind: 'broad', pathway_slugs: ['naya'], dimension: 'institution', scope: 'detail', search_text: 'who funded MahaVISTAAR' });
    const c = await classifyQuery({ messages: msgs('who paid for it?'), surface: 'explore-pathway', published: PUBLISHED, openSlug: 'maha' });
    expect(c).toEqual({ kind: 'specific', group: 'detail', slugs: ['maha'], scope: 'detail', searchText: 'who funded MahaVISTAAR', fromModel: true });
    expect(recordAiUsage).toHaveBeenCalledWith(expect.objectContaining({ mode: 'retrieval-classify', flow: 'explore' }));
  });

  it('reads the overview scope with no group, and treats an unknown scope as detail', async () => {
    classifierSays({ kind: 'specific', pathway_slugs: ['maha'], scope: 'overview', search_text: 'MahaVISTAAR' });
    expect(await classifyQuery({ messages: msgs('Give me details about mahavistar'), surface: 'analyse', published: PUBLISHED })).toMatchObject({ group: 'overview', scope: 'overview' });
    classifierSays({ kind: 'specific', pathway_slugs: ['maha'], scope: 'everything', search_text: 'x' });
    expect(await classifyQuery({ messages: msgs('q'), surface: 'analyse', published: PUBLISHED })).toMatchObject({ group: 'detail', scope: 'detail' });
  });
});

describe('groupPatterns', () => {
  it('counts distinct pathways per framework cell, most-shared first', () => {
    const groups = groupPatterns([
      unit('maha', 1), unit('blue-dots', 2), unit('naya', 3), unit('maha', 4),
      unit('maha', 5, { stage: 'Scale' }),
      unit('naya', 6, { dimension: 'persona', sub_category: 'persona-A' }), unit('blue-dots', 7, { dimension: 'persona', sub_category: 'persona-A' }),
    ]);
    expect(groups.map((g) => g.pathways.length)).toEqual([3, 2, 1]);
    expect(groups[0].pathways).toEqual(['maha', 'blue-dots', 'naya']);
    expect(groups[0].units).toHaveLength(4);
  });
});

describe('buildGrounding', () => {
  it('UC1 by name: a write-up that fits goes whole, without Source Trace — and never its original documents', async () => {
    classifierSays({ kind: 'specific', pathway_slugs: ['maha'], search_text: 'MahaVISTAAR telephony vendor' });
    docChunks = [{ section: 'Section 1', text: 'Section 1\nVoice line for farmers.', similarity: 0.4 }];
    const g = await buildGrounding({ surface: 'analyse', messages: msgs('Which telephony vendor did MahaVISTAAR use?') });
    expect(g.kind).toBe('specific');
    expect(g.writeUps).toEqual({ maha: 'whole' });
    expect(g.text).toContain('# Pathway: maha');
    expect(g.text).toContain('Contributed by: Org');
    expect(g.text).not.toMatch(/source trace|secret\.pdf/i);
    expectNoOriginals(g.text);
    // The classifier is the only model call — no coverage check.
    expect(anthropic.create).toHaveBeenCalledTimes(1);
  });

  it('UC1 overview ("give me details about X"): the write-up only', async () => {
    classifierSays({ kind: 'specific', pathway_slugs: ['maha'], scope: 'overview', search_text: 'MahaVISTAAR' });
    const g = await buildGrounding({ surface: 'analyse', messages: msgs('Give me details about mahavistar') });
    expectNoOriginals(g.text);
    expect(anthropic.create).toHaveBeenCalledTimes(1);
  });

  it('UC1 for each surface: original documents never reach the grounding', async () => {
    for (const surface of ['analyse', 'contribute', 'explore-overview', 'document'] as const) {
      classifierSays({ kind: 'specific', pathway_slugs: ['maha'], scope: 'detail', search_text: 'telephony vendor' });
      const g = await buildGrounding({ surface, messages: msgs('Which telephony vendor did MahaVISTAAR use?'), flow: surface === 'contribute' ? 'contributor' : null });
      expectNoOriginals(g.text);
    }
  });

  it('UC1 on a long write-up: the passages the question needs, not the whole document', async () => {
    classifierSays({ kind: 'specific', pathway_slugs: ['maha'], scope: 'detail', search_text: 'telephony vendor' });
    vi.mocked(getPublishedDocuments).mockImplementation(async (slugs: string[]) => slugs.map((s) => doc(s, LONG_WRITE_UP)));
    const g = await buildGrounding({ surface: 'analyse', messages: msgs('Which telephony vendor?') });
    expect(g.writeUps).toEqual({ maha: 'passages' });
    expect(g.text).toContain('## Outline of the full write-up');
    expect(g.text).toContain('We picked Exotel as the telephony vendor');
    expect(estimateTokens(g.text)).toBeLessThanOrEqual(TOKEN_BUDGETS.specificOne + 200);
    expect(estimateTokens(LONG_WRITE_UP)).toBeGreaterThan(TOKEN_BUDGETS.specificOne);
  });

  it('UC2 (compare): top units, each credited, from at most 8 pathways', async () => {
    classifierSays({ kind: 'broad', group: 'compare', pathway_slugs: [], search_text: 'data sharing' });
    units = Array.from({ length: 10 }, (_, i) => unit(`p${i}`, 1));
    const g = await buildGrounding({ surface: 'explore-overview', messages: msgs('How did deployments get departments to share data?') });
    expect(g.kind).toBe('broad');
    expect(g.slugs).toHaveLength(8);
    expect(g.text).toContain('#### From "P0" (p0), Unit 1');
    expect(g.text).not.toContain('(p9)');
    const [name, args] = admin.rpc.mock.calls[0];
    expect(name).toBe('match_pathway_units');
    expect(args).toMatchObject({ query_embedding: '[0.1,0.2]', query_text: 'data sharing', match_count: 40, filter_slugs: null });
  });

  it('contributor turn with uploaded documents: searches by the start of the message only (DB statement timeout)', async () => {
    // A contributor turn skips the classifier, so its search text is the
    // whole message — three uploaded documents took the keyword search past
    // the database's 8s statement timeout and failed the turn.
    const upload = `--- Uploaded: report.docx ---\n${'handpump complaint village block ticket '.repeat(400)}`;
    units = [unit('maha', 1)];
    await buildGrounding({ surface: 'contribute', messages: msgs(upload), flow: 'contributor' });
    const [name, args] = admin.rpc.mock.calls[0];
    expect(name).toBe('match_pathway_units');
    expect((args as { query_text: string }).query_text).toBe(upload.slice(0, SEARCH_QUERY_CHARS));
    expect(vi.mocked(embedTexts).mock.calls[0][0]).toEqual([upload.slice(0, SEARCH_QUERY_CHARS)]);
    // A normal question is searched as typed.
    admin.rpc.mockClear();
    await buildGrounding({ surface: 'contribute', messages: msgs('How did they fund jal sevaks?'), flow: 'contributor' });
    expect((admin.rpc.mock.calls[0][1] as { query_text: string }).query_text).toBe('How did they fund jal sevaks?');
  });

  it(`UC2 (compare): at most ${BROAD_UNITS_PER_PATHWAY} lessons from any one pathway, so others aren't crowded out`, async () => {
    classifierSays({ kind: 'broad', group: 'compare', pathway_slugs: [], search_text: 'data sharing' });
    units = [...Array.from({ length: 12 }, (_, i) => unit('maha', i + 1)), unit('naya', 1)];
    const g = await buildGrounding({ surface: 'explore-overview', messages: msgs('q') });
    expect(g.text.split('(maha), Unit').length - 1).toBe(BROAD_UNITS_PER_PATHWAY);
    expect(g.text).toContain('(naya), Unit 1');
  });

  it(`UC2 (compare): adds passages from the ${BROAD_DEEP_PATHWAYS} closest write-ups, skipping lessons already listed`, async () => {
    classifierSays({ kind: 'broad', group: 'compare', pathway_slugs: [], search_text: 'telephony vendor' });
    units = [unit('maha', 1), unit('naya', 1), unit('blue-dots', 1), unit('fourth', 1)];
    vi.mocked(getPublishedDocuments).mockImplementation(async (slugs: string[]) => slugs.map((s) => doc(s, LONG_WRITE_UP)));
    const g = await buildGrounding({ surface: 'explore-overview', messages: msgs('Which telephony vendors did deployments use?') });
    expect(getPublishedDocuments).toHaveBeenCalledWith(['maha', 'naya', 'blue-dots']);
    expect(g.text).toContain("## More from the closest pathways' write-ups");
    expect(g.text).toContain('#### From the write-up of "MAHA" (maha)');
    expect(g.text).toContain('We picked Exotel as the telephony vendor');
    // Write-up passages here never carry the outline / header.
    expect(g.text).not.toContain('## Outline of the full write-up');
    expect(g.writeUps).toEqual({ maha: 'passages', naya: 'passages', 'blue-dots': 'passages' });
  });

  it('UC2 (compare): past TOKEN_BUDGETS.broadUnits, lessons are listed by title only', async () => {
    classifierSays({ kind: 'broad', group: 'compare', pathway_slugs: [], search_text: 'x' });
    const big = 'word '.repeat(4_000);
    units = Array.from({ length: 6 }, (_, i) => unit(`p${i}`, 1, { body: big, title: `Lesson ${i}` }));
    const g = await buildGrounding({ surface: 'explore-overview', messages: msgs('q') });
    expect(g.text).toContain('- From "P5" (p5), Unit 1: Lesson 5');
    expect(estimateTokens(g.text)).toBeLessThan(TOKEN_BUDGETS.broadUnits + 1_000);
  });

  it('UC3: pattern counts are stated from code, and one-pathway groups are marked', async () => {
    classifierSays({ kind: 'patterns', pathway_slugs: [], dimension: 'institution', stage: 'Pilot', search_text: 'pilot failures' });
    units = [unit('maha', 1), unit('naya', 2), unit('blue-dots', 3, { unit_type: 'Playbook' })];
    const g = await buildGrounding({ surface: 'analyse', messages: msgs('What usually goes wrong at Pilot?') });
    expect(g.text).toContain('### Seen in 2 pathways (maha, naya)');
    expect(g.text).toContain('### Only one pathway shows this (blue-dots)');
    expect(admin.rpc.mock.calls[0][1]).toMatchObject({ filter_dimension: 'institution', filter_stage: 'Pilot', match_count: 40 });
  });

  it("situation: searches the user's sector's pathways and puts the top two write-ups first", async () => {
    classifierSays({ kind: 'situation', pathway_slugs: [], search_text: 'voice advisory for farmers' });
    units = [unit('maha', 1), unit('maha', 2)];
    const g = await buildGrounding({ surface: 'analyse', messages: msgs('We run a farmer helpline'), sector: 'agriculture' });
    expect(admin.rpc.mock.calls[0][1]).toMatchObject({ filter_slugs: ['maha'] });
    expect(g.slugs).toEqual(['maha']);
    expect(g.text).toContain('same sector as the user');
  });

  it('says plainly that nothing matches when search finds nothing', async () => {
    classifierSays({ kind: 'broad', pathway_slugs: [], search_text: 'quantum farming' });
    const g = await buildGrounding({ surface: 'analyse', messages: msgs('quantum farming?') });
    expect(g.text).toMatch(/No published pathway documents anything/);
    expect(g.slugs).toEqual([]);
  });

  it('searches by full text alone when embedding fails', async () => {
    classifierSays({ kind: 'broad', pathway_slugs: [], search_text: 'mou' });
    vi.mocked(embedTexts).mockRejectedValue(new Error('down'));
    units = [unit('maha', 1)];
    const g = await buildGrounding({ surface: 'explore-overview', messages: msgs('mou?') });
    expect(admin.rpc.mock.calls[0][1]).toMatchObject({ query_embedding: null, query_text: 'mou' });
    expect(g.slugs).toEqual(['maha']);
  });

  it('throws a database error for the route to handle', async () => {
    admin = createSupabaseMock({ rpc: { match_pathway_units: { error: { message: 'boom' } } } });
    vi.mocked(createAdminClient).mockReturnValue(admin.client);
    classifierSays({ kind: 'broad', pathway_slugs: [], search_text: 'x' });
    await expect(buildGrounding({ surface: 'analyse', messages: msgs('x') })).rejects.toMatchObject({ message: 'boom' });
  });

  describe('relaxing the classifier filters', () => {
    // First (filtered) search returns `narrow`, the unfiltered one `wide`.
    function searchesReturn(narrow: UnitHit[], wide: UnitHit[]) {
      type Args = { filter_stage: string | null; filter_dimension: string | null; filter_types: string[] | null };
      admin = createSupabaseMock({
        rpc: {
          match_pathway_units: (args) => {
            const a = args as Args;
            return { data: a.filter_stage || a.filter_dimension || a.filter_types ? narrow : wide };
          },
        },
      });
      vi.mocked(createAdminClient).mockReturnValue(admin.client);
    }

    it('tops a thin filtered search up with an unfiltered one, filtered hits first', async () => {
      classifierSays({ kind: 'broad', pathway_slugs: [], stage: 'Pilot', search_text: 'data sharing' });
      searchesReturn([unit('maha', 1)], [unit('naya', 2), unit('maha', 1), unit('blue-dots', 3)]);
      const g = await buildGrounding({ surface: 'explore-overview', messages: msgs('How did they share data at pilot?') });
      expect(admin.rpc).toHaveBeenCalledTimes(2);
      expect(admin.rpc.mock.calls[0][1]).toMatchObject({ filter_stage: 'Pilot' });
      expect(admin.rpc.mock.calls[1][1]).toMatchObject({ filter_stage: null, filter_dimension: null, filter_types: null, query_text: 'data sharing' });
      expect(g.slugs).toEqual(['maha', 'naya', 'blue-dots']);
      // The duplicate unit from the unfiltered search is not repeated.
      expect(g.text.split('(maha), Unit 1').length - 1).toBe(1);
      // One embedding for both searches.
      expect(embedTexts).toHaveBeenCalledTimes(1);
    });

    it(`keeps the filtered search alone when it already finds ${RELAX_BELOW_PATHWAYS}+ pathways`, async () => {
      classifierSays({ kind: 'patterns', pathway_slugs: [], dimension: 'institution', search_text: 'x' });
      searchesReturn([unit('maha', 1), unit('naya', 2), unit('blue-dots', 3)], [unit('other', 9)]);
      const g = await buildGrounding({ surface: 'analyse', messages: msgs('q') });
      expect(admin.rpc).toHaveBeenCalledTimes(1);
      expect(g.slugs).not.toContain('other');
    });

    it('runs one search when the classifier set no filters', async () => {
      classifierSays({ kind: 'broad', pathway_slugs: [], search_text: 'x' });
      units = [unit('maha', 1)];
      await buildGrounding({ surface: 'explore-overview', messages: msgs('q') });
      expect(admin.rpc).toHaveBeenCalledTimes(1);
    });

    it("keeps the user's sector in the unfiltered search", async () => {
      classifierSays({ kind: 'situation', pathway_slugs: [], unit_types: ['Playbook'], search_text: 'helpline' });
      searchesReturn([], [unit('maha', 1)]);
      const g = await buildGrounding({ surface: 'analyse', messages: msgs('We run a farmer helpline'), sector: 'agriculture' });
      expect(admin.rpc).toHaveBeenCalledTimes(2);
      expect(admin.rpc.mock.calls[1][1]).toMatchObject({ filter_slugs: ['maha'], filter_types: null });
      expect(g.slugs).toEqual(['maha']);
    });
  });

  it('says so when nothing is published yet, without calling Haiku', async () => {
    vi.mocked(listPublished).mockResolvedValue([]);
    const g = await buildGrounding({ surface: 'analyse', messages: msgs('x') });
    expect(g.text).toMatch(/No pathways are published yet/);
    expect(anthropic.create).not.toHaveBeenCalled();
  });
});

describe('openPathwayGrounding (library chat with a pathway open)', () => {
  const asDoc = (content: string) => ({ slug: 'maha', title: 'MAHA', content, contributor_org: 'Org', created_at: '2026-02-01T00:00:00Z' });

  it('a write-up that fits goes whole and cacheable — Haiku only says overview or detail; no embedding or originals lookup', async () => {
    docChunks = [{ section: 'S', text: 'S\nVoice line.', similarity: 0.4 }];
    classifierSays({ kind: 'specific', group: 'detail', pathway_slugs: ['maha'], search_text: 'telephony vendor' });
    const g = await openPathwayGrounding({ doc: asDoc('# maha doc\n\nShort write-up.\n\n## Source Trace\n\nsecret.pdf'), messages: msgs('Which telephony vendor?') });
    expect(Object.keys(g).sort()).toEqual(['group', 'stable', 'writeUp']);
    expect(g.group).toBe('detail');
    expect(g.stable).toBe(true);
    expect(g.writeUp).toContain('Short write-up.');
    expect(g.writeUp).toContain('First published: 2026-02-01');
    expect(g.writeUp).not.toMatch(/source trace|secret\.pdf/i);
    expectNoOriginals(g.writeUp);
    expect(anthropic.create).toHaveBeenCalledTimes(1);
    expect(embedTexts).not.toHaveBeenCalled();
  });

  it('the opening turn is the overview group, with no model call', async () => {
    const g = await openPathwayGrounding({ doc: asDoc('# maha doc\n\nShort write-up.'), messages: [] });
    expect(g.group).toBe('overview');
    expect(anthropic.create).not.toHaveBeenCalled();
  });

  it('a follow-up asking for an overview is the overview group, even when the write-up goes whole', async () => {
    classifierSays({ kind: 'specific', group: 'overview', pathway_slugs: ['maha'], search_text: 'MahaVISTAAR overview' });
    const g = await openPathwayGrounding({ doc: asDoc('# maha doc\n\nShort write-up.'), messages: msgs('Give me an overview of this') });
    expect(g.group).toBe('overview');
  });

  it('a failed classifier on a follow-up falls back to the detail group', async () => {
    anthropic.create.mockRejectedValue(new Error('overloaded'));
    const g = await openPathwayGrounding({ doc: asDoc('# maha doc\n\nShort write-up.'), messages: msgs('who paid?') });
    expect(g.group).toBe('detail');
  });

  it('a long write-up: Haiku rewrites the follow-up and the passages it needs go per-turn', async () => {
    anthropic.create.mockResolvedValueOnce(
      fakeToolUseMessage({ kind: 'specific', pathway_slugs: ['maha'], scope: 'detail', search_text: 'MahaVISTAAR telephony vendor' }, CLASSIFIER_MODEL)
    );
    const g = await openPathwayGrounding({
      doc: asDoc(LONG_WRITE_UP),
      messages: [{ role: 'user', content: 'How does it work?' }, { role: 'assistant', content: 'It is a phone line.' }, { role: 'user', content: 'and who supplied the phone side?' }],
    });
    expect(g.stable).toBe(false);
    expect(g.writeUp).toContain('We picked Exotel as the telephony vendor');
    expect(g.writeUp).toContain('## Outline of the full write-up');
    expectNoOriginals(g.writeUp);
    // The rewritten search text is what got embedded and searched.
    expect(vi.mocked(embedTexts).mock.calls).toEqual([[['MahaVISTAAR telephony vendor']]]);
    expect(admin.rpc).toHaveBeenCalledWith('match_pathway_doc_chunks', expect.objectContaining({ pathway_slug: 'maha', match_count: 30 }));
    // The classifier is the only model call — no coverage check.
    expect(anthropic.create).toHaveBeenCalledTimes(1);
  });

  it('the opening turn of a long write-up: an overview, with no model or embedding call', async () => {
    const g = await openPathwayGrounding({ doc: asDoc(LONG_WRITE_UP), messages: [] });
    expect(g.stable).toBe(false);
    expect(g.writeUp).toContain('an overview, not the whole write-up');
    expect(anthropic.create).not.toHaveBeenCalled();
    expect(embedTexts).not.toHaveBeenCalled();
  });
});

// docs/features/response-groups/
describe('answer groups', () => {
  describe('reconcile: the group decides, the kind follows', () => {
    it.each([
      // [model kind, model group, named slugs, surface] → [kind, group, scope]
      ['specific', 'overview', ['maha'], 'analyse', 'specific', 'overview', 'overview'],
      ['broad', 'detail', ['maha'], 'explore-overview', 'specific', 'detail', 'detail'],
      ['specific', 'overview', [], 'analyse', 'broad', 'problem', undefined],
      ['specific', 'detail', [], 'explore-overview', 'broad', 'problem', undefined],
      ['situation', 'problem', [], 'analyse', 'broad', 'problem', undefined],
      ['specific', 'context', ['maha'], 'analyse', 'broad', 'context', undefined],
      ['situation', 'own_situation', [], 'analyse', 'situation', 'own_situation', undefined],
      ['situation', 'own_situation', [], 'explore-overview', 'broad', 'problem', undefined],
      ['patterns', 'compare', [], 'analyse', 'patterns', 'compare', undefined],
      ['specific', 'compare', ['maha', 'naya'], 'analyse', 'specific', 'compare', 'detail'],
      ['specific', 'compare', ['maha'], 'analyse', 'broad', 'compare', undefined],
      // No group from the model: read off the kind.
      ['broad', undefined, [], 'analyse', 'broad', 'problem', undefined],
      ['patterns', undefined, [], 'analyse', 'patterns', 'compare', undefined],
      ['situation', undefined, [], 'analyse', 'situation', 'own_situation', undefined],
    ] as const)('%s + %s (%j, %s) → %s / %s', (kind, group, named, surface, outKind, outGroup, outScope) => {
      const r = reconcile({ kind, group, named: [...named], surface });
      expect(r).toEqual({ kind: outKind, group: outGroup, ...(outScope ? { scope: outScope } : {}) });
    });
  });

  describe('classifyQuery', () => {
    it('asks Haiku for the group, with the context only meaningful for a context question', async () => {
      classifierSays({ kind: 'broad', group: 'context', context: { technology: 'voice', population: 'smallholder farmers', sector: '  ', extra: 'x' }, pathway_slugs: [], search_text: 'voice AI smallholder farmers' });
      const c = await classifyQuery({ messages: msgs('Have any voice based AI implementations been deployed for smallholder farmers?'), surface: 'explore-overview', published: PUBLISHED });
      expect(c).toMatchObject({ kind: 'broad', group: 'context', context: { technology: 'voice', population: 'smallholder farmers' } });
      expect(c.context).not.toHaveProperty('sector');
      expect(c.context).not.toHaveProperty('extra');
      const schema = anthropic.create.mock.calls[0][0].tools[0].input_schema;
      expect(schema.required).toContain('group');
      expect(schema.properties.group.enum).toEqual(['problem', 'context', 'overview', 'detail', 'own_situation', 'compare']);
    });

    it('routes "what problem did X address?" to detail on that pathway, not problem or overview', async () => {
      classifierSays({ kind: 'specific', group: 'detail', pathway_slugs: ['maha'], search_text: 'problem MahaVISTAAR addressed' });
      const c = await classifyQuery({ messages: msgs('What problem did MahaVISTAAR address?'), surface: 'explore-overview', published: PUBLISHED });
      expect(c).toMatchObject({ kind: 'specific', group: 'detail', scope: 'detail', slugs: ['maha'] });
      const schema = anthropic.create.mock.calls[0][0].tools[0].input_schema;
      expect(schema.properties.group.description).toContain("'what problem did X address?'");
      expect(schema.properties.group.description).toContain('problem is only for the user\'s own problem');
      expect(schema.properties.scope.description).toContain("'what problem did X address?'");
    });

    it('drops a context the model gave for any other group', async () => {
      classifierSays({ kind: 'broad', group: 'problem', context: { sector: 'agriculture' }, pathway_slugs: [], search_text: 'agri advisory' });
      const c = await classifyQuery({ messages: msgs('I want to implement agri advisory for farmers. Is there any implementation?'), surface: 'analyse', published: PUBLISHED });
      expect(c.group).toBe('problem');
      expect(c).not.toHaveProperty('context');
    });

    it('ignores an unknown group and reads it off the kind', async () => {
      classifierSays({ kind: 'specific', group: 'gossip', pathway_slugs: ['maha'], search_text: 'x' });
      expect(await classifyQuery({ messages: msgs('q'), surface: 'analyse', published: PUBLISHED })).toMatchObject({ kind: 'specific', group: 'detail' });
    });

    it('an overview of a pathway it can\'t find becomes a problem question', async () => {
      classifierSays({ kind: 'specific', group: 'overview', pathway_slugs: ['ghost'], search_text: 'ghost' });
      expect(await classifyQuery({ messages: msgs('Give me an overview of Ghost'), surface: 'analyse', published: PUBLISHED })).toMatchObject({ kind: 'broad', group: 'problem' });
    });

    it.each([
      ['analyse', 'own_situation'],
      ['explore-overview', 'problem'],
    ] as const)('the %s default group, when Haiku fails, is %s', async (surface, group) => {
      anthropic.create.mockRejectedValue(new Error('overloaded'));
      expect((await classifyQuery({ messages: msgs('hello'), surface, published: PUBLISHED })).group).toBe(group);
    });

    it('a document and the contributor chat are always about the user\'s own situation', async () => {
      expect((await classifyQuery({ messages: msgs('q'), surface: 'document', published: PUBLISHED })).group).toBe('own_situation');
      expect((await classifyQuery({ messages: msgs('q'), surface: 'contribute', published: PUBLISHED })).group).toBe('own_situation');
    });
  });

  describe('matchContext', () => {
    const cards: PublishedCard[] = [
      { ...card('maha'), title: 'MahaVISTAAR', description: 'A phone advisory service for farmers', location: 'Pune, India', tags: ['Voice AI', 'Agri Advisory'] },
      { ...card('kenya-voice'), title: 'African Voice AI', description: 'Voice assistants for smallholder farmers', location: 'Nairobi, Kenya', tags: ['Voice AI'] },
      { ...card('blue-dots', 'Health'), title: 'Blue Dots', description: 'Shared infrastructure for health workers', location: 'Bengaluru, India', tags: ['Health workers'] },
    ];

    it('keeps pathways that fall within every part of the context, plurals and noise words aside', () => {
      expect(matchContext(cards, { technology: 'voice-based AI', population: 'smallholder farmers' })).toEqual(['maha', 'kenya-voice']);
      expect(matchContext(cards, { technology: 'voice', location: 'Kenya' })).toEqual(['kenya-voice']);
      expect(matchContext(cards, { sector: 'health', location: 'India' })).toEqual(['blue-dots']);
    });

    it('matches nothing when no card falls within the context', () => {
      expect(matchContext(cards, { location: 'Brazil' })).toEqual([]);
    });

    it('is null when the context names nothing to check', () => {
      expect(matchContext(cards, undefined)).toBeNull();
      expect(matchContext(cards, {})).toBeNull();
      expect(matchContext(cards, { technology: 'AI system' })).toBeNull();
    });
  });

  describe('discovery grounding (problem / context)', () => {
    const IDENTITY_DOC = (slug: string) =>
      [
        '---\ntitle: T\n---',
        `# ${slug}\n\nOpening paragraph of ${slug}.`,
        `## Section 1 — Pathway identity\n\n| Field | Value |\n|---|---|\n| Population served | Farmers of ${slug} |\n| Scale achieved | 1 lakh calls |`,
        '## Section 3 — Micro-innovations\n\n**1. A lesson**\n- Decision: deep detail that should not be in a discovery card.',
        '## Source Trace\n\nsecret.pdf',
      ].join('\n\n');

    beforeEach(() => {
      vi.mocked(getPublishedDocuments).mockImplementation(async (slugs: string[]) => slugs.map((s) => doc(s, IDENTITY_DOC(s))));
    });

    it('problem: each pathway\'s identity and its matching lessons, not the rest of its write-up', async () => {
      classifierSays({ kind: 'broad', group: 'problem', pathway_slugs: [], search_text: 'reduce LLM cost' });
      units = [unit('maha', 1), unit('maha', 2), unit('maha', 3), unit('naya', 4)];
      const g = await buildGrounding({ surface: 'explore-overview', messages: msgs('I want to reduce the LLM cost') });
      expect(g).toMatchObject({ kind: 'broad', group: 'problem', slugs: ['maha', 'naya'] });
      expect(g.text).toContain('# Pathway: maha');
      expect(g.text).toContain('Contributed by: Org');
      expect(g.text).toContain('#### Pathway identity');
      expect(g.text).toContain('Farmers of maha');
      expect(g.text).toContain('Sector: Agriculture');
      expect(g.text).toContain('#### Parts of it that bear on the question');
      expect(g.text.split('(maha), Unit').length - 1).toBe(DISCOVERY_LESSONS_PER_PATHWAY);
      expect(g.text).not.toContain('deep detail that should not be');
      expect(g.text).not.toMatch(/source trace|secret\.pdf/i);
      expect(g.text).not.toContain('Lessons across pathways');
      expectNoOriginals(g.text);
    });

    it(`describes at most ${DISCOVERY_FULL_PATHWAYS} pathways in full and names ${DISCOVERY_EXTRA_PATHWAYS} more by title`, async () => {
      const many = Array.from({ length: 10 }, (_, i) => card(`p${i}`));
      vi.mocked(listPublished).mockResolvedValue(many);
      classifierSays({ kind: 'broad', group: 'problem', pathway_slugs: [], search_text: 'x' });
      units = many.map((c) => unit(c.slug, 1));
      const g = await buildGrounding({ surface: 'explore-overview', messages: msgs('q') });
      expect(getPublishedDocuments).toHaveBeenCalledWith(['p0', 'p1', 'p2', 'p3', 'p4']);
      expect(g.slugs).toEqual(['p0', 'p1', 'p2', 'p3', 'p4']);
      expect(g.text).toContain('## Also found, by title only');
      expect(g.text).toContain('- P7 (p7)');
      expect(g.text).not.toContain('(p8)');
    });

    it('context: metadata matches come first and the scope line states the exact count', async () => {
      const cards: PublishedCard[] = [
        { ...card('maha'), tags: ['Voice AI'], description: 'advisory for farmers' },
        { ...card('kenya'), tags: ['Voice AI'], description: 'assistant for smallholder farmers' },
        { ...card('blue-dots', 'Health'), description: 'health workers' },
      ];
      vi.mocked(listPublished).mockResolvedValue(cards);
      classifierSays({ kind: 'broad', group: 'context', context: { technology: 'voice', population: 'farmers' }, pathway_slugs: [], search_text: 'voice AI farmers' });
      // Search ranks a non-matching pathway first and misses one that matches.
      units = [unit('blue-dots', 1), unit('maha', 1)];
      const g = await buildGrounding({ surface: 'explore-overview', messages: msgs('Any voice AI for farmers?') });
      expect(g.group).toBe('context');
      expect(g.slugs).toEqual(['maha', 'kenya', 'blue-dots']);
      expect(g.text).toContain('Scope: 2 of the 3 published pathways list this context (population: farmers; technology: voice)');
      expect(g.text).toContain('never call the list complete');
      expect(g.text).toContain('say "at least 2" rather than an exact total');
      expect(g.text).toContain('came from a text search');
      // A context question carries no lessons — only what each pathway is.
      expect(g.text).not.toContain('#### Parts of it that bear on the question');
    });

    it('context: when no pathway\'s metadata matches, says so and leans on the search', async () => {
      classifierSays({ kind: 'broad', group: 'context', context: { location: 'Brazil' }, pathway_slugs: [], search_text: 'AI in Brazil' });
      units = [unit('maha', 1)];
      const g = await buildGrounding({ surface: 'explore-overview', messages: msgs('Anything deployed in Brazil?') });
      expect(g.text).toContain('Scope: none of the 3 published pathways lists this context (location: Brazil)');
      expect(g.slugs).toEqual(['maha']);
    });

    it('a write-up with no identity section falls back to its opening', async () => {
      vi.mocked(getPublishedDocuments).mockImplementation(async (slugs: string[]) => slugs.map((s) => doc(s, `# ${s}\n\nOnly an opening paragraph.`)));
      classifierSays({ kind: 'broad', group: 'problem', pathway_slugs: [], search_text: 'x' });
      units = [unit('maha', 1)];
      const g = await buildGrounding({ surface: 'explore-overview', messages: msgs('q') });
      expect(g.text).toContain('#### Opening of the write-up');
      expect(g.text).toContain('Only an opening paragraph.');
    });

    it('nothing found: the plain no-match line', async () => {
      classifierSays({ kind: 'broad', group: 'problem', pathway_slugs: [], search_text: 'quantum farming' });
      const g = await buildGrounding({ surface: 'analyse', messages: msgs('quantum farming?') });
      expect(g.text).toMatch(/No published pathway documents anything/);
      expect(g.group).toBe('problem');
    });

    it('keeps each card within its identity budget', async () => {
      const huge = `# maha\n\nOpening.\n\n## Section 1 — Pathway identity\n\n${'identity fact. '.repeat(3_000)}`;
      vi.mocked(getPublishedDocuments).mockImplementation(async (slugs: string[]) => slugs.map((s) => doc(s, huge)));
      classifierSays({ kind: 'broad', group: 'context', pathway_slugs: [], search_text: 'x' });
      units = [unit('maha', 1)];
      const g = await buildGrounding({ surface: 'explore-overview', messages: msgs('q') });
      expect(estimateTokens(g.text)).toBeLessThan(TOKEN_BUDGETS.discoveryIdentity + 500);
    });
  });

  it('a grounding with nothing published still carries the surface\'s default group', async () => {
    vi.mocked(listPublished).mockResolvedValue([]);
    expect((await buildGrounding({ surface: 'explore-overview', messages: msgs('x') })).group).toBe('problem');
  });
});
