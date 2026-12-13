import fs from 'fs';
import path from 'path';
import {
  LOCAL_TOKEN_BUDGET,
  estimateTokens,
  generateText,
  localStream,
  preflightLmStudio,
  sonnetStream,
} from './llm-stream';
import {
  buildSelectionPrompt,
  loadWikiBase,
  parseItemSelection,
  parseSelection,
  readWikiPage,
  renderWikiSection,
  withTimeout,
  type ListItem,
  type WikiBase,
} from './wiki-context';

/**
 * Optional "who is this for" context file. Entirely optional — if it's
 * missing, the prompt below just gives a generic assessment instead of a
 * personalised one. See profile.example.md for the expected format.
 */
const PROFILE_PATH = process.env.PROFILE_PATH ?? path.join(process.cwd(), 'profile.md');

async function readProfile(): Promise<string> {
  try {
    return await withTimeout(fs.promises.readFile(PROFILE_PATH, 'utf-8'));
  } catch {
    return '';
  }
}

export interface AnalyseInput {
  kind: 'youtube';
  displayName: string;
  url: string;
  content: string;
  contentLabel: string; // e.g. "video transcript" or "video summary"
  /** Short text used only to pick relevant wiki pages (the video's summary if available). */
  hint?: string;
}

function buildPrompt(input: AnalyseInput, profile: string, wikiSection = ''): string {
  const profileSection = profile.trim()
    ? `Here is some context on who you're writing for — weight your judgement against these stated interests, not generic novelty:\n\n<profile>\n${profile.trim()}\n</profile>\n\n`
    : '';

  return `You are an analyst giving a straight, no-fluff opinion on a YouTube video. Direct, dry, substantive — skip the hedging and the marketing language.

${profileSection}${wikiSection}They're looking at this video: **${input.displayName}**
URL: ${input.url}

Here is the ${input.contentLabel}:

<content>
${input.content}
</content>

Give a personalised breakdown. Sections, in this order:

**Verdict** — one line. Worth the time, or skip? Plain language.

**What it actually is** — 2-3 sentences. The honest version, stripped of marketing.

**Why it matters** — bullet list. If a profile was given above, tie directly to those projects/interests and name them specifically; otherwise give the most substantive, specific take you can for a general technical audience. If it's genuinely not useful to anyone, say so plainly.

**How you'd actually use it** — concrete next step: what to try first, what to skip, what to double check before trusting it.

**Build sketch** — if this is the kind of thing you'd wire into a project, a few bullets on what that wiring actually looks like. Not full code.

**Watch-outs** — anything that would bite someone: dependencies, costs, security, model assumptions, integration friction.

Markdown. No greeting, no sign-off. Lead with the verdict.${wikiSection ? ' Section order: Verdict, On your list (only if list items were given), Your way vs. the video, then the rest.' : ''}`;
}

function errorResponse(message: string, status = 502): Response {
  return new Response(`[error: ${message}]\n`, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/** Ask the (local) model which wiki pages and list items matter for this video. */
async function selectFromWiki(
  base: WikiBase,
  input: AnalyseInput,
): Promise<{ pages: string[]; items: ListItem[] }> {
  if (base.pages.length === 0 && base.items.length === 0) return { pages: [], items: [] };
  const hint = (input.hint || input.content).slice(0, 3000);
  const { text } = await generateText({
    localOnly: true,
    noThink: true,
    messages: [{ role: 'user', content: buildSelectionPrompt(base, input.displayName, hint) }],
  });
  return { pages: parseSelection(text, base.pages), items: parseItemSelection(text, base.items) };
}

/**
 * Build the analysis prompt, decide local vs remote based on the token
 * budget, and return a streaming Response. The chosen model is surfaced on
 * the `x-analyse-model` response header so the UI can label the panel
 * correctly without re-implementing the routing logic.
 *
 * When OBSIDIAN_WIKI_PATH is set, index.md + about-me.md and up to 5 pages
 * the model picks are included (plus any list items it matches), the prompt is
 * marked local-only, and the pages and items used are listed in `x-analyse-wiki-pages` (JSON, URI-encoded).
 */
export async function streamAnalysis(input: AnalyseInput): Promise<Response> {
  const profile = await readProfile();

  let wikiSection = '';
  let wikiPages: string[] | null = null;
  let localOnly = false;
  try {
    const base = await loadWikiBase();
    if (base) {
      localOnly = true; // wiki text is in the prompt from here on — never leaves the machine
      const picked = await selectFromWiki(base, input);
      const pages: { path: string; text: string }[] = [];
      for (const rel of picked.pages) {
        const text = await readWikiPage(base, rel);
        if (text !== null) pages.push({ path: rel, text });
      }
      wikiSection = renderWikiSection(base, pages, picked.items);
      wikiPages = [
        'index.md',
        'about-me.md',
        ...pages.map(p => p.path),
        ...picked.items.map(it => `${it.path}: “${it.text.length > 60 ? `${it.text.slice(0, 60)}…` : it.text}”`),
      ];
    }
  } catch (e) {
    return errorResponse(`wiki context failed — ${e instanceof Error ? e.message : 'unknown'}`);
  }

  const prompt = buildPrompt(input, profile, wikiSection);
  const promptTokens = estimateTokens(prompt);
  const messages = [{ role: 'user' as const, content: prompt }];

  const useLocal = localOnly || promptTokens <= LOCAL_TOKEN_BUDGET;
  if (useLocal) {
    const problem = await preflightLmStudio({ messages, localOnly });
    if (problem) {
      // Wiki prompts never fall back to Anthropic: surface the problem instead.
      return errorResponse(problem, 503);
    }
  }
  const result = useLocal ? localStream({ messages, localOnly }) : sonnetStream({ messages });

  if ('error' in result) {
    // Sonnet path with no API key — return error as-is, no header
    return result.error;
  }

  const headers: Record<string, string> = {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'x-accel-buffering': 'no',
    'x-analyse-model': result.model,
    'x-analyse-prompt-tokens': String(promptTokens),
  };
  if (wikiPages) headers['x-analyse-wiki-pages'] = encodeURIComponent(JSON.stringify(wikiPages));
  return new Response(result.stream, { headers });
}
