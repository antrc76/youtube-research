import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isFailedAnalysis } from './analysis-text.ts';

test('flags empty and in-band error output', () => {
  assert.equal(isFailedAnalysis(''), true);
  assert.equal(isFailedAnalysis('  \n'), true);
  assert.equal(isFailedAnalysis('\n[error: LM Studio fetch failed]\n'), true);
});
test('accepts real analyses, even ones that mention errors later', () => {
  assert.equal(isFailedAnalysis('**Verdict** Worth it.'), false);
  assert.equal(isFailedAnalysis('**Verdict** ok\n[error: mentioned in text]'), false);
});
