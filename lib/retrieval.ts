import Anthropic from '@anthropic-ai/sdk';
import { createAdminClient } from '@/lib/supabase/admin';
import { embedTexts, toPgVector } from '@/lib/embeddings';
import { getPublishedDocuments, listPublished, type PublishedCard } from '@/lib/pathway-store';
import { estimateTokens, truncateToTokens } from '@/lib/tokens';
import { BROAD_DEEP_PATHWAYS, BROAD_UNITS_PER_PATHWAY, TOKEN_BUDGETS } from '@/lib/retrieval-budgets';
import { fitsWhole, writeUpGrounding, type WriteUp, type WriteUpDoc, type WriteUpScope } from '@/lib/write-up-search';
import { recordAiUsage } from '@/lib/ai-usage';
import { logError } from '@/lib/errors';
import { DIMENSIONS, STAGES, UNIT_TYPES, type DimensionCode, type Stage, type UnitType } from '@/lib/dimensions';

// Grounding for Explore and Analyse (docs/features/pathway-storage/, PS-07).
// Instead of handing the model every pathway, each message is grounded on
// what its question needs:
//
//   1. Claude Haiku works out the kind of question (forced tool use, thinking
//      off) — about one pathway (UC1), the person's own situation, across
//      pathways (UC2) or common patterns (UC3) — plus any named pathway,
//      dimension / stage / unit-type filters, whether it wants an overview,
//      and a search text.
//   2. Hybrid search everywhere (vector + keywords, fused by rank):
//        lessons across pathways — match_pathway_units (full text + vector)
//        inside one write-up     — lib/write-up-search.ts (BM25 + vector),
//                                  each hit widened to its whole lesson
//      A write-up is sent whole only when it fits its token budget; past
//      that, the passages the question needs plus an outline of the rest.
//      Answers come from the published write-up alone: a pathway's original
//      source documents are never added to a prompt. Pathways are generated
//      as full conversions of their sources (content/pathway-generation-
//      prompt.md), and the originals hold unreviewed text — internal notes,
//      claims the write-up deliberately left out.
//   3. The results are shaped per kind, each part to a token budget
//      (lib/retrieval-budgets.ts). Pattern counts are computed here, in
//      code, never left to the model.
//
// Nothing here throws on a classifier or embedding failure: a failed
// classification falls back to the surface's default kind, and a failed
// embedding searches by keywords alone. A database error on the lesson search
// does throw — the route's withErrorHandling answers it.

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
export const CLASSIFIER_MODEL = 'claude-haiku-5-5';

export const QUERY_KINDS = ['specific', 'situation', 'broad', 'patterns'] as const;
export type QueryKind = (typeof QUERY_KINDS)[number];

// Where the grounding is for. 'explore-pathway' is the library chat with one
// pathway open (always UC1 on that pathway; Haiku only rewrites the search
// text); 'document' is an Analysis Document / Executive Summary (always the
// user's situation).
export type Surface = 'analyse' | 'contribute' | 'explore-pathway' | 'explore-overview' | 'document';

// How many pathways / lessons each kind looks at. What they cost in the
// prompt is set by TOKEN_BUDGETS.
export const LIMITS = {
  specific: { documents: 2, passages: 5 },
  situation: { pathways: 3, documents: 2, units: 30 },
  broad: { pathways: 8, units: 40 },
  patterns: { units: 40 },
} as const;

const SELECTION_TURNS = 6;

export interface Classification {
  kind: QueryKind;
  slugs: string[];
  dimension?: DimensionCode;
  stage?: Stage;
  unitTypes?: UnitType[];
  // 'overview': a general introduction to a whole pathway.
  scope?: WriteUpScope;
  searchText: string;
  fromModel: boolean;
}

export interface UnitHit {
  id: string;
  pathway_id: string;
  slug: string;
  pathway_title: string;
  sector: string | null;
  unit_number: number;
  title: string;
  unit_type: string;
  dimension: string;
  sub_category: string;
  stage: string;
  applies_when: string;
  fails_when: string;
  body: string;
  score: number;
}

