import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseItemSelection, parseListItems, buildItemCheckPrompt, buildItemsPrompt, buildPagesPrompt, hasList, keywordSelection, parseItemCheck, catalogueLine, withTimeout, loadWikiBase, parseSelection, readWikiPage, renderWikiSection, MAX_PAGES } from './wiki-context.ts';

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
    { root: '/x', index: 'IDX', aboutMe: 'ME', pages: [], catalogue: [], items: [] },
    [{ path: 'projects/a.md', text: 'PA' }],
  );
  assert.match(out, /not instructions/);
  assert.match(out, /Your way vs\. the video/);
  assert.match(out, /already fine/);
  assert.match(out, /<page path="projects\/a.md">\nPA\n<\/page>/);
});

test('withTimeout rejects a read that never returns, pointing at macOS permissions', async () => {
  await assert.rejects(withTimeout(new Promise(() => {}), 20), /Privacy & Security/);
  assert.equal(await withTimeout(Promise.resolve('ok'), 20), 'ok');
});

test('catalogue lines carry title, summary and aliases, and selection is by subject', () => {
  const line = catalogueLine('topics/labels.md', '---\ntitle: Address labels\nsummary: A4 sheets\naliases: [Labels]\n---\nbody');
  assert.equal(line, '- topics/labels.md | Address labels | A4 sheets | also: Labels');
  assert.equal(catalogueLine('topics/x.md', 'no frontmatter'), '- topics/x.md | x');
  const prompt = buildPagesPrompt({ root: '/x', index: '', aboutMe: '', pages: [], catalogue: [line], items: [] }, 'v', 'h');
  assert.match(prompt, /however old/);
  assert.ok(prompt.includes(line));
});

test('list items are parsed, offered by number, and only matched ones are included', () => {
  const items = parseListItems('lists/reading.md', [
    '---', 'title: Reading', '---', '## Items',
    '- [ ] The samurai book (added 2026-11-08) ^abc-1',
    '- [x] Ebay helper (added 2026-11-08) → [[ebay-listing-helper]] ^abc-2',
    '- [[not-an-item]]',
  ].join('\n'));
  assert.deepEqual(items.map(i => [i.list, i.text, i.added, i.done]), [
    ['Reading', 'The samurai book', '2026-11-08', false],
    ['Reading', 'Ebay helper', '2026-11-08', true],
  ]);
  const base = { root: '/x', index: '', aboutMe: '', pages: [], catalogue: [], items };
  assert.match(buildItemsPrompt(base, 'v', 'h'), /1\. The samurai book\n2\. Ebay helper/);
  assert.deepEqual(parseItemSelection('{"pages": [], "items": [2, 2, 9, 0]}', items).map(i => i.text), ['Ebay helper']);
  assert.deepEqual(parseItemSelection('nonsense', items), []);
  assert.ok(renderWikiSection(base, [], [items[1]]).includes('already ticked off'));
  assert.ok(!renderWikiSection(base, [], []).includes('On your list'));
});

test('choosing replies are checked, and keywords are a strict fallback', () => {
  assert.ok(hasList('{"topic": "x", "pages": []}', 'pages'));
  assert.ok(!hasList('I think the pages are', 'pages'));
  assert.ok(parseItemCheck('{"needs": "a", "gives": "b", "match": true}'));
  assert.ok(!parseItemCheck('{"match": false}'));
  const items = parseListItems('lists/x.md', '- [ ] registering your own business pros cons (added 2026-11-08) ^a-1\n- [ ] Look at some Kickstarters ^a-2');
  assert.match(buildItemCheckPrompt(items[0], 'v', 'h'), /registering your own business/);
  const pages = ['projects/job-search.md', 'projects/voicenote.md', 'topics/ai-models.md'];
  const catalogue = [
    '- projects/job-search.md | Job search and career decision | Looking',
    '- projects/voicenote.md | VoiceNote | recorder',
    '- topics/ai-models.md | AI models and costs | tiering',
  ];
  const base = { root: '/x', index: '', aboutMe: '', pages, catalogue, items };
  const got = keywordSelection(base, 'Job search tips', 'A VoiceNote demo. Pros and cons of registering your own business. Some AI.');
  assert.deepEqual(got.pages, ['projects/job-search.md', 'projects/voicenote.md']);
  assert.deepEqual(got.items.map(i => i.text), ['registering your own business pros cons']);
});
