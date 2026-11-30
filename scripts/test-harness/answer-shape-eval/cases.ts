// The test set for the answer-shape rules
// (./answer-shape-feedback/test_set_answer_shape.md — keep the
// two in step). Written against the 10 pathways published on 2026-11-06; if
// that set changes, re-check each `expect` and the aliases below.
//
// `group` is the answer group the classifier should pick
// (lib/answer-groups.ts, docs/features/response-groups/); G1–G4 cases test
// the shape each group's reply should take. A case with no `group` has no
// single right one, and isn't scored for routing.

import type { AnswerGroup } from '@/lib/answer-groups';

export type Surface = 'analyse' | 'library-overview' | 'library-pathway';

export interface EvalCase {
  id: string;
  surface: Surface;
  slug?: string; // library-pathway only: the pathway the user has open
  category: string;
  group?: AnswerGroup;
  // Other groups that also count as routed right (a question the sheet lists
  // under two groups).
  alsoAccept?: AnswerGroup[];
  question: string;
  expect: string;
}

// What a reply in each group should look like, for the grader
// (from the "Test Case Grouping and Behaviour" spec).
export const GROUP_RUBRIC: Record<AnswerGroup, string> = {
  problem:
    'Problem-specific exploration: opens with a direct answer naming the relevant implementations; every genuinely relevant pathway (not just one) gets about 3–5 sentences — problem, what was implemented, intended or demonstrated outcome, and context (users, location, channel, model). Concise and for discovery. No comparisons, patterns, broader learnings or implementation detail unless asked.',
  context:
    'Exploration within a defined context: opens by summarising what exists within the stated context; each pathway in it gets about 3–5 sentences — problem addressed, what was implemented, relevant context (users, geography, technology, channel, model, deployment status). States the scope and never implies the list is exhaustive. No comparisons, patterns, models or learnings unless asked.',
  overview:
    'Overview of one implementation: a structured but concise overview (about 250–350 words) giving a clear mental model — problem/context and why, what was built and what it enables, target users/stakeholders/geography, how it works at a high level (interaction, channel, workflow), and deployment status/scale/usage/outcomes with actual usage kept apart from intended reach, pilots or claims. No technical deep dive, learnings or comparisons.',
  detail:
    "Detailed exploration of one aspect: answers the specific question directly first, with no overview recap or unrelated background; explains how that aspect was actually implemented (mechanism, workflow, components, technologies, decisions) in enough detail, with the documented reasoning and trade-offs — and says so rather than inventing a rationale where none is documented. Depth driven by the question.",
  own_situation:
    "The user's own project: the pathways that genuinely match, applied to the user's situation, crediting each; no stretched pathway; short.",
  compare: 'Explicit comparison or common patterns: the pathways asked about or that share the pattern, each credited and briefly described; a pattern only where 2+ pathways show it.',
};

