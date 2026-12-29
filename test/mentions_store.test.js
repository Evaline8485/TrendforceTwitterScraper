// Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  KEEP_DAYS, DAY_MS, namesTrendForce, addCoverage, coveredUntilMs, unreadGaps, mergePosts, loadStore, saveStore,
} = require('../mentions_store');

const NOW = Date.parse('2026-12-29T08:00:00.000Z');
const at = (iso) => Date.parse(iso);
const post = (id, over = {}) => ({
  url: `https://x.com/a/status/${id}`, posted_at: '2026-12-29T07:00:00.000Z', author: 'A', handle: 'a',
  text: 'TrendForce says', likes: 0, reposts: 0, comments: 0, ...over,
});

test('the company name, in the ways people write it', () => {
  for (const yes of ['TrendForce expects', 'via @trendforce', '#TRENDFORCE', 'data by Trend Force', '集邦科技預估', '集邦咨询', '트렌드포스 전망', '트렌드 포스', 'トレンドフォースによると', 'トレンド・フォース', 'trendforce.com/x']) {
    assert.ok(namesTrendForce(yes), yes);
  }
  for (const no of ['the trend force index', '情報収集、邦人対応', '收集邮件', 'trend', '', null, undefined]) {
    assert.ok(!namesTrendForce(no), String(no));
  }
});

test('coverage: stretches that touch are joined, a hole stays a hole', () => {
  let c = addCoverage([], at('2026-12-28T00:00:00Z'), at('2026-12-28T08:00:00Z'));
  c = addCoverage(c, at('2026-12-28T08:00:00Z'), at('2026-12-28T12:00:00Z'));
  assert.deepEqual(c, [['2026-12-28T00:00:00.000Z', '2026-12-28T12:00:00.000Z']]);
  c = addCoverage(c, at('2026-12-29T00:00:00Z'), at('2026-12-29T04:00:00Z'));
  assert.equal(c.length, 2);
  assert.equal(coveredUntilMs(c), at('2026-12-29T04:00:00Z'));
  // a later, deeper run fills the hole
  assert.equal(addCoverage(c, at('2026-12-28T10:00:00Z'), at('2026-12-29T01:00:00Z')).length, 1);
});

test('coverage: a longer stretch swallows a shorter one, and an empty one adds nothing', () => {
  const c = addCoverage([['2026-12-28T00:00:00.000Z', '2026-12-28T12:00:00.000Z']], at('2026-12-28T02:00:00Z'), at('2026-12-28T03:00:00Z'));
  assert.deepEqual(c, [['2026-12-28T00:00:00.000Z', '2026-12-28T12:00:00.000Z']]);
  assert.deepEqual(addCoverage(c, NOW, NOW), c);
  assert.deepEqual(addCoverage(c, null, NOW), c, 'nothing read is not "read since 1970"');
  assert.equal(coveredUntilMs([]), null);
});

test('merge: a post seen again keeps its first sight, the longer text and the higher counts', () => {
  const first = mergePosts([], [post(1, { text: 'TrendForce says: long version', likes: 5, comments: 2 })], NOW - DAY_MS / 2);
  const [again] = mergePosts(first, [post(1, { text: 'TrendForce', likes: 9, comments: 0 })], NOW);
  assert.equal(again.text, 'TrendForce says: long version');
  assert.deepEqual([again.likes, again.reposts, again.comments], [9, 0, 2]);
  assert.equal(again.first_seen, new Date(NOW - DAY_MS / 2).toISOString());
});

test('merge: newest first, one row per post, posts past the widest range dropped', () => {
  const old = new Date(NOW - (KEEP_DAYS + 1) * DAY_MS).toISOString();
  const merged = mergePosts([post(1, { posted_at: old, first_seen: old })],
    [post(2, { posted_at: '2026-12-29T01:00:00.000Z' }), post(3), post(3)], NOW);
  assert.deepEqual(merged.map((p) => p.url.split('/').pop()), ['3', '2']);
});

test('merge does not change what it was given', () => {
  const existing = Object.freeze([Object.freeze(post(1, { first_seen: 'x' }))]);
  mergePosts(existing, [post(1, { likes: 3 })], NOW);
  assert.equal(existing[0].likes, 0);
});

test('merge: text is capped, so one long post cannot bloat the file - and never in the middle of an emoji', () => {
  assert.equal(mergePosts([], [post(1, { text: 'x'.repeat(9000) })], NOW)[0].text.length, 2000);
  const [p] = mergePosts([], [post(1, { text: `${'x'.repeat(1999)}📈📈`, author: 'half \ud83d' })], NOW);
  assert.ok(p.text.endsWith('x📈'));
  assert.ok(p.text.isWellFormed() && p.author.isWellFormed(), 'Python cannot write half a character to a file');
});

test('merge: a very long post that names us far down keeps that part', () => {
  const text = `Morning brief 📈 ${'a '.repeat(2500)}according to 集邦科技, prices rise ${'b '.repeat(2500)}`;
  const [p] = mergePosts([], [post(1, { text })], NOW);
  assert.ok(p.text.startsWith('Morning brief') && /according to 集邦科技, prices rise/.test(p.text));
  assert.ok([...p.text].length <= 2000 && p.text.isWellFormed());
  // just past the cap: the two parts do not overlap
  const near = mergePosts([], [post(1, { text: `${'c'.repeat(1995)}TrendForce${'d'.repeat(900)}` })], NOW)[0].text;
  assert.ok(near.includes('TrendForce') && near.length <= 2000);
});

test('gaps: the stretches nobody read, from the days that still matter', () => {
  const c = [['2026-12-20T00:00:00.000Z', '2026-12-21T00:00:00.000Z'], ['2026-12-22T00:00:00.000Z', '2026-12-27T00:00:00.000Z'],
    ['2026-12-28T00:00:00.000Z', '2026-12-29T00:00:00.000Z']];
  assert.deepEqual(unreadGaps(c, at('2026-12-26T00:00:00Z')), [{ fromMs: at('2026-12-27T00:00:00Z'), toMs: at('2026-12-28T00:00:00Z') }]);
  assert.equal(unreadGaps(c, 0).length, 2);
  assert.deepEqual(unreadGaps(c.slice(0, 1), 0), []);
  assert.deepEqual(unreadGaps([], 0), []);
});

test('file: round trip, a missing file is a first run, a broken one is never replaced', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentions-'));
  const file = path.join(dir, 'data', 'x.json');
  assert.deepEqual(loadStore(file, 'X'), { platform: 'X', last_checked: null, coverage: [], posts: [] });
  const store = { platform: 'X', last_checked: 'now', coverage: [], posts: [post(1)] };
  saveStore(file, store);
  assert.deepEqual(loadStore(file, 'X'), store);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['x.json'], 'no temporary file left behind');
  fs.writeFileSync(file, '{"posts": [');
  assert.throws(() => loadStore(file, 'X'));
  fs.writeFileSync(file, '{"hello": 1}');
  assert.throws(() => loadStore(file, 'X'), /not a mentions file/);
  fs.rmSync(dir, { recursive: true });
});
