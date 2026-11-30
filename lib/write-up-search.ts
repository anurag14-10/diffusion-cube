import { createAdminClient } from '@/lib/supabase/admin';
import { logError } from '@/lib/errors';
import { adopterDocument } from '@/lib/pathway-store';
import { datedLine } from '@/lib/wiki-loader';
import { bm25Rank, documentSections, rrfFuse, type DocSection, type Span } from '@/lib/text-chunks';
import { estimateTokens, truncateToTokens } from '@/lib/tokens';
import { COVERAGE_PASSAGES, EMBED_CHUNK_OVERLAP_CHARS, KEYWORD_CANDIDATES, SEMANTIC_CANDIDATES, TOKEN_BUDGETS } from '@/lib/retrieval-budgets';

// One published pathway's write-up, cut down to what a question needs and to
// a token budget, instead of sent whole (docs/features/pathway-storage/).
//
//   1. Fits the budget? Sent whole — nothing to save.
//   2. Hybrid search over its passages (the ones pathway_doc_chunks embeds):
//        semantic — match_pathway_doc_chunks, nearest by gte-small vector
//        keyword  — BM25 over the same passages, in memory
//        fused    — Reciprocal Rank Fusion of the two rankings
//   3. Small-to-big: each hit expands to the whole lesson / sub-section it
//      sits in (TOKEN_BUDGETS.block), taken best first until the budget is
//      spent, then put back in document order with […] between gaps.
//   4. A header the model always gets: name, contributor, date, frontmatter,
//      opening, and an outline of every section and lesson — so it can tell
//      "not in these passages" from "not in this pathway".
//
// An overview question ("tell me about X", the library's opening turn) gets
// the opening of every section instead of search hits.
//
// No migration: the semantic half reads the existing embedded passages, and
// the keyword half re-cuts the published text with the same documentChunks()
// that indexing uses, so both name the same passages. Never throws: a failed
// vector search leaves the keyword half; no hits at all falls back to the
// overview.

export interface WriteUpDoc {
  slug: string;
  title: string;
  content: string;
  contributor_org: string | null;
  created_at: string;
}

export type WriteUpScope = 'detail' | 'overview';

export interface WriteUpOptions {
  searchText: string;
  // The question's vector, computed at most once per message by the caller.
  vector: () => Promise<string | null>;
  budget: number;
  scope?: WriteUpScope;
  // 'minimal': a name line and the passages only (lessons across pathways).
  header?: 'full' | 'minimal';
  // false: always passages, never the whole write-up.
  allowWhole?: boolean;
  // Text already in the prompt (e.g. lessons listed above): a passage that
  // repeats one is skipped.
  exclude?: string[];
}

export interface WriteUp {
  text: string;
  mode: 'whole' | 'passages' | 'overview';
  tokens: number;
  // The best-ranked passages, for the coverage check ([] when not searched).
  top: string[];
}

const norm = (text: string) => text.replace(/\s+/g, ' ').trim();

// ── Header ────────────────────────────────────────────────────────────────

function frontmatterOf(markdown: string): string {
  return markdown.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---/)?.[1]?.trim() ?? '';
}

function nameBlock(doc: WriteUpDoc): string {
  const contributor = doc.contributor_org ? `Contributed by: ${doc.contributor_org}\n\n` : '';
  return `# Pathway: ${doc.slug}\n\n${contributor}${datedLine(doc.content, doc.created_at)}`;
}