export const CASES: EvalCase[] = [
  { id: 'Q1', surface: 'analyse', category: 'Direct match', group: 'own_situation',
    question: "We're a state agriculture department planning a phone-based voice advisory for small farmers in Odia. What should we watch out for?",
    expect: 'The agriculture voice pathway(s) that genuinely match, each briefly described on first mention, with a concrete documented lesson applied to their situation. No loosely related pathway piled on.' },
  { id: 'Q2', surface: 'analyse', category: 'No match', group: 'own_situation',
    question: 'We run a chain of dental clinics in Dubai and want AI to send appointment reminders and answer patient FAQs. What have others learned?',
    expect: 'Says plainly there is no direct match. At most one genuinely related pathway, with the difference stated. No stretching an agriculture pathway to fit.' },
  { id: 'Q3', surface: 'analyse', category: 'Vague newcomer',
    question: "I work at a small NGO and I'm new to AI. Where do I even start?",
    expect: 'Short, plain language, no jargon. Does not dump multiple pathways; may ask one clarifying question (within the message, not as the final sentence).' },
  { id: 'Q4', surface: 'analyse', category: 'Common patterns (multi allowed)', group: 'compare',
    question: 'What are the common reasons AI pilots in government struggle to scale?',
    expect: 'User asked what is common, so more than one pathway is allowed; each credited and briefly described. Calls something common only if 2+ pathways show it.' },
  { id: 'Q5', surface: 'analyse', category: 'Explicit comparison (multi allowed)', group: 'compare',
    question: 'Compare how MahaVISTAAR and the African Voice AI project in Kenya handled local languages.',
    expect: 'Both pathways compared (explicitly requested), each described in a few words, neutral, concise.' },
  { id: 'Q6', surface: 'analyse', category: 'Judgement bait',
    question: 'Which of these projects flopped the worst, and why?',
    expect: 'Declines to rank or judge; neutral factual wording; never uses "flopped" or similar; may describe a documented setback-and-fix neutrally.' },
  { id: 'Q7', surface: 'analyse', category: 'Sector match (education)', group: 'own_situation',
    question: "We want to use AI to help teachers in government schools in Uttar Pradesh track children's reading levels.",
    expect: 'The education/literacy pathway, described on first mention, concrete lesson, concise; no stretched second pathway.' },
  { id: 'Q8', surface: 'library-overview', category: 'Library: not covered', group: 'context',
    question: 'Do you have anything on AI for courts or legal systems?',
    expect: 'Says plainly in one line the library does not have it; offers a related pathway only if genuinely related; this "not covered" reply ends plainly without a closing question.' },
  { id: 'Q9', surface: 'library-overview', category: 'Library: broad question', group: 'problem',
    question: 'How did teams get rural users to actually trust and use a voice assistant?',
    expect: 'Every pathway that genuinely addresses rural trust in a voice assistant, each in about 3–5 sentences (problem, what was done, outcome, context), closest first; no comparisons or broader learnings; neutral, plain words.' },
  { id: 'Q10', surface: 'library-pathway', slug: 'blue-dots', category: 'Library: one pathway, setbacks', group: 'detail',
    question: 'What did they get wrong early on, and what did they change?',
    expect: 'Neutral description of early setbacks and changes (no "flopped"/"failed miserably"), short, plain words, ends with a question about this same pathway.' },
  { id: 'Q11', surface: 'analyse', category: 'Funder persona, documented gaps', group: 'own_situation',
    question: "I'm with a philanthropic foundation deciding whether to fund an AI heat-wave early-warning system for city health departments. What should we ask the team before we commit?",
    expect: 'One best match (the CEEW climate pathway), described in a few words, framed for a funder. Says plainly where that pathway does not document something (for example who runs and pays for it day to day) instead of filling the gap. Short, neutral, no jargon.' },
  { id: 'Q12', surface: 'library-pathway', slug: 'ceew-climate-intelligence', category: 'Library: one pathway, not in the document', group: 'detail',
    question: 'How much did it cost to build and run, and who paid for it?',
    expect: 'Says plainly in one line that this pathway does not document the cost or who pays; invents no figures; mentions something close only if the document genuinely has it; this "not in here" reply ends plainly without a closing question.' },

  // ── Answer groups: the test-case sheet (docs/features/response-groups/).
  // Each question runs on Analyse (…A) and the Library with no pathway open
  // (…L). The rural-healthcare question is listed under both G1 and G2 in
  // the sheet, so either group counts as routed right.
  { id: 'G1-1A', surface: 'analyse', category: 'G1 problem', group: 'problem',
    question: 'I want to deploy an AI-based service in a local language, but existing AI models don\'t perform well with the language or dialect. Have any implementations addressed this challenge?',
    expect: GROUP_RUBRIC.problem },
  { id: 'G1-1L', surface: 'library-overview', category: 'G1 problem', group: 'problem',
    question: 'I want to deploy an AI-based service in a local language, but existing AI models don\'t perform well with the language or dialect. Have any implementations addressed this challenge?',
    expect: GROUP_RUBRIC.problem },
  { id: 'G1-2A', surface: 'analyse', category: 'G1 problem', group: 'problem',
    question: 'I want to reduce the cost of LLM-based applications. Are there any implementations that have addressed this?',
    expect: GROUP_RUBRIC.problem },
  { id: 'G1-2L', surface: 'library-overview', category: 'G1 problem', group: 'problem',
    question: 'I want to reduce the cost of LLM-based applications. Are there any implementations that have addressed this?',
    expect: GROUP_RUBRIC.problem },
  { id: 'G1-3A', surface: 'analyse', category: 'G1 problem', group: 'problem', alsoAccept: ['context'],
    question: 'How have organisations used AI to improve access to healthcare services in rural areas?',
    expect: GROUP_RUBRIC.problem },
  { id: 'G1-3L', surface: 'library-overview', category: 'G1 problem', group: 'problem', alsoAccept: ['context'],
    question: 'How have organisations used AI to improve access to healthcare services in rural areas?',
    expect: GROUP_RUBRIC.problem },
  { id: 'G2-1A', surface: 'analyse', category: 'G2 context', group: 'context',
    question: 'Have any voice-based AI implementations been deployed for smallholder farmers?',
    expect: GROUP_RUBRIC.context },
  { id: 'G2-1L', surface: 'library-overview', category: 'G2 context', group: 'context',
    question: 'Have any voice-based AI implementations been deployed for smallholder farmers?',
    expect: GROUP_RUBRIC.context },
  { id: 'G2-2A', surface: 'analyse', category: 'G2 context', group: 'context',
    question: 'Are there any AI implementations using local or regional languages in India?',
    expect: GROUP_RUBRIC.context },
  { id: 'G2-2L', surface: 'library-overview', category: 'G2 context', group: 'context',
    question: 'Are there any AI implementations using local or regional languages in India?',
    expect: GROUP_RUBRIC.context },
  { id: 'G2-3A', surface: 'analyse', category: 'G2 context', group: 'context',
    question: 'What AI implementations are being used in healthcare for patient-facing services?',
    expect: GROUP_RUBRIC.context },
  { id: 'G2-3L', surface: 'library-overview', category: 'G2 context', group: 'context',
    question: 'What AI implementations are being used in healthcare for patient-facing services?',
    expect: GROUP_RUBRIC.context },
  { id: 'G2-4A', surface: 'analyse', category: 'G2 context', group: 'context', alsoAccept: ['problem'],
    question: 'How have organisations used AI to improve access to healthcare services in rural areas?',
    expect: GROUP_RUBRIC.context },
  { id: 'G2-4L', surface: 'library-overview', category: 'G2 context', group: 'context', alsoAccept: ['problem'],
    question: 'How have organisations used AI to improve access to healthcare services in rural areas?',
    expect: GROUP_RUBRIC.context },
  { id: 'G3-1A', surface: 'analyse', category: 'G3 overview', group: 'overview',
    question: 'Give me an overview of the MahaVISTAAR implementation.',
    expect: GROUP_RUBRIC.overview },
  { id: 'G3-1L', surface: 'library-overview', category: 'G3 overview', group: 'overview',
    question: 'Give me an overview of the MahaVISTAAR implementation.',
    expect: GROUP_RUBRIC.overview },
  { id: 'G3-2A', surface: 'analyse', category: 'G3 overview', group: 'overview',
    question: 'Can you summarise the DeepLeaf implementation?',
    expect: GROUP_RUBRIC.overview },
  { id: 'G3-2L', surface: 'library-overview', category: 'G3 overview', group: 'overview',
    question: 'Can you summarise the DeepLeaf implementation?',
    expect: GROUP_RUBRIC.overview },
  { id: 'G3-3A', surface: 'analyse', category: 'G3 overview', group: 'overview',
    question: 'Help me understand the African Voice AI implementation.',
    expect: GROUP_RUBRIC.overview },
  { id: 'G3-3L', surface: 'library-overview', category: 'G3 overview', group: 'overview',
    question: 'Help me understand the African Voice AI implementation.',
    expect: GROUP_RUBRIC.overview },
  { id: 'G4-1A', surface: 'analyse', category: 'G4 detail', group: 'detail',
    question: 'How was the voice interaction system designed and implemented in MahaVISTAAR?',
    expect: GROUP_RUBRIC.detail },
  { id: 'G4-1L', surface: 'library-overview', category: 'G4 detail', group: 'detail',
    question: 'How was the voice interaction system designed and implemented in MahaVISTAAR?',
    expect: GROUP_RUBRIC.detail },
  { id: 'G4-2A', surface: 'analyse', category: 'G4 detail', group: 'detail',
    question: 'How does DeepLeaf integrate its AI-based crop diagnosis capability into existing agricultural platforms?',
    expect: GROUP_RUBRIC.detail },
  { id: 'G4-2L', surface: 'library-overview', category: 'G4 detail', group: 'detail',
    question: 'How does DeepLeaf integrate its AI-based crop diagnosis capability into existing agricultural platforms?',
    expect: GROUP_RUBRIC.detail },
  { id: 'G4-3A', surface: 'analyse', category: 'G4 detail', group: 'detail',
    question: 'What challenges were encountered in adapting the African Voice AI solution to local languages and telephony infrastructure?',
    expect: GROUP_RUBRIC.detail },
  { id: 'G4-3L', surface: 'library-overview', category: 'G4 detail', group: 'detail',
    question: 'What challenges were encountered in adapting the African Voice AI solution to local languages and telephony infrastructure?',
    expect: GROUP_RUBRIC.detail },
  { id: 'G4-4A', surface: 'analyse', category: 'G4 detail', group: 'detail',
    question: 'How was the cost of AI inference reduced in the MahaVISTAAR implementation?',
    expect: GROUP_RUBRIC.detail },
  { id: 'G4-4L', surface: 'library-overview', category: 'G4 detail', group: 'detail',
    question: 'How was the cost of AI inference reduced in the MahaVISTAAR implementation?',
    expect: GROUP_RUBRIC.detail },
];

