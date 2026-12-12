import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createThinkStripper } from './think-strip.ts';

function run(chunks: string[]): string {
  const s = createThinkStripper();
  return chunks.map(c => s.push(c)).join('') + s.flush();
}

test('passes plain text through', () => {
  assert.equal(run(['hello ', 'world']), 'hello world');
});
test('removes a think block and the whitespace after it', () => {
  assert.equal(run(['<think>plan</think>\n\nAnswer']), 'Answer');
});
test('handles tags split across chunks', () => {
  assert.equal(run(['a<th', 'ink>secret</thi', 'nk>b']), 'ab');
});
test('does not swallow a stray "<" that is not a tag', () => {
  assert.equal(run(['1 < 2 and <b>bold</b>']), '1 < 2 and <b>bold</b>');
});
test('drops an unterminated think block', () => {
  assert.equal(run(['ok<think>never ends']), 'ok');
});
