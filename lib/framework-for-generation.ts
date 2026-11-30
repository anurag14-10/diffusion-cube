// The framework (content/framework.md) as sent to *pathway generation* —
// the seed (scripts/seed-pathways.ts) and the contributor's `pathway-draft`
// mode — without its real-deployment examples: the question bank's "Corpus
// example" column and the worked example unit.
//
// Those examples name real deployments and concrete events (a 48-hour mandi
// lag, a District Collector convening a meeting). Attached to a generation
// they read as source material: a 2026-11-27 seed run copied three of them
// into the Voice AI pathway as its own facts, despite the generation
// prompt's rule against it. Classification needs only the structure — the
// questions, "listening for" and insight forms — so generation never sees
// the examples. The Explorer companion still gets the full framework.
// Pure: no I/O.

const EXAMPLE_COLUMN = 'corpus example';

function cells(row: string): string[] {
  return row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|');
}

// Drops the "Corpus example" column from every markdown table that has one.
function dropExampleColumn(markdown: string): string {
  const lines = markdown.split('\n');
  let drop = -1; // column index to drop in the current table, or -1
  return lines
    .map((line) => {
      if (!line.trim().startsWith('|')) {
        drop = -1;
        return line;
      }
      const row = cells(line);
      if (drop === -1) {
        // A table's first row is its header.
        const index = row.findIndex((c) => c.trim().toLowerCase() === EXAMPLE_COLUMN);
        if (index === -1) {
          drop = -2; // a table without the column: leave every row alone
          return line;
        }
        drop = index;
      }
      if (drop < 0) return line;
      return `|${row.filter((_, i) => i !== drop).join('|')}|`;
    })
    .join('\n');
}

// Drops the "**Worked example …**" block: its bold line and the bullet lines
// under it.
function dropWorkedExample(markdown: string): string {
  return markdown.replace(/^\*\*Worked example[^\n]*\n(?:[-*] [^\n]*\n?)*/gm, '');
}

export function frameworkForGeneration(framework: string): string {
  return dropWorkedExample(dropExampleColumn(framework)).replace(/\n{3,}/g, '\n\n');
}
