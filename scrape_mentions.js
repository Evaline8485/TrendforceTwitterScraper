/**
 * Who names TrendForce on X. Works like scrape_video_discovery.js: it searches
 * all of X, not the tracked accounts' timelines, so any account can turn up.
 * TrendForceDash shows the result in the Sentiment tab's "Topic x time
 * heatmap" panel (mentions.py / mentions_view.py there).
 *
 * Every run searches for everything since the last run, newest first. It stops
 * at the point the last run started from, so a normal run is 5-20 scrolls.
 * Then at most one more search:
 *  - once a day: only posts with some likes, over the last few days. Most
 *    posts are read minutes after they went up, before anyone liked them; this
 *    is what brings their counts up to date.
 *  - otherwise, if the last week has a stretch no run got to (the Mac was off
 *    for more than a day): that stretch.
 *
 * Kept light on purpose - this X account was suspended in August 2026 for
 * crawling too much in a day. No profile or post pages are opened, a long post
 * is only expanded when its visible part does not name TrendForce, and a
 * search that fails is not retried until the next run.
 *
 * Writes mentions_data/x.json, which is not in git (see mentions_store.js).
 * Reuses session.json; run "npm run login" first if it says "not logged in".
 *
 * Usage: node scrape_mentions.js [--since YYYY-MM-DD] [--scrolls N]
 */
const path = require('path');
const { chromium } = require('playwright');
const { LOGGED_IN_SELECTOR, TIMELINE_ITEM_SELECTOR, scrollToLastTimelineItem } = require('./x_dom');
const { readSearchPosts, expandSearchPosts } = require('./mentions_dom');
const {
  DAY_MS, NAME_PATTERNS, namesTrendForce, addCoverage, coveredUntilMs, unreadGaps, mergePosts, loadStore, saveStore,
} = require('./mentions_store');

const SESSION_FILE = path.join(__dirname, 'session.json');
const DATA_FILE = process.env.MENTIONS_FILE || path.join(__dirname, 'mentions_data', 'x.json');

const HOUR_MS = 3600 * 1000;
const OWN_HANDLES = ['TrendForce', 'technews_tw'];
// "集邦" is quoted so X keeps the two characters together. It still matches
// across punctuation ("情報収集、邦人..."), which toMention() weeds out.
const QUERY = `(TrendForce OR "集邦" OR 트렌드포스 OR トレンドフォース) ${OWN_HANDLES.map((h) => `-from:${h}`).join(' ')}`;

const FIRST_RUN_HOURS = 32;
const MAX_SCROLLS = 35; // 6 posts a scroll: about a day's worth of posts
const POPULAR = { everyMs: 20 * HOUR_MS, days: 3, minLikes: 10, maxScrolls: 15 };
const POPULAR_FIRST_RUN = { days: 30, minLikes: 50, maxScrolls: 40 };
const GAP_DAYS = 7;
const MAX_IDLE_SCROLLS = 3;
const PAUSE_MS = [2500, 3500];
const BETWEEN_SEARCHES_MS = 20000;

const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const isOwn = (handle) => OWN_HANDLES.some((h) => h.toLowerCase() === String(handle || '').replace(/^@/, '').toLowerCase());

// Where this run's main search has to read back to, and the "since:" date that
// goes with it. since: works in whole UTC days; half a day of slack makes sure
// the results include something from before the target, which is how
// walkSearch knows it has caught up.
function planLatest(coverage, nowMs, sinceMs = null) {
  const targetMs = sinceMs ?? coveredUntilMs(coverage) ?? nowMs - FIRST_RUN_HOURS * HOUR_MS;
  return { targetMs, query: `${QUERY} since:${utcDay(targetMs - 12 * HOUR_MS)}` };
}

// The newest stretch of the last week that no run has read, or null. It gets
// the same half day of slack before its start as the main search.
function planGap(coverage, nowMs) {
  const gap = unreadGaps(coverage, nowMs - GAP_DAYS * DAY_MS).pop();
  if (!gap) return null;
  const from = Math.floor((gap.fromMs - 12 * HOUR_MS) / 1000);
  const until = Math.ceil(gap.toMs / 1000) + 60;
  return { targetMs: gap.fromMs, endMs: gap.toMs, query: `${QUERY} since_time:${from} until_time:${until}` };
}

