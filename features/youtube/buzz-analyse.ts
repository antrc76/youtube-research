/** The "Analyse for me" text to post for a queued video. Always local. */
import { streamAnalysis } from './analyse-stream';
import { readAnalyses, writeAnalysis } from './analysis-cache';
import { ANALYSIS_MAX_CHARS, assertNoStreamError, condense } from './local-jobs';
import type { Video } from './buzz-queue';

export async function analyseForBuzz(videoId: string, video: Video): Promise<string> {
  // Off by default: a Buzz community may be hosted, so wiki-derived text would leave this machine.
  const useWiki = process.env.BUZZ_INCLUDE_WIKI === 'true';

  const cached = (await readAnalyses('youtube'))[videoId];
  if (cached && (useWiki || !cached.wikiPages?.length)) return cached.analysis;

  const long = video.transcript.length > ANALYSIS_MAX_CHARS;
  const content = long ? await condense(video.transcript, ANALYSIS_MAX_CHARS) : video.transcript || video.summary;

  const res = await streamAnalysis({
    kind: 'youtube',
    displayName: video.title || `YouTube video ${videoId}`,
    url: video.url,
    content,
    contentLabel: long ? 'notes on each part of the video, in order' : video.transcript ? 'video transcript' : 'video summary',
    hint: video.summary || undefined,
    localOnly: true,
    useWiki,
  });
  const analysis = assertNoStreamError(await res.text());

  // Don't fill the UI's cache with a no-wiki version when the UI would use the wiki.
  if (!cached && (useWiki || !process.env.OBSIDIAN_WIKI_PATH)) {
    const header = res.headers.get('x-analyse-wiki-pages');
    await writeAnalysis('youtube', videoId, {
      analysis,
      model: res.headers.get('x-analyse-model') ?? undefined,
      wikiPages: header ? (JSON.parse(decodeURIComponent(header)) as string[]) : undefined,
      timestamp: new Date().toISOString(),
    });
  }
  return analysis;
}