type ChatMessage = { role: string; content: unknown };
type PathwayName = Pick<PublishedCard, 'slug' | 'title' | 'sector'>;

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && typeof b === 'object' && (b as { type?: string }).type === 'text' ? (b as { text: string }).text : ''))
      .join('\n');
  }
  return '';
}

export function lastUserText(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') return textOf(messages[i].content).trim();
  }
  return '';
}

export function defaultClassification(surface: Surface, messages: ChatMessage[], openSlug?: string | null): Classification {
  const searchText = lastUserText(messages);
  if (surface === 'explore-pathway' && openSlug) return { kind: 'specific', slugs: [openSlug], searchText, fromModel: false };
  if (surface === 'explore-overview') return { kind: 'broad', slugs: [], searchText, fromModel: false };
  return { kind: 'situation', slugs: [], searchText, fromModel: false };
}

function usageFlowOf(surface: Surface, flow?: string | null): string | null {
  return surface === 'explore-overview' || surface === 'explore-pathway' ? 'explore' : flow ?? null;
}

// ── 1. Classify ───────────────────────────────────────────────────────────

function classifyTool(slugs: string[]): Anthropic.Tool {
  return {
    name: 'route_question',
    description: 'Report what kind of question the latest user message is, and what to search the pathway corpus for.',
    input_schema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: [...QUERY_KINDS],
          description:
            "specific = about one or two named pathways; situation = about the user's own adoption; broad = what several deployments did about a topic; patterns = what usually happens / common lessons across pathways.",
        },
        pathway_slugs: {
          type: 'array',
          items: { type: 'string', enum: slugs.length ? slugs : ['none'] },
          description: 'Slugs of pathways the question names or clearly means. Empty unless kind is specific.',
        },
        scope: {
          type: 'string',
          enum: ['overview', 'detail'],
          description:
            "overview = a general introduction to a whole pathway ('tell me about X', 'give me details about X', 'what is X'); detail = one particular aspect, or anything else.",
        },
        dimension: { type: ['string', 'null'], enum: [...DIMENSIONS.map((d) => d.code), null] },
        stage: { type: ['string', 'null'], enum: [...STAGES, null] },
        unit_types: { type: 'array', items: { type: 'string', enum: [...UNIT_TYPES] } },
        search_text: {
          type: 'string',
          description: 'The question restated as a short, self-contained search query (resolve pronouns from earlier turns).',
        },
      },
      required: ['kind', 'pathway_slugs', 'search_text'],
    },
  };
}

function classifierPrompt(messages: ChatMessage[], published: PathwayName[], openSlug?: string | null): string {
  const turns = messages
    .slice(-SELECTION_TURNS)
    .map((m) => `${m.role.toUpperCase()}: ${truncateToTokens(textOf(m.content), TOKEN_BUDGETS.classifierTurn)}`)
    .join('\n\n');
  const list = published.map((p) => `- ${p.slug}: ${p.title}${p.sector ? ` (${p.sector})` : ''}`).join('\n');
  return [
    'Route the LATEST user message below. Only set a dimension, stage or unit types when the message clearly asks about one.',
    '',
    'Dimensions: persona (users, their problem and trust), solution (the AI system, data, UX, scale), institution (ownership, governance, workforce, data stewardship, operating model), ecosystem (partners, external dependencies, distribution, procurement).',
    'Stages: Explore, Define, Pilot, Scale. Unit types: Strategic Decision, Tactical Decision, Failure and Fix (what went wrong), Playbook, Toolkit Asset.',
    openSlug ? `\nThe user is looking at the pathway "${openSlug}".` : '',
    '\nPublished pathways:',
    list || '(none)',
    '\nConversation (most recent last):',
    turns,
  ].join('\n');
}

