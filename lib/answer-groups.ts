// The kind of answer a question calls for (docs/features/response-groups/).
// The retrieval classifier (lib/retrieval.ts) picks one per message; the
// grounding is shaped for it, and the Analyse and Library prompts
// (lib/system-prompts.ts ANSWER_SHAPES) tell the model how long and how
// structured the reply should be.
//
//   problem       — G1: "I have this problem — how have others addressed it?"
//   context       — G2: "what exists within this sector / place / population /
//                   technology?"
//   overview      — G3: "help me understand this one implementation"
//   detail        — G4: "tell me about this one aspect of it, in depth"
//   own_situation — the user's own adoption (the Analyse flow, unchanged)
//   compare       — the user explicitly asks to compare pathways, or for
//                   what is common across them (unchanged behaviour)
export const ANSWER_GROUPS = ['problem', 'context', 'overview', 'detail', 'own_situation', 'compare'] as const;
export type AnswerGroup = (typeof ANSWER_GROUPS)[number];

// The boundary a G2 question draws. Each value is the user's own words,
// matched against published pathways' metadata in code.
export interface QuestionContext {
  sector?: string;
  location?: string;
  population?: string;
  technology?: string;
}

export const CONTEXT_FACETS = ['sector', 'location', 'population', 'technology'] as const;
