import { DIMENSIONS, STAGES, UNIT_TYPES } from '@/lib/dimensions';
import { stripProvenanceAppendix } from '@/lib/provenance';

// A deterministic, two-way check between a pathway document and the source
// text it was generated from (content/pathway-generation-prompt.md, "full
// source conversion"). Pure: no I/O.
//
//   missing     — figures and names the source states that the adopter-facing
//                 document (Sections 0–6) never mentions: possible loss.
//   unsupported — figures and names in Sections 0–6 that appear nowhere in
//                 the source: possible fabrication (e.g. a corpus example
//                 from the framework copied in as this pathway's fact).
//
// It compares surface tokens, not meaning, so it is a reviewer's worklist —
// not a gate. A missing item may be legitimately excluded (the appendix
// should say why); a "three" in the source won't match a "3" in the document.

export interface CoverageReport {
  missingNumbers: string[];
  missingNames: string[];
  unsupportedNumbers: string[];
  unsupportedNames: string[];
}

// Numbers 0–9 are everywhere (list markers, "TP=4", "Section 2"), so a lone
// digit only counts when money, a percent sign or a unit makes it a figure.
const NUMBER = /(?<![\w.])([₹$€£]\s?)?(\d[\d,]*(?:\.\d+)?)(\s?(?:%|×|x\b|k\b|m\b|lakh|crore|million|billion|months?|weeks?|days?|hours?|hrs?|seconds?|sec|s\b|gpus?))?/gi;

// "342K", "342,000" and "0.342 million" are the same figure. Lakh and crore
// stay as written: Indian sources and documents keep those units.
const MULTIPLIERS: Record<string, number> = { k: 1e3, m: 1e6, million: 1e6, billion: 1e9 };

function numbersIn(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(NUMBER)) {
    const raw = m[2].replace(/,/g, '').replace(/\.$/, '');
    if (!raw) continue;
    const unit = (m[3] ?? '').trim().toLowerCase();
    if (/^\d$/.test(raw) && !m[1] && !unit) continue;
    const multiplier = MULTIPLIERS[unit];
    out.add(multiplier ? String(Math.round(Number(raw) * multiplier)) : raw);
  }
  return out;
}

// Words the document template or the framework vocabulary puts in every
// pathway — never "unsupported" just because a source doesn't use them.
const TEMPLATE_WORDS = new Set(
  [
    ...STAGES,
    ...UNIT_TYPES.flatMap((t) => t.split(' ')),
    ...DIMENSIONS.flatMap((d) => [d.name, ...d.subCategories.flatMap((s) => s.name.split(/[\s,]+/))]),
    'Section', 'Sections', 'Unit', 'Units', 'Key', 'Audience', 'Government', 'Technologist', 'Social', 'Enterprise',
    'Any', 'Adopter', 'Do', 'Don\'t', 'Before', 'After', 'Condition', 'Alternative', 'Why', 'Insight', 'Asset',
    'Steps', 'Gate', 'Reading', 'Open', 'Not', 'Documented', 'Toolkit', 'Playbook', 'Explore', 'Pilot', 'Scale',
    'Define', 'Start', 'Read', 'See', 'Contact',
  ].map((w) => w.toLowerCase())
);

// Proper names worth tracking:
//  - two or more capitals (IMD, APMCs, MahaDBT, AgriStack, vLLM, WebRTC)
//  - letters joined to digits (H100, Qwen3.5-27B, GPT-4.1)
//  - a capitalised word that follows a lowercase word or comma — so not a
//    sentence opener (Vasudha in "a bot named Vasudha", Marathwada, Kharif).
const MULTI_CAP = /\b[\p{L}]*\p{Lu}[\p{L}]*\p{Lu}[\p{L}]*\b/gu;
const ALNUM_ID = /\b\p{L}+\d[\w.-]*\w\b/gu;
const MID_SENTENCE_CAP = /(?<=[\p{Ll},;]\s)\p{Lu}\p{Ll}{2,}\b/gu;

function normName(name: string): string {
  // APMCs → APMC, GPUs → GPU: a plural acronym is the same name.
  return name.replace(/(?<=\p{Lu})s$/u, '');
}

