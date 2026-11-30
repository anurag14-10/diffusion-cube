import type Anthropic from '@anthropic-ai/sdk';

// The model behind every user-facing generation: all /api/chat modes,
// /api/pathways/check-similar, the admin feedback digest and the offline
// seed script. One place to change it (TD-20). The retrieval classifier's
// model is separate: CLASSIFIER_MODEL in lib/retrieval.ts.
export const GENERATION_MODEL = 'claude-sonnet-5-5';

// Request settings that go with GENERATION_MODEL; spread into every call.
//
// Sonnet 4.6 ran these calls without extended thinking. Sonnet 5.5 thinks by
// default (thinking counts toward max_tokens, which would squeeze the short
// caps like asset-reuse's 400) and rejects { type: 'disabled' } with a 400.
// 'between_tools' is its thinking-off setting: no other field may sit beside
// it, effort must be 'high' or below, and only Sonnet 5.5 accepts it, so drop
// it from any request re-sent to another model. @anthropic-ai/sdk 0.106's types
// don't list it yet, hence the cast.
//
// Effort 'high' is the API default, set explicitly because Sonnet 5.5's levels
// are recalibrated from earlier models.
export const GENERATION_SETTINGS = {
  model: GENERATION_MODEL,
  thinking: { type: 'between_tools' } as unknown as Anthropic.ThinkingConfigParam,
  output_config: { effort: 'high' },
} satisfies Pick<Anthropic.MessageCreateParams, 'model' | 'thinking' | 'output_config'>;
