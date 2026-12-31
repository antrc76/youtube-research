'use client';

import { isFailedAnalysis } from './analysis-text';
import { useEffect, useState, useCallback, useRef } from 'react';
import { Sparkles, Brain, Square, Trash2, RefreshCw, ArrowLeft, ExternalLink } from 'lucide-react';
import MarkdownBlock from '@/components/MarkdownBlock';
import ListenButton from '@/components/ListenButton';

export interface TranscriptEntry {
  ts: string;
  url: string;
  title?: string;
  summary: string;
  transcript?: string;
}

const ACCENT_COLOR = '#ffd700';

const VIDEO_ID_PATTERNS = [
  /(?:v=|youtu\.be\/|shorts\/|embed\/|live\/)([a-zA-Z0-9_-]{11})/,
  /^([a-zA-Z0-9_-]{11})$/,
];

function videoIdFor(url: string): string {
  for (const p of VIDEO_ID_PATTERNS) {
    const m = url.match(p);
    if (m) return m[1];
  }
  return url;
}

function shortUrl(url: string): string {
  for (const p of VIDEO_ID_PATTERNS) {
    const m = url.match(p);
    if (m) return `youtu.be/${m[1]}`;
  }
  return url;
}

function relativeTime(iso: string, now: number): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '';
  const diff = Math.max(0, now - then);
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d ago`;
  const w = Math.floor(d / 7);
  return `${w}w ago`;
}

/** YouTube's public thumbnail (320x180) for a video, or null if the link has no video ID. */
function thumbnailFor(url: string): string | null {
  const id = videoIdFor(url);
  return id === url ? null : `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;
}

/** The same video can be summarised twice, so the link alone doesn't identify an entry. */
function entryKey(t: TranscriptEntry): string {
  return `${t.ts}|${t.url}`;
}

function shortDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: '2-digit' });
}

type AnalysisState =
  | { status: 'idle' }
  | { status: 'loading'; text: string; abort: AbortController; model?: string; wikiPages?: string[] }
  | { status: 'streaming'; text: string; abort: AbortController; model?: string; wikiPages?: string[] }
  | { status: 'done'; text: string; model?: string; wikiPages?: string[]; cachedAt?: string }
  | { status: 'error'; message: string };

function prettifyModel(m: string | undefined): string {
  if (!m) return 'Analyst';
  if (m.startsWith('demo:')) return 'Demo sample';
  if (m.startsWith('ollama:')) {
    const raw = m.slice(7).split(':')[0];
    const pretty = raw.charAt(0).toUpperCase() + raw.slice(1);
    return `${pretty} (local)`;
  }
  if (m.startsWith('lmstudio:')) {
    const id = m.slice(9).split('/').pop() ?? '';
    return id.startsWith('qwen') ? 'Qwen (local)' : `${id} (local)`;
  }
  if (m.startsWith('anthropic:')) {
    const id = m.slice(10);
    if (id.includes('sonnet')) return 'Sonnet (cloud)';
    if (id.includes('opus')) return 'Opus (cloud)';
    if (id.includes('haiku')) return 'Haiku (cloud)';
    return 'Claude (cloud)';
  }
  return m;
}

interface Props {
  listenEnabled?: boolean;
}

