import { stripFrontmatter } from '@/lib/strip-frontmatter';
import { stripProvenanceAppendix } from '@/lib/provenance';
import { EMBED_CHUNK_CHARS, EMBED_CHUNK_OVERLAP_CHARS, RRF_K } from '@/lib/retrieval-budgets';

// Pure text helpers for indexing and grounding: cutting text into passages,
// cutting a pathway document by section and lesson, and ranking passages
// against a question (BM25, fused with vector rankings by RRF). No I/O.

export interface Span {
  start: number;
  end: number;
}

function clean(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// Where chunkText cuts `cleaned` (already clean()ed): the passage is
// cleaned.slice(start, end).trim(). Sizes are characters because text is cut
// by position; their token meaning lives in lib/retrieval-budgets.ts.
function chunkSpans(cleaned: string, size: number, overlap: number): Span[] {
  const spans: Span[] = [];
  let start = 0;
  while (start < cleaned.length) {
    let end = Math.min(start + size, cleaned.length);
    if (end < cleaned.length) {
      const window = cleaned.slice(start, end);
      const para = window.lastIndexOf('\n\n');
      const sentence = Math.max(window.lastIndexOf('. '), window.lastIndexOf('.\n'));
      const cut = para > size * 0.5 ? para : sentence > size * 0.5 ? sentence + 1 : -1;
      if (cut > 0) end = start + cut;
    }
    if (cleaned.slice(start, end).trim()) spans.push({ start, end });
    if (end >= cleaned.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return spans;
}

// Cuts text into embeddable passages (~EMBED_CHUNK_TOKENS gte-small tokens),
// breaking at a paragraph or sentence where it can, with an overlap carried
// into the next passage so no sentence is lost at a seam.
export function chunkText(text: string, size = EMBED_CHUNK_CHARS, overlap = EMBED_CHUNK_OVERLAP_CHARS): string[] {
  const cleaned = clean(text);
  if (!cleaned) return [];
  return chunkSpans(cleaned, size, overlap).map((s) => cleaned.slice(s.start, s.end).trim());
}

export interface DocumentChunk {
  section: string; // the section's heading, without the leading #s ('' before the first heading)
  chunk_index: number;
  text: string; // starts with the section heading, so each passage says where it's from
}

export interface SectionChunk extends Span {
  chunk_index: number; // document-wide, as stored in pathway_doc_chunks
  text: string; // exactly the embedded passage
}

// A ### heading or a lesson title (**12. Title**) inside a section.
export interface SectionMark {
  offset: number;
  kind: 'heading' | 'title';
  text: string;
}

export interface DocSection {
  heading: string;
  text: string; // the section body, cleaned; every span below indexes into it
  chunks: SectionChunk[];
  // Self-contained stretches: a lesson, a sub-section. A search hit expands
  // to the blocks it touches, so the model reads the whole lesson.
  blocks: Span[];
  marks: SectionMark[];
}

// A block starts at a ###+ heading, a --- rule, or a numbered bold title.
const BLOCK_START = /^(#{3,6}\s|-{3,}\s*$|\*\*\d+[.)]\s)/;
const SUBHEADING = /^#{3,6}\s+(.+?)\s*#*\s*$/;
const TITLE = /^\*\*(\d+[.)]\s*.+?)\*\*/;

function structure(text: string): { blocks: Span[]; marks: SectionMark[] } {
  const starts = [0];
  const marks: SectionMark[] = [];
  let offset = 0;
  for (const line of text.split('\n')) {
    if (offset > 0 && BLOCK_START.test(line)) starts.push(offset);
    const heading = line.match(SUBHEADING);
    const title = line.match(TITLE);
    if (heading) marks.push({ offset, kind: 'heading', text: heading[1].trim() });
    else if (title) marks.push({ offset, kind: 'title', text: title[1].trim() });
    offset += line.length + 1;
  }
  const blocks = starts.map((start, i) => ({ start, end: starts[i + 1] ?? text.length }));
  return { blocks, marks };
}

// The adopter-facing pathway document (frontmatter and the contributor-only
// Source Trace removed), cut at its #/## headings, with each section's
// embedded passages, lessons and sub-headings located in it.
export function documentSections(markdown: string, size = EMBED_CHUNK_CHARS): DocSection[] {
  const body = stripProvenanceAppendix(stripFrontmatter(markdown)).trim();
  if (!body) return [];

  const raw: { heading: string; lines: string[] }[] = [{ heading: '', lines: [] }];
  for (const line of body.split('\n')) {
    const h = line.match(/^#{1,2}\s+(.+?)\s*#*\s*$/);
    if (h) raw.push({ heading: h[1].trim(), lines: [] });
    else raw[raw.length - 1].lines.push(line);
  }

  const out: DocSection[] = [];
  let chunkIndex = 0;
  for (const s of raw) {
    const text = clean(s.lines.join('\n'));
    if (!text) continue;
    const prefix = s.heading ? `${s.heading}\n` : '';
    const chunks = chunkSpans(text, Math.max(400, size - prefix.length), EMBED_CHUNK_OVERLAP_CHARS).map((span) => ({
      ...span,
      chunk_index: chunkIndex++,
      text: `${prefix}${text.slice(span.start, span.end).trim()}`,
    }));
    out.push({ heading: s.heading, text, chunks, ...structure(text) });
  }
  return out;
}

// The passages pathway_doc_chunks stores and embeds for a document.
export function documentChunks(markdown: string, size = EMBED_CHUNK_CHARS): DocumentChunk[] {
  return documentSections(markdown, size).flatMap((s) =>
    s.chunks.map((c) => ({ section: s.heading, chunk_index: c.chunk_index, text: c.text }))
  );
}

// ── Keyword ranking ───────────────────────────────────────────────────────

const STOP_WORDS = new Set(
  'a an and are as at be but by did do does for from had has have how i if in into is it its of on or our so that the their them then there these they this to was we were what when where which who why will with would you your about can could should after before than more most other some such only'.split(' ')
);

// Words are letters, digits AND combining marks (\p{M}): Devanagari vowel
// signs are marks, and without them "किसान" would split into fragments.
const WORD = /[\p{L}\p{M}\p{N}]+/gu;

export function keywordsOf(text: string): string[] {
  return [...new Set((text.toLowerCase().match(WORD) ?? []).filter((w) => w.length > 1 && !STOP_WORDS.has(w)))];
}

// Light English suffix folding, so "farmers" meets "farmer" and "selected"
// meets "select". Other scripts are left as they are.
export function stem(word: string): string {
  if (word.length <= 4 || !/^[a-z]+$/.test(word)) return word;
  if (word.endsWith('ies') && word.length > 5) return `${word.slice(0, -3)}y`;
  if (word.endsWith('sses')) return word.slice(0, -2);
  if (word.endsWith('ing') && word.length > 6) return word.slice(0, -3);
  if (word.endsWith('ed') && word.length > 5) return word.slice(0, -2);
  if (/(ches|shes|xes|zes)$/.test(word)) return word.slice(0, -2);
  if (word.endsWith('s') && !/(ss|us|is)$/.test(word)) return word.slice(0, -1);
  return word;
}

function termsOf(text: string): string[] {
  return (text.toLowerCase().match(WORD) ?? []).filter((w) => w.length > 1 && !STOP_WORDS.has(w)).map(stem);
}

export interface Ranked {
  index: number;
  score: number;
}

// Okapi BM25 over `passages` for `query`: passages sharing at least one
// query term, best first. Rare terms weigh more than common ones, and a long
// passage doesn't win just by being long.
export function bm25Rank(passages: string[], query: string, k1 = 1.2, b = 0.75): Ranked[] {
  const queryTerms = [...new Set(termsOf(query))];
  if (queryTerms.length === 0 || passages.length === 0) return [];
  const docs = passages.map((p) => {
    const counts = new Map<string, number>();
    const terms = termsOf(p);
    for (const t of terms) counts.set(t, (counts.get(t) ?? 0) + 1);
    return { counts, length: terms.length };
  });
  const avgLength = docs.reduce((n, d) => n + d.length, 0) / docs.length || 1;
  const idf = new Map(
    queryTerms.map((t) => {
      const df = docs.filter((d) => d.counts.has(t)).length;
      return [t, Math.log(1 + (docs.length - df + 0.5) / (df + 0.5))];
    })
  );
  const ranked: Ranked[] = [];
  docs.forEach((d, index) => {
    let score = 0;
    for (const t of queryTerms) {
      const tf = d.counts.get(t) ?? 0;
      if (tf > 0) score += (idf.get(t) ?? 0) * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * d.length) / avgLength)));
    }
    if (score > 0) ranked.push({ index, score });
  });
  return ranked.sort((a, b2) => b2.score - a.score || a.index - b2.index);
}

// Reciprocal Rank Fusion: each ranking adds 1 / (k + rank) to the keys in it,
// so an item both rankings place high beats one only a single ranking likes.
// Ties keep first-seen order.
export function rrfFuse(rankings: string[][], k = RRF_K): { key: string; score: number }[] {
  const scores = new Map<string, number>();
  for (const ranking of rankings) {
    ranking.forEach((key, i) => scores.set(key, (scores.get(key) ?? 0) + 1 / (k + i + 1)));
  }
  return [...scores.entries()].map(([key, score]) => ({ key, score })).sort((a, b) => b.score - a.score);
}
