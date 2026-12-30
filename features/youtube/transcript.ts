import { fetchTranscript as fetchTranscriptSegments } from 'youtube-transcript';

/**
 * Transcript fetching — in-process, no Docker, no spawned Python. Uses the
 * youtube-transcript package, which reads the same public (unofficial)
 * caption endpoint the Python youtube-transcript-api library used before
 * this was ported — same legal footing, different language.
 */
export async function fetchTranscript(videoId: string): Promise<string | null> {
  try {
    const segments = await fetchTranscriptSegments(videoId);
    const text = segments.map((s) => s.text).join(' ').replace(/\s+/g, ' ').trim();
    return text || null;
  } catch {
    return null;
  }
}

const VIDEO_ID_PATTERNS = [
  /(?:v=|youtu\.be\/|shorts\/|embed\/|live\/)([a-zA-Z0-9_-]{11})/,
  /^([a-zA-Z0-9_-]{11})$/,
];

export function extractVideoId(url: string): string | null {
  for (const p of VIDEO_ID_PATTERNS) {
    const m = url.match(p);
    if (m) return m[1];
  }
  return null;
}

export function isValidYouTubeUrl(url: string): boolean {
  return extractVideoId(url) !== null && (url.includes('youtube.com') || url.includes('youtu.be'));
}

export async function fetchVideoTitle(url: string): Promise<string | undefined> {
  try {
    const res = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`);
    if (!res.ok) return undefined;
    const data = await res.json();
    return typeof data?.title === 'string' && data.title.trim() ? data.title.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Fetch the video's duration in seconds via the YouTube Data API (videos.list
 * with part=contentDetails), reusing the app's existing OAuth sign-in.
 *
 * If OAuth is not configured or the API call fails, returns null and logs
 * the reason — the caller (buzz-queue.ts) simply omits the duration line.
 */
export async function fetchVideoDuration(url: string): Promise<number | null> {
  const videoId = extractVideoId(url);
  if (!videoId) {
    console.error('[youtube/transcript] fetchVideoDuration: no video ID in', url);
    return null;
  }

  let accessToken: string;
  try {
    const { getValidAccessToken } = await import('./google-auth');
    accessToken = await getValidAccessToken();
  } catch (err) {
    console.error('[youtube/transcript] fetchVideoDuration: OAuth not configured —',
      (err instanceof Error ? err.message : String(err)));
    return null;
  }

  const apiUrl =
    `https://www.googleapis.com/youtube/v3/videos?part=contentDetails&id=${encodeURIComponent(videoId)}`;
  // OAuth bearer token (no API key needed when using OAuth scopes).
  let res: Response;
  try {
    res = await fetch(apiUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
  } catch (err) {
    console.error('[youtube/transcript] fetchVideoDuration: network error —',
      (err instanceof Error ? err.message : String(err)));
    return null;
  }
  if (!res.ok) {
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    const msg = body && typeof body === 'object' && 'error' in body
      ? (body as { error?: { message?: string } }).error?.message
      : undefined;
    console.error('[youtube/transcript] fetchVideoDuration: API error', res.status,
      msg ?? '(no body)');
    return null;
  }

  let data: { items?: Array<{ contentDetails?: { duration?: string } }> };
  try {
    data = await res.json();
  } catch {
    console.error('[youtube/transcript] fetchVideoDuration: could not parse API response');
    return null;
  }
  const item = data?.items?.[0];
  if (!item) {
    console.error('[youtube/transcript] fetchVideoDuration: no items for video', videoId);
    return null;
  }
  const durStr = item.contentDetails?.duration;
  if (!durStr || typeof durStr !== 'string') {
    console.error('[youtube/transcript] fetchVideoDuration: no duration field for video', videoId);
    return null;
  }

  const seconds = parseIso8601Duration(durStr);
  if (seconds === null) {
    console.error('[youtube/transcript] fetchVideoDuration: could not parse duration', durStr);
    return null;
  }
  return seconds;
}

/**
 * Parse an ISO 8601 duration string (e.g. "PT1H2M3.5S") to total seconds.
 * Returns null when the string doesn't match the expected pattern.
 */
export function parseIso8601Duration(input: string): number | null {
  const m = input.match(
    /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)D)?T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/
  );
  if (!m) return null;
  // PT with no actual time components (hours, minutes, seconds) is not valid.
  if (m[4] === undefined && m[5] === undefined && m[6] === undefined) return null;
  const years  = m[1] ? parseInt(m[1], 10) : 0;
  const months = m[2] ? parseInt(m[2], 10) : 0;
  const days   = m[3] ? parseInt(m[3], 10) : 0;
  const hours  = m[4] ? parseInt(m[4], 10) : 0;
  const minutes= m[5] ? parseInt(m[5], 10) : 0;
  const secs   = m[6] ? parseFloat(m[6]) : 0;
  return Math.floor(
    years * 365.25 * 86400
    + months * 30.44 * 86400
    + days * 86400
    + hours * 3600
    + minutes * 60
    + secs
  );
}
