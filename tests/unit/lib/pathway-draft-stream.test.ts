import { describe, expect, it } from 'vitest';
import { completedPathwayDraft, PATHWAY_DRAFT_COMPLETE_MARKER, PATHWAY_DRAFT_MAX_TOKENS } from '@/lib/pathway-draft-stream';

describe('completedPathwayDraft', () => {
  it('returns the draft without the marker the route appends to a finished reply', () => {
    expect(completedPathwayDraft(`# Doc\n\nBody.\n${PATHWAY_DRAFT_COMPLETE_MARKER}`)).toBe('# Doc\n\nBody.');
  });

  it('tolerates trailing whitespace after the marker', () => {
    expect(completedPathwayDraft(`# Doc\n${PATHWAY_DRAFT_COMPLETE_MARKER}\n  \n`)).toBe('# Doc');
  });

  it('keeps the fallback line a finished reply may be', () => {
    const line = 'Not enough of this adoption has been discussed yet to draft a pathway page.';
    expect(completedPathwayDraft(`${line}\n${PATHWAY_DRAFT_COMPLETE_MARKER}`)).toBe(line);
  });

  it.each([
    ['a reply cut off mid-document', '# Doc\n\n**12. A unit that never ends'],
    ['an empty reply', ''],
    ['a marker that is not at the end', `# Doc\n${PATHWAY_DRAFT_COMPLETE_MARKER}\nmore text`],
    ['a partial marker', '# Doc\n<!-- pathway-draft-comp'],
  ])('returns null for %s', (_label, text) => {
    expect(completedPathwayDraft(text)).toBeNull();
  });

  it('allows a full-source pathway in one reply', () => {
    expect(PATHWAY_DRAFT_MAX_TOKENS).toBe(50000);
  });
});