// The once-a-day search for posts with likes, or null when today's is done.
// The first one looks back a month, so the wider time ranges start with the
// posts that mattered. After a break it reaches back to the last one.
function planPopular(store, nowMs) {
  const last = store.last_popular ? Date.parse(store.last_popular) : null;
  if (last && nowMs - last < POPULAR.everyMs) return null;
  const { minLikes, maxScrolls, days } = last ? POPULAR : { ...POPULAR_FIRST_RUN };
  const fromMs = Math.min(nowMs - days * DAY_MS, last ?? Infinity);
  return { targetMs: fromMs, maxScrolls, query: `${QUERY} min_faves:${minLikes} since:${utcDay(fromMs)}` };
}

// How a search result names TrendForce, or null when it doesn't. X also
// returns matches on an account's name and on "集、邦".
function howItNamesUs(row) {
  if (namesTrendForce(row.text)) return 'text';
  // An Article's body is what X searched; the results show only its title.
  if (row.article) return 'article';
  if (namesTrendForce(row.linkText)) return 'link';
  if (isOwn(row.quoteHandle)) return 'quote';
  if (row.replyingTo.split(/\s+/).some(isOwn)) return 'reply';
  return null;
}

function toMention(row) {
  const how = !row.isAd && !row.section && !isOwn(row.handle) ? howItNamesUs(row) : null;
  if (!how) return null;
  return {
    url: `https://x.com/${row.handle}/status/${row.id}`,
    posted_at: row.postedAt,
    author: row.author || `@${row.handle}`,
    handle: row.handle,
    author_url: `https://x.com/${row.handle}`,
    text: (row.text || row.article) + (row.cut ? '…' : ''), // a long post that names us early is not opened up
    lang: row.lang,
    translated_from: row.translatedFrom,
    how,
    likes: row.likes,
    reposts: row.reposts,
    comments: row.comments,
  };
}

// Nearly every result names us (186 of 194 on the first run). If half of them
// don't, their text was not read - and then this must not count as "searched".
function checkReadable(results) {
  const named = results.filter((r) => isOwn(r.handle) || howItNamesUs(r)).length;
  if (named < results.length / 2 || !results.length) {
    throw new Error(`only ${named} of ${results.length} results name TrendForce - X may have changed its layout (mentions_dom.js)`);
  }
}

const resultsOf = (rows) => [...rows.values()].filter((r) => !r.isAd && !r.section);
const randomPause = () => PAUSE_MS[0] + Math.random() * (PAUSE_MS[1] - PAUSE_MS[0]);

