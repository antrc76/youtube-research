import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enqueueBuzz, getBuzzRow, processBuzzQueue, type BuzzDeps } from './buzz-queue.ts';
import { postToBuzz, splitMessage } from './buzz-post.ts';
import { assertNoStreamError, chunkText, condense } from './local-jobs.ts';

const ID = 'abc12345678';

function setup(overrides: Partial<BuzzDeps> = {}) {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'yt-buzz-test-')), 'test.db');
  const db = new Database(dbPath);
  db.exec('CREATE TABLE transcripts (video_id TEXT, url TEXT, title TEXT, summary TEXT, transcript TEXT, ts TEXT)');
  db.prepare('INSERT INTO transcripts VALUES (?,?,?,?,?,?)').run(ID, `https://youtu.be/${ID}`, 'Title', 'Brief.', 'words', '2026-01-01');
  db.close();
  enqueueBuzz(dbPath, ID);
  const sent: string[] = [];
  const deps: BuzzDeps = { dbPath, maxAttempts: 3, analyse: async () => 'Verdict: fine', post: async m => { sent.push(m); }, ...overrides };
  return { dbPath, sent, deps };
}

test('posts the brief then the analysis, once only', async () => {
  const { dbPath, sent, deps } = setup();
  await processBuzzQueue(deps);
  await processBuzzQueue(deps);
  enqueueBuzz(dbPath, ID);
  await processBuzzQueue(deps);
  assert.equal(sent.length, 2);
  assert.match(sent[0], /Title[\s\S]*Brief\./);
  assert.match(sent[1], /Verdict: fine/);
  assert.equal(getBuzzRow(dbPath, ID)?.status, 'done');
});

test('a failed analysis post is retried without resending the brief or redoing the analysis', async () => {
  const sent: string[] = [];
  let calls = 0;
  let analyses = 0;
  const { deps } = setup({
    analyse: async () => { analyses++; return 'Verdict'; },
    post: async m => { if (++calls === 2) throw new Error('relay down'); sent.push(m); },
  });
  await processBuzzQueue(deps);
  await processBuzzQueue(deps);
  assert.equal(sent.length, 2);
  assert.equal(analyses, 1);
});

test('stops after the maximum attempts and never posts an error as an analysis', async () => {
  let analyses = 0;
  const { dbPath, sent, deps } = setup({ analyse: async () => { analyses++; return 'partly fine\n[error: stream interrupted]'; } });
  for (let i = 0; i < 5; i++) await processBuzzQueue(deps);
  assert.equal(analyses, 3);
  assert.equal(sent.length, 1);
  assert.equal(getBuzzRow(dbPath, ID)?.status, 'failed');
});

test('an unloaded model does not use up attempts', async () => {
  const { dbPath, deps } = setup({ analyse: async () => { throw new Error('LM Studio has "x" but it is not loaded. Load it'); } });
  for (let i = 0; i < 5; i++) await processBuzzQueue(deps);
  assert.equal(getBuzzRow(dbPath, ID)?.status, 'pending');
  assert.equal(getBuzzRow(dbPath, ID)?.attempts, 0);
});

test('chunking and condensing cover the whole transcript', async () => {
  const text = 'This is a sentence. '.repeat(5000);
  const chunks = chunkText(text);
  assert.equal(chunks.join(''), text);
  assert.ok(chunks.every(c => c.length <= 12_000));
  const prompts: string[] = [];
  await condense(text, 30_000, async p => { prompts.push(p); return 'note'; });
  assert.equal(prompts.length, chunks.length);
  assert.throws(() => assertNoStreamError('ok\n[error: x]'));
});

test('long messages are split within the limit without losing text', () => {
  const text = `${'é'.repeat(50)}\n`.repeat(10);
  const parts = splitMessage(text, 64);
  assert.equal(parts.join(''), text);
  assert.ok(parts.every(p => Buffer.byteLength(p) <= 64));
});

test('the poster script gets the message on stdin and the channel in POST_CHANNEL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yt-buzz-cmd-'));
  const script = join(dir, 'post.sh');
  writeFileSync(script, `#!/bin/sh\n{ echo "$POST_CHANNEL"; cat; } > "${dir}/out"\n`);
  chmodSync(script, 0o755);
  process.env.BUZZ_POST_CMD = script;
  delete process.env.BUZZ_CHANNEL_ID;
  await assert.rejects(postToBuzz('x'), /BUZZ_CHANNEL_ID/);
  process.env.BUZZ_CHANNEL_ID = 'chan-1';
  await postToBuzz('hello');
  assert.equal(readFileSync(join(dir, 'out'), 'utf8'), 'chan-1\nhello');
  writeFileSync(script, '#!/bin/sh\nexit 3\n');
  await assert.rejects(postToBuzz('x'), /exit 3/);
});

test('durationLookup 754 produces 12:34 in the brief', async () => {
  const { dbPath, sent, deps } = setup({ durationLookup: async () => 754 });
  await processBuzzQueue(deps);
  assert.equal(sent.length, 2);
  assert.match(sent[0], /12:34/);
  assert.equal(getBuzzRow(dbPath, ID)?.status, 'done');
});

test('durationLookup 3754 produces 1:02:34 in the brief', async () => {
  const { dbPath, sent, deps } = setup({ durationLookup: async () => 3754 });
  await processBuzzQueue(deps);
  assert.equal(sent.length, 2);
  assert.match(sent[0], /1:02:34/);
  assert.equal(getBuzzRow(dbPath, ID)?.status, 'done');
});

test('durationLookup returning null omits the duration line', async () => {
  const { dbPath, sent, deps } = setup({ durationLookup: async () => null });
  await processBuzzQueue(deps);
  assert.equal(sent.length, 2);
  const noDurationRe = new RegExp(`Title[\\s\\S]*https:\/\\/youtu\\.be\/${ID}[\\s\\S]*Brief\\.`);
  assert.match(sent[0], noDurationRe);
  assert.doesNotMatch(sent[0], /\d+:\d+/);
  assert.equal(getBuzzRow(dbPath, ID)?.status, 'done');
});

test('a throwing durationLookup still posts the summary', async () => {
  const { dbPath, sent, deps } = setup({ durationLookup: async () => { throw new Error('network'); } });
  await processBuzzQueue(deps);
  assert.equal(sent.length, 2);
  assert.match(sent[0], /Title[\s\S]*Brief\./);
  assert.doesNotMatch(sent[0], /\d+:\d+/);
  assert.equal(getBuzzRow(dbPath, ID)?.status, 'done');
});
