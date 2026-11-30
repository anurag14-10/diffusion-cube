import { describe, expect, it } from 'vitest';
import { adopterFacingText, checkCoverage, formatCoverageReport } from '@/lib/pathway-coverage';

function doc(body: string, appendix = ''): string {
  return `---\ntitle: X\ntimestamp: 2026-07-01\n---\n\n# X\n\n## Section 1 — Pathway identity\n\n${body}\n${appendix}`;
}

describe('checkCoverage — figures', () => {
  it('reports a source figure the document leaves out, and a document figure no source states', () => {
    const r = checkCoverage(
      'Barely one field officer for every 2,000 farmers. Advisory queries were 67% of spend.',
      doc('Advisory queries were 67% of spend. Mandi data had a 48-hour lag.')
    );
    expect(r.missingNumbers).toEqual(['2000']);
    expect(r.unsupportedNumbers).toEqual(['48']);
  });

  it('treats 342K, 342,000 and 0.342 million as the same figure', () => {
    for (const written of ['342K+ users', '342,000+ users', '0.342 million users']) {
      const r = checkCoverage('342,000+ unique users', doc(written));
      expect(r.missingNumbers, written).toEqual([]);
      expect(r.unsupportedNumbers, written).toEqual([]);
    }
  });

  it('keeps lakh and crore as written', () => {
    const r = checkCoverage('17 lakh farmers; ₹18 crore a year', doc('17 lakh farmers; ₹18 crore a year'));
    expect(r).toMatchObject({ missingNumbers: [], unsupportedNumbers: [] });
  });

  it('ignores lone digits unless money, a percent or a unit makes them a figure', () => {
    const r = checkCoverage('Step 3 of the plan. TP=8.', doc('In 2 places, a ₹2 saving, a 5% premium and 3 weeks.'));
    expect(r.unsupportedNumbers).toEqual(['2', '3', '5']);
    expect(r.missingNumbers).toEqual([]);
  });

  it('ignores the structural numbers the template adds: unit, section and gap references, list markers, # cells, src keys', () => {
    const r = checkCoverage(
      'Nothing numeric here.',
      doc(
        [
          '**12. A unit title**',
          'See Units 15 and 16, Unit 40, Section 2, gap 11, open questions 3–10, learning #18, src-01.',
          '1. first step',
          '| 27 | Checklist | Toolkit Asset | Before launch |',
          'Units 4, 19–22, 34–37 at Pilot.',
        ].join('\n')
      )
    );
    expect(r.unsupportedNumbers).toEqual([]);
  });

  it('ignores the frontmatter (timestamp) and the contributor-only appendix', () => {
    const r = checkCoverage(
      'Nothing numeric here.',
      doc('Body.', '\n---\n\n## Source Trace appendix — contributor-facing only\n\n- Excluded: a 48-hour lag claim from 2024.')
    );
    expect(r.unsupportedNumbers).toEqual([]);
  });

  it('drops source page footers, "#N" cross-references and table-row indexes', () => {
    const source = [
      'Deployment Pathway · People+AI · p.17',
      'Most relevant learnings: #10, #13',
      '10',
      'Name the data owner',
      '11 AI reveals institutional data gaps',
    ].join('\n');
    expect(checkCoverage(source, doc('Name the data owner. AI reveals institutional data gaps.')).missingNumbers).toEqual([]);
  });
});

describe('checkCoverage — names', () => {
  it('reports acronyms, mixed-case and model names on either side', () => {
    const r = checkCoverage(
      'Data from IMD, MahaDBT and AgriStack. Advisory runs on Qwen3.5-27B.',
      doc('Data from IMD and the APMCs. Advisory runs on Qwen3.5-27B.')
    );
    expect(r.missingNames).toEqual(['AgriStack', 'MahaDBT']);
    expect(r.unsupportedNames).toEqual(['APMC']);
  });

  it('treats a plural acronym as the same name (APMCs = APMC) and matches case-insensitively', () => {
    const r = checkCoverage('mandi prices at 307 APMCs', doc('Prices come from each APMC.'));
    expect(r).toMatchObject({ missingNames: [], unsupportedNames: [] });
  });

  it('picks up a capitalised word mid-sentence, but not a sentence opener', () => {
    const r = checkCoverage('Farmers in Marathwada call a bot named Vasudha.', doc('Farmers call a bot. Nobody else.'));
    expect(r.missingNames).toEqual(['Marathwada', 'Vasudha']);
  });

  it('ignores Title Case headings, shouted headings and contractions', () => {
    const r = checkCoverage(
      ['Deployment at a Glance', 'ANNEXURE 3 — REUSABLE ASSETS', "WHERE THIS PATHWAY DOESN'T APPLY", 'Plain text.'].join('\n'),
      doc('Plain text.')
    );
    expect(r.missingNames).toEqual([]);
  });

  it('never flags the template and framework vocabulary in the document', () => {
    const r = checkCoverage(
      'Plain text.',
      doc('- Dimension: Institution\n- Sub-category: C. Governance, Safety, and Redress\n- Type: Strategic Decision\n- Audience notes:\n  - Technologist: plain text.\n- Stage: Pilot, see Section 2.')
    );
    expect(r.unsupportedNames).toEqual([]);
  });
});

describe('adopterFacingText', () => {
  it('removes frontmatter and the appendix', () => {
    const text = adopterFacingText(doc('Visible.', '\n## Source Trace appendix\n\nHidden.'));
    expect(text).toContain('Visible.');
    expect(text).not.toContain('Hidden.');
    expect(text).not.toContain('timestamp');
  });
});

describe('formatCoverageReport', () => {
  it('lists both directions with counts, and a dash when empty', () => {
    const out = formatCoverageReport({ missingNumbers: ['2000'], missingNames: [], unsupportedNumbers: ['48'], unsupportedNames: ['SMS'] });
    expect(out).toContain('figures (1): 2000');
    expect(out).toContain('names (0): —');
    expect(out).toContain('figures (1): 48');
    expect(out).toContain('names (1): SMS');
  });
});
