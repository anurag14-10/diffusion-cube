import { readFileSync } from 'node:fs';

// Plain text of a source document, the same way for every script that reads
// raw pathway material: the seed (scripts/seed-pathways.ts) and the coverage
// check (scripts/check-pathway-coverage.ts). Node-only — the browser-side
// equivalent for chat uploads is lib/extract-text.ts. Returns '' for an
// unsupported type.
export async function extractText(file: string): Promise<string> {
  const { extensionOf } = await import('@/lib/seed');
  const ext = extensionOf(file);
  const buffer = readFileSync(file);
  switch (ext) {
    case 'txt':
    case 'md':
      return buffer.toString('utf-8');
    case 'pdf': {
      const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
      const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer), useSystemFonts: true }).promise;
      const pages: string[] = [];
      for (let p = 1; p <= doc.numPages; p++) {
        const content = await (await doc.getPage(p)).getTextContent();
        // Keep pdfjs's line ends: headings, table cells and list numbers stay on
        // their own lines, as they do in a docx.
        pages.push(content.items.map((it) => ('str' in it ? it.str + (it.hasEOL ? '\n' : ' ') : '')).join(''));
      }
      return pages.join('\n\n');
    }
    case 'docx': {
      const mammoth = (await import('mammoth')).default;
      return (await mammoth.extractRawText({ buffer })).value;
    }
    case 'xlsx':
    case 'xls': {
      const XLSX = await import('xlsx');
      const book = XLSX.read(buffer, { type: 'buffer' });
      return book.SheetNames.map((n) => `## ${n}\n${XLSX.utils.sheet_to_csv(book.Sheets[n])}`).join('\n\n');
    }
    case 'pptx': {
      const JSZip = (await import('jszip')).default;
      const zip = await JSZip.loadAsync(buffer);
      const slides = Object.keys(zip.files)
        .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
        .sort((a, b) => Number(a.match(/\d+/)![0]) - Number(b.match(/\d+/)![0]));
      const out: string[] = [];
      for (const s of slides) {
        const xml = await zip.files[s].async('string');
        out.push([...xml.matchAll(/<a:t>([^<]*)<\/a:t>/g)].map((m) => m[1]).join(' '));
      }
      return out.join('\n\n');
    }
    default:
      return '';
  }
}