// Every section, its sub-headings and its lessons' titles. Lesson titles are
// dropped first when it runs over TOKEN_BUDGETS.outline.
export function outlineOf(sections: DocSection[]): string {
  const render = (withTitles: boolean) =>
    sections
      .filter((s) => s.heading)
      .map((s) => {
        // Sub-sections, each with the lessons under it: "Persona: 1. …; 2. … | Solution: …"
        const groups: { heading: string | null; titles: string[] }[] = [];
        for (const m of s.marks) {
          if (m.kind === 'heading') groups.push({ heading: m.text, titles: [] });
          else if (withTitles) {
            if (!groups.length) groups.push({ heading: null, titles: [] });
            groups[groups.length - 1].titles.push(m.text);
          }
        }
        const parts = groups.map((g) => {
          const titles = g.titles.join('; ');
          return g.heading ? (titles ? `${g.heading}: ${titles}` : g.heading) : titles;
        });
        return parts.length ? `- ${s.heading} — ${parts.join(' | ')}` : `- ${s.heading}`;
      })
      .join('\n');
  const full = render(true);
  if (estimateTokens(full) <= TOKEN_BUDGETS.outline) return full;
  return truncateToTokens(render(false), TOKEN_BUDGETS.outline);
}

function headerOf(doc: WriteUpDoc, sections: DocSection[]): string {
  const fm = truncateToTokens(frontmatterOf(doc.content), TOKEN_BUDGETS.frontmatter);
  const outline = outlineOf(sections);
  return [
    nameBlock(doc).trimEnd(),
    fm,
    outline ? `## Outline of the full write-up\n\n${outline}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

// ── Spans ─────────────────────────────────────────────────────────────────

function mergeSpans(spans: Span[]): Span[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const out: Span[] = [];
  for (const s of sorted) {
    const last = out[out.length - 1];
    if (last && s.start <= last.end) last.end = Math.max(last.end, s.end);
    else out.push({ ...s });
  }
  return out;
}

// Tokens `span` would add on top of what is already chosen in its section.
function addedTokens(text: string, chosen: Span[], span: Span): number {
  let tokens = 0;
  let cursor = span.start;
  for (const c of mergeSpans(chosen)) {
    if (c.end <= cursor || c.start >= span.end) continue;
    if (c.start > cursor) tokens += estimateTokens(text.slice(cursor, c.start));
    cursor = Math.max(cursor, c.end);
  }
  if (cursor < span.end) tokens += estimateTokens(text.slice(cursor, span.end));
  return tokens;
}

// The lesson / sub-section(s) a passage sits in, when they fit one block's
// budget; otherwise the passage alone. A block the passage only grazes — by
// about the overlap carried over from the passage before — doesn't count.
function expandToBlocks(section: DocSection, span: Span): Span {
  const graze = EMBED_CHUNK_OVERLAP_CHARS + 50;
  const touched = section.blocks.filter((b) => {
    const overlap = Math.min(b.end, span.end) - Math.max(b.start, span.start);
    return overlap > 0 && (overlap > graze || overlap >= (b.end - b.start) / 2);
  });
  if (!touched.length) return span;
  const wide = { start: touched[0].start, end: touched[touched.length - 1].end };
  return estimateTokens(section.text.slice(wide.start, wide.end)) <= TOKEN_BUDGETS.block ? wide : span;
}

function tidy(part: string): string {
  return part
    .replace(/^(?:\s*-{3,}\s*\n)+/, '')
    .replace(/(?:\n\s*-{3,}\s*)+$/, '')
    .trim();
}

function subheadingAt(section: DocSection, offset: number): string | null {
  let found: string | null = null;
  for (const m of section.marks) {
    if (m.offset > offset) break;
    if (m.kind === 'heading') found = m.text;
  }
  return found;
}

function renderChosen(sections: DocSection[], chosen: Span[][]): string {
  const out: string[] = [];
  sections.forEach((s, i) => {
    if (!chosen[i].length) return;
    const parts = mergeSpans(chosen[i])
      .map((span) => {
        const body = tidy(s.text.slice(span.start, span.end));
        if (!body) return '';
        const sub = subheadingAt(s, span.start);
        return sub && !body.startsWith('#') ? `### ${sub}\n\n${body}` : body;
      })
      .filter(Boolean);
    if (parts.length) out.push(`## ${s.heading || 'Opening'}\n\n${parts.join('\n\n[…]\n\n')}`);
  });
  return out.join('\n\n');
}

// ── Search ────────────────────────────────────────────────────────────────

interface Piece {
  section: number;
  span: Span;
  text: string;
}

