// The /explore library chat's <pathway_sources> tag — the pathways a reply
// named, so the client can list them as Sources under it (the library's
// counterpart to pathwaysReferenced in /analyse's <grid_update>). Written by
// the model on its own final line only in the library-wide chat (no pathway
// open; see libraryOverviewSystemPrompt), never shown, and stripped before
// the reply is rendered, saved or sent back as history. Browser-safe.

import { isValidSlug } from '@/lib/slug';

export const PATHWAY_SOURCES_TAG_START = '<pathway_sources>';
export const PATHWAY_SOURCES_TAG_END = '</pathway_sources>';

// Distinct, well-formed slugs in the order the model listed them. Whether
// each one is a real published pathway is for the caller to check.
export function parsePathwaySourcesTag(text: string): string[] {
  const match = text.match(/<pathway_sources>([\s\S]*?)<\/pathway_sources>/);
  if (!match) return [];
  try {
    const parsed: unknown = JSON.parse(match[1]);
    return Array.isArray(parsed) ? [...new Set(parsed.filter(isValidSlug))] : [];
  } catch {
    return [];
  }
}

// Cuts at the opening tag rather than matching a closed one, so a tag that
// has only partially streamed in never flashes in the UI — same approach as
// stripToolkitAssetsTag.
export function stripPathwaySourcesTag(text: string): string {
  const idx = text.indexOf('<pathway_sources');
  if (idx !== -1) return text.slice(0, idx).trimEnd();
  const lt = text.lastIndexOf('<');
  if (lt !== -1 && PATHWAY_SOURCES_TAG_START.startsWith(text.slice(lt))) return text.slice(0, lt).trimEnd();
  return text;
}
