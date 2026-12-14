import { test } from 'node:test';
import assert from 'node:assert/strict';

// LM Studio config is read at import time, so set it first.
process.env.LMSTUDIO_HOST = 'http://127.0.0.1:1/v1'; // nothing listens here
process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
const { generateText, preflightLmStudio, REASONING_RETRY_NOTE } = await import('./llm-stream.ts');
const { isFailedAnalysis } = await import('./analysis-text.ts');

test('localOnly prompts never reach Anthropic, even when huge and LM Studio is down', async () => {
  const urls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    throw new Error('connection refused');
  }) as typeof fetch;
  try {
    const big = 'x'.repeat(200_000); // far over LOCAL_TOKEN_BUDGET
    await assert.rejects(
      generateText({ localOnly: true, messages: [{ role: 'user', content: big }] }),
      /LM Studio is not reachable/,
    );
    assert.ok(urls.length > 0);
    assert.ok(urls.every(u => !u.includes('anthropic.com')), `unexpected call: ${urls.join(', ')}`);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('preflight reports a too-small loaded context with the reload command', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ state: 'loaded', loaded_context_length: 8192, max_context_length: 262144 }), {
      status: 200,
    })) as typeof fetch;
  try {
    const msg = await preflightLmStudio({ messages: [{ role: 'user', content: 'x'.repeat(40_000) }] });
    assert.match(msg ?? '', /too small/);
    assert.match(msg ?? '', /lms load/);
    const ok = await preflightLmStudio({ maxTokens: 100, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(ok, null);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('preflight says when the model is not loaded', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ state: 'not-loaded' }), { status: 200 })) as typeof fetch;
  try {
    assert.match((await preflightLmStudio({ messages: [{ role: 'user', content: 'hi' }] })) ?? '', /not loaded/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

const sse = (...events: object[]) =>
  new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n');

test('thinking is switched off with reasoning_effort, and retried that way when reasoning runs out', async () => {
  const bodies: { reasoning_effort?: string }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).endsWith('/chat/completions')) {
      return new Response(JSON.stringify({ state: 'loaded', loaded_context_length: 65536 }));
    }
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    return body.reasoning_effort === 'none'
      ? sse({ choices: [{ delta: { content: 'the answer' }, finish_reason: 'stop' }] })
      : sse({ choices: [{ delta: { reasoning_content: 'hmm' }, finish_reason: 'length' }] });
  }) as typeof fetch;
  try {
    const { text } = await generateText({ localOnly: true, messages: [{ role: 'user', content: 'q' }] });
    assert.match(text, /reasoning switched off[\s\S]*the answer$/);
    assert.deepEqual(bodies.map(b => b.reasoning_effort), [undefined, 'none']);
    assert.ok(isFailedAnalysis(`${REASONING_RETRY_NOTE}[error: LM Studio returned no answer]`));
    assert.ok(!isFailedAnalysis(`${REASONING_RETRY_NOTE}**Verdict** fine`));
  } finally {
    globalThis.fetch = realFetch;
  }
});
