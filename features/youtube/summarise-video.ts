/**
 * Fetch a transcript, summarise it and store it. Shared by POST /api/youtube
 * and the playlist queue, so the queue needn't call the app over HTTP (which
 * gives up after about five minutes).
 */
import { dbExec } from './db';
import { generateText } from './llm-stream';
import { fetchTranscript, fetchVideoTitle } from './transcript';
import { assertNoStreamError, condense, CHUNK_CHARS } from './local-jobs';

const SUMMARY_PROMPT = (content: string, what: string) =>
  `Summarise this YouTube ${what} in 5-10 sentences, covering the main points:\n\n${content}`;

export class NoTranscriptError extends Error {
  constructor() {
    super('No transcript available for this video');
  }
}

/**
 * localOnly (the queue): covers the whole video, never leaves this machine, and
 * throws if anything fails. Otherwise behaves as the web UI always has.
 */
export async function summariseVideo(url: string, videoId: string, opts: { localOnly?: boolean } = {}): Promise<string> {
  const transcript = await fetchTranscript(videoId);
  if (!transcript) throw new NoTranscriptError();

  let summary: string;
  if (opts.localOnly) {
    const long = transcript.length > CHUNK_CHARS;
    const content = long ? await condense(transcript, CHUNK_CHARS) : transcript;
    const { text } = await generateText({
      localOnly: true,
      messages: [{ role: 'user', content: SUMMARY_PROMPT(content, long ? 'video (notes on each part, in order)' : 'transcript') }],
    });
    summary = assertNoStreamError(text);
  } else {
    const { text } = await generateText({ messages: [{ role: 'user', content: SUMMARY_PROMPT(transcript.slice(0, CHUNK_CHARS), 'transcript') }] });
    summary = text.trim();
  }

  const title = (await fetchVideoTitle(url)) ?? '';

  try {
    dbExec('INSERT OR REPLACE INTO transcripts (ts, url, video_id, title, summary, transcript) VALUES (?,?,?,?,?,?)', [
      new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      url,
      videoId,
      title,
      summary,
      transcript,
    ]);
  } catch (err) {
    console.error('Failed to save to db:', err);
    if (opts.localOnly) throw err; // the queue must not remove a video that wasn't saved
  }

  return summary;
}
