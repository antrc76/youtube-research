/**
 * Videos waiting to be posted to Buzz. Independent of the playlist: a video is
 * removed from the playlist once summarised, and posting is retried from here.
 */
import Database from 'better-sqlite3';
import { assertNoStreamError, isModelUnavailable } from './local-jobs';
import { splitMessage } from './buzz-post';
import { fetchVideoDuration } from './transcript';

export interface BuzzRow {
  video_id: string;
  status: 'pending' | 'done' | 'failed';
  attempts: number;
  last_error: string | null;
  analysis: string | null;
  brief_sent: number;
  analysis_parts_sent: number;
}

export interface Video {
  url: string;
  title: string;
  summary: string;
  transcript: string;
  durationSec?: number;
}

export interface BuzzDeps {
  dbPath: string;
  maxAttempts: number;
  /** Returns the analysis text for a video (cached or freshly written). */
  analyse: (videoId: string, video: Video) => Promise<string>;
  post: (message: string) => Promise<void>;
  /** Optional custom duration lookup; defaults to `fetchVideoDuration`. */
  durationLookup?: (url: string) => Promise<number | null>;
}

function withDb<T>(dbPath: string, fn: (db: Database.Database) => T): T {
  const db = new Database(dbPath);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS buzz_queue (
      video_id            TEXT PRIMARY KEY,
      status              TEXT NOT NULL DEFAULT 'pending',
      attempts            INTEGER NOT NULL DEFAULT 0,
      last_error          TEXT,
      analysis            TEXT,
      brief_sent          INTEGER NOT NULL DEFAULT 0,
      analysis_parts_sent INTEGER NOT NULL DEFAULT 0,
      first_seen_at       TEXT NOT NULL
    )`);
    return fn(db);
  } finally {
    db.close();
  }
}

/** No-op if the video is already queued, posted or failed. */
export function enqueueBuzz(dbPath: string, videoId: string): void {
  withDb(dbPath, db => {
    db.prepare('INSERT OR IGNORE INTO buzz_queue (video_id, first_seen_at) VALUES (?, ?)').run(videoId, new Date().toISOString());
  });
}

export function getBuzzRow(dbPath: string, videoId: string): BuzzRow | null {
  return withDb(dbPath, db => (db.prepare('SELECT * FROM buzz_queue WHERE video_id=?').get(videoId) as BuzzRow | undefined) ?? null);
}

export function pendingBuzz(dbPath: string): BuzzRow[] {
  return withDb(dbPath, db => db.prepare(`SELECT * FROM buzz_queue WHERE status='pending' ORDER BY first_seen_at`).all() as BuzzRow[]);
}

function update(dbPath: string, videoId: string, fields: Partial<BuzzRow>): void {
  const keys = Object.keys(fields);
  withDb(dbPath, db => {
    db.prepare(`UPDATE buzz_queue SET ${keys.map(k => `${k}=?`).join(', ')} WHERE video_id=?`).run(...Object.values(fields), videoId);
  });
}

function loadVideo(dbPath: string, videoId: string): Video | null {
  return withDb(dbPath, db => {
    const row = db
      .prepare('SELECT url, title, summary, transcript FROM transcripts WHERE video_id=? ORDER BY ts DESC LIMIT 1')
      .get(videoId) as Partial<Video> | undefined;
    if (!row) return null;
    return { url: row.url ?? '', title: row.title ?? '', summary: row.summary ?? '', transcript: row.transcript ?? '' };
  });
}

/** Post one video: the brief first, then the analysis. Records progress after every message. */
async function sendOne(row: BuzzRow, deps: BuzzDeps): Promise<void> {
  const { dbPath } = deps;
  const video = loadVideo(dbPath, row.video_id);
  if (!video) {
    update(dbPath, row.video_id, { status: 'failed', last_error: 'video is no longer stored' });
    return;
  }
  const title = video.title || row.video_id;
  const lookup = deps.durationLookup ?? fetchVideoDuration;
  let duration: string | null = null;
  try {
    const dur = await lookup(video.url);
    if (dur) duration = formatSeconds(dur);
  } catch {
    // If the lookup throws, treat duration as null (no duration line).
  }
  const durationLine = duration ? `\n${duration}` : '';

  if (!row.brief_sent) {
    await deps.post(`**${title}**\n${video.url}${durationLine}\n\n${assertNoStreamError(video.summary)}`);
    update(dbPath, row.video_id, { brief_sent: 1 });
  }

  let analysis = row.analysis;
  if (!analysis) {
    analysis = assertNoStreamError(await deps.analyse(row.video_id, video));
    update(dbPath, row.video_id, { analysis }); // a failed post must not redo the analysis
  }

  const parts = splitMessage(`**Analysis: ${title}**\n\n${analysis}`);
  for (let i = row.analysis_parts_sent; i < parts.length; i++) {
    await deps.post(parts[i]);
    update(dbPath, row.video_id, { analysis_parts_sent: i + 1 });
  }
  update(dbPath, row.video_id, { status: 'done', last_error: null });
}

/** Format seconds as MM:SS (or HH:MM:SS for videos over an hour). */
function formatSeconds(sec: number): string {
  const totalMinutes = Math.floor(sec / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  const seconds = Math.floor(sec % 60);
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Fetch the video duration and return its formatted string, or null if unavailable. */
async function formatDuration(video: Video): Promise<string | null> {
  const dur = await fetchVideoDuration(video.url);
  return dur ? formatSeconds(dur) : null;
}

export async function processBuzzQueue(deps: BuzzDeps): Promise<void> {
  for (const row of pendingBuzz(deps.dbPath)) {
    try {
      await sendOne(row, deps);
    } catch (err) {
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 2000);
      if (isModelUnavailable(message)) {
        update(deps.dbPath, row.video_id, { last_error: message });
        console.error('[youtube/buzz] model unavailable, will try again next run:', message);
        return;
      }
      const attempts = row.attempts + 1;
      update(deps.dbPath, row.video_id, { attempts, last_error: message, status: attempts >= deps.maxAttempts ? 'failed' : 'pending' });
      console.error(`[youtube/buzz] ${row.video_id} attempt ${attempts}/${deps.maxAttempts} failed:`, message);
    }
  }
}
