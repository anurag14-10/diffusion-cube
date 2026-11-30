import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { frameworkForGeneration } from '@/lib/framework-for-generation';

const FRAMEWORK = readFileSync(path.join(process.cwd(), 'content', 'framework.md'), 'utf-8');

describe('frameworkForGeneration — the real framework', () => {
  const out = frameworkForGeneration(FRAMEWORK);

  it('names no real deployment or event from the examples', () => {
    for (const name of [
      'MahaVISTAAR', 'Blue Dots', 'Bhili', 'Pradical', 'Nivesh Suvidha', 'Voice AI for Inclusion', 'African Voice AI',
      'Amul', 'Dharwad', 'Nandurbar', 'District Collector', '48hr', 'cotton', '2–5%', 'Bharat-VISTAAR', 'ICAR database',
    ]) {
      expect(out, name).not.toContain(name);
    }
    expect(out).not.toMatch(/corpus example/i);
    expect(out).not.toMatch(/worked example/i);
  });

  it('keeps the structure generation classifies with', () => {
    for (const kept of [
      '| Dimension | Core question | Listening for | Insight form |',
      'Excluded user + named barrier + current workaround',
      'First public failure + institutional response (own vs disown)',
      '## The five unit types',
      '**Tag every unit:**',
      '## Extraction discipline',
      '## Source Trace appendix — specification',
      '#### A. Problem and Persona',
    ]) {
      expect(out, kept).toContain(kept);
    }
  });

  it('leaves every question-bank row with four cells, matching its header', () => {
    const bank = out.slice(out.indexOf('## The question bank'), out.indexOf('## Exhaustive List of Questions'));
    const rows = bank.split('\n').filter((l) => l.startsWith('|'));
    expect(rows.length).toBe(4 * 6); // four stages × (header + separator + four dimensions)
    for (const row of rows) expect(row.split('|').length - 2, row).toBe(4);
  });

  it('changes nothing outside the example column and the worked example', () => {
    const strip = (s: string) => s.replace(/\s+/g, ' ');
    const after = FRAMEWORK.slice(FRAMEWORK.indexOf('## Extraction discipline'));
    expect(strip(out)).toContain(strip(after));
    const before = FRAMEWORK.slice(0, FRAMEWORK.indexOf('## The question bank'));
    expect(out.startsWith(before)).toBe(true);
  });
});

describe('frameworkForGeneration — edge cases', () => {
  it('drops the column wherever it sits, header and separator included', () => {
    const md = ['| A | Corpus example | B |', '|---|---|---|', '| a1 | ex1 | b1 |', '| a2 | ex2 | b2 |'].join('\n');
    expect(frameworkForGeneration(md)).toBe(['| A | B |', '|---|---|', '| a1 | b1 |', '| a2 | b2 |'].join('\n'));
  });

  it('matches the header case-insensitively and leaves other tables alone', () => {
    const md = ['| X | CORPUS EXAMPLE |', '|---|---|', '| x | e |', '', '| P | Q |', '|---|---|', '| p | q |'].join('\n');
    expect(frameworkForGeneration(md)).toBe(['| X |', '|---|', '| x |', '', '| P | Q |', '|---|---|', '| p | q |'].join('\n'));
  });

  it('removes a worked example block but keeps the paragraph after it', () => {
    const md = 'Intro.\n\n**Worked example — a unit:**\n- **Failure:** f\n- **Fix:** g\n\n## Next\n\nText.';
    expect(frameworkForGeneration(md)).toBe('Intro.\n\n## Next\n\nText.');
  });

  it('returns text without examples unchanged', () => {
    const md = '# Title\n\n| A | B |\n|---|---|\n| 1 | 2 |\n';
    expect(frameworkForGeneration(md)).toBe(md);
  });
});
