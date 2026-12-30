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
  buildItemCheckPrompt,
  buildItemsPrompt,
  buildPagesPrompt,
  hasList,
  keywordSelection,
  parseItemCheck,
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
  /** Never send this prompt to Anthropic, whatever its size. */
  localOnly?: boolean;
  /** Set false to leave the wiki out. */
  useWiki?: boolean;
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

const CHOOSE = { localOnly: true, noThink: true, temperature: 0, maxTokens: 600, timeoutMs: 120_000 };

async function ask(prompt: string): Promise<string> {
  const { text } = await generateText({ ...CHOOSE, messages: [{ role: 'user', content: prompt }] });
  return text;
}

interface Selection {
  pages: string[];
  items: ListItem[];
  /** Set when the model could not choose and keyword matching was used instead. */
  fallbackReason?: string;
}

/** Ask the (local) model which wiki pages and list items matter for this video. */
async function selectFromWiki(base: WikiBase, input: AnalyseInput): Promise<Selection> {
  const hint = (input.hint || input.content).slice(0, 3000);
  try {
    let pages: string[] = [];
    if (base.pages.length) {
      const reply = await ask(buildPagesPrompt(base, input.displayName, hint));
      if (!hasList(reply, 'pages')) throw new Error('the model did not return a list of pages');
      pages = parseSelection(reply, base.pages);
    }
    const items: ListItem[] = [];
    if (base.items.length) {
      const reply = await ask(buildItemsPrompt(base, input.displayName, hint));
      if (!hasList(reply, 'items')) throw new Error('the model did not return a list of items');
      for (const item of parseItemSelection(reply, base.items)) {
        if (parseItemCheck(await ask(buildItemCheckPrompt(item, input.displayName, hint)))) items.push(item);
      }
    }
    return { pages, items };
  } catch (e) {
    const fallbackReason = (e instanceof Error ? e.message : 'unknown error').replace(/^\[error:\s*|\]$/g, '');
    console.warn(`[youtube/analyse] choosing wiki pages failed, using keywords: ${fallbackReason}`);
    return { ...keywordSelection(base, input.displayName, hint), fallbackReason };
  }
}

/** Put `note` at the top of a streamed answer. */
function prependNote(stream: ReadableStream<Uint8Array>, note: string): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(note));
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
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
  let localOnly = input.localOnly ?? false;
  let note = '';
  try {
    const base = input.useWiki === false ? null : await loadWikiBase();
    if (base) {
      localOnly = true; // wiki text is in the prompt from here on — never leaves the machine
      const picked = await selectFromWiki(base, input);
      if (picked.fallbackReason) {
        note = "> **Note:** the model couldn't choose wiki pages this time, so they were matched by keyword. Check they are relevant.\n\n";
      }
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
  return new Response(note ? prependNote(result.stream, note) : result.stream, { headers });
}
