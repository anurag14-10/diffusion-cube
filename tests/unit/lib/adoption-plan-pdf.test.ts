import { beforeEach, describe, expect, it, vi } from 'vitest';

// A recording stand-in for jsPDF: no real PDF, no browser download. Each
// instance logs the drawing calls the export makes.
const pdf = vi.hoisted(() => {
  type Call = [string, ...unknown[]];
  const instances: { calls: Call[] }[] = [];
  class FakePdf {
    calls: Call[] = [];
    internal = { pageSize: { getWidth: () => 595, getHeight: () => 842 } };
    constructor(public options: unknown) {
      instances.push(this);
    }
    private rec(name: string, ...args: unknown[]) {
      this.calls.push([name, ...args]);
    }
    setFont(...a: unknown[]) { this.rec('setFont', ...a); }
    setFontSize(...a: unknown[]) { this.rec('setFontSize', ...a); }
    setTextColor(...a: unknown[]) { this.rec('setTextColor', ...a); }
    setFillColor(...a: unknown[]) { this.rec('setFillColor', ...a); }
    setDrawColor(...a: unknown[]) { this.rec('setDrawColor', ...a); }
    setLineWidth(...a: unknown[]) { this.rec('setLineWidth', ...a); }
    circle(...a: unknown[]) { this.rec('circle', ...a); }
    line(...a: unknown[]) { this.rec('line', ...a); }
    rect(...a: unknown[]) { this.rec('rect', ...a); }
    roundedRect(...a: unknown[]) { this.rec('roundedRect', ...a); }
    text(...a: unknown[]) { this.rec('text', ...a); }
    pages = 1;
    addPage() { this.pages++; this.rec('addPage'); }
    getNumberOfPages() { return this.pages; }
    setPage(...a: unknown[]) { this.rec('setPage', ...a); }
    save(...a: unknown[]) { this.rec('save', ...a); }
    getTextWidth(text: string) { return text.length * 5; }
  }
  return { FakePdf, instances };
});

vi.mock('jspdf', () => ({ default: pdf.FakePdf }));

import { downloadPlanAsPdf } from '@/lib/adoption-plan-pdf';

function run(markdown: string, filename = 'plan.pdf') {
  downloadPlanAsPdf(markdown, filename);
  return pdf.instances[pdf.instances.length - 1].calls;
}
// Everything drawn before the per-page footers (which start at the first
// setPage call) — the document body.
function body(calls: [string, ...unknown[]][]) {
  const end = calls.findIndex((c) => c[0] === 'setPage');
  return end === -1 ? calls : calls.slice(0, end);
}
const texts = (calls: [string, ...unknown[]][]) => body(calls).filter((c) => c[0] === 'text').map((c) => c[1] as string);
const named = (calls: [string, ...unknown[]][], name: string) => body(calls).filter((c) => c[0] === name);
const footerTexts = (calls: [string, ...unknown[]][]) => {
  const start = calls.findIndex((c) => c[0] === 'setPage');
  return calls.slice(start).filter((c) => c[0] === 'text').map((c) => c[1] as string);
};

beforeEach(() => {
  pdf.instances.length = 0;
});

