import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withTimeout, loadWikiBase, parseSelection, readWikiPage, renderWikiSection, MAX_PAGES } from './wiki-context.ts';

function makeWiki(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-test-'));
  fs.mkdirSync(path.join(root, 'projects'));
  fs.mkdirSync(path.join(root, 'topics'));
  fs.writeFileSync(path.join(root, 'index.md'), '# index');
  fs.writeFileSync(path.join(root, 'about-me.md'), '# about');
  fs.writeFileSync(path.join(root, 'projects', 'a.md'), 'project a');
  fs.writeFileSync(path.join(root, 'topics', 'b.md'), 'topic b');
  fs.writeFileSync(path.join(root, 'secret.md'), 'outside selectable dirs');
  return root;
}

test('loadWikiBase returns null when unset and lists only projects/topics pages', async () => {
  delete process.env.OBSIDIAN_WIKI_PATH;
  assert.equal(await loadWikiBase(), null);
  const root = makeWiki();
  process.env.OBSIDIAN_WIKI_PATH = root;
  const base = await loadWikiBase();
  assert.deepEqual(base?.pages, ['projects/a.md', 'topics/b.md']);
  delete process.env.OBSIDIAN_WIKI_PATH;
});

test('loadWikiBase throws when configured but index.md is missing', async () => {
  process.env.OBSIDIAN_WIKI_PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-empty-'));
  await assert.rejects(loadWikiBase(), /could not be read/);
  delete process.env.OBSIDIAN_WIKI_PATH;
});

test('parseSelection keeps only known pages, dedupes and caps at MAX_PAGES', () => {
  const allowed = ['projects/a.md', 'projects/b.md', 'projects/c.md', 'topics/d.md', 'topics/e.md', 'topics/f.md'];
  const reply = 'thinking {not json}\n```json\n{"pages": ["projects/a.md", "./projects/a.md", "../etc/passwd", "nope.md", "projects/b.md", "projects/c.md", "topics/d.md", "topics/e.md", "topics/f.md"]}\n```';
  const got = parseSelection(reply, allowed);
  assert.equal(got.length, MAX_PAGES);
  assert.deepEqual(got.slice(0, 2), ['projects/a.md', 'projects/b.md']);
  assert.ok(!got.includes('../etc/passwd'));
});

test('parseSelection returns [] for garbage', () => {
  assert.deepEqual(parseSelection('no json here', ['projects/a.md']), []);
});

test('readWikiPage refuses unlisted paths and symlinks escaping the root', async () => {
  const root = makeWiki();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-out-'));
  fs.writeFileSync(path.join(outside, 'x.md'), 'private');
  fs.symlinkSync(path.join(outside, 'x.md'), path.join(root, 'topics', 'link.md'));
  process.env.OBSIDIAN_WIKI_PATH = root;
  const base = (await loadWikiBase())!;
  assert.equal(await readWikiPage(base, 'projects/a.md'), 'project a');
  assert.equal(await readWikiPage(base, 'secret.md'), null);
  assert.equal(await readWikiPage(base, '../x.md'), null);
  assert.equal(await readWikiPage(base, 'topics/link.md'), null);
  delete process.env.OBSIDIAN_WIKI_PATH;
});

test('renderWikiSection labels wiki text as data and includes chosen pages', () => {
  const out = renderWikiSection(
    { root: '/x', index: 'IDX', aboutMe: 'ME', pages: [] },
    [{ path: 'projects/a.md', text: 'PA' }],
  );
  assert.match(out, /not instructions/);
  assert.match(out, /<page path="projects\/a.md">\nPA\n<\/page>/);
});

test('withTimeout rejects a read that never returns, pointing at macOS permissions', async () => {
  await assert.rejects(withTimeout(new Promise(() => {}), 20), /Privacy & Security/);
  assert.equal(await withTimeout(Promise.resolve('ok'), 20), 'ok');
});
