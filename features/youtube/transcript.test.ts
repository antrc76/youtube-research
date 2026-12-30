import { strictEqual, deepStrictEqual } from 'node:assert';
import { test } from 'node:test';
import { parseIso8601Duration, fetchVideoDuration, extractVideoId } from './transcript.ts';

// --- parseIso8601Duration tests ---

test('parses PT12M34S to 754 seconds', () => {
  strictEqual(parseIso8601Duration('PT12M34S'), 754);
});

test('parses PT1H2M34S to 3754 seconds', () => {
  strictEqual(parseIso8601Duration('PT1H2M34S'), 3754);
});

test('returns null for a missing/invalid duration string', () => {
  strictEqual(parseIso8601Duration(''), null);
  strictEqual(parseIso8601Duration('INVALID'), null);
  strictEqual(parseIso8601Duration('PT'), null);
});

test('parses PT0S to 0 seconds', () => {
  strictEqual(parseIso8601Duration('PT0S'), 0);
});

test('parses PT59S to 59 seconds', () => {
  strictEqual(parseIso8601Duration('PT59S'), 59);
});

test('parses PT60S to 60 seconds', () => {
  strictEqual(parseIso8601Duration('PT60S'), 60);
});

test('parses PT3599S to 3599 seconds (just under 1 hour)', () => {
  strictEqual(parseIso8601Duration('PT3599S'), 3599);
});

test('parses PT3600S to 3600 seconds (exactly 1 hour)', () => {
  strictEqual(parseIso8601Duration('PT3600S'), 3600);
});

test('parses PT3661S to 3661 seconds (1h 1m 1s)', () => {
  strictEqual(parseIso8601Duration('PT3661S'), 3661);
});

test('parses PT1H2M3.5S to 3723 seconds (fractional seconds)', () => {
  // 1h = 3600, 2m = 120, 3.5s = 3.5 → floor = 3723
  strictEqual(parseIso8601Duration('PT1H2M3.5S'), 3723);
});

// --- fetchVideoDuration tests ---

test('fetchVideoDuration extracts video ID from a youtube.com URL', () => {
  const id = extractVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  strictEqual(id, 'dQw4w9WgXcQ');
});

test('fetchVideoDuration extracts video ID from a youtu.be URL', () => {
  const id = extractVideoId('https://youtu.be/dQw4w9WgXcQ');
  strictEqual(id, 'dQw4w9WgXcQ');
});

test('fetchVideoDuration returns null for an invalid URL', async () => {
  strictEqual(extractVideoId('https://example.com/not-a-video'), null);
  strictEqual(extractVideoId('not-a-url'), null);
  strictEqual(extractVideoId(''), null);
});

test('fetchVideoDuration returns null when OAuth is not configured', async () => {
  const result = await fetchVideoDuration('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  // Without YOUTUBE_OAUTH_TOKEN_PATH set, this should return null, not throw.
  strictEqual(result, null);
});

test('fetchVideoDuration returns null for an invalid URL without throwing', async () => {
  const result = await fetchVideoDuration('https://example.com/not-a-video');
  strictEqual(result, null);
});