export default function YouTubeTranscripts({ listenEnabled = false }: Props) {
  const [items, setItems] = useState<TranscriptEntry[] | null>(null);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [showTranscript, setShowTranscript] = useState(false);
  const [now, setNow] = useState<number>(() => Date.now());
  const [urlInput, setUrlInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [analyses, setAnalyses] = useState<Record<string, AnalysisState>>({});
  const analysesRef = useRef(analyses);
  analysesRef.current = analyses;
  const [toast, setToast] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const loadTranscripts = useCallback(async () => {
    try {
      const res = await fetch('/api/transcripts?limit=100', { cache: 'no-store' });
      const data = await res.json();
      setItems(Array.isArray(data?.transcripts) ? data.transcripts : []);
      setNow(Date.now());
    } catch {
      setItems([]);
    }
  }, []);

  const loadCachedAnalyses = useCallback(async () => {
    try {
      const res = await fetch('/api/youtube/analyse-cache', { cache: 'no-store' });
      const data = await res.json();
      const cached = data?.analyses as
        | Record<string, { analysis: string; model?: string; wikiPages?: string[]; timestamp: string }>
        | undefined;
      if (!cached) return;
      setAnalyses(prev => {
        const next = { ...prev };
        for (const [id, v] of Object.entries(cached)) {
          // don't clobber in-flight analyses
          const existing = next[id];
          if (existing && (existing.status === 'loading' || existing.status === 'streaming')) {
            continue;
          }
          next[id] = { status: 'done', text: v.analysis, model: v.model, wikiPages: v.wikiPages, cachedAt: v.timestamp };
        }
        return next;
      });
    } catch {
      // no cache available — fine, button falls back to Analyse for Me
    }
  }, []);

  useEffect(() => {
    loadTranscripts();
    loadCachedAnalyses();
    const t = setInterval(loadTranscripts, 60_000);
    return () => clearInterval(t);
  }, [loadTranscripts, loadCachedAnalyses]);

  // The open video is part of the browser history, so the browser's Back button returns to the list.
  useEffect(() => {
    const syncFromHistory = () => {
      const key = window.history.state?.ytVideo;
      setOpenKey(typeof key === 'string' ? key : null);
      setShowTranscript(false);
    };
    syncFromHistory();
    window.addEventListener('popstate', syncFromHistory);
    return () => window.removeEventListener('popstate', syncFromHistory);
  }, []);

  const openVideo = (entry: TranscriptEntry) => {
    const key = entryKey(entry);
    window.history.pushState({ ytVideo: key }, '', `#video-${videoIdFor(entry.url)}`);
    setOpenKey(key);
    setShowTranscript(false);
  };

  const closeVideo = () => window.history.back();

  const selected = items?.find(t => entryKey(t) === openKey) ?? null;
  const viewing = selected !== null;

  // Stop the list scrolling behind the video screen, so it is where you left it on return.
  useEffect(() => {
    if (!viewing) return;
    document.body.style.overflow = 'hidden';
    document.documentElement.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = '';
      document.documentElement.style.overflow = '';
    };
  }, [viewing]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const url = urlInput.trim();
    if (!url) return;

    setSubmitting(true);
    setSubmitError(null);

    try {
      const res = await fetch('/api/youtube', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to summarize video');
      }

      setUrlInput('');
      await loadTranscripts();
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'An error occurred');
    } finally {
      setSubmitting(false);
    }
  };

  const persistAnalysis = useCallback(async (key: string, text: string, model: string | undefined, wikiPages?: string[]) => {
    try {
      const res = await fetch('/api/youtube/analyse-cache', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: key, analysis: text, model, wikiPages }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setToast({ kind: 'error', text: `Failed to save analysis: ${data.error ?? `HTTP ${res.status}`}` });
        setTimeout(() => setToast(null), 4000);
      }
    } catch (err) {
      setToast({ kind: 'error', text: `Failed to save analysis: ${err instanceof Error ? err.message : 'network error'}` });
      setTimeout(() => setToast(null), 4000);
    }
  }, [setToast]);

  const startAnalysis = useCallback(async (entry: TranscriptEntry) => {
    const key = videoIdFor(entry.url);
    const existing = analysesRef.current[key];
    if (existing && (existing.status === 'loading' || existing.status === 'streaming')) {
      return;
    }
    // Re-running a cached analysis: remember the old one so a failed run can't lose it.
    const previous = existing && existing.status === 'done' ? existing : undefined;
    const keepPrevious = (reason: string) => {
      if (!previous) return false;
      setAnalyses(prev => ({ ...prev, [key]: previous }));
      setToast({ kind: 'error', text: `Re-run failed, kept the earlier analysis: ${reason}` });
      setTimeout(() => setToast(null), 5000);
      return true;
    };
    const abort = new AbortController();
    setAnalyses(prev => ({ ...prev, [key]: { status: 'loading', text: '', abort } }));

    try {
      const res = await fetch('/api/youtube/analyse', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: entry.url,
          transcript: entry.transcript || '',
          summary: entry.summary || '',
        }),
        signal: abort.signal,
      });

      if (!res.ok || !res.body) {
        const detail = await res.text().catch(() => '');
        if (keepPrevious(detail.trim() || `HTTP ${res.status}`)) return;
        setAnalyses(prev => ({
          ...prev,
          [key]: { status: 'error', message: detail || `HTTP ${res.status}` },
        }));
        return;
      }

      const model = res.headers.get('x-analyse-model') || undefined;
      let wikiPages: string[] | undefined;
      try {
        const raw = res.headers.get('x-analyse-wiki-pages');
        if (raw) wikiPages = JSON.parse(decodeURIComponent(raw));
      } catch {
        wikiPages = undefined;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let text = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
        setAnalyses(prev => ({
          ...prev,
          [key]: { status: 'streaming', text, abort, model, wikiPages },
        }));
      }

      if (isFailedAnalysis(text) && keepPrevious(text.trim().slice(0, 160) || 'no output')) return;
      const cachedAt = new Date().toISOString();
      setAnalyses(prev => ({ ...prev, [key]: { status: 'done', text, model, wikiPages, cachedAt } }));
      if (!isFailedAnalysis(text)) persistAnalysis(key, text, model, wikiPages);
    } catch (err) {
      if ((err as Error).name === 'AbortError') {
        const final = analysesRef.current[key];
        const text = final && 'text' in final ? final.text : '';
        const model = final && 'model' in final ? final.model : undefined;
        const wikiPages = final && 'wikiPages' in final ? final.wikiPages : undefined;
        if (isFailedAnalysis(text) && previous) {
          setAnalyses(prev => ({ ...prev, [key]: previous }));
          return;
        }
        const cachedAt = new Date().toISOString();
        setAnalyses(prev => ({ ...prev, [key]: { status: 'done', text, model, wikiPages, cachedAt } }));
        if (!isFailedAnalysis(text)) persistAnalysis(key, text, model, wikiPages);
        return;
      }
      if (keepPrevious(err instanceof Error ? err.message : 'unknown error')) return;
      setAnalyses(prev => ({
        ...prev,
        [key]: { status: 'error', message: err instanceof Error ? err.message : 'unknown error' },
      }));
    }
  }, [persistAnalysis, setToast]);

  const stopAnalysis = useCallback((entry: TranscriptEntry) => {
    const a = analysesRef.current[videoIdFor(entry.url)];
    if (a && (a.status === 'loading' || a.status === 'streaming')) {
      a.abort.abort();
    }
  }, []);

  const handleDelete = useCallback(async (entry: TranscriptEntry) => {
    if (!confirm(`Delete this video summary?\n\n${shortUrl(entry.url)}`)) return;
    try {
      await fetch('/api/transcripts', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: entry.url, ts: entry.ts }),
      });
      window.history.back();
      await loadTranscripts();
    } catch {
      // silently ignore — list will refresh on next poll
    }
  }, [loadTranscripts]);

  return (
    <div
      className="rounded overflow-hidden"
      style={{ border: '1px solid var(--border)' }}
    >
      {toast && (
        <div
          className="fixed bottom-6 right-6 z-50 px-4 py-2.5 rounded text-xs font-bold tracking-[0.2em] uppercase shadow-lg"
          style={{
            background: toast.kind === 'success' ? '#00ff8811' : '#ff2d7811',
            border: `1px solid ${toast.kind === 'success' ? '#00ff8888' : '#ff2d7888'}`,
            color: toast.kind === 'success' ? '#00ff88' : '#ff2d78',
            boxShadow: `0 0 20px ${toast.kind === 'success' ? '#00ff8844' : '#ff2d7844'}`,
          }}
        >
          {toast.text}
        </div>
      )}
      {/* URL Input Form */}
      <form
        onSubmit={handleSubmit}
        className="px-4 py-3 flex gap-3 items-center"
        style={{
          background: 'var(--bg-panel)',
          borderBottom: '1px solid var(--border)',
        }}
      >
        <input
          type="text"
          value={urlInput}
          onChange={(e) => setUrlInput(e.target.value)}
          placeholder="Paste YouTube URL to summarize..."
          disabled={submitting}
          className="flex-1 px-3 py-2 text-sm rounded font-mono"
          style={{
            background: 'var(--bg-base)',
            border: '1px solid var(--border)',
            color: 'var(--text)',
            outline: 'none',
          }}
        />
        <button
          type="submit"
          disabled={submitting || !urlInput.trim()}
          className="px-4 py-2 text-xs font-bold tracking-wider uppercase rounded transition-opacity"
          style={{
            background: submitting ? `${ACCENT_COLOR}55` : ACCENT_COLOR,
            color: '#000',
            opacity: submitting || !urlInput.trim() ? 0.5 : 1,
            cursor: submitting || !urlInput.trim() ? 'not-allowed' : 'pointer',
          }}
        >
          {submitting ? 'Summarizing...' : 'Summarize'}
        </button>
      </form>
      {submitError && (
        <div
          className="px-4 py-2 text-xs"
          style={{ background: '#ff2d7811', color: '#ff2d78', borderBottom: '1px solid var(--border)' }}
        >
          {submitError}
        </div>
      )}

      {items === null ? (
        <div className="px-4 py-8 text-center text-xs" style={{ color: 'var(--text-dim)' }}>
          Loading…
        </div>
      ) : items.length === 0 ? (
        <div className="px-4 py-8 text-center text-xs" style={{ color: 'var(--text-dim)' }}>
          No YouTube summaries yet. Paste a link above to generate one.
        </div>
      ) : (
        <ul className="grid grid-cols-2 sm:grid-cols-3 gap-4 p-4">
          {items.map((t, i) => {
            const thumbnail = thumbnailFor(t.url);
            return (
              <li key={`${t.ts}-${i}`}>
                <button
                  type="button"
                  onClick={() => openVideo(t)}
                  className="w-full text-left cursor-pointer space-y-2 transition-opacity hover:opacity-80"
                >
                  <div
                    className="aspect-video rounded overflow-hidden"
                    style={{ background: 'var(--bg-panel)', border: '1px solid var(--border)' }}
                  >
                    {thumbnail && (
                      // A plain img: the picture comes straight from YouTube, with no image processing here.
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={thumbnail} alt="" loading="lazy" className="w-full h-full object-cover" />
                    )}
                  </div>
                  <div className="text-sm leading-snug line-clamp-2 break-words" style={{ color: 'var(--text)' }}>
                    {t.title || shortUrl(t.url)}
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {selected && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={selected.title || shortUrl(selected.url)}
          className="fixed inset-0 z-40 overflow-y-auto"
          style={{ background: 'var(--bg-base)' }}
        >
          {/* Keyed so each video starts at the top. */}
          <div key={entryKey(selected)} className="max-w-3xl mx-auto px-4 sm:px-8 py-6 space-y-4 text-xs">
            <button
              type="button"
              onClick={closeVideo}
              className="inline-flex items-center gap-1.5 text-[11px] font-bold tracking-[0.2em] uppercase px-2.5 py-1.5 rounded cursor-pointer"
              style={{ color: 'var(--text)', border: '1px solid var(--border)' }}
            >
              <ArrowLeft size={12} strokeWidth={2} />
              Back
            </button>

            {thumbnailFor(selected.url) && (
              <a href={selected.url} target="_blank" rel="noopener noreferrer" className="block max-w-md">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={thumbnailFor(selected.url)!} alt="" className="w-full aspect-video object-cover rounded" />
              </a>
            )}

            <h2 className="text-lg font-bold leading-snug break-words" style={{ color: 'var(--text)' }}>
              {selected.title || shortUrl(selected.url)}
            </h2>

            <div className="flex gap-3 items-center flex-wrap">
              <a
                href={selected.url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 font-mono"
                style={{ color: 'var(--cyan)' }}
              >
                <ExternalLink size={12} strokeWidth={2} />
                Watch on YouTube
              </a>
              <span style={{ color: 'var(--text-dim)' }}>Summarised {relativeTime(selected.ts, now)}</span>
            </div>

            <div>
              {(() => {
                const a = analyses[videoIdFor(selected.url)];
                const busy = a?.status === 'loading' || a?.status === 'streaming';
                const cached = a?.status === 'done' && 'cachedAt' in a && a.cachedAt;
                return (
                  <>
                    <div
                      className="whitespace-pre-wrap leading-relaxed"
                      style={{ color: 'var(--text)' }}
                    >
                      {selected.summary}
                    </div>

                    <div className="mt-3 flex gap-2 flex-wrap items-center">
                      <ListenButton text={selected.summary} enabled={listenEnabled} />

                      {cached && !busy ? (
                        <>
                          <button
                            type="button"
                            title="Run the analysis again with the current wiki and model. The earlier one is kept if this fails."
                            onClick={() => startAnalysis(selected)}
                            className="inline-flex items-center gap-1.5 text-[11px] font-bold tracking-[0.2em] uppercase px-2.5 py-1.5 rounded cursor-pointer"
                            style={{
                              color: ACCENT_COLOR,
                              border: `1px solid ${ACCENT_COLOR}55`,
                              background: `${ACCENT_COLOR}11`,
                            }}
                          >
                            <RefreshCw size={11} strokeWidth={1.8} />
                            Re-run Analysis
                          </button>
                          <span
                            className="text-[10px] tracking-wider uppercase"
                            style={{ color: 'var(--text-dim)' }}
                          >
                            Analysed {shortDate(a.cachedAt as string)}
                          </span>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() => (busy ? stopAnalysis(selected) : startAnalysis(selected))}
                          className="inline-flex items-center gap-1.5 text-[11px] font-bold tracking-[0.2em] uppercase px-2.5 py-1.5 rounded cursor-pointer"
                          style={{
                            color: ACCENT_COLOR,
                            border: `1px solid ${ACCENT_COLOR}55`,
                            background: `${ACCENT_COLOR}11`,
                          }}
                        >
                          {busy ? (
                            <>
                              <Square size={11} strokeWidth={2} />
                              Stop
                            </>
                          ) : (
                            <>
                              <Sparkles size={11} strokeWidth={1.8} />
                              Analyse for Me
                            </>
                          )}
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => handleDelete(selected)}
                        className="inline-flex items-center gap-1.5 text-[11px] font-bold tracking-[0.2em] uppercase px-2.5 py-1.5 rounded cursor-pointer"
                        style={{
                          color: '#ff2d78',
                          border: '1px solid #ff2d7855',
                          background: '#ff2d7811',
                        }}
                      >
                        <Trash2 size={11} strokeWidth={1.8} />
                        Delete
                      </button>

                      {selected.transcript && selected.transcript.trim() !== '' && (
                        showTranscript ? (
                          <button
                            type="button"
                            onClick={() => setShowTranscript(false)}
                            className="text-[11px] font-bold tracking-[0.2em] uppercase px-2 py-1 rounded"
                            style={{
                              color: 'var(--cyan)',
                              border: '1px solid #00f5ff55',
                              background: '#00f5ff11',
                            }}
                          >
                            ▾ Hide transcript
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setShowTranscript(true)}
                            className="text-[11px] font-bold tracking-[0.2em] uppercase px-2 py-1 rounded"
                            style={{
                              color: 'var(--cyan)',
                              border: '1px solid #00f5ff55',
                              background: '#00f5ff11',
                            }}
                          >
                            ▸ View full transcript
                          </button>
                        )
                      )}
                    </div>

                    {a && a.status !== 'idle' && (
                      <div
                        className="mt-3 rounded p-3 text-[12px] leading-relaxed"
                        style={{
                          background: '#0a0e1aaa',
                          border: `1px solid ${ACCENT_COLOR}55`,
                          color: 'var(--text)',
                        }}
                      >
                        <div className="flex items-center gap-2 mb-2">
                          <Brain size={12} strokeWidth={2} style={{ color: ACCENT_COLOR }} />
                          <span
                            className="text-[10px] font-bold tracking-[0.2em] uppercase"
                            style={{ color: ACCENT_COLOR }}
                          >
                            {prettifyModel('model' in a ? a.model : undefined)}
                          </span>
                          {a.status === 'loading' && (
                            <span
                              className="text-[10px] tracking-wider uppercase"
                              style={{ color: 'var(--text-dim)' }}
                            >
                              warming up…
                            </span>
                          )}
                          {a.status === 'streaming' && (
                            <span
                              className="text-[10px] tracking-wider uppercase animate-pulse"
                              style={{ color: 'var(--text-dim)' }}
                            >
                              streaming…
                            </span>
                          )}
                        </div>

                        {'wikiPages' in a && a.wikiPages && a.wikiPages.length > 0 && (
                          <div
                            className="mb-2 text-[10px] tracking-wider"
                            style={{ color: 'var(--text-dim)' }}
                          >
                            Wiki pages used: {a.wikiPages.join(' · ')}
                          </div>
                        )}

                        {a.status === 'error' ? (
                          <div style={{ color: 'var(--pink)' }}>Error: {a.message}</div>
                        ) : 'text' in a && a.text ? (
                          <MarkdownBlock content={a.text} />
                        ) : (
                          <div style={{ color: 'var(--text-dim)' }}>
                            Routing this transcript to the best available model…
                          </div>
                        )}
                      </div>
                    )}

                    {showTranscript && selected.transcript && (
                      <pre
                        className="mt-3 whitespace-pre-wrap leading-relaxed font-mono text-[11px] p-3 rounded overflow-y-auto"
                        style={{
                          color: 'var(--text-muted)',
                          background: '#00000033',
                          border: '1px solid var(--border)',
                          maxHeight: '24rem',
                        }}
                      >
                        {selected.transcript}
                      </pre>
                    )}
                  </>
                );
              })()}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
