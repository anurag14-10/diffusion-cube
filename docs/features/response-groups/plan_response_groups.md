# Plan: Question groups and how Cube answers each one

Source: *Test Case Grouping and Behaviour* (Google Doc, proposed). Branch: `group-based-fix`.
Status: **implemented on `group-based-fix` (2026-11-30), not yet committed.** Decisions on the open questions in §7:
1. Both the Library and Analyse.
2. The Library's opening teaser stays as it is.
3. The test-case sheet's 14 questions are in the eval (`G1-1` … `G4-4`), each run on Analyse and in the Library.
4. Up to 5 pathways described in full.
5. The scope line gives the count, worked out in code.

Live eval on the test-case sheet, 14 questions × 2 surfaces:
- **Routing:** 28/28 questions routed to the expected group.
- **Library half:** 9 pass, 5 partial.
- **Analyse half,** after the toolkit-asset fix below: 4 pass, 11 partial, 0 fail.
- **What keeps answers at partial:** plain words (acronyms, technical terms), and borderline pathways given a paragraph when nothing matches directly (the healthcare questions).
- **Known data gap:** Amul / Sarla Ben's metadata names no language, so G2-2 ("local or regional languages in India") doesn't retrieve it.

Fixed along the way: `loadPublishedToolkitAssets` returned published assets whose pathway is not in the published library (including test data). Analyse then cited them as pathways. It now returns only assets on published pathways, and returns none if the library can't be read.

## 1. What we're building

Cube should work out which of four kinds of question the user is asking and shape the answer to fit:

| Group | User intent | Example | How Cube should answer |
|---|---|---|---|
| **G1 Problem** | "I have this problem. How have others tackled it?" | "I want to cut LLM cost." | Short, for discovery. Every relevant pathway in 3–5 sentences: the problem, what was built, the outcome, plus context (users, place, channel, model). |
| **G2 Context** | "What exists within this boundary?" (sector, geography, population, technology, or a mix) | "Any voice AI deployed for smallholder farmers?" | Same per-pathway shape as G1. Opens with a summary of what exists in that context. **States the scope and never implies the list is complete.** |
| **G3 Overview** | "Help me understand this one implementation." | "Give me an overview of MahaVISTAAR." | A structured, short overview covering problem/context, what was built, users/geography, how it works at a high level, and deployment status/scale/outcomes. Separates **actual usage** from intended reach, pilots and claims. |
| **G4 Detail** | "Tell me about this one aspect in depth." | "How was the voice system designed?" | Answers the question first, in depth. Covers how it was actually done and the documented reasoning and trade-offs. **No overview recap. Never invents a rationale.** |

Rule for G1–G3: give no comparisons, similarities, patterns, implementation models or key learnings unless the user asks for them. They can ask in a follow-up.

## 2. Where the code stands today

| Area | Today (code as of `a52dd94`) | Gap |
|---|---|---|
| Classifier (`lib/retrieval.ts` `classifyQuery`) | Haiku sets `kind` (`specific`/`situation`/`broad`/`patterns`) and `scope` (`overview`/`detail`). | `specific + overview` ≈ G3 and `specific + detail` ≈ G4. **G1 and G2 both become `broad`**, and nothing captures G2's context boundary. The group never reaches the prompt. |
| Open pathway in Library | Haiku runs only when the write-up is too long to send whole. Otherwise the chat defaults to `specific`. | We can't tell G3 from G4 on a follow-up in the open-pathway chat. |
| `broad` grounding | Sends up to 8 pathways' **lessons (units)** plus write-up passages, under the heading "Lessons across pathways". | Lessons pull the model towards learnings and patterns, which G1/G2 should avoid. G1/G2 need each pathway's **identity** (Section 1: problem, users, geography, stage, scale with as-of dates) and frontmatter. |
| `overview` write-up scope (`lib/write-up-search.ts`) | Sends the opening of every section, each getting an equal share of the budget. | G3 needs **all of Section 1** (scale/impact/as-of) first. The other sections matter less. |
| Library prompts (`lib/system-prompts.ts`) | Hard ~100-word cap (≤180 for several pathways). Prose only: no headers, no lists. Must always end with a question. | Conflicts with G1/G2 (3–5 sentences × N pathways), G3 ("structured") and G4 ("detailed"). |
| Analyse prompt (`explorerSystemPrompt`, `lib/explorer-intents.ts`) | ~120-word / 4-sentence cap. Step 2 says "not a pathway summary, a translated implication". `evidenceHandlingRules` shows conflicting evidence side by side. | Step 2 fits the user's own situation, but is wrong for G1–G4. Side-by-side conflicts amount to a comparison, which G1/G2 shouldn't do unless asked. |
| `max_tokens` (`app/api/chat/route.ts`) | Library 1536. | Tight for G4 and for G1/G2 when there are 5+ pathways. |
| Eval (`scripts/test-harness/answer-shape-eval/`) | 12 cases graded against the 2026-11-06 answer-shape rules. | No group labels and no per-group checks. Some of its expectations (single best match, ~100 words) now **conflict** with this spec. |

