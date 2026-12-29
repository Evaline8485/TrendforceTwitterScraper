// Storage behind scrape_mentions.js: which posts name TrendForce, and for
// which stretches of time the search was read completely. No Playwright in
// here, so all of it is unit-tested (test/mentions_store.test.js).
//
// The file holds other people's posts, so it stays on this Mac:
// mentions_data/ is in .gitignore, here and in TrendForceDash (which copies
// it with sync_data.sh and publishes only the excerpts it shows).
// TrendforceLinkedinScraper has its own copy of this file - each scraper repo
// stays self-contained, same as tz_util.js.
const fs = require('fs');
const path = require('path');

const KEEP_DAYS = 100; // TrendForceDash's widest time range is 90 days
const DAY_MS = 24 * 3600 * 1000;
const MAX_TEXT_CHARS = 2000;

// The company's name as people write it: TrendForce in any case, "Trend
// Force" only when capitalised ("the trend force index" is not us), 集邦, and
// the usual Korean and Japanese spellings.
const NAME_PATTERNS = [/trendforce/i, /\bTrend Force\b/, /集邦/, /트렌드\s?포스/, /トレンド・?フォース/];

function namesTrendForce(text) {
  return NAME_PATTERNS.some((re) => re.test(text || ''));
}

// Joins one more completely-read stretch [from, to] (ms) into a list of ISO
// pairs. Stretches that touch or overlap become one, so the list stays short:
// a second pair means there is a hole between the two.
function addCoverage(coverage, fromMs, toMs) {
  if (!Number.isFinite(fromMs) || !(fromMs < toMs)) return coverage;
  const pairs = [...coverage.map(([a, b]) => [Date.parse(a), Date.parse(b)]), [fromMs, toMs]]
    .sort((a, b) => a[0] - b[0]);
  const joined = pairs.reduce((out, [from, to]) => {
    const last = out[out.length - 1];
    return last && from <= last[1]
      ? [...out.slice(0, -1), [last[0], Math.max(last[1], to)]]
      : [...out, [from, to]];
  }, []);
  return joined.map((pair) => pair.map((ms) => new Date(ms).toISOString()));
}

function coveredUntilMs(coverage) {
  return coverage.length ? Math.max(...coverage.map(([, to]) => Date.parse(to))) : null;
}

// The stretches between two runs that nobody read, oldest first: a run stops
// at its scroll limit when the Mac was off for long, or when a page did not
// load. Only those that end after sinceMs.
function unreadGaps(coverage, sinceMs) {
  return coverage.slice(1)
    .map(([next], i) => ({ fromMs: Date.parse(coverage[i][1]), toMs: Date.parse(next) }))
    .filter((gap) => gap.toMs > sinceMs);
}

// Caps a very long post. If it only names TrendForce further down, the part
// around the name is kept instead of the end. By whole characters: half an
// emoji at the cut would be text that TrendForceDash can't write to a file
// (toWellFormed() does the same for one that was broken before it got here).
function cutText(text) {
  const whole = String(text || '').toWellFormed();
  const chars = [...whole];
  if (chars.length <= MAX_TEXT_CHARS) return whole;
  const start = chars.slice(0, MAX_TEXT_CHARS).join('');
  const at = Math.min(...NAME_PATTERNS.map((re) => whole.search(re)).filter((i) => i >= 0));
  if (namesTrendForce(start) || !Number.isFinite(at)) return start;
  const named = [...whole.slice(0, at)].length;
  const half = MAX_TEXT_CHARS / 2;
  return `${chars.slice(0, half).join('')}\n…\n${chars.slice(Math.max(half, named - half / 2), named + half / 2 - 3).join('')}`;
}

// A post seen again keeps when it was first seen and takes the fresh counts
// (never lower ones: a label that failed to render must not reset them to 0)
// and the longer text (a long post is cut until it is expanded).
function mergePosts(existing, fresh, nowMs) {
  const byUrl = new Map(existing.map((p) => [p.url, p]));
  for (const raw of fresh) {
    const post = { ...raw, author: String(raw.author || '').toWellFormed(), text: cutText(raw.text) };
    const old = byUrl.get(post.url);
    byUrl.set(post.url, old ? {
      ...old,
      ...post,
      text: post.text.length >= old.text.length ? post.text : old.text,
      likes: Math.max(old.likes, post.likes),
      reposts: Math.max(old.reposts, post.reposts),
      comments: Math.max(old.comments, post.comments),
      first_seen: old.first_seen,
    } : { ...post, first_seen: new Date(nowMs).toISOString() });
  }
  const oldest = nowMs - KEEP_DAYS * DAY_MS;
  return [...byUrl.values()]
    .filter((p) => Date.parse(p.posted_at) >= oldest)
    .sort((a, b) => Date.parse(b.posted_at) - Date.parse(a.posted_at) || a.url.localeCompare(b.url));
}

function emptyStore(platform) {
  return { platform, last_checked: null, coverage: [], posts: [] };
}

// A missing file is a first run. A file that is there but unreadable is an
// error: starting over from an empty list would wipe the history.
function loadStore(file, platform) {
  if (!fs.existsSync(file)) return emptyStore(platform);
  const store = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(store.posts) || !Array.isArray(store.coverage)) {
    throw new Error(`${file} is not a mentions file - not touching it`);
  }
  return { ...emptyStore(platform), ...store };
}

// Written beside the target and renamed into place, so TrendForceDash's
// sync_data.sh never copies half a file.
function saveStore(file, store) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 1));
  fs.renameSync(tmp, file);
}

module.exports = {
  KEEP_DAYS, DAY_MS, NAME_PATTERNS, namesTrendForce, addCoverage, coveredUntilMs, unreadGaps, mergePosts, loadStore, saveStore,
};