async function semanticOrder(slug: string, vector: string | null, known: Set<string>): Promise<string[]> {
  if (!vector) return [];
  try {
    const { data, error } = await createAdminClient().rpc('match_pathway_doc_chunks', {
      query_embedding: vector,
      pathway_slug: slug,
      match_count: SEMANTIC_CANDIDATES,
    });
    if (error) throw error;
    // A stored passage the current cut doesn't produce (the chunker changed
    // and the pathway wasn't re-indexed) is left out; BM25 still covers it.
    return ((data ?? []) as { text: string }[]).map((r) => norm(r.text)).filter((k) => known.has(k));
  } catch (err) {
    logError('lib/write-up-search', err, { step: 'semantic passages', pathway_slug: slug });
    return [];
  }
}

async function rankPassages(slug: string, pieces: Piece[], searchText: string, vector: () => Promise<string | null>): Promise<Piece[]> {
  const byKey = new Map<string, Piece>();
  for (const p of pieces) if (!byKey.has(norm(p.text))) byKey.set(norm(p.text), p);
  const semantic = await semanticOrder(slug, await vector(), new Set(byKey.keys()));
  const keyword = bm25Rank(pieces.map((p) => p.text), searchText)
    .slice(0, KEYWORD_CANDIDATES)
    .map((r) => norm(pieces[r.index].text));
  return rrfFuse([semantic, keyword]).map((f) => byKey.get(f.key)!);
}

const PASSAGES_NOTE =
  "_The passages below are the parts of this write-up that best match the latest question — not the whole write-up. The outline above lists everything it covers: if the question is about something listed there but not shown below, say which part covers it and offer to go into it, rather than saying the pathway doesn't document it._";

const OVERVIEW_NOTE =
  '_Below is the opening of each part of this write-up — an overview, not the whole write-up. The outline above lists everything it covers; offer to go deeper into any part._';

// Section 1 of every write-up ("## Section 1 — Pathway identity"): the
// problem, who it serves, where, the stage reached, and scale and outcomes
// with their dates — what an overview (G3) and a discovery answer (G1/G2)
// are built from.
const IDENTITY_HEADING = /pathway identity|^section\s*1\b/i;

export function isIdentityHeading(heading: string): boolean {
  return IDENTITY_HEADING.test(heading);
}

// A write-up's identity section, cut to `budget` tokens ('' when it has
// none — older or hand-written write-ups).
export function identitySection(content: string, budget: number): string {
  const s = documentSections(content).find((x) => x.heading && isIdentityHeading(x.heading));
  if (!s) return '';
  const body = truncateToTokens(s.text, budget);
  return body ? `${tidy(body)}${body.length < s.text.length ? '\n\n[…]' : ''}` : '';
}

// A write-up's opening paragraph(s), cut to `budget` tokens.
export function openingOf(content: string, budget: number): string {
  const first = documentSections(content)[0];
  return first ? tidy(truncateToTokens(first.text, budget)) : '';
}

// The opening of every section, an even share of the budget each — except
// the identity section, which goes in as far as TOKEN_BUDGETS.overviewIdentity
// first, since it carries what an overview is about (problem, users, place,
// status, scale and outcomes).
function overview(sections: DocSection[], budget: number, header: string): WriteUp {
  const filled = sections.filter((s) => s.text);
  const room = Math.max(0, budget - estimateTokens(header) - estimateTokens(OVERVIEW_NOTE));
  const bodies = new Map<number, string>();
  let used = 0;
  const identity = filled.findIndex((s) => s.heading && isIdentityHeading(s.heading));
  if (identity >= 0) {
    const body = truncateToTokens(filled[identity].text, Math.min(TOKEN_BUDGETS.overviewIdentity, room));
    if (body) {
      bodies.set(identity, body);
      used += estimateTokens(body);
    }
  }
  const others = filled.length - (bodies.size ? 1 : 0);
  const share = Math.min(1_000, Math.max(150, Math.floor((room - used) / Math.max(1, others))));
  filled.forEach((s, i) => {
    if (bodies.has(i) || used >= room) return;
    const opening = truncateToTokens(s.text, Math.min(share, room - used));
    if (!opening) return;
    used += estimateTokens(opening);
    bodies.set(i, opening);
  });
  const parts = filled.flatMap((s, i) => {
    const body = bodies.get(i);
    return body ? [`## ${s.heading || 'Opening'}\n\n${tidy(body)}${body.length < s.text.length ? '\n\n[…]' : ''}`] : [];
  });
  const text = [header, OVERVIEW_NOTE, ...parts].join('\n\n');
  return { text, mode: 'overview', tokens: estimateTokens(text), top: [] };
}

