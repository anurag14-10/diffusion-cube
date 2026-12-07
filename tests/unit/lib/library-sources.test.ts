import { describe, expect, it } from 'vitest';
import {
  PATHWAY_SOURCES_TAG_END,
  PATHWAY_SOURCES_TAG_START,
  parsePathwaySourcesTag,
  stripPathwaySourcesTag,
} from '@/lib/library-sources';

const tag = (body: string) => `${PATHWAY_SOURCES_TAG_START}${body}${PATHWAY_SOURCES_TAG_END}`;

describe('parsePathwaySourcesTag', () => {
  it('reads the slugs in order, once each, dropping anything not slug-shaped', () => {
    expect(parsePathwaySourcesTag(`Reply?\n${tag('["mahavistaar","blue-dots","mahavistaar","../x","Bad",7]')}`)).toEqual([
      'mahavistaar',
      'blue-dots',
    ]);
  });

  it('returns nothing with no tag, an unclosed tag, malformed JSON or a non-array', () => {
    expect(parsePathwaySourcesTag('Just prose.')).toEqual([]);
    expect(parsePathwaySourcesTag(`Reply ${PATHWAY_SOURCES_TAG_START}["mahavistaar"]`)).toEqual([]);
    expect(parsePathwaySourcesTag(tag('["mahavistaar"'))).toEqual([]);
    expect(parsePathwaySourcesTag(tag('{"slug":"mahavistaar"}'))).toEqual([]);
  });
});

describe('stripPathwaySourcesTag', () => {
  it('removes a complete tag and what follows it', () => {
    expect(stripPathwaySourcesTag(`Answer?\n\n${tag('["mahavistaar"]')}`)).toBe('Answer?');
  });

  it('hides a tag that is still streaming in', () => {
    expect(stripPathwaySourcesTag('Answer?\n<pathway_sources>["maha')).toBe('Answer?');
    expect(stripPathwaySourcesTag('Answer?\n<pathway_so')).toBe('Answer?');
    expect(stripPathwaySourcesTag('Answer?\n<')).toBe('Answer?');
  });

  it('leaves other text alone', () => {
    expect(stripPathwaySourcesTag('Cost < 5 lakh, still?')).toBe('Cost < 5 lakh, still?');
    expect(stripPathwaySourcesTag('Plain reply.')).toBe('Plain reply.');
  });
});