// Scrolls one search, newest first, until it has read past targetMs. Two older
// posts, not one: a single stray result must not end the run early. A search
// without any result is an error, not an empty one: every query reaches back at
// least half a day further than it needs to, and that is always some posts.
async function walkSearch(page, { query, targetMs, maxScrolls = MAX_SCROLLS }, { pauseMs = randomPause, loadMs = 25000 } = {}) {
  const startedMs = Date.now();
  await page.goto(`https://x.com/search?q=${encodeURIComponent(query)}&src=typed_query&f=live`, { waitUntil: 'domcontentloaded' });
  if (!await page.waitForSelector(TIMELINE_ITEM_SELECTOR, { timeout: loadMs }).catch(() => null)) {
    const shown = await page.evaluate(() => (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').slice(0, 160));
    const loggedIn = await page.$(LOGGED_IN_SELECTOR);
    throw new Error(loggedIn ? `the search showed no posts (page says: ${shown})` : 'not logged in - run "npm run login"');
  }
  const rows = new Map();
  let idle = 0;
  let stopped = 'scroll limit';
  for (let scroll = 0; scroll < maxScrolls; scroll++) {
    await page.waitForTimeout(pauseMs());
    const patterns = NAME_PATTERNS.map((re) => [re.source, re.flags]);
    if (await page.evaluate(expandSearchPosts, patterns)) await page.waitForTimeout(Math.min(900, pauseMs()));
    const before = rows.size;
    for (const row of await page.evaluate(readSearchPosts)) rows.set(row.id, row);
    const older = resultsOf(rows).filter((r) => Date.parse(r.postedAt) <= targetMs);
    if (older.length >= 2) { stopped = 'caught up'; break; }
    idle = rows.size > before ? 0 : idle + 1;
    if (idle >= MAX_IDLE_SCROLLS) { stopped = 'end of results'; break; }
    await page.evaluate(scrollToLastTimelineItem);
  }
  checkReadable(resultsOf(rows));
  const oldestMs = Math.min(...resultsOf(rows).map((r) => Date.parse(r.postedAt)));
  return { startedMs, rows: [...rows.values()], oldestMs, stopped };
}

// What a finished search adds: its posts, and the stretch of time up to endMs
// that it read completely - back to the target if it got there, else only as
// far as it did.
function applyWalk(store, walk, targetMs, endMs = walk.startedMs) {
  return {
    ...store,
    coverage: addCoverage(store.coverage, walk.stopped === 'caught up' ? targetMs : walk.oldestMs, endMs),
    posts: mergePosts(store.posts, walk.rows.map(toMention).filter(Boolean), walk.startedMs),
  };
}

function applyLatest(store, walk, targetMs) {
  return { ...applyWalk(store, walk, targetMs), last_checked: new Date(walk.startedMs).toISOString() };
}

function applyPopular(store, walk) {
  return {
    ...store,
    last_popular: new Date(walk.startedMs).toISOString(),
    posts: mergePosts(store.posts, walk.rows.map(toMention).filter(Boolean), walk.startedMs),
  };
}

function report(label, walk) {
  const named = walk.rows.map(toMention).filter(Boolean).length;
  console.log(`  ${label}: ${walk.rows.length} results, ${named} name TrendForce, back to ${new Date(walk.oldestMs).toISOString().slice(0, 16)}Z (${walk.stopped})`);
  // Counts sit in one label per post; losing it would quietly turn them all to 0.
  if (walk.rows.length >= 20 && !walk.rows.some((r) => r.likes || r.reposts || r.comments)) {
    console.log('  [WARN] not one like, repost or reply count in these results - X may have changed its layout (mentions_dom.js).');
  }
}

function argValue(name) {
  const at = process.argv.indexOf(name);
  return at === -1 ? null : process.argv[at + 1];
}

async function main() {
  const since = argValue('--since');
  const sinceMs = since ? Date.parse(`${since}T00:00:00Z`) : null;
  const maxScrolls = parseInt(argValue('--scrolls'), 10) || MAX_SCROLLS;
  if (since && Number.isNaN(sinceMs)) throw new Error(`--since needs a date like 2026-12-28, not "${since}"`);

  // Read again right before each save, so a run by hand next to a scheduled one
  // adds to its posts instead of overwriting them.
  const update = (change) => {
    const next = change(loadStore(DATA_FILE, 'X'));
    saveStore(DATA_FILE, next);
    return next;
  };
  let store = loadStore(DATA_FILE, 'X');
  // Headless, so no window opens over whatever is being worked on. Chrome's own
  // user agent says "HeadlessChrome" then; send the normal one for its version.
  const browser = await chromium.launch({
    headless: true, channel: 'chrome', args: ['--no-sandbox', '--disable-blink-features=AutomationControlled'],
  });
  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      storageState: SESSION_FILE,
      userAgent: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${browser.version().split('.')[0]}.0.0.0 Safari/537.36`,
    });
    const page = await context.newPage();

    const latest = planLatest(store.coverage, Date.now(), sinceMs);
    console.log(`Searching X for posts naming TrendForce since ${new Date(latest.targetMs).toISOString().slice(0, 16)}Z...`);
    const walk = await walkSearch(page, { ...latest, maxScrolls });
    report('newest', walk);
    store = update((s) => applyLatest(s, walk, latest.targetMs));

    const popular = planPopular(store, Date.now());
    const gap = popular ? null : planGap(store.coverage, Date.now());
    if (popular || gap) await page.waitForTimeout(BETWEEN_SEARCHES_MS);
    if (popular) {
      const popularWalk = await walkSearch(page, popular);
      report('with likes', popularWalk);
      store = update((s) => applyPopular(s, popularWalk));
    } else if (gap) {
      const gapWalk = await walkSearch(page, gap);
      report('missed earlier', gapWalk);
      store = update((s) => applyWalk(s, gapWalk, gap.targetMs, gap.endMs));
    }
    console.log(`  ${store.posts.length} posts kept in ${DATA_FILE}`);
  } finally {
    await browser.close();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[ERROR] X mentions: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  QUERY, planLatest, planPopular, planGap, howItNamesUs, toMention, walkSearch, applyWalk, applyLatest, applyPopular,
};