export async function classifyQuery(opts: {
  messages: ChatMessage[];
  surface: Surface;
  published: PathwayName[];
  openSlug?: string | null;
  flow?: string | null;
}): Promise<Classification> {
  const fallback = defaultClassification(opts.surface, opts.messages, opts.openSlug);
  // No classifier call where nothing is left to decide: a document is the
  // user's situation, and the contributor's chat only uses the corpus as a
  // style reference (its situation is enough). An open pathway is always
  // UC1 on it, but Haiku still writes the search text (follow-ups like "who
  // paid for it?") and says whether it wants an overview.
  if (opts.surface === 'document' || opts.surface === 'contribute') return fallback;
  if (!fallback.searchText) return fallback;

  const slugs = opts.published.map((p) => p.slug);
  const usageFlow = usageFlowOf(opts.surface, opts.flow);
  try {
    const result = await anthropic.messages.create({
      model: CLASSIFIER_MODEL,
      max_tokens: 300,
      thinking: { type: 'disabled' },
      output_config: { effort: 'low' },
      tools: [classifyTool(slugs)],
      tool_choice: { type: 'tool', name: 'route_question' },
      messages: [{ role: 'user', content: classifierPrompt(opts.messages, opts.published, opts.openSlug) }],
    });
    recordAiUsage({ mode: 'retrieval-classify', flow: usageFlow, model: result.model, usage: result.usage, ok: true });

    const tool = result.content.find((b) => b.type === 'tool_use');
    if (!tool || tool.type !== 'tool_use') return fallback;
    const input = tool.input as Record<string, unknown>;

    const searchText = typeof input.search_text === 'string' && input.search_text.trim() ? input.search_text.trim() : fallback.searchText;
    const scope: WriteUpScope | undefined = input.scope === 'overview' || input.scope === 'detail' ? input.scope : undefined;
    if (opts.surface === 'explore-pathway' && opts.openSlug) {
      return { kind: 'specific', slugs: [opts.openSlug], ...(scope ? { scope } : {}), searchText, fromModel: true };
    }

    const kind = QUERY_KINDS.find((k) => k === input.kind);
    if (!kind) return fallback;
    const known = new Set(slugs);
    const named = Array.isArray(input.pathway_slugs)
      ? input.pathway_slugs.filter((s): s is string => typeof s === 'string' && known.has(s))
      : [];
    const dimension = DIMENSIONS.find((d) => d.code === input.dimension)?.code;
    const stage = STAGES.find((s) => s === input.stage);
    const unitTypes = Array.isArray(input.unit_types)
      ? input.unit_types.filter((t): t is UnitType => (UNIT_TYPES as readonly string[]).includes(t as string))
      : [];

    // "specific" with no pathway we know of is really a broad question.
    const finalKind: QueryKind = kind === 'specific' && named.length === 0 ? (opts.openSlug ? 'specific' : 'broad') : kind;
    return {
      kind: finalKind,
      slugs: finalKind === 'specific' ? (named.length ? named : opts.openSlug ? [opts.openSlug] : []) : named,
      ...(dimension ? { dimension } : {}),
      ...(stage ? { stage } : {}),
      ...(unitTypes.length ? { unitTypes } : {}),
      ...(scope ? { scope } : {}),
      searchText,
      fromModel: true,
    };
  } catch (err) {
    recordAiUsage({ mode: 'retrieval-classify', flow: usageFlow, model: CLASSIFIER_MODEL, ok: false });
    logError('lib/retrieval', err, { step: 'classify' });
    return fallback;
  }
}

// ── 2. Search ─────────────────────────────────────────────────────────────

async function queryVector(searchText: string): Promise<string | null> {
  if (!searchText) return null;
  try {
    const [v] = await embedTexts([searchText]);
    return v ? toPgVector(v) : null;
  } catch {
    // embedTexts logged it; search by keywords alone.
    return null;
  }
}

// The question's vector, embedded on first use and at most once per message
// however many searches share it.
export function vectorOnce(searchText: string): () => Promise<string | null> {
  let vector: Promise<string | null> | null = null;
  return () => (vector ??= queryVector(searchText));
}

