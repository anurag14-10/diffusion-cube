// Every size limit retrieval works to, in one place and in tokens
// (lib/retrieval.ts, lib/write-up-search.ts, lib/text-chunks.ts).
//
// Two different tokenizers are involved:
//   - gte-small tokens, for what gets embedded. gte-small reads at most 512
//     and silently drops the rest, so an embedded chunk stays near 400. That
//     is a ceiling of the model, not a cost choice: a bigger chunk would only
//     make its tail invisible to semantic search. Changing these values means
//     re-indexing every pathway (indexPublishedVersion).
//   - Claude tokens (lib/tokens.ts estimateTokens), for what goes into a
//     prompt. These are cost choices; change them freely, no re-index.

// ── Embedding (gte-small) ─────────────────────────────────────────────────
export const EMBED_CHUNK_TOKENS = 400;
export const EMBED_CHUNK_OVERLAP_TOKENS = 50;
// gte-small's WordPiece reads English at roughly 4 characters a token. Text is
// cut by character position, so the token sizes above are converted here.
export const GTE_CHARS_PER_TOKEN = 4;
export const EMBED_CHUNK_CHARS = EMBED_CHUNK_TOKENS * GTE_CHARS_PER_TOKEN;
export const EMBED_CHUNK_OVERLAP_CHARS = EMBED_CHUNK_OVERLAP_TOKENS * GTE_CHARS_PER_TOKEN;
// The longest search text a message is searched by, for both halves of
// match_pathway_units. A contributor's turn has no classifier (it would only
// paraphrase pasted documents), so its search text is the whole message,
// uploaded documents included: three short documents (8.7k chars) took the
// keyword half 15s and hit the database's 8s statement timeout, failing the
// chat turn. The first 400 gte tokens (~1.6k chars, ~0.5s) already say what
// the deployment is about, and gte-small reads no more than 512 anyway.
export const SEARCH_QUERY_TOKENS = 400;
export const SEARCH_QUERY_CHARS = SEARCH_QUERY_TOKENS * GTE_CHARS_PER_TOKEN;

// ── Prompt budgets (Claude tokens) ────────────────────────────────────────
// Sized for claude-sonnet-5-5's tokenizer. Raised ~1.2x from the Sonnet 4.6
// values (with LATIN_CHARS_PER_TOKEN going 3.5 → 2.9) so each budget still
// holds the same amount of text; Sonnet 5.5's lower per-token price keeps
// the cost about where it was.
export const TOKEN_BUDGETS = {
  // Each conversation turn the classifier reads.
  classifierTurn: 1_800,
  // One pathway's write-up: the question is about it (UC1).
  specificOne: 9_600,
  // Each write-up when the question names two pathways.
  specificEach: 6_000,
  // Each of the two closest write-ups for the user's own situation.
  situationEach: 6_000,
  // Each write-up for an Analysis Document / Executive Summary.
  documentEach: 14_400,
  // The further lessons listed under a situation answer.
  situationUnits: 6_000,
  // Lessons across pathways (UC2): the lessons themselves…
  broadUnits: 9_600,
  // …and passages from each of the closest pathways' write-ups.
  broadEach: 1_800,
  // Pattern groups (UC3): full lesson text up to here, titles after it.
  patternUnits: 12_000,
  // The largest stretch one search hit expands to (a whole lesson, usually).
  block: 1_800,
  // The outline of a write-up's sections and lessons.
  outline: 1_200,
  // A write-up's frontmatter (title, sector, stage, …).
  frontmatter: 360,
  // A write-up's opening paragraph(s).
  intro: 720,
  // An overview (G3): the pathway-identity section, before the openings of
  // the other sections.
  overviewIdentity: 3_000,
  // Discovery answers (G1/G2): each pathway's identity section…
  discoveryIdentity: 900,
  // …and, for a problem question (G1), each of its lessons that match the
  // problem.
  discoveryLesson: 500,
} as const;

// UC2: how many of the closest pathways also get write-up passages, and how
// many of one pathway's lessons may sit in the list, so one long pathway
// can't crowd out the rest.
export const BROAD_DEEP_PATHWAYS = 3;
export const BROAD_UNITS_PER_PATHWAY = 6;

// Discovery answers (G1/G2): how many pathways are described in full, how
// many more are named by title only ("also documented: …"), and how many of
// a pathway's matching lessons a problem question (G1) carries.
export const DISCOVERY_FULL_PATHWAYS = 5;
export const DISCOVERY_EXTRA_PATHWAYS = 3;
export const DISCOVERY_LESSONS_PER_PATHWAY = 2;

// ── Hybrid search over a write-up ─────────────────────────────────────────
// Candidates each half (vector, BM25) contributes before the two rankings are
// fused, and the Reciprocal Rank Fusion constant (the same 50 as
// match_pathway_units).
export const SEMANTIC_CANDIDATES = 30;
export const KEYWORD_CANDIDATES = 30;
export const RRF_K = 50;
// Best-ranked passages the coverage check reads.
export const COVERAGE_PASSAGES = 5;
