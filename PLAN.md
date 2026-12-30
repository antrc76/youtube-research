# Plan: Add video length to Buzz summaries

## Goal
Display the video's duration (in `MM:SS` or `HH:MM:SS` format) on its own line under the link in each Buzz brief message. If duration can't be found, omit the line and still send the summary.

## What must not change
- Existing Buzz posting behavior (splitting, retry, caching).
- No new paid services — use the existing free oEmbed endpoint.
- The analysis messages remain unchanged (they don't have a link to put duration under).
- Error handling: if oEmbed fails, silently omit the duration line.

## Steps

### Step 1: Add `fetchVideoDuration` to `transcript.ts` ✅
- Use the same free oEmbed endpoint already used for `fetchVideoTitle`.
- Return `number | null` (seconds, or null if unavailable).
- Check: call the oEmbed endpoint for a known video and verify `duration` field is returned as an integer.

### Step 2: Add `formatDuration` helper to `buzz-queue.ts` ✅
- Format seconds as `MM:SS` (e.g., `12:34`).
- For videos ≥ 1 hour, format as `HH:MM:SS` (e.g., `1:02:34`).
- Check: test with edge values (0s, 59s, 60s, 3599s, 3600s, 3661s).

### Step 3: Modify `sendOne` in `buzz-queue.ts` to include duration in the brief ✅
- Before posting the brief, fetch the video duration via oEmbed.
- If available, insert the formatted duration on its own line under the URL.
- Brief format becomes: `**Title**\n{url}\n{duration}\n\n{summary}`.
- Check: run the test suite (`npm test`) to confirm existing tests still pass.

## Checks
- `npm test` passes (existing tests + any new edge-case tests).
- Manual verification: set `BUZZ_CHANNEL_ID` and `BUZZ_INCLUDE_WIKI=false`, enqueue a video, and confirm the brief message includes the duration line in the correct format.

### Step A: Install dependencies and run tests
- Run `npm ci` to install all dependencies.
- Run `npm test` and report the result (all existing tests must pass).
- Check: `npm test` exits with code 0.

### Step B: Fix `fetchVideoDuration` to use YouTube Data API
- The current `fetchVideoDuration` in `transcript.ts` calls the oEmbed endpoint, which does **not** return a `duration` field — it always returns `null`.
- Use the YouTube Data API `videos.list` endpoint with `part=contentDetails` to get the `contentDetails.duration` field (ISO 8601 duration like `PT1H2M3S`).
- Reuse the app's existing OAuth infrastructure in `google-auth.ts` (`getValidAccessToken()`) instead of an API key — this is the same OAuth used for the save-to-playground poller.
- Read `google-auth.ts` and `youtube-data-api.ts` to understand the OAuth pattern, then implement the duration fetch inside `transcript.ts` (or a new module) that calls `getValidAccessToken()` and makes the `videos.list` call.
- Check: `fetchVideoDuration('https://www.youtube.com/watch?v=...')` returns a positive number of seconds for a known video.

### Step D: Add optional `durationLookup` to `BuzzDeps`
- Add an optional `durationLookup?: (url: string) => Promise<number | null>` field to `BuzzDeps`.
- Default it to `fetchVideoDuration` when not provided.
- In `sendOne`, use `deps.durationLookup(video.url)` instead of `formatDuration(video)`.
- If the lookup throws, catch the error and treat duration as `null` (no duration line).
- Check: existing tests still pass (they don't provide durationLookup, so default behavior is unchanged).

### Step E: Test the duration lookup override in `buzz-queue.test.ts`
- Add a test that passes a fake `durationLookup` returning `754` and checks the posted message contains `12:34`.
- Add a test that passes a fake `durationLookup` returning `3754` and checks the posted message contains `1:02:34`.
- Add a test that passes a fake `durationLookup` returning `null` and checks the posted message has no duration line.
- Add a test that passes a throwing `durationLookup` and checks the summary is still posted (without duration line).
- Check: `npm test` passes.

### Step C: Add tests with a fake API response
- Add tests in `transcript.test.ts` (or a new test file) that mock the YouTube Data API response.
- Test three cases:
  1. A video with `contentDetails.duration: 'PT12M34S'` → expect `754` seconds.
  2. A video with `contentDetails.duration: 'PT1H2M34S'` → expect `3754` seconds.
  3. A video with no `contentDetails` or no `duration` field → expect `null`.
- These tests must **fail** if the duration-parsing line is never reached (i.e., they prove the fix works).
- Check: all tests pass (`npm test`).
