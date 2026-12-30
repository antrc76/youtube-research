/**
 * Helpers for unattended (playlist queue) work: whole-transcript coverage with
 * a local model only, and strict error detection.
 */
import { generateText } from './llm-stream';

export const CHUNK_CHARS = 12_000;
/** Longest text handed to the analysis prompt in one go (matches the analyse route). */
export const ANALYSIS_MAX_CHARS = 30_000;

/** Split on sentence or word boundaries where possible. Nothing is dropped. */
export function chunkText(text: string, size = CHUNK_CHARS): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > size) {
    const window = rest.slice(0, size);
    const sentence = Math.max(window.lastIndexOf('. '), window.lastIndexOf('? '), window.lastIndexOf('! '));
    const space = window.lastIndexOf(' ');
    const cut = sentence > size / 2 ? sentence + 2 : space > size / 2 ? space + 1 : size;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/** Streams report failures in-band, sometimes after some good text. */
export function assertNoStreamError(text: string): string {
  const line = text.split('\n').find(l => l.startsWith('[error:') || l.startsWith('[truncated:'));
  if (line) throw new Error(line);
  if (!text.trim()) throw new Error('the model returned nothing');
  return text.trim();
}

/** True when the model itself is unavailable: worth waiting for, not a fault with the video. */
export function isModelUnavailable(message: string): boolean {
  return /LM Studio (is not reachable|has ".*" but it is not loaded)|LM Studio's loaded context|Ollama fetch failed|LM Studio fetch failed/.test(message);
}

export type Ask = (prompt: string) => Promise<string>;

const askLocal: Ask = async (prompt) => {
  const { text } = await generateText({ localOnly: true, noThink: true, messages: [{ role: 'user', content: prompt }] });
  return assertNoStreamError(text);
};

/** Notes covering every part of a long transcript, short enough for one prompt. */
export async function condense(transcript: string, maxChars: number, ask: Ask = askLocal): Promise<string> {
  let text = transcript;
  // Each pass shrinks the text; the limit guards against a model that doesn't.
  for (let pass = 0; text.length > maxChars && pass < 3; pass++) {
    const chunks = chunkText(text);
    const notes: string[] = [];
    for (const [i, chunk] of chunks.entries()) {
      notes.push(
        await ask(
          `This is part ${i + 1} of ${chunks.length} of a YouTube video transcript. Write concise notes (under 200 words) on its claims, facts and technical details. Notes only.\n\n${chunk}`,
        ),
      );
    }
    text = notes.map((n, i) => `Part ${i + 1}: ${n}`).join('\n\n');
  }
  if (text.length > maxChars) throw new Error('could not condense the transcript enough to use it');
  return text;
}
