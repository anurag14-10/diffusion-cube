// Claude token estimates for prompt budgets (lib/retrieval-budgets.ts). Local
// and instant, so retrieval can weigh every candidate passage without an API
// call; the exact figure for a whole prompt is messages.countTokens, and the
// real one per reply is usage.input_tokens (recorded by lib/ai-usage.ts).
//
// Deliberately a little high: a budget that overestimates sends slightly less
// than it could, one that underestimates sends more than it should. Calibrate
// against real pathways with scripts/calibrate-token-estimate.ts.
//
// Never a tiktoken-style tokenizer — those are OpenAI's and undercount Claude.

// English prose and markdown. Measured for claude-sonnet-5-5 on 2026-11-30:
// 3.0–3.1 characters per token on pathways, the framework and the prompts
// (Sonnet 4.6 read the same text at ~4.4, so its tokenizer's counts are
// ~1.45x lower). 2.9 keeps the estimate a few percent high.
export const LATIN_CHARS_PER_TOKEN = 2.9;
// Devanagari and other non-Latin scripts take far more tokens per character:
// ~1.35 measured on Hindi prose (the same on Sonnet 4.6 and 5.5).
export const DENSE_CHARS_PER_TOKEN = 1.3;

// Letters and marks of any script other than Latin (digits, spaces and
// punctuation are Common, so they count at the Latin rate).
const DENSE = /[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/gu;

export function estimateTokens(text: string): number {
  if (!text) return 0;
  const dense = text.match(DENSE)?.length ?? 0;
  return Math.ceil((text.length - dense) / LATIN_CHARS_PER_TOKEN + dense / DENSE_CHARS_PER_TOKEN);
}

// The longest start of `text` within `max` tokens, cut back to a paragraph,
// line or sentence end when one is in the last half.
export function truncateToTokens(text: string, max: number): string {
  if (estimateTokens(text) <= max) return text;
  if (max <= 0) return '';
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokens(text.slice(0, mid)) <= max) lo = mid;
    else hi = mid - 1;
  }
  const head = text.slice(0, lo);
  const cut = Math.max(head.lastIndexOf('\n\n'), head.lastIndexOf('\n'), head.lastIndexOf('. ') + 1);
  return (cut > lo / 2 ? head.slice(0, cut) : head).trimEnd();
}
