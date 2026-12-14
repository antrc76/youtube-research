/**
 * An analysis stream reports failures in-band as text starting with
 * "[error: …]" (see llm-stream.ts). Such output must never replace a good
 * cached analysis.
 */
export function isFailedAnalysis(text: string): boolean {
  // A leading "> Note: …" (fallback or retry) must not hide the error behind it.
  const t = text.replace(/^(?:\s*>[^\n]*\n)+/, '').trim();
  return t === '' || t.startsWith('[error:');
}