// A Title Case Heading Like This capitalises ordinary words, so it is no
// evidence that they are names.
function isTitleCase(line: string): boolean {
  // A heading is short and has no closing full stop; a sentence that is
  // merely full of names ("Data from IMD, MahaDBT and AgriStack.") is not one.
  const trimmed = line.trim();
  if (/[.?!:]$/.test(trimmed) || trimmed.split(/\s+/).length > 12) return false;
  // Short function words ("at", "a", "the") stay lowercase in titles.
  const words = (trimmed.match(/\p{L}[\p{L}'’-]*/gu) ?? []).filter((w) => w.length > 3);
  if (words.length < 2) return false;
  const capitalised = words.filter((w) => /^\p{Lu}/u.test(w)).length;
  return capitalised / words.length >= 0.6;
}

function namesIn(text: string): Set<string> {
  const out = new Set<string>();
  const add = (token: string, after: string) => {
    // "DOESN'T", "Doesn't": a contraction, not a name.
    if (/^['’]/.test(after)) return;
    // All-caps words of six or more letters are shouted headings
    // (ANNEXURE, ILLUSTRATIVE); real acronyms are shorter.
    if (/^\p{Lu}{6,}$/u.test(token)) return;
    const name = normName(token);
    if (name.length < 3 || TEMPLATE_WORDS.has(name.toLowerCase())) return;
    out.add(name);
  };
  for (const line of text.split('\n')) {
    const regexes = isTitleCase(line) ? [ALNUM_ID] : [MULTI_CAP, ALNUM_ID, MID_SENTENCE_CAP];
    for (const re of regexes) {
      for (const m of line.matchAll(re)) add(m[0], line.slice((m.index ?? 0) + m[0].length));
    }
  }
  return out;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function mentions(haystackLower: string, name: string): boolean {
  return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(name.toLowerCase())}`, 'u').test(haystackLower);
}

// PDF page footers ("… · People+AI · p.12") and bare page numbers are not
// facts about the deployment.
// A line holding only a number, or opening with a one- or two-digit number
// before a capitalised word ("10 Name the data owner…"), is a table row or
// list index from text extraction, and "#10" is a cross-reference to one —
// none of them is a figure.
function cleanSource(text: string): string {
  return text
    .replace(/\bp\.\s?\d+\b/gi, ' ')
    .replace(/#\d+/g, ' ')
    .replace(/^\s*\d+\s*$/gm, ' ')
    .replace(/^\s*\d{1,2}\s+(?=\p{Lu})/gmu, ' ');
}

// The adopter-facing part of a pathway document, without the structural
// numbers the template itself adds: frontmatter, unit and section
// references, list markers, the Section 4 # column, page anchors, src-NN.
export function adopterFacingText(document: string): string {
  return stripProvenanceAppendix(document)
    .replace(/^---\n[\s\S]*?\n---\n/, '')
    .replace(/\b(?:units?|sections?|gaps?|open questions?|annexures?|learnings?)\s+#?\d+(?:\s*(?:[–—-]|,|and)\s*#?\d+)*/gi, ' ')
    .replace(/#\d+/g, ' ')
    .replace(/\bsrc-\d+\b/gi, ' ')
    .replace(/^\s*\d+\.\s/gm, ' ')
    .replace(/^\|\s*\d+\s*\|/gm, '|')
    .replace(/\*\*\d+\.\s/g, '**');
}

export function checkCoverage(sourceText: string, document: string): CoverageReport {
  const source = cleanSource(sourceText);
  const doc = adopterFacingText(document);
  const sourceLower = source.toLowerCase();
  const docLower = doc.toLowerCase();

  const sourceNumbers = numbersIn(source);
  const docNumbers = numbersIn(doc);
  const sort = (xs: Iterable<string>) => [...xs].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));

  return {
    missingNumbers: sort([...sourceNumbers].filter((n) => !docNumbers.has(n))),
    missingNames: sort([...namesIn(source)].filter((n) => !mentions(docLower, n))),
    unsupportedNumbers: sort([...docNumbers].filter((n) => !sourceNumbers.has(n))),
    unsupportedNames: sort([...namesIn(doc)].filter((n) => !mentions(sourceLower, n))),
  };
}

export function formatCoverageReport(report: CoverageReport): string {
  const line = (label: string, items: string[]) => `${label} (${items.length}): ${items.length ? items.join(', ') : '—'}`;
  return [
    'In the source but not in Sections 0–6 (check the appendix says why):',
    `  ${line('figures', report.missingNumbers)}`,
    `  ${line('names', report.missingNames)}`,
    'In Sections 0–6 but not in the source (possible fabrication):',
    `  ${line('figures', report.unsupportedNumbers)}`,
    `  ${line('names', report.unsupportedNames)}`,
  ].join('\n');
}
