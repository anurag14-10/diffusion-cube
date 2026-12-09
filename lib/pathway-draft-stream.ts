// The contract between /api/chat's `pathway-draft` mode and the client that
// saves its reply as a draft version (lib/adoption-conversation.ts). A draft
// is saved — and can later be published verbatim — only when the model
// finished it: the route appends PATHWAY_DRAFT_COMPLETE_MARKER after a reply
// that ended normally, and the client refuses any reply without it. That
// covers the model hitting max_tokens, a platform timeout and a dropped
// connection alike, so a cut-off document can never replace a live pathway.
// No server imports: shared by the route and the browser.

// Room for a full-source pathway regenerated in one reply — the draft uses
// the seed's own coverage mode (full source conversion, no unit cap; see
// pathwayDraftSystemPrompt), so it gets the seed's ceiling too
// (scripts/seed-pathways.ts). A 40-unit pathway is ~28k output tokens on
// Sonnet 5.5's tokenizer, and merging into a large seeded pathway adds to
// that; Sonnet 5.5 allows up to 128k. A ceiling, not a target: shorter
// drafts cost no more.
export const PATHWAY_DRAFT_MAX_TOKENS = 96000;

export const PATHWAY_DRAFT_COMPLETE_MARKER = '<!-- pathway-draft-complete -->';

export const PATHWAY_DRAFT_INCOMPLETE_MESSAGE =
  'The pathway draft stopped before it was finished, so nothing was saved. Please try again.';

// The draft without its completion marker, or null when the marker is
// missing — the reply was cut off and must not be saved.
export function completedPathwayDraft(text: string): string | null {
  const trimmed = text.trimEnd();
  if (!trimmed.endsWith(PATHWAY_DRAFT_COMPLETE_MARKER)) return null;
  return trimmed.slice(0, -PATHWAY_DRAFT_COMPLETE_MARKER.length).trimEnd();
}