> This spec deliberately loosens the 2026-11-06 word caps for G3/G4 and for G1/G2 answers with several pathways. Those caps came from adopter feedback about long, loosely related answers. G1/G2 still keep the "only pathways that genuinely match" and "no stretch" rules, so that feedback stays covered.

## 3. Design

### 3.1 Classify the group (Haiku, `lib/retrieval.ts`)

Add two fields to the `route_question` tool. Keep `kind`, because it still drives retrieval:

- `group`: `problem | context | overview | detail | own_situation | compare_or_patterns`
  - The last two keep today's behaviour: the Analyse flow for the user's own project, and the user explicitly asking for a comparison or common patterns.
- `context` (G2 only): `{ sector?, location?, population?, technology? }`, each a short string.

Code makes the fields consistent; the model's output isn't trusted as-is (same style as the current `specific`→`broad` downgrade):

| Model said | No known slug | Result |
|---|---|---|
| `overview` / `detail` | yes | Downgrade to `problem` and `kind: broad`, unless a pathway is open. |
| `problem` / `context` | n/a | Force `kind: broad`. |
| `overview` | slug present | Force `kind: specific`, `scope: overview` (and the same for `detail` → `scope: detail`). |
| `compare_or_patterns` | n/a | Keep `kind` as the model gave it (`patterns` or `specific` with 2 slugs). |

- **Defaults when the classifier is skipped or fails:** open pathway, first turn → `overview`; open pathway, later turn → `detail`; Library overview → `problem`; Analyse → `own_situation`.
- **Open-pathway chat:** run Haiku on **every** question, not only when the write-up is too long, so a follow-up like "give me an overview" can still reach G3. Each call costs one small Haiku request (~300 output tokens max, effort low).
- Classifier prompt: add one line per group taken from the spec's intent text, plus "resolve 'this implementation' / 'it' to a pathway slug from earlier turns".
- Add `group` (and `context`) to the `Classification` and `Grounding` types and to the `[retrieval] routed` log line, so a wrong answer can be traced back to its routing.

### 3.2 Ground each group on the right material (`lib/retrieval.ts`, `lib/write-up-search.ts`)

| Group | Retrieval | What the prompt receives |
|---|---|---|
| G1 | Today's unit hybrid search, used **only to rank pathways**. | New **discovery** shape. For each of the top N pathways (proposed N = 6): the card (title, description, sector, location, stage, tags, contributor, dated line), its **Section 1 identity** within a new `TOKEN_BUDGETS.discoveryIdentity` (~900), and the 1–2 best-matching passages for the problem (~400), so the answer can say *what they did about this problem*. |
| G2 | Code matches the context facets against `PublishedCard` fields (sector, location, tags, category; case-insensitive and partial), **then** a hybrid search ranks within that set. If nothing matches, fall back to search alone. | Same discovery shape, identity only (no passages). A **scope line worked out in code**: "K of the M published pathways match this context. This is what's documented here, not every deployment that exists." |
| G3 | `specific` + `scope: overview` (as today). | `overview()` changes: Section 1 identity goes in **whole** first (including scale/impact and as-of), then the opening of Section 0, then the remaining budget spread across the other sections. |
| G4 | `specific` + `scope: detail` (as today). | No change. The passages plus outline are already right. |
| own situation / compare / patterns | Unchanged. | Unchanged. |

Write a new `identitySection(doc)` helper next to `documentSections()` that pulls Section 1 out of a write-up by its heading. When a pathway has no Section 1 (older drafts), fall back to frontmatter plus the opening paragraph.

### 3.3 Shape the answer per group (`lib/system-prompts.ts`)

- Add a shared constant `ANSWER_SHAPES: Record<Group, string>` holding one block per group, with the wording taken from the spec (behaviour + response style). Insert `# Shape of this answer\n${ANSWER_SHAPES[group]}` **after `PROMPT_CACHE_BREAK`** in `explorerSystemPrompt`, `libraryOverviewSystemPrompt` and `libraryPathwaySystemPrompt`. That keeps the cached prefix byte-identical whatever the group, so prompt caching is unaffected.
- Rewrite the static length and format rules (they sit in the cached prefix) to defer: "When a *Shape of this answer* section is given, its length and structure win."
- What each block sets:
  - **G1/G2:** open with one direct sentence (G2: what exists in this context, plus the scope line). Then one short paragraph per pathway with the **bold pathway name**, 3–5 sentences: problem → what was built → outcome → context. Every pathway that genuinely matches, closest first (`RELEVANT_PATHWAYS_RULE` stays). No comparisons, patterns, learnings or implementation detail. Close by inviting the user to pick one to go deeper. Size: ~80 words per pathway, at most ~5 pathways written up in full. Any more get a one-line "also documented: …".
  - **G3:** a lead sentence, then short sections with bold labels (Problem & context · What was built · Who & where · How it works · Status, scale & outcomes), ~250–350 words. In the status section, say which figures are actual usage and which are targets, pilots or reported claims. No deep dive and no learnings.
  - **G4:** first sentence answers the question. Then the mechanism and how it was implemented (technology, integrations, sequence, operating arrangements, where documented), then the **documented** reasoning and trade-offs. If no reasoning is documented, say so and don't make one up. Don't repeat the overview. Length follows the question, up to ~500 words. Short bold-labelled parts are allowed.