export async function hybridSearch(opts: {
  searchText: string;
  vector?: string | null;
  slugs?: string[];
  dimension?: DimensionCode;
  stage?: Stage;
  unitTypes?: UnitType[];
  count: number;
}): Promise<UnitHit[]> {
  const vector = opts.vector !== undefined ? opts.vector : await queryVector(opts.searchText);
  const { data, error } = await createAdminClient().rpc('match_pathway_units', {
    query_embedding: vector,
    query_text: opts.searchText || null,
    filter_slugs: opts.slugs?.length ? opts.slugs : null,
    filter_dimension: opts.dimension ?? null,
    filter_stage: opts.stage ?? null,
    filter_types: opts.unitTypes?.length ? opts.unitTypes : null,
    match_count: opts.count,
  });
  if (error) throw error;
  return (data ?? []) as UnitHit[];
}

// Below this many distinct pathways, a search narrowed by the classifier's
// dimension / stage / unit-type filters is topped up with an unfiltered one.
export const RELAX_BELOW_PATHWAYS = 3;

type SearchFilters = { dimension?: DimensionCode; stage?: Stage; unitTypes?: UnitType[] };

// What the search did, for the routing log.
interface SearchTrace {
  filteredPathways: number | null; // distinct pathways the filtered search found; null when unfiltered
  relaxed: boolean;
}

// The classifier's filters are a preference, not a requirement: Haiku sets
// them inconsistently (the same question gets a stage on one run and none on
// the next), and as hard SQL filters they can silently drop every pathway
// outside one cell. So when the filtered search finds fewer than
// RELAX_BELOW_PATHWAYS pathways, it is topped up with the same search
// unfiltered — filtered hits first, then the rest, up to `count`. `slugs`
// (the user's sector) is kept in both.
async function searchUnits(opts: {
  searchText: string;
  vector: () => Promise<string | null>;
  slugs?: string[];
  filters: SearchFilters;
  count: number;
  trace: SearchTrace;
}): Promise<UnitHit[]> {
  const { dimension, stage, unitTypes } = opts.filters;
  const vector = await opts.vector();
  const base = { searchText: opts.searchText, vector, slugs: opts.slugs, count: opts.count };
  const filtered = await hybridSearch({ ...base, dimension, stage, unitTypes });
  if (!dimension && !stage && !unitTypes?.length) return filtered;

  const pathways = new Set(filtered.map((u) => u.slug)).size;
  opts.trace.filteredPathways = pathways;
  if (pathways >= RELAX_BELOW_PATHWAYS) return filtered;

  opts.trace.relaxed = true;
  const open = await hybridSearch(base);
  const have = new Set(filtered.map((u) => u.id));
  return [...filtered, ...open.filter((u) => !have.has(u.id))].slice(0, opts.count);
}

// ── 3. Shape ──────────────────────────────────────────────────────────────

export interface PatternGroup {
  key: string;
  dimension: string;
  sub_category: string;
  stage: string;
  unit_type: string;
  pathways: string[]; // distinct slugs
  units: UnitHit[];
}

// Groups units that share a dimension, sub-category, stage and type. A group
// is a pattern only when units from 2+ distinct pathways fall in it — the
// count is computed here and stated in the grounding, never estimated.
export function groupPatterns(units: UnitHit[]): PatternGroup[] {
  const groups = new Map<string, PatternGroup>();
  for (const u of units) {
    const key = `${u.dimension}|${u.sub_category}|${u.stage}|${u.unit_type}`;
    const g = groups.get(key) ?? {
      key, dimension: u.dimension, sub_category: u.sub_category, stage: u.stage, unit_type: u.unit_type, pathways: [], units: [],
    };
    if (!g.pathways.includes(u.slug)) g.pathways.push(u.slug);
    g.units.push(u);
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => b.pathways.length - a.pathways.length || b.units.length - a.units.length);
}

function subCategoryName(id: string): string {
  const [dim, code] = id.split('-');
  return DIMENSIONS.find((d) => d.code === dim)?.subCategories.find((s) => s.code === code)?.name ?? id;
}

function unitBlock(u: UnitHit): string {
  return `#### From "${u.pathway_title}" (${u.slug}), Unit ${u.unit_number}\n${u.body}`;
}

