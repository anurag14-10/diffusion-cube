import jsPDF from 'jspdf';
import { parsePlanMarkdown, parseStatusBullet, type PlanBlock, type StatusTag } from '@/lib/adoption-plan-markdown';
import { parseFrontmatter, stripFrontmatter, type PathwayFrontmatter } from '@/lib/strip-frontmatter';

// The PDF export for every "Download PDF" button — pathway documents
// (PathwayDocumentPane) and the Analysis Document / Executive Summary
// (AdoptionPlanModal). Draws the same markdown the panes show, styled with
// the app's palette (app/globals.css): a title block from the frontmatter,
// navy headings, wrapped tables with content-sized columns, numbered lists
// that keep counting, inline bold/italic, and a page footer.

type RGB = [number, number, number];
type FontStyle = 'normal' | 'bold' | 'italic' | 'bolditalic';

const NAVY: RGB = [27, 27, 66];
const CORAL: RGB = [255, 101, 67];
const INK: RGB = [54, 53, 56];
const INK_SOFT: RGB = [116, 115, 120];
const RULE: RGB = [222, 220, 214];
const HEADER_FILL: RGB = [236, 236, 243];
const ZEBRA_FILL: RGB = [250, 249, 246];
const PILL_FILL: RGB = [242, 240, 235];

const STATUS_COLORS: Record<StatusTag, RGB> = {
  green: [46, 158, 91],
  amber: [230, 155, 0],
  red: [214, 64, 64],
  dark: NAVY,
};

// jsPDF's built-in Helvetica only encodes WinAnsi (Latin-1 plus a few extras
// like — and –), so anything outside it prints as mojibake (e.g. "%Ï").
// These are the ones pathway content actually uses; ● / ○ are left alone and
// drawn as vector circles instead.
const PDF_SUBSTITUTIONS: [RegExp, string][] = [
  [/→/g, '->'],
  [/←/g, '<-'],
  [/↔/g, '<->'],
  [/≈/g, '~'],
  [/≥/g, '>='],
  [/≤/g, '<='],
  [/₹/g, 'Rs '],
  [/⟨/g, '<'],
  [/⟩/g, '>'],
  [/−/g, '-'],
  [/‑/g, '-'],
  [/[✓✔]/g, '+'],
  [/[✗✘]/g, 'x'],
  [/[  ]/g, ' '],
  [/​/g, ''],
];

function sanitize(text: string): string {
  return PDF_SUBSTITUTIONS.reduce((acc, [re, sub]) => acc.replace(re, sub), text);
}

interface Run {
  text: string;
  bold: boolean;
  italic: boolean;
  color?: RGB;
}

// **bold**, *italic* and ***both***. Links keep only their label (Section 4's
// linked titles and File cells point at app-relative download routes that
// mean nothing on paper).
const INLINE_RE = /(\*\*\*[^*]+\*\*\*|\*\*[^*]+\*\*|\*[^*\s](?:[^*]*[^*\s])?\*)/g;

function parseInline(text: string, base: { bold: boolean; italic: boolean } = { bold: false, italic: false }): Run[] {
  const noLinks = text.replace(/\[([^\]]+)\]\([^)\s]*\)/g, '$1');
  return noLinks
    .split(INLINE_RE)
    .filter(Boolean)
    .map((part): Run => {
      if (/^\*\*\*[^*]+\*\*\*$/.test(part)) return { text: part.slice(3, -3), bold: true, italic: true };
      if (/^\*\*[^*]+\*\*$/.test(part)) return { text: part.slice(2, -2), bold: true, italic: base.italic };
      if (part.length > 2 && /^\*[^*\s](?:[^*]*[^*\s])?\*$/.test(part)) {
        return { text: part.slice(1, -1), bold: base.bold, italic: true };
      }
      return { text: part, ...base };
    })
    .map((run) => ({ ...run, text: sanitize(run.text) }));
}

function plain(text: string): string {
  return parseInline(text)
    .map((r) => r.text)
    .join('');
}