describe('downloadPlanAsPdf', () => {
  it('saves an empty document with only its page footer', () => {
    const calls = run('', 'empty.pdf');
    expect(texts(calls)).toEqual([]);
    expect(footerTexts(calls)).toEqual(['100 Pathways', '1 / 1']);
    expect(named(calls, 'save')).toEqual([]);
    expect(calls[calls.length - 1]).toEqual(['save', 'empty.pdf']);
  });

  it('creates an A4 document in points', () => {
    run('### Title');
    expect(pdf.instances[0]).toMatchObject({ options: { unit: 'pt', format: 'a4' } });
  });

  it('draws headings, paragraphs, bullets and numbered items, keeping bold as its own run', () => {
    const calls = run('### Sub\nA paragraph with [a link](/api/x) inside.\n- **Lead** item\n1. Step one');
    expect(texts(calls)).toEqual(['Sub', 'A paragraph with a link inside.', 'Lead', 'item', '1.', 'Step one']);
    expect(named(calls, 'setFont')).toContainEqual(['setFont', 'helvetica', 'bold']);
  });

  it('renders *italic* runs in italic without the asterisks', () => {
    const calls = run('*"How do I start?"* -> Unit 1');
    expect(texts(calls)).toEqual(['"How do I start?"', '-> Unit 1']);
    expect(named(calls, 'setFont')).toContainEqual(['setFont', 'helvetica', 'italic']);
  });

  it('numbers a list separated by blank lines 1, 2, 3 — not 1, 1, 1', () => {
    const calls = run('1. one\n\n1. two\n\n1. three');
    expect(texts(calls).filter((t) => /^\d+\.$/.test(t))).toEqual(['1.', '2.', '3.']);
  });

  it('builds a title block from the frontmatter and drops the repeated # title', () => {
    const md = '---\ntitle: AxL\ndescription: Short summary\nstage: Scale\nsector: Education\ntags: [Voice AI]\n---\n\n# AxL\n\n## Section 0';
    const t = texts(run(md));
    expect(t.filter((x) => x === 'AxL')).toHaveLength(1);
    expect(t).toEqual(expect.arrayContaining(['Short summary', 'Stage: Scale', 'Sector: Education', 'Voice AI', 'Section 0']));
    expect(t.join(' ')).not.toMatch(/title:|description:/);
  });

  it('puts the title in every page footer with a page count', () => {
    const md = '---\ntitle: AxL\n---\n' + Array.from({ length: 120 }, (_, i) => `Paragraph ${i}\n`).join('\n');
    const calls = run(md);
    const pages = named(calls, 'addPage').length + 1;
    expect(pages).toBeGreaterThan(1);
    const footers = footerTexts(calls);
    expect(footers).toContain(`1 / ${pages}`);
    expect(footers).toContain(`${pages} / ${pages}`);
    expect(footers.filter((f) => f.includes('AxL'))).toHaveLength(pages);
  });

  it('substitutes glyphs Helvetica cannot encode', () => {
    const calls = run('Cost ₹10 → ₹1, ≈ 5x, ≥ 2 and ≤ 3 ← ↔ ⟨x⟩');
    expect(texts(calls)[0]).toBe('Cost Rs 10 -> Rs 1, ~ 5x, >= 2 and <= 3 <- <-> <x>');
  });

  it('draws density dots as vector circles (filled ● and outlined ○)', () => {
    const calls = run('Density ●●○');
    const circles = named(calls, 'circle');
    expect(circles.map((c) => c[4])).toEqual(['F', 'F', 'S']);
    expect(texts(calls).join('')).not.toMatch(/[●○]/);
  });

  it.each([
    ['green', [46, 158, 91]],
    ['amber', [230, 155, 0]],
    ['red', [214, 64, 64]],
  ])('draws a %s dot for an At-a-Glance status bullet and drops the tag', (status, rgb) => {
    const calls = run(`- [${status}] On track`);
    expect(texts(calls)).toEqual(['On track']);
    expect(named(calls, 'setFillColor')).toContainEqual(['setFillColor', ...rgb]);
    expect(named(calls, 'circle')).toHaveLength(1);
  });

  it('renders a full 4×4 grid table: header fill, one text run per label and a dot per symbol', () => {
    const md = [
      '| | Explore | Define | Pilot | Scale |',
      '|---|---|---|---|---|',
      '| **Persona** | ●●● | ●● | ● | ○ |',
      '| **Solution** | ○ | ○ | ○ | ○ |',
      '| **Institution** | ● | ● | ● | ● |',
      '| **Ecosystem** | ●● | ○ | ○ | ●●● |',
    ].join('\n');
    const calls = run(md);
    expect(named(calls, 'rect').length).toBeGreaterThanOrEqual(1);
    expect(texts(calls)).toEqual(expect.arrayContaining(['Explore', 'Scale', 'Persona', 'Ecosystem']));
    // 16 density cells: 3+2+1+1 + 4 + 4 + 2+1+1+3 = 22 dots.
    expect(named(calls, 'circle')).toHaveLength(22);
  });

  it('wraps a long table cell instead of truncating it', () => {
    const words = Array.from({ length: 80 }, (_, i) => `w${i}`).join(' ');
    const t = texts(run(`| A | B |\n|---|---|\n| ${words} | y |`));
    expect(t.join(' ')).toContain('w0');
    expect(t.join(' ')).toContain('w79');
    expect(t.filter((x) => x.includes('w')).length).toBeGreaterThan(1);
  });

  it('breaks an unbreakable cell by character rather than overflowing', () => {
    const t = texts(run(`| A | B |\n|---|---|\n| ${'x'.repeat(500)} | y |`));
    expect(t.filter((x) => /^x+$/.test(x)).join('')).toHaveLength(500);
  });

  it('continues a table on the next page and repeats its header', () => {
    const rows = Array.from({ length: 80 }, (_, i) => `| r${i} | v${i} |`).join('\n');
    const calls = run(`| Field | Value |\n|---|---|\n${rows}`);
    expect(named(calls, 'addPage').length).toBeGreaterThan(0);
    expect(texts(calls).filter((x) => x === 'Field').length).toBeGreaterThan(1);
  });

  it('adds pages for a long document', () => {
    const md = Array.from({ length: 200 }, (_, i) => `Paragraph ${i}\n`).join('\n');
    expect(named(run(md), 'addPage').length).toBeGreaterThan(1);
  });

  it('wraps a long paragraph across several lines', () => {
    expect(texts(run('word '.repeat(200))).length).toBeGreaterThan(1);
  });

  it('never prints HTML comment markers', () => {
    expect(texts(run('Title <!-- asset-id: asset-1 --> here')).join(' ')).not.toContain('asset-id');
  });
});