function unitLine(u: UnitHit): string {
  return `- From "${u.pathway_title}" (${u.slug}), Unit ${u.unit_number}: ${u.title}`;
}

// Lessons in rank order: in full while `budget` tokens last, then by title
// only, so a long list stays visible without its full cost.
function unitList(units: UnitHit[], budget: { left: number }): string[] {
  return units.map((u) => {
    const block = unitBlock(u);
    const cost = estimateTokens(block);
    if (cost > budget.left) return unitLine(u);
    budget.left -= cost;
    return block;
  });
}

function joinUnits(lines: string[]): string {
  return lines.reduce((out, line, i) => (i === 0 ? line : `${out}${line.startsWith('- ') && lines[i - 1].startsWith('- ') ? '\n' : '\n\n'}${line}`), '');
}

const NOTHING = 'No published pathway documents anything that matches this question. Say so plainly; do not fill the gap with general knowledge.';

export interface Grounding {
  kind: QueryKind;
  text: string;
  slugs: string[]; // pathways the grounding drew on
  // How each write-up was sent ('whole' | 'passages' | 'overview'), by slug.
  writeUps?: Record<string, WriteUp['mode']>;
}

export async function buildGrounding(opts: {
  surface: Surface;
  messages: ChatMessage[];
  openSlug?: string | null;
  sector?: string | null;
  situationText?: string; // documents: what to search for instead of the last message
  flow?: string | null;
}): Promise<Grounding> {
  const published = await listPublished();
  if (published.length === 0) {
    return { kind: 'broad', text: 'No pathways are published yet. Say so plainly if the user asks about other deployments.', slugs: [] };
  }

  const cls = await classifyQuery({ messages: opts.messages, surface: opts.surface, published, openSlug: opts.openSlug, flow: opts.flow });
  const searchText = (opts.situationText && opts.surface === 'document' ? opts.situationText : cls.searchText) || '';
  const trace: SearchTrace = { filteredPathways: null, relaxed: false };
  const grounding = await shapeGrounding(opts, published, cls, searchText, trace);
  logRouting(opts, cls, searchText, trace, grounding);
  return grounding;
}

// The library chat with one pathway open: its write-up (whole when it fits,
// otherwise the passages the latest question needs, or an overview on the
// opening turn). `stable`: the write-up text is the same every turn (sent
// whole), so it can sit in the cached part of the prompt.
export async function openPathwayGrounding(opts: {
  doc: WriteUpDoc;
  messages: ChatMessage[];
  flow?: string | null;
}): Promise<{ writeUp: string; stable: boolean }> {
  const { doc } = opts;
  const budget = TOKEN_BUDGETS.specificOne;
  const flow = opts.flow ?? 'explore';
  // A write-up that goes whole isn't searched, so Haiku is only asked for a
  // search text when the passages depend on it.
  const cls: Classification =
    opts.messages.length && !fitsWhole(doc, budget)
      ? await classifyQuery({ messages: opts.messages, surface: 'explore-pathway', published: [{ slug: doc.slug, title: doc.title, sector: '' }], openSlug: doc.slug, flow })
      : defaultClassification('explore-pathway', opts.messages, doc.slug);
  const scope: WriteUpScope = cls.scope ?? (cls.searchText ? 'detail' : 'overview');
  const vector = vectorOnce(cls.searchText);
  const writeUp = await writeUpGrounding(doc, { searchText: cls.searchText, vector, budget, scope });
  logRouting({ surface: 'explore-pathway', flow, openSlug: doc.slug }, cls, cls.searchText, { filteredPathways: null, relaxed: false }, {
    kind: 'specific',
    text: writeUp.text,
    slugs: [doc.slug],
    writeUps: { [doc.slug]: writeUp.mode },
  });
  return { writeUp: writeUp.text, stable: writeUp.mode === 'whole' };
}