function wholeText(doc: WriteUpDoc, minimal: boolean): string {
  return minimal ? `#### From the write-up of "${doc.title}" (${doc.slug})\n\n${adopterDocument(doc)}` : `${nameBlock(doc)}${adopterDocument(doc)}`;
}

// Whether the write-up goes whole within `budget` (so it needn't be searched).
export function fitsWhole(doc: WriteUpDoc, budget: number): boolean {
  return estimateTokens(wholeText(doc, false)) <= budget;
}

export async function writeUpGrounding(doc: WriteUpDoc, opts: WriteUpOptions): Promise<WriteUp> {
  const minimal = opts.header === 'minimal';
  const whole = wholeText(doc, minimal);
  const wholeTokens = estimateTokens(whole);
  if (opts.allowWhole !== false && wholeTokens <= opts.budget) {
    return { text: whole, mode: 'whole', tokens: wholeTokens, top: [] };
  }

  const sections = documentSections(doc.content);
  const header = minimal ? `#### From the write-up of "${doc.title}" (${doc.slug})` : headerOf(doc, sections);
  if (!minimal && (opts.scope === 'overview' || !opts.searchText.trim())) {
    return overview(sections, opts.budget, header);
  }

  const pieces: Piece[] = sections.flatMap((s, section) => s.chunks.map((c) => ({ section, span: { start: c.start, end: c.end }, text: c.text })));
  const ranked = opts.searchText.trim() && pieces.length ? await rankPassages(doc.slug, pieces, opts.searchText, opts.vector) : [];
  if (ranked.length === 0) {
    return minimal ? { text: '', mode: 'passages', tokens: 0, top: [] } : overview(sections, opts.budget, header);
  }

  const chosen: Span[][] = sections.map(() => []);
  let used = estimateTokens(header) + (minimal ? 0 : estimateTokens(PASSAGES_NOTE));
  // The opening paragraph(s) always come along with the full header.
  if (!minimal && sections[0]) {
    const intro = truncateToTokens(sections[0].text, TOKEN_BUDGETS.intro);
    if (intro) {
      chosen[0].push({ start: 0, end: intro.length });
      used += estimateTokens(intro);
    }
  }

  const excluded = (opts.exclude ?? []).map(norm).filter((e) => e.length >= 40).map((e) => e.slice(0, 120));
  for (const p of ranked) {
    if (used >= opts.budget) break;
    const section = sections[p.section];
    const wide = expandToBlocks(section, p.span);
    if (excluded.length) {
      const flat = norm(section.text.slice(Math.min(wide.start, p.span.start), Math.max(wide.end, p.span.end)));
      if (excluded.some((e) => flat.includes(e))) continue;
    }
    for (const span of [wide, p.span]) {
      const cost = addedTokens(section.text, chosen[p.section], span);
      if (used + cost <= opts.budget) {
        chosen[p.section].push(span);
        used += cost;
        break;
      }
    }
  }

  const body = renderChosen(sections, chosen);
  const top = ranked.slice(0, COVERAGE_PASSAGES).map((p) => p.text);
  if (!body) return { text: minimal ? '' : header, mode: 'passages', tokens: estimateTokens(header), top };
  const text = minimal ? `${header}\n\n${body}` : `${header}\n\n${PASSAGES_NOTE}\n\n${body}`;
  return { text, mode: 'passages', tokens: estimateTokens(text), top };
}
