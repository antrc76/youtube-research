import { NextResponse } from 'next/server';
import { extractVideoId, isValidYouTubeUrl } from '@/features/youtube/transcript';
import { summariseVideo, NoTranscriptError } from '@/features/youtube/summarise-video';

export const dynamic = 'force-dynamic';

function demoModeHint(message: string): string {
  if (process.env.DEMO_MODE !== 'true') return message;
  return `${message} — in demo mode without OLLAMA_HOST/ANTHROPIC_API_KEY configured, new videos can't be summarised; browse the seeded examples below instead.`;
}

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const { url } = body;
    if (!url || typeof url !== 'string') return NextResponse.json({ error: 'URL is required' }, { status: 400 });
    const trimmedUrl = url.trim();
    if (!isValidYouTubeUrl(trimmedUrl)) return NextResponse.json({ error: 'Invalid YouTube URL' }, { status: 400 });
    const videoId = extractVideoId(trimmedUrl);
    if (!videoId) return NextResponse.json({ error: 'Could not extract video ID' }, { status: 400 });

    let summary: string;
    try {
      summary = await summariseVideo(trimmedUrl, videoId);
    } catch (err) {
      if (err instanceof NoTranscriptError) return NextResponse.json({ error: err.message }, { status: 400 });
      const message = err instanceof Error ? err.message : 'Failed to generate summary';
      return NextResponse.json({ error: demoModeHint(message) }, { status: 500 });
    }

    return NextResponse.json({ success: true, summary, url: trimmedUrl }, { status: 201 });
  } catch (err) {
    console.error('YouTube summarize error:', err);
    return NextResponse.json({ error: 'Failed to process request' }, { status: 500 });
  }
}
