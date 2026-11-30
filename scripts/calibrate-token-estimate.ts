/*
 * Checks lib/tokens.ts estimateTokens — what every retrieval token budget
 * (lib/retrieval-budgets.ts) is measured with — against Claude's real count
 * for the chat model, on real pathway documents.
 *
 *   npm run calibrate:tokens -- path/to/pathway.md [more.md …]
 *
 * Uses messages.countTokens (free; needs ANTHROPIC_API_KEY). The estimate
 * should come out at or a little above the real count; well below it means
 * LATIN_CHARS_PER_TOKEN / DENSE_CHARS_PER_TOKEN should come down.
 */
import { existsSync, readFileSync } from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';
import { estimateTokens } from '@/lib/tokens';
import { GENERATION_MODEL } from '@/lib/models';

const MODEL = GENERATION_MODEL; // the /api/chat model the budgets are spent on

async function main() {
  const files = process.argv.slice(2).filter((a) => a !== '--');
  if (files.length === 0) {
    console.error('Usage: npm run calibrate:tokens -- <pathway.md> [more.md …]');
    process.exit(2);
  }
  const client = new Anthropic();
  // The fixed cost of a one-message request, so only the text is compared.
  const { input_tokens: overhead } = await client.messages.countTokens({ model: MODEL, messages: [{ role: 'user', content: '.' }] });

  for (const file of files) {
    if (!existsSync(file)) {
      console.error(`Not found: ${file}`);
      continue;
    }
    const text = readFileSync(file, 'utf8');
    const { input_tokens } = await client.messages.countTokens({ model: MODEL, messages: [{ role: 'user', content: text }] });
    const real = input_tokens - overhead;
    const estimate = estimateTokens(text);
    const off = ((estimate - real) / real) * 100;
    console.log(
      `${file}\n  characters ${text.length}  real ${real}  estimate ${estimate}  (${off >= 0 ? '+' : ''}${off.toFixed(1)}%)  real chars/token ${(text.length / real).toFixed(2)}`
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