function styleOf(run: { bold: boolean; italic: boolean }): FontStyle {
  if (run.bold && run.italic) return 'bolditalic';
  if (run.bold) return 'bold';
  if (run.italic) return 'italic';
  return 'normal';
}

interface Piece {
  text: string;
  style: FontStyle;
  color: RGB;
  width: number;
  space: boolean;
}

interface Line {
  pieces: Piece[];
  width: number;
}

const DOT_RE = /([●○])/;

export function downloadPlanAsPdf(markdown: string, filename: string) {
  const doc = new jsPDF({ unit: 'pt', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const marginX = 54;
  const contentTop = 58;
  const contentBottom = pageHeight - 62;
  const maxWidth = pageWidth - marginX * 2;
  let y = contentTop;

  // ── primitives ──────────────────────────────────────────────────────────

  function newPage() {
    doc.addPage();
    y = contentTop;
  }

  function ensureSpace(height: number) {
    if (y + height > contentBottom) newPage();
  }

  const dotRadius = (size: number) => size * 0.27;
  const dotAdvance = (size: number) => dotRadius(size) * 2 + size * 0.2;

  function measure(text: string, style: FontStyle, size: number): number {
    doc.setFont('helvetica', style);
    doc.setFontSize(size);
    let w = 0;
    for (const part of text.split(DOT_RE)) {
      if (!part) continue;
      w += part === '●' || part === '○' ? dotAdvance(size) : doc.getTextWidth(part);
    }
    return w;
  }

  // Draws one string at a baseline, rendering the grid's density symbols
  // (● / ○) as vector circles — Helvetica has no glyph for them.
  function drawText(text: string, x: number, baseline: number, size: number, style: FontStyle, color: RGB) {
    doc.setFont('helvetica', style);
    doc.setFontSize(size);
    doc.setTextColor(...color);
    let cx = x;
    for (const part of text.split(DOT_RE)) {
      if (!part) continue;
      if (part === '●' || part === '○') {
        const r = dotRadius(size);
        doc.setFillColor(...NAVY);
        doc.setDrawColor(...NAVY);
        doc.setLineWidth(0.6);
        doc.circle(cx + r, baseline - size * 0.33, r, part === '●' ? 'F' : 'S');
        cx += dotAdvance(size);
      } else {
        doc.text(part, cx, baseline);
        cx += doc.getTextWidth(part);
      }
    }
  }

  // Word-wraps styled runs to a width. A word longer than the width (a URL,
  // a file name) is broken by character rather than overflowing.
  function layout(runs: Run[], size: number, width: number, defaultColor: RGB, boldColor: RGB): Line[] {
    const tokens: Piece[] = [];
    for (const run of runs) {
      const style = styleOf(run);
      const color = run.color ?? (run.bold ? boldColor : defaultColor);
      for (const t of run.text.split(/(\s+)/)) {
        if (!t) continue;
        const space = /^\s+$/.test(t);
        const text = space ? ' ' : t;
        tokens.push({ text, style, color, space, width: measure(text, style, size) });
      }
    }

    const lines: Line[] = [];
    let cur: Piece[] = [];
    let curW = 0;
    const flush = () => {
      while (cur.length && cur[cur.length - 1].space) curW -= cur.pop()!.width;
      if (cur.length) lines.push({ pieces: cur, width: curW });
      cur = [];
      curW = 0;
    };

    for (const tok of tokens) {
      if (tok.space) {
        if (cur.length) {
          cur.push(tok);
          curW += tok.width;
        }
        continue;
      }
      if (curW + tok.width > width && cur.some((p) => !p.space)) flush();
      if (tok.width > width) {
        let chunk = '';
        for (const ch of tok.text) {
          const next = chunk + ch;
          if (chunk && measure(next, tok.style, size) > width) {
            cur.push({ ...tok, text: chunk, width: measure(chunk, tok.style, size) });
            curW += cur[cur.length - 1].width;
            flush();
            chunk = ch;
          } else chunk = next;
        }
        if (chunk) {
          const w = measure(chunk, tok.style, size);
          cur.push({ ...tok, text: chunk, width: w });
          curW += w;
        }
        continue;
      }
      cur.push(tok);
      curW += tok.width;
    }
    flush();
    return lines;
  }

  // Draws a laid-out line with its top at `top`, merging same-styled pieces
  // into one text run.
  function drawLine(line: Line, x: number, top: number, size: number, lineHeight: number) {
    const baseline = top + lineHeight / 2 + size * 0.35;
    let cx = x;
    let i = 0;
    while (i < line.pieces.length) {
      const first = line.pieces[i];
      let text = first.text;
      let width = first.width;
      let j = i + 1;
      while (j < line.pieces.length && line.pieces[j].style === first.style && line.pieces[j].color === first.color) {
        text += line.pieces[j].text;
        width += line.pieces[j].width;
        j++;
      }
      // Viewers collapse a run's leading space (the one after a bold
      // "Label:"), so step over it instead of drawing it.
      const lead = text.match(/^\s+/)?.[0] ?? '';
      const leadWidth = lead ? measure(lead, first.style, size) : 0;
      drawText(text.slice(lead.length), cx + leadWidth, baseline, size, first.style, first.color);
      cx += width;
      i = j;
    }
  }

  interface RichOptions {
    size: number;
    lineHeight: number;
    indent?: number;
    color?: RGB;
    boldColor?: RGB;
    base?: { bold: boolean; italic: boolean };
    // Called with the top of the first line, once it is placed (after any
    // page break) — for list markers.
    onFirstLine?: (top: number) => void;
  }

  function writeRich(input: string | Run[], opts: RichOptions) {
    const indent = opts.indent ?? 0;
    const color = opts.color ?? INK;
    const runs = typeof input === 'string' ? parseInline(input, opts.base) : input;
    const lines = layout(runs, opts.size, maxWidth - indent, color, opts.boldColor ?? NAVY);
    lines.forEach((line, idx) => {
      ensureSpace(opts.lineHeight);
      if (idx === 0) opts.onFirstLine?.(y);
      drawLine(line, marginX + indent, y, opts.size, opts.lineHeight);
      y += opts.lineHeight;
    });
  }

  // ── title block ─────────────────────────────────────────────────────────

  const fm: PathwayFrontmatter | null = parseFrontmatter(markdown);
  const blocks: PlanBlock[] = parsePlanMarkdown(stripFrontmatter(markdown));

  // The document title comes from the frontmatter; failing that, a leading
  // "# Title" (or the plan documents' leading "## X — Analysis" line).
  let title = fm?.title ? sanitize(fm.title) : '';
  let description = fm?.description ? sanitize(fm.description) : '';
  let subline = '';
  if (blocks.length && (blocks[0].type === 'h1' || (!fm && blocks[0].type === 'h2' && !/^section\b/i.test(blocks[0].text)))) {
    const first = blocks[0] as { text: string };
    if (!title) title = plain(first.text);
    // It becomes the title block, or merely repeats the frontmatter's title;
    // either way it isn't drawn again.
    if (!fm?.title || plain(first.text).trim() === title.trim()) blocks.shift();
    // The plan documents' "*sector · geography*" and "*Generated …*" lines.
    const takeItalic = () => {
      const next: PlanBlock | undefined = blocks[0];
      return next?.type === 'italic' ? plain((blocks.shift() as { text: string }).text) : '';
    };
    if (!description) description = takeItalic();
    subline = takeItalic();
  }

  function drawPills(items: { text: string; fill: boolean }[]) {
    const size = 8.5;
    const h = 17;
    const padX = 8;
    const gap = 6;
    let x = marginX;
    for (const item of items) {
      const w = measure(item.text, 'bold', size) + padX * 2;
      if (x + w > marginX + maxWidth && x > marginX) {
        x = marginX;
        y += h + gap;
      }
      if (item.fill) {
        doc.setFillColor(...PILL_FILL);
        doc.roundedRect(x, y, w, h, h / 2, h / 2, 'F');
      } else {
        doc.setDrawColor(...RULE);
        doc.setLineWidth(0.8);
        doc.roundedRect(x, y, w, h, h / 2, h / 2, 'S');
      }
      drawText(item.text, x + padX, y + h / 2 + size * 0.35, size, 'bold', item.fill ? NAVY : INK_SOFT);
      x += w + gap;
    }
    y += h;
  }

  if (title) {
    drawText(fm ? '100 PATHWAYS  ·  PATHWAY' : '100 PATHWAYS', marginX, y + 8, 8, 'bold', CORAL);
    y += 20;
    writeRich([{ text: title, bold: true, italic: false }], { size: 22, lineHeight: 27, boldColor: NAVY });
    if (description) {
      y += 6;
      writeRich(description, { size: 11, lineHeight: 16, color: INK_SOFT });
    }
    if (subline) {
      y += 2;
      writeRich(subline, { size: 9, lineHeight: 13, color: INK_SOFT, base: { bold: false, italic: true } });
    }
    const pills = [
      ...(fm?.stage ? [{ text: `Stage: ${sanitize(fm.stage)}`, fill: true }] : []),
      ...(fm?.sector ? [{ text: `Sector: ${sanitize(fm.sector)}`, fill: true }] : []),
      ...(fm?.location ? [{ text: sanitize(fm.location), fill: true }] : []),
      ...(fm?.tags ?? []).map((t) => ({ text: sanitize(t), fill: false })),
    ];
    if (pills.length) {
      y += 12;
      drawPills(pills);
    }
    y += 16;
    doc.setDrawColor(...RULE);
    doc.setLineWidth(0.6);
    doc.line(marginX, y, marginX + maxWidth, y);
    doc.setDrawColor(...CORAL);
    doc.setLineWidth(2.5);
    doc.line(marginX, y, marginX + 44, y);
    y += 18;
  }

  // ── tables ──────────────────────────────────────────────────────────────

  function drawTable(headers: string[], rawRows: string[][]) {
    const n = headers.length;
    if (n === 0) return;
    const rows = rawRows.map((r) => Array.from({ length: n }, (_, i) => r[i] ?? ''));
    const size = 8.8;
    const lh = 12;
    const padX = 6;
    const padY = 5;

    const isDots = (c: string) => /[●○]/.test(c) && /^[●○\s]*$/.test(c);
    const center = headers.map((_, ci) => rows.length > 0 && rows.every((r) => isDots(r[ci]) || !r[ci].trim()) && rows.some((r) => isDots(r[ci])));
    // A two-column table is a field/value list (Section 1's identity table):
    // its first column reads as a label.
    const labelCol = n === 2;

    // Column widths from content: each column wants its longest line, but
    // never less than its longest word; what's left over is shared out in
    // proportion to how much more each column wanted.
    const natural: number[] = [];
    const minimum: number[] = [];
    for (let ci = 0; ci < n; ci++) {
      let nat = measure(plain(headers[ci]), 'bold', size);
      let min = 0;
      for (const cell of [headers[ci], ...rows.map((r) => r[ci])]) {
        const text = plain(cell);
        nat = Math.max(nat, measure(text, labelCol && ci === 0 ? 'bold' : 'normal', size));
        for (const word of text.split(/\s+/)) min = Math.max(min, measure(word, 'bold', size));
      }
      // +2: slack so a measured width never rounds into a wrap.
      natural.push(Math.min(nat, maxWidth) + padX * 2 + 2);
      minimum.push(Math.min(min, 110) + padX * 2 + 2);
    }
    const total = natural.reduce((a, b) => a + b, 0);
    let widths: number[];
    if (total <= maxWidth) {
      widths = natural.map((w) => (w / total) * maxWidth);
    } else {
      const mins = minimum.map((m, i) => Math.min(m, natural[i]));
      const minTotal = mins.reduce((a, b) => a + b, 0);
      const rest = maxWidth - minTotal;
      if (rest <= 0) {
        widths = mins.map((m) => (m / minTotal) * maxWidth);
      } else {
        const flex = natural.map((w, i) => w - mins[i]);
        const flexTotal = flex.reduce((a, b) => a + b, 0);
        widths = mins.map((m, i) => m + (flexTotal ? (flex[i] / flexTotal) * rest : rest / n));
      }
    }
    const xs = widths.map((_, i) => marginX + widths.slice(0, i).reduce((a, b) => a + b, 0));

    const cellLines = (cell: string, ci: number, header: boolean) =>
      layout(
        parseInline(cell, { bold: header || (labelCol && ci === 0), italic: false }),
        size,
        widths[ci] - padX * 2,
        header ? NAVY : INK,
        NAVY
      );

    function drawRow(lines: Line[][], top: number, height: number, fill: RGB | null, header: boolean) {
      if (fill) {
        doc.setFillColor(...fill);
        doc.rect(marginX, top, maxWidth, height, 'F');
      }
      lines.forEach((cell, ci) => {
        cell.forEach((line, li) => {
          const x = center[ci] ? xs[ci] + (widths[ci] - line.width) / 2 : xs[ci] + padX;
          drawLine(line, x, top + padY + li * lh, size, lh);
        });
      });
      doc.setDrawColor(...(header ? NAVY : RULE));
      doc.setLineWidth(header ? 0.8 : 0.5);
      doc.line(marginX, top + height, marginX + maxWidth, top + height);
    }

    const headerLines = headers.map((h, ci) => cellLines(h, ci, true));
    const hasHeader = headers.some((h) => h.trim());
    const headerHeight = Math.max(1, ...headerLines.map((l) => l.length)) * lh + padY * 2;
    const drawHeader = () => {
      if (!hasHeader) return;
      drawRow(headerLines, y, headerHeight, HEADER_FILL, true);
      y += headerHeight;
    };

    y += 4;
    // The header plus a couple of lines of the first row, so the header is
    // never stranded at the bottom of a page.
    ensureSpace(headerHeight + lh * 2 + padY * 2);
    drawHeader();

    rows.forEach((row, ri) => {
      // A row taller than what's left of the page continues on the next one
      // (header repeated) instead of being cut off.
      let remaining = row.map((c, ci) => cellLines(c, ci, false));
      const fill = ri % 2 === 1 ? ZEBRA_FILL : null;
      while (remaining.some((l) => l.length)) {
        const tallest = Math.max(...remaining.map((l) => l.length));
        const fit = Math.floor((contentBottom - y - padY * 2) / lh);
        if (fit < Math.min(tallest, 2)) {
          newPage();
          drawHeader();
          continue;
        }
        const take = Math.min(fit, tallest);
        const height = take * lh + padY * 2;
        drawRow(
          remaining.map((l) => l.slice(0, take)),
          y,
          height,
          fill,
          false
        );
        y += height;
        remaining = remaining.map((l) => l.slice(take));
      }
    });
    y += 12;
  }

  // ── body ────────────────────────────────────────────────────────────────

  const BODY = { size: 10.5, lineHeight: 15 };

  // A bullet whose text opens with a short "Label:" (the units' "Dimension:",
  // "Why:", "Condition — applies when:") gets that label in bold, matching
  // documents that already mark it **Label:**.
  function emphasiseLabel(item: string): string {
    if (item.startsWith('**')) return item;
    const m = item.match(/^([^:*.]{1,48}):\s/);
    if (!m || m[1].trim().split(/\s+/).length > 6) return item;
    return `**${m[1]}:**${item.slice(m[1].length + 1)}`;
  }

  blocks.forEach((block, bi) => {
    const next = blocks[bi + 1];
    switch (block.type) {
      case 'h1':
        y += 10;
        ensureSpace(28 + 50);
        writeRich([{ text: plain(block.text), bold: true, italic: false }], { size: 19, lineHeight: 24 });
        y += 8;
        break;
      case 'h2': {
        y += bi === 0 ? 0 : 14;
        ensureSpace(22 + 12 + 50);
        writeRich([{ text: plain(block.text), bold: true, italic: false }], { size: 15, lineHeight: 20 });
        y += 3;
        doc.setDrawColor(...CORAL);
        doc.setLineWidth(2);
        doc.line(marginX, y, marginX + 28, y);
        y += 12;
        break;
      }
      case 'h3':
        y += 8;
        ensureSpace(18 + 45);
        writeRich([{ text: plain(block.text), bold: true, italic: false }], { size: 12.5, lineHeight: 17 });
        y += 5;
        break;
      case 'h4':
        y += 6;
        ensureSpace(16 + 40);
        writeRich([{ text: plain(block.text), bold: true, italic: false, color: INK }], { size: 11, lineHeight: 15 });
        y += 3;
        break;
      case 'italic':
        writeRich(block.text, { size: 10, lineHeight: 14, color: INK_SOFT, base: { bold: false, italic: true } });
        y += 6;
        break;
      case 'paragraph': {
        // A paragraph that is a single bold run is a heading in all but
        // name — Section 3's "**1. Unit title**" lines.
        const solo = block.text.match(/^\*\*([^*]+)\*\*$/);
        if (solo) {
          y += 8;
          ensureSpace(16 + 45);
          const m = solo[1].match(/^(\d+\.)\s+(.*)$/);
          const runs: Run[] = m
            ? [
                { text: `${m[1]}  `, bold: true, italic: false, color: CORAL },
                { text: sanitize(m[2]), bold: true, italic: false },
              ]
            : [{ text: sanitize(solo[1]), bold: true, italic: false }];
          writeRich(runs, { size: 11.5, lineHeight: 16 });
          y += 5;
          break;
        }
        writeRich(block.text, BODY);
        y += 7;
        break;
      }
      case 'bullets':
        for (const item of block.items) {
          const { status, text } = parseStatusBullet(item);
          const indent = 16;
          writeRich(status ? text : emphasiseLabel(text), {
            ...BODY,
            indent,
            onFirstLine: (top) => {
              const cy = top + BODY.lineHeight / 2;
              if (status) {
                doc.setFillColor(...STATUS_COLORS[status]);
                doc.circle(marginX + 5, cy, 3.4, 'F');
              } else {
                doc.setFillColor(...CORAL);
                doc.circle(marginX + 5, cy, 1.9, 'F');
              }
            },
          });
          y += 3;
        }
        y += 5;
        break;
      case 'numbered':
        block.items.forEach((item, idx) => {
          const label = `${block.start + idx}.`;
          const indent = 22;
          writeRich(item, {
            ...BODY,
            indent,
            onFirstLine: (top) => {
              const w = measure(label, 'bold', BODY.size);
              drawText(label, marginX + indent - 6 - w, top + BODY.lineHeight / 2 + BODY.size * 0.35, BODY.size, 'bold', CORAL);
            },
          });
          y += next?.type === 'numbered' || idx < block.items.length - 1 ? 5 : 3;
        });
        y += 5;
        break;
      case 'table':
        drawTable(block.headers, block.rows);
        break;
    }
  });

  // ── footer on every page ────────────────────────────────────────────────

  const pages = doc.getNumberOfPages();
  const footerLabel = title ? `100 Pathways  ·  ${title}` : '100 Pathways';
  for (let p = 1; p <= pages; p++) {
    doc.setPage(p);
    const fy = pageHeight - 34;
    doc.setDrawColor(...RULE);
    doc.setLineWidth(0.5);
    doc.line(marginX, fy - 12, marginX + maxWidth, fy - 12);
    const pageLabel = `${p} / ${pages}`;
    const pageLabelWidth = measure(pageLabel, 'normal', 8);
    const room = maxWidth - pageLabelWidth - 24;
    let label = footerLabel;
    if (measure(label, 'normal', 8) > room) {
      let base = footerLabel;
      while (base.length > 4 && measure(`${base}…`, 'normal', 8) > room) base = base.slice(0, -1);
      label = `${base.trimEnd()}…`;
    }
    drawText(label, marginX, fy, 8, 'normal', INK_SOFT);
    drawText(pageLabel, marginX + maxWidth - pageLabelWidth, fy, 8, 'normal', INK_SOFT);
  }

  doc.save(filename);
}
