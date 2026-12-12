/**
 * An analysis stream reports failures in-band as text starting with
 * "[error: …]" (see llm-stream.ts). Such output must never replace a good
 * cached analysis.
 */
export function isFailedAnalysis(text: string): boolean {
  const t = text.trim();
  return t === '' || t.startsWith('[error:');
}
