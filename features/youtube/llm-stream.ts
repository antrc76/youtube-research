import { createThinkStripper } from './think-strip';

const ANTHROPIC_API = 'https://api.anthropic.com/v1/messages';
const SONNET_MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-6';

const OLLAMA_HOST = (process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(/\/+$/, '');
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || 'mistral:7b';

// LM Studio (OpenAI-compatible server). Enabled when LMSTUDIO_HOST is set; it
// then replaces Ollama as the local model. Qwen3.x "thinks" before answering and
// those reasoning tokens count against max_tokens, so allow plenty of output.
// To switch thinking off, LM Studio only honours `reasoning_effort: "none"`; it
// silently ignores `chat_template_kwargs.enable_thinking`.
const LMSTUDIO_HOST = (process.env.LMSTUDIO_HOST || '').trim().replace(/\/+$/, '');
const LMSTUDIO_MODEL = process.env.LMSTUDIO_MODEL || 'qwen/qwen3.6-35b-a3b';
export const LMSTUDIO_MAX_TOKENS = Number(process.env.LMSTUDIO_MAX_TOKENS) || 16384;

export function lmStudioEnabled(): boolean {
  return LMSTUDIO_HOST !== '';
}

// Token budget for the local model before routing to Anthropic instead —
// small local models lose coherence on large prompts. Estimated as chars / 4,
// which is close enough for a routing decision.
export const LOCAL_TOKEN_BUDGET = Number(process.env.LOCAL_TOKEN_BUDGET) || 6000;

export function estimateTokens(s: string): number {
  return Math.ceil(s.length / 4);
}

export interface StreamResult {
  stream: ReadableStream<Uint8Array>;
  model: string;
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChatRequest {
  /** Optional system prompt. Stable/repeated content — put it here rather than in messages. */
  system?: string;
  /** Mark the system block cacheable (Anthropic prompt caching). Ignored by Ollama. */
  cacheSystem?: boolean;
  messages: ChatMessage[];
  /**
   * The prompt contains private content (e.g. the Obsidian wiki). It must only
   * ever go to a local model — never to Anthropic, even when it is large.
   */
  localOnly?: boolean;
  /** Max output tokens (LM Studio). Defaults to LMSTUDIO_MAX_TOKENS. */
  maxTokens?: number;
  /** Ask a reasoning model (LM Studio) to answer without thinking first. For short lookups. */
  noThink?: boolean;
  /** LM Studio sampling temperature (default 0.4). */
  temperature?: number;
  /** Abort the LM Studio request after this long. */
  timeoutMs?: number;
}

/** Context window to request from Ollama: at least 8192, grown to fit the prompt. */
export function ollamaNumCtx(req: ChatRequest): number {
  const tokens =
    estimateTokens(req.system ?? '') + req.messages.reduce((n, m) => n + estimateTokens(m.content), 0);
  const needed = tokens + 2048 + 512; // reply budget + slack
  return Math.max(8192, Math.ceil(needed / 4096) * 4096);
}

export function ollamaStream(req: ChatRequest): StreamResult {
  const messages = req.system
    ? [{ role: 'system', content: req.system }, ...req.messages]
    : req.messages;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();
      const emit = (s: string) => controller.enqueue(encoder.encode(s));

      let upstream: Response;
      try {
        upstream = await fetch(`${OLLAMA_HOST}/api/chat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: OLLAMA_MODEL,
            stream: true,
            options: {
              temperature: 0.4,
              num_ctx: ollamaNumCtx(req),
              num_predict: 2048,
            },
            messages,
          }),
        });
      } catch (e) {
        emit(`\n[error: Ollama fetch failed — ${e instanceof Error ? e.message : 'unknown'}]\n`);
        controller.close();
        return;
      }

      if (!upstream.ok || !upstream.body) {
        const detail = await upstream.text().catch(() => '');
        emit(`\n[error: Ollama ${upstream.status}: ${detail.slice(0, 200)}]\n`);
        controller.close();
        return;
      }

      const reader = upstream.body.getReader();
      let buffer = '';

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          // Ollama streams NDJSON — one JSON object per line.
          let nl: number;
          while ((nl = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (!line) continue;
            try {
              const evt = JSON.parse(line);
              const chunk = evt?.message?.content;
              if (typeof chunk === 'string' && chunk.length > 0) {
                emit(chunk);
              }
              if (evt?.error) {
                emit(`\n[error: ${evt.error}]\n`);
              }
            } catch {
              // partial / malformed line — wait for more bytes
            }
          }
        }
      } catch (e) {
        emit(`\n[error: stream interrupted — ${e instanceof Error ? e.message : 'unknown'}]\n`);
      } finally {
        controller.close();
      }
    },
  });

  return { stream, model: `ollama:${OLLAMA_MODEL}` };
}

/** LM Studio's native API lives next to /v1: http://host:1234/v1 -> http://host:1234/api/v0 */
function lmStudioNativeUrl(suffix: string): string {
  return LMSTUDIO_HOST.replace(/\/v1$/, '') + '/api/v0' + suffix;
}

function promptTokenEstimate(req: ChatRequest): number {
  // chars/4 runs low for code and non-English text; pad by 15%.
  const raw = estimateTokens(req.system ?? '') + req.messages.reduce((n, m) => n + estimateTokens(m.content), 0);
  return Math.ceil(raw * 1.15);
}

/**
 * Check LM Studio is reachable, has the model loaded, and that the loaded
 * context window fits prompt + reply. Returns an error message, or null if OK.
 * Only meaningful when LM Studio is enabled.
 */
export async function preflightLmStudio(req: ChatRequest): Promise<string | null> {
  if (!lmStudioEnabled()) return null;
  let info: { state?: string; loaded_context_length?: number; max_context_length?: number } | null = null;
  try {
    const res = await fetch(lmStudioNativeUrl(`/models/${LMSTUDIO_MODEL}`), { signal: AbortSignal.timeout(5000) });
    if (res.status === 404) {
      return `LM Studio does not have model "${LMSTUDIO_MODEL}" (check LMSTUDIO_MODEL).`;
    }
    if (!res.ok) return `LM Studio answered HTTP ${res.status} at ${LMSTUDIO_HOST}.`;
    info = await res.json();
  } catch (e) {
    return `LM Studio is not reachable at ${LMSTUDIO_HOST} (${e instanceof Error ? e.message : 'unknown'}). Start it with: lms server start`;
  }
  if (info?.state !== 'loaded') {
    return `LM Studio has "${LMSTUDIO_MODEL}" but it is not loaded. Load it with: lms load ${LMSTUDIO_MODEL} --context-length 65536`;
  }
  const ctx = info.loaded_context_length ?? 0;
  const needed = promptTokenEstimate(req) + (req.maxTokens ?? LMSTUDIO_MAX_TOKENS);
  if (ctx > 0 && needed > ctx) {
    return `LM Studio's loaded context (${ctx} tokens) is too small: this request needs about ${needed} (prompt + ${req.maxTokens ?? LMSTUDIO_MAX_TOKENS} output). Reload with a larger window: lms load ${LMSTUDIO_MODEL} --context-length ${Math.min(info.max_context_length ?? 131072, Math.ceil(needed / 8192) * 8192)}`;
  }
  return null;
}

export const REASONING_RETRY_NOTE =
  "> **Note:** the model's reasoning ran past its limit, so this was written with reasoning switched off.\n\n";

/** OpenAI-compatible streaming chat against LM Studio. Reasoning tokens are dropped; only the answer is emitted. */
export function lmStudioStream(req: ChatRequest): StreamResult {
  const messages = req.system
    ? [{ role: 'system', content: req.system }, ...req.messages]
    : req.messages;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();
      const emit = (s: string) => controller.enqueue(encoder.encode(s));

      const maxTokens = req.maxTokens ?? LMSTUDIO_MAX_TOKENS;

      /** One request. Returns 'exhausted' when reasoning used the whole budget before any answer. */
      const attempt = async (noThink: boolean): Promise<'done' | 'exhausted'> => {
        let upstream: Response;
        try {
          upstream = await fetch(`${LMSTUDIO_HOST}/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              model: LMSTUDIO_MODEL,
              stream: true,
              temperature: req.temperature ?? 0.4,
              max_tokens: maxTokens,
              ...(noThink ? { reasoning_effort: 'none' } : {}),
              messages,
            }),
            ...(req.timeoutMs ? { signal: AbortSignal.timeout(req.timeoutMs) } : {}),
          });
        } catch (e) {
          emit(`\n[error: LM Studio fetch failed — ${e instanceof Error ? e.message : 'unknown'}]\n`);
          return 'done';
        }

        if (!upstream.ok || !upstream.body) {
          const detail = await upstream.text().catch(() => '');
          emit(`\n[error: LM Studio ${upstream.status}: ${detail.slice(0, 200)}]\n`);
          return 'done';
        }

        const reader = upstream.body.getReader();
        let buffer = '';
        let sawAnswer = false;
        let finish: string | null = null;
        // Some builds inline reasoning as <think>…</think> in content; hide it.
        const thinkStripper = createThinkStripper();
        const pushContent = (chunk: string) => {
          const out = thinkStripper.push(chunk);
          if (out) { emit(out); sawAnswer = true; }
        };

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let idx: number;
            while ((idx = buffer.indexOf('\n')) !== -1) {
              const line = buffer.slice(0, idx).trim();
              buffer = buffer.slice(idx + 1);
              if (!line.startsWith('data:')) continue;
              const payload = line.slice(5).trim();
              if (!payload || payload === '[DONE]') continue;
              try {
                const evt = JSON.parse(payload);
                if (evt.error) {
                  emit(`\n[error: LM Studio — ${evt.error.message ?? JSON.stringify(evt.error).slice(0, 200)}]\n`);
                  continue;
                }
                const choice = evt.choices?.[0];
                const c = choice?.delta?.content;
                if (typeof c === 'string' && c) pushContent(c);
                if (choice?.finish_reason) finish = choice.finish_reason;
              } catch {
                // partial / malformed line
              }
            }
          }
          const rest = thinkStripper.flush();
          if (rest) { emit(rest); sawAnswer = true; }
          if (!sawAnswer) {
            if (finish === 'length' && !noThink) return 'exhausted';
            emit(
              finish === 'length'
                ? `\n[error: LM Studio hit the ${maxTokens}-token limit without writing an answer]\n`
                : '\n[error: LM Studio returned no answer]\n',
            );
          } else if (finish === 'length') {
            emit(`\n\n[truncated: hit the ${maxTokens}-token output limit]\n`);
          }
        } catch (e) {
          emit(`\n[error: stream interrupted — ${e instanceof Error ? e.message : 'unknown'}]\n`);
        }
        return 'done';
      };

      if ((await attempt(Boolean(req.noThink))) === 'exhausted') {
        emit(REASONING_RETRY_NOTE);
        await attempt(true);
      }
      controller.close();
    },
  });

  return { stream, model: `lmstudio:${LMSTUDIO_MODEL}` };
}

/** The configured local model: LM Studio if enabled, otherwise Ollama. */
export function localStream(req: ChatRequest): StreamResult {
  return lmStudioEnabled() ? lmStudioStream(req) : ollamaStream(req);
}

export function sonnetStream(req: ChatRequest): StreamResult | { error: Response } {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return {
      error: new Response('[error: ANTHROPIC_API_KEY not configured]\n', {
        status: 500,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      }),
    };
  }

  const body: Record<string, unknown> = {
    model: SONNET_MODEL,
    max_tokens: 2048,
    stream: true,
    messages: req.messages,
  };
  if (req.system) {
    // cache_control on the system block lets repeated requests in the same
    // conversation skip re-charging for the (potentially huge) static
    // context — only the bytes before the breakpoint need to match exactly.
    body.system = req.cacheSystem
      ? [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }]
      : req.system;
  }

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();
      const emit = (s: string) => controller.enqueue(encoder.encode(s));

      let upstream: Response;
      try {
        upstream = await fetch(ANTHROPIC_API, {
          method: 'POST',
          headers: {
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        });
      } catch (e) {
        emit(`\n[error: ${e instanceof Error ? e.message : 'fetch failed'}]\n`);
        controller.close();
        return;
      }

      if (!upstream.ok || !upstream.body) {
        const detail = await upstream.text().catch(() => '');
        emit(`\n[error: Anthropic ${upstream.status}: ${detail.slice(0, 200)}]\n`);
        controller.close();
        return;
      }

      const reader = upstream.body.getReader();
      let buffer = '';

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          let idx: number;
          while ((idx = buffer.indexOf('\n\n')) !== -1) {
            const rawEvent = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);

            for (const line of rawEvent.split('\n')) {
              if (!line.startsWith('data:')) continue;
              const payload = line.slice(5).trim();
              if (!payload || payload === '[DONE]') continue;
              try {
                const evt = JSON.parse(payload);
                if (evt.type === 'content_block_delta') {
                  const delta = evt.delta;
                  if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
                    emit(delta.text);
                  }
                } else if (evt.type === 'error') {
                  emit(`\n[error: ${evt.error?.message || 'stream error'}]\n`);
                }
              } catch {
                // ignore malformed event
              }
            }
          }
        }
      } catch (e) {
        emit(`\n[error: stream interrupted — ${e instanceof Error ? e.message : 'unknown'}]\n`);
      } finally {
        controller.close();
      }
    },
  });

  return { stream, model: `anthropic:${SONNET_MODEL}` };
}

/**
 * Non-streaming helper for backend jobs that need a complete string (the
 * channel-research pipeline's per-video summarise/synthesise steps) rather
 * than a Response to pipe to a browser. Reuses the same routing/model logic
 * as the interactive streaming paths by draining whichever stream they
 * return.
 */
export async function generateText(req: ChatRequest): Promise<{ text: string; model: string }> {
  const promptTokens = estimateTokens(req.system ?? '') + req.messages.reduce((n, m) => n + estimateTokens(m.content), 0);
  const useLocal = req.localOnly || promptTokens <= LOCAL_TOKEN_BUDGET;
  if (useLocal) {
    const problem = await preflightLmStudio(req);
    if (problem) throw new Error(problem);
  }
  const result = useLocal ? localStream(req) : sonnetStream(req);

  if ('error' in result) {
    const detail = await result.error.text().catch(() => 'LLM unavailable');
    throw new Error(detail.trim() || 'LLM unavailable');
  }

  const reader = result.stream.getReader();
  const decoder = new TextDecoder();
  let text = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  if (text.trimStart().startsWith('[error:')) {
    throw new Error(text.trim());
  }
  return { text, model: result.model };
}