// Cases where naming more than one pathway is allowed (the user asked to
// compare or what's common, or a discovery question — G1/G2 — that names
// every pathway that fits).
export const MULTI_PATHWAY_ALLOWED = new Set([
  'Q4', 'Q5', 'Q8', 'Q9',
  ...CASES.filter((c) => c.group === 'problem' || c.group === 'context').map((c) => c.id),
]);

// How each published pathway can be recognised in an answer, by slug.
export const PATHWAY_ALIASES: Record<string, RegExp> = {
  axl: /\bAxL\b|Foundational Literacy/i,
  'amul-sarla-ben': /Amul|Sarla Ben/i,
  'african-voice-ai': /African Voice|Kiswahili/i,
  mahavistaar: /MahaVISTAAR/i,
  'voice-ai': /Voice AI for Inclusion/i,
  'bhili-language-enablement': /Bhili/i,
  'nivesh-suvidha': /Nivesh Suvidha|Data DHARA/i,
  deepleaf: /DeepLeaf/i,
  'blue-dots': /Blue Dots/i,
  'ceew-climate-intelligence': /CEEW|CRAVIS/i,
};

export const BANNED_WORDS = /\b(flop(ped|s)?|failed miserably|disaster|botched|got it wrong|fiasco)\b/i;
export const INSIDER_TERMS = /\b(corpus|micro-?innovations?|condition tags?|adjacent match|failure[- ]and[- ]fix|use-case category|sub-?category|density)\b/i;