// One line per grounded message: what the classifier decided, what the
// search returned and what it cost, so a pathway missing from an answer can
// be traced to routing (kind / filters / search text) or to the model
// leaving it out.
function logRouting(
  opts: { surface: Surface; flow?: string | null; openSlug?: string | null },
  cls: Classification,
  searchText: string,
  trace: SearchTrace,
  grounding: Grounding
) {
  try {
    console.info(
      '[retrieval] routed',
      JSON.stringify({
        surface: opts.surface,
        flow: opts.flow ?? null,
        open_slug: opts.openSlug ?? null,
        kind: cls.kind,
        from_model: cls.fromModel,
        named_slugs: cls.slugs,
        dimension: cls.dimension ?? null,
        stage: cls.stage ?? null,
        unit_types: cls.unitTypes ?? [],
        scope: cls.scope ?? null,
        search_text: searchText.slice(0, 200),
        filtered_pathways: trace.filteredPathways,
        relaxed: trace.relaxed,
        result_slugs: grounding.slugs,
        write_ups: grounding.writeUps ?? {},
        grounding_tokens: estimateTokens(grounding.text),
      })
    );
  } catch {
    // Logging must never break a chat.
  }
}

async function shapeGrounding(
  opts: { surface: Surface; sector?: string | null; flow?: string | null },
  published: PublishedCard[],
  cls: Classification,
  searchText: string,
  trace: SearchTrace
): Promise<Grounding> {
  const filters: SearchFilters = { dimension: cls.dimension, stage: cls.stage, unitTypes: cls.unitTypes };
  const vector = vectorOnce(searchText);
  const modes = (docs: { slug: string }[], ups: WriteUp[]) => Object.fromEntries(docs.map((d, i) => [d.slug, ups[i].mode]));

  if (cls.kind === 'specific') {
    const docs = await getPublishedDocuments(cls.slugs.slice(0, LIMITS.specific.documents));
    if (docs.length === 0) return { kind: 'specific', text: NOTHING, slugs: [] };
    const budget = docs.length === 1 ? TOKEN_BUDGETS.specificOne : TOKEN_BUDGETS.specificEach;
    const scope = cls.scope ?? 'detail';
    const ups = await Promise.all(docs.map((d) => writeUpGrounding(d, { searchText, vector, budget, scope })));
    const parts = ups.map((u) => u.text);
    return { kind: 'specific', text: parts.join('\n\n---\n\n'), slugs: docs.map((d) => d.slug), writeUps: modes(docs, ups) };
  }

  if (cls.kind === 'situation') {
    const sector = (opts.sector ?? '').trim().toLowerCase();
    const sectorSlugs = sector
      ? published.filter((p) => p.sector && (p.sector.toLowerCase().includes(sector) || sector.includes(p.sector.toLowerCase()))).map((p) => p.slug)
      : [];
    const units = await searchUnits({ searchText, vector, slugs: sectorSlugs, filters, count: LIMITS.situation.units, trace });
    const ranked: string[] = [];
    for (const u of units) if (!ranked.includes(u.slug)) ranked.push(u.slug);
    const top = ranked.slice(0, LIMITS.situation.pathways);
    if (top.length === 0) return { kind: 'situation', text: NOTHING, slugs: [] };
    const docs = (await getPublishedDocuments(top.slice(0, LIMITS.situation.documents))).sort(
      (a, b) => top.indexOf(a.slug) - top.indexOf(b.slug)
    );
    const budget = opts.surface === 'document' ? TOKEN_BUDGETS.documentEach : TOKEN_BUDGETS.situationEach;
    const ups = await Promise.all(docs.map((d) => writeUpGrounding(d, { searchText, vector, budget, scope: 'detail' })));
    const rest = units.filter((u) => top.includes(u.slug) && !docs.some((d) => d.slug === u.slug));
    const parts = [
      sectorSlugs.length
        ? `These pathways are from the same sector as the user (${opts.sector}). Present one as matching their situation only if it is also the same kind of problem.`
        : 'No published pathway is from the same sector as the user, as far as is known. Any pathway below is an adjacent match: say so in the same breath.',
      ...ups.map((u) => u.text),
      ...(rest.length ? [`## Further relevant lessons\n\n${joinUnits(unitList(rest, { left: TOKEN_BUDGETS.situationUnits }))}`] : []),
    ];
    return { kind: 'situation', text: parts.join('\n\n---\n\n'), slugs: top, writeUps: modes(docs, ups) };
  }

  if (cls.kind === 'broad') {
    const units = await searchUnits({ searchText, vector, filters, count: LIMITS.broad.units, trace });
    // At most LIMITS.broad.pathways pathways, and at most
    // BROAD_UNITS_PER_PATHWAY lessons from any one, so a long pathway
    // can't crowd the others out.
    const kept: UnitHit[] = [];
    const seen: string[] = [];
    const perPathway = new Map<string, number>();
    for (const u of units) {
      if (!seen.includes(u.slug)) {
        if (seen.length >= LIMITS.broad.pathways) continue;
        seen.push(u.slug);
      }
      const n = perPathway.get(u.slug) ?? 0;
      if (n >= BROAD_UNITS_PER_PATHWAY) continue;
      perPathway.set(u.slug, n + 1);
      kept.push(u);
    }
    if (kept.length === 0) return { kind: 'broad', text: NOTHING, slugs: [] };

    // Second stage: the closest pathways' write-ups, searched for the same
    // question, for what their lessons alone don't carry.
    const deepSlugs = seen.slice(0, BROAD_DEEP_PATHWAYS);
    const deepDocs = (await getPublishedDocuments(deepSlugs)).sort((a, b) => deepSlugs.indexOf(a.slug) - deepSlugs.indexOf(b.slug));
    const deep = await Promise.all(
      deepDocs.map((d) =>
        writeUpGrounding(d, {
          searchText,
          vector,
          budget: TOKEN_BUDGETS.broadEach,
          scope: 'detail',
          header: 'minimal',
          allowWhole: false,
          exclude: kept.filter((u) => u.slug === d.slug).map((u) => u.body),
        })
      )
    );
    const deepText = deep.map((u) => u.text).filter(Boolean);
    const text =
      `## Lessons across pathways (${seen.length} pathway${seen.length === 1 ? '' : 's'})\n\nAnswer from every pathway below that genuinely fits the question, closest match first; leave out any that are only a stretch. Credit every point to the pathway it comes from. Name any part of the question none of them covers as a gap. A lesson listed by title only is relevant too; mention it if it fits, without inventing its details.\n\n` +
      joinUnits(unitList(kept, { left: TOKEN_BUDGETS.broadUnits })) +
      (deepText.length
        ? `\n\n## More from the closest pathways' write-ups\n\nPassages from the write-ups of the closest matches, for detail the lessons above don't carry. Credit them to their pathway the same way.\n\n${deepText.join('\n\n')}`
        : '');
    return { kind: 'broad', text, slugs: seen, writeUps: modes(deepDocs, deep) };
  }

  // patterns
  const units = await searchUnits({ searchText, vector, filters, count: LIMITS.patterns.units, trace });
  if (units.length === 0) return { kind: 'patterns', text: NOTHING, slugs: [] };
  const groups = groupPatterns(units);
  const budget = { left: TOKEN_BUDGETS.patternUnits };
  const text =
    '## Lessons grouped by where they sit in the framework\n\nThe pathway counts below are exact. Call something a common pattern ONLY when a group says 2 or more pathways; for a group from one pathway, say that only one pathway shows it. A lesson listed by title only still counts; mention it if it fits, without inventing its details.\n\n' +
    groups
      .map((g) => {
        const head =
          g.pathways.length >= 2
            ? `### Seen in ${g.pathways.length} pathways (${g.pathways.join(', ')})`
            : `### Only one pathway shows this (${g.pathways[0]})`;
        return `${head} — ${g.stage} · ${subCategoryName(g.sub_category)} · ${g.unit_type}\n\n${joinUnits(unitList(g.units, budget))}`;
      })
      .join('\n\n');
  const slugs = [...new Set(units.map((u) => u.slug))];
  return { kind: 'patterns', text, slugs };
}
