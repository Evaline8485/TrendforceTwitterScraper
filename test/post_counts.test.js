// Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { countOf, refreshedCounts, countsLookBroken } = require('../post_counts');

const counts = (views, likes, retweets, replies) => ({ views, likes, retweets, replies });

test('countOf reads what the page and the CSV hold', () => {
  assert.deepEqual(['1,206', '25.2K', '2M', 25, '0', '', undefined, 'abc'].map(countOf), [1206, 25200, 2000000, 25, 0, 0, 0, 0]);
});

test('a post seen again gets its new counts', () => {
  assert.deepEqual(refreshedCounts(counts('100', '5', '1', '0'), counts('900', '40', '7', '2')), counts('900', '40', '7', '2'));
  assert.deepEqual(refreshedCounts(counts('0', '0', '0', '0'), counts('0', '3', '0', '0')), counts('0', '3', '0', '0'));
});

test('views that are no longer shown do not wipe the number read earlier', () => {
  assert.deepEqual(refreshedCounts(counts('69375', '5', '1', '0'), counts('0', '9', '1', '0')), counts('69375', '9', '1', '0'));
  assert.equal(refreshedCounts(counts('', '5', '1', '0'), counts('0', '9', '1', '0')).views, '0');
});

test('one count going back to 0 is believed, all of them at once is not', () => {
  assert.deepEqual(refreshedCounts(counts('10', '5', '1', '2'), counts('0', '5', '0', '2')), counts('10', '5', '0', '2'));
  assert.deepEqual(refreshedCounts(counts('10', '5', '1', '2'), counts('0', '0', '0', '0')), counts('10', '5', '1', '2'));
});

test('a run without a single reaction is called out, a small or normal one is not', () => {
  const none = Array.from({ length: 60 }, () => counts('0', '0', '0', '0'));
  assert.equal(countsLookBroken(none), true);
  assert.equal(countsLookBroken(none.slice(0, 49)), false);
  assert.equal(countsLookBroken([...none, counts('0', '0', '0', '1')]), false);
  assert.equal(countsLookBroken([]), false);
});

test('a post without a reply count, or not on file yet', () => {
  const seen = { views: '0', likes: '3', retweets: '1' }; // the video search keeps no replies
  assert.deepEqual(refreshedCounts({}, seen), { views: '0', likes: '3', retweets: '1', replies: undefined });
  const stored = { views: '40', likes: '5', retweets: '0' };
  assert.deepEqual(refreshedCounts(stored, { views: '0', likes: '0', retweets: '0' }), { ...stored, replies: undefined });
});

test('run_daily.sh looks for the words scrape_accounts.js prints', () => {
  const read = (name) => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
  const [, words] = read('run_daily.sh').match(/grep -q "(No likes[^"]+)" "\$ACCOUNTS_LOG"/);
  assert.ok(read('scrape_accounts.js').includes(words));
});