- Conflicts to remove, applied only when the group is G1–G4:
  - Library "no headers / bullet lists" and "~100 words": superseded by the block.
  - Analyse step 2 "translated implication, not a pathway summary" and the 120-word cap: limited to `own_situation`.
  - `evidenceHandlingRules` "Conflicting evidence: show each…": limited to `own_situation` and `compare_or_patterns`. Under G1/G2 each pathway is simply described on its own terms.
- Analyse grid: no contract change. The grid already updates only from what the user said, so a G1–G4 answer doesn't fill cells. `pathwaysReferenced` stays as is.

### 3.4 Token limits (`app/api/chat/route.ts`)

Raise Library `max_tokens` from 1536 to **3072**. This is a ceiling, not a target. Companion already has 12288.

## 4. Files to change

| File | Change |
|---|---|
| `lib/retrieval.ts` | `group`/`context` in the tool schema, types, reconciliation, defaults, logging. New discovery shaping for G1/G2. Classifier on every open-pathway question. |
| `lib/write-up-search.ts` | `identitySection()`; `overview()` puts Section 1 first. |
| `lib/retrieval-budgets.ts` | `discoveryIdentity`, `discoveryPassages`, `DISCOVERY_PATHWAYS`. |
| `lib/pathway-store.ts` | Possibly nothing. `listPublished` already returns sector/location/tags/category for facet matching. |
| `lib/system-prompts.ts` | `ANSWER_SHAPES`; inject after the cache break in 3 builders; static rules defer to the block; conflicting rules limited to their groups. Builders take a `group` argument. |
| `lib/explorer-intents.ts` | Step 2 wording limited to the user's own situation. |
| `app/api/chat/route.ts` | Pass `grounding.group` into the prompt builders; Library `max_tokens` 3072. `openPathwayGrounding` returns `group`. |
| `scripts/test-harness/answer-shape-eval/{cases,run}.ts` + `test_set_answer_shape.md` | Group label per case, new G1–G4 cases, per-group grader rubric, classifier-accuracy report. Fix the old expectations that now conflict (Q1, Q9). |
| `docs/wiki/diffusion-cube/integrations/ai-llm.md` | Refresh via `llm-wiki` after the change. |

No migration and no re-index: everything new comes from existing columns and the published write-up text.

## 5. Tests

**Vitest (mocked, `npm test`):**
- `tests/unit/server/retrieval.test.ts`
  - Classifier output → group/kind reconciliation table (every row in 3.1).
  - Defaults when the classifier fails or is skipped, per surface.
  - Unknown group, or context present outside G2, is dropped.
  - G2 facet matching: match, partial match, no match → fallback to search; scope line counts K and M correctly.
  - G1/G2 discovery text includes Section 1 and the card, and no unit lessons.
  - Pathway with no Section 1 → falls back to frontmatter + opening.
- `tests/unit/lib/system-prompts.test.ts`
  - Each group's block appears after `PROMPT_CACHE_BREAK`.
  - **The stable prefix is byte-identical across all six groups** (guards prompt caching).
  - The contributor prompt is unchanged.
- `tests/api/chat.test.ts`: Library `max_tokens` 3072; the group reaches the builder.

**Live eval (`npm run eval:answers`, real models):**
- At least 3 questions per group from the spec's test-case sheet.
- Graded on:
  - classifier group accuracy;
  - G1/G2: every pathway that genuinely matches is named, each in 3–5 sentences, with no comparison or pattern or learnings language;
  - G2: scope stated, no claim of completeness;
  - G3: all five aspects present, actual vs intended separated, no learnings;
  - G4: opening sentence answers the question, no overview recap, no reasoning that isn't documented.

**Manual:** real Supabase with the live published set. Check G2 facet matches against the actual tags and locations, and check that each pathway's Section 1 is found under its heading.

## 6. Order of work

1. **Classifier + logging.** Ship `group` to the log only, with no change in behaviour. Run the test-case sheet and check group accuracy before anything depends on it.
2. **Answer shapes** in prompts (G3/G4 first, since they need no retrieval change), plus `max_tokens`.
3. **Discovery grounding** for G1/G2 (identity cards, facet matching, scope line).
4. **Eval update + wiki refresh.**

## 7. Open questions

1. **Surfaces:** apply the groups to the Library (overview + open pathway) **and** Analyse? *Proposed: both.* Analyse keeps its current flow when the user is talking about their own project.
2. **Library opening turn:** clicking a pathway tile currently opens with a 2–4 sentence teaser. Should that become the full G3 overview? *Proposed: keep the teaser, and give G3 when the user asks for an overview.*
3. **Test-case sheet:** the "Link to TestCase Questions" in the spec doesn't come through in the PDF. The eval needs that list.
4. **G1/G2 size:** how many pathways get a full write-up before the rest go into "also documented: …"? *Proposed: 5.*
5. **G2 scope wording:** state the count worked out in code ("K of M documented pathways") or only a qualitative "here's what's documented"? *Proposed: the count. It is exact for the metadata match, and code already does this for patterns.*
