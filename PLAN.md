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
