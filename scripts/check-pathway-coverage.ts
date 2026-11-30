/*
 * Compares a pathway document against the source files it was generated
 * from (lib/pathway-coverage.ts): which figures and names the source states
 * that Sections 0–6 leave out, and which ones Sections 0–6 state that no
 * source does.
 *
 *   npm run check:coverage -- --doc path/to/pathway.md --source a.docx [--source b.pdf] [--strict]
 *
 * Exits 1 when Sections 0–6 contain anything unsupported, or with --strict
 * when anything is missing too. The output is a reviewer's worklist: it
 * matches surface tokens, so expect a few false alarms.
 */
import { existsSync, readFileSync } from 'node:fs';
import { extractText } from './extract-source-text';

function args(name: string): string[] {
  const out: string[] = [];
  process.argv.forEach((a, i) => {
    if (a === name && process.argv[i + 1]) out.push(process.argv[i + 1]);
  });
  return out;
}

async function main() {
  const [doc] = args('--doc');
  const sources = args('--source');
  const strict = process.argv.includes('--strict');
  if (!doc || sources.length === 0) {
    console.error('Usage: npm run check:coverage -- --doc <pathway.md> --source <file> [--source <file>…] [--strict]');
    process.exit(2);
  }
  for (const f of [doc, ...sources]) {
    if (!existsSync(f)) {
      console.error(`Not found: ${f}`);
      process.exit(2);
    }
  }

  const texts = await Promise.all(sources.map((s) => extractText(s)));
  const empty = sources.filter((_, i) => !texts[i].trim());
  if (empty.length) {
    console.error(`No readable text in: ${empty.join(', ')}`);
    process.exit(2);
  }

  const { checkCoverage, formatCoverageReport } = await import('@/lib/pathway-coverage');
  const report = checkCoverage(texts.join('\n\n'), readFileSync(doc, 'utf-8'));
  console.log(formatCoverageReport(report));

  const unsupported = report.unsupportedNumbers.length + report.unsupportedNames.length;
  const missing = report.missingNumbers.length + report.missingNames.length;
  process.exit(unsupported > 0 || (strict && missing > 0) ? 1 : 0);
}

void main();
