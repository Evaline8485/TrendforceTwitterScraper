require('dotenv').config();
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { toTaiwanISOString } = require('./tz_util');
const { LOGGED_IN_SELECTOR, TIMELINE_ITEM_SELECTOR, extractTimelineTweets, scrollToLastTimelineItem } = require('./x_dom');
const { countOf, refreshedCounts, countsLookBroken } = require('./post_counts');

const SESSION_FILE = path.join(__dirname, 'session.json');
const CSV_DIR = path.join(__dirname, 'csv');
const FOLLOWER_HISTORY_FILE = path.join(__dirname, 'follower_history.json');
fs.mkdirSync(CSV_DIR, { recursive: true });

// Locking: scrapeOneAccount() reads a whole CSV, computes changes, then
// writes the whole file back with fs.writeFileSync - a classic
// read-modify-write race if two invocations run concurrently against the
// same account. Observed directly 2026-07-16: a manual `node
// scrape_accounts.js @TrendForce` overlapped with the scheduled run's own
// (unscoped) invocation, both starting from the same "591 existing
// tweets" baseline and each writing csv/TrendForce.csv independently -
// whichever finished last silently discarded the other's update, with no
// error or warning either way. A lock on run_daily.sh itself wouldn't
// have caught this: launchd already guarantees a single Label can't
// overlap with itself (confirmed earlier the same day - a missed
// StartCalendarInterval firing is skipped, not queued), so two *scheduled*
// runs can't collide - the actual gap is a manual/ad-hoc invocation (like
// this one) running alongside a scheduled one, which bypasses run_daily.sh
// entirely. Locking here instead, at the actual point of collision,
// covers every caller (manual or scheduled) the same mkdir-mutex way as
// TrendForceDash's run_pipeline.sh and TrendforceFacebookScraper's
// run_all.sh.
const LOCK_DIR = path.join(__dirname, '.scrape_accounts.lock');
const LOCK_STALE_AFTER_MS = 30 * 60 * 1000; // 30min - a full 8-account run normally takes a few minutes

function releaseLock() {
  try { fs.rmdirSync(LOCK_DIR); } catch {}
}
// process.exit() (used below on a failed login check) skips any pending
// try/finally - this is the safety net that still releases the lock then.
process.on('exit', releaseLock);

async function acquireLock() {
  // Staleness must be judged by the lock DIRECTORY's own age (its mtime
  // from when mkdirSync created it), not by how long THIS waiter has been
  // polling - a per-waiter timer conflates "how long have I waited" (which
  // can span several different legitimate holders in sequence) with "how
  // long has the CURRENT holder had it" (found as a real bug in
  // TrendForceDash's run_pipeline.sh lock 2026-07-17: a long-queued waiter
  // stole the lock from a still-actively-running job).
  while (true) {
    try {
      fs.mkdirSync(LOCK_DIR);
      return;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const lockAgeMs = Date.now() - fs.statSync(LOCK_DIR).mtimeMs;
      if (lockAgeMs >= LOCK_STALE_AFTER_MS) {
        console.log(`[WARN] scrape_accounts: lock directory is ${Math.round(lockAgeMs / 1000)}s old - assuming a crashed run left it behind, taking over`);
        releaseLock();
        try { fs.mkdirSync(LOCK_DIR); return; } catch {}
      }
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
}

function parseFollowerCount(str) {
  if (!str || str === 'unknown') return null;
  str = str.replace(/,/g, '').trim();
  if (str.endsWith('K')) return Math.round(parseFloat(str) * 1000);
  if (str.endsWith('M')) return Math.round(parseFloat(str) * 1000000);
  return parseInt(str) || null;
}

function recordFollowers(handle, count) {
  const history = fs.existsSync(FOLLOWER_HISTORY_FILE)
    ? JSON.parse(fs.readFileSync(FOLLOWER_HISTORY_FILE, 'utf8'))
    : {};
  if (!history[handle]) history[handle] = [];
  // Taiwan date, not UTC — using UTC here meant the once-per-day guard
  // treated "today" as still the previous day until 8 AM Taiwan time
  // (UTC+8), so the very first run of the Taiwan morning would silently
  // skip recording, thinking it already had today's entry.
  const today = toTaiwanISOString(new Date().toISOString()).slice(0, 10);
  // Only record once per day
  if (!history[handle].length || history[handle][history[handle].length - 1].date !== today) {
    history[handle].push({ date: today, followers: count });
    fs.writeFileSync(FOLLOWER_HISTORY_FILE, JSON.stringify(history, null, 2));
    console.log(`  Followers recorded: ${count.toLocaleString()}`);
  }
}

async function scrapeFollowers(page, handle) {
  const cleanHandle = handle.replace('@', '');
  try {
    await page.goto(`https://x.com/${cleanHandle}`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(3000);
    const count = await page.evaluate(() => {
      // X no longer wraps the follower count in an <a href="/followers"> link —
      // it's now plain text like "5,242 Followers" (link target is /verified_followers).
      const match = document.body.innerText.match(/([\d,.]+[KMB]?)\s*Followers/i);
      return match ? match[1] : null;
    });
    return parseFollowerCount(count);
  } catch (e) {
    console.warn(`  Could not scrape followers for ${handle}:`, e.message);
    return null;
  }
}

// Read from TrendForceDash's accounts_config.json (own + competitors)
// rather than keeping a second, separately-maintained handle list here -
// found 2026-07-27: nvidianewsroom and FT were added to accounts_config.json
// (via add_account.py) but never made it into this file's own hardcoded
// array, so they silently never got scraped despite showing as "tracked"
// everywhere else. Same cross-repo absolute-path read already used by
// scrape_video_discovery.js for TrendForceDash's fuzzy_trends_1d.json.
// Derived relative to this file (sibling repo) rather than a hardcoded
// absolute path - see TrendForceDash/add_account.py's matching comment.
const ACCOUNTS_CONFIG_FILE = path.join(__dirname, '..', 'TrendForceDash', 'accounts_config.json');
function loadAllAccounts() {
  const cfg = JSON.parse(fs.readFileSync(ACCOUNTS_CONFIG_FILE, 'utf8'));
  const x = cfg.X || {};
  return [...(x.own || []), ...(x.competitors || [])].map((h) => `@${h.replace(/^@/, '')}`);
}
const ALL_ACCOUNTS = loadAllAccounts();
// Optional: `node scrape_accounts.js @Handle1 @Handle2` scrapes only those
// accounts (used by run_daily.sh to retry the ones that could not be read).
// No handle args = scrape everything, as before.
const requestedHandles = process.argv.slice(2).filter(a => a.startsWith('@'));
const INDIVIDUAL_ACCOUNTS = requestedHandles.length ? requestedHandles : ALL_ACCOUNTS;

function enrichTweets(tweets) {
  try {
    const output = execSync('python3 enrich_accounts.py', {
      input: JSON.stringify(tweets),
      cwd: __dirname,
      maxBuffer: 20 * 1024 * 1024,
    });
    return JSON.parse(output.toString());
  } catch (e) {
    console.warn('Enrichment failed:', e.message);
    return tweets.map(t => ({ ...t, keywords: '', language: 'unknown', translatedText: '' }));
  }
}

const safe = (s) => `"${String(s ?? '').replace(/"/g, '""').replace(/\n/g, ' ')}"`;

// Parses one CSV line into raw fields, preserving quotes so a field can be
// reassigned and the row rejoined with `.join(',')` without re-escaping.
function parseCsvLine(line) {
  const cols = [];
  let i = 0;
  const n = line.length;
  while (i <= n) {
    if (line[i] === '"') {
      let j = i + 1, val = '"';
      while (j < n) {
        if (line[j] === '"' && line[j + 1] === '"') { val += '""'; j += 2; }
        else if (line[j] === '"') { val += '"'; j++; break; }
        else { val += line[j]; j++; }
      }
      cols.push(val);
      i = j + 1;
    } else {
      let j = line.indexOf(',', i);
      if (j === -1) j = n;
      cols.push(line.slice(i, j));
      i = j + 1;
    }
  }
  return cols;
}

const unquote = (s) => (s || '').replace(/^"|"$/g, '').replace(/""/g, '"');

const UPDATE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const postsRead = []; // every post seen in this run, for the check at the end of main()

// Optional backfill window: X_SEARCH_SINCE / X_SEARCH_UNTIL (YYYY-MM-DD,
// until exclusive) scrape X's Latest search for from:<handle> in that range
// instead of the profile timeline. Needed because X stops loading a profile
// timeline after roughly 100 tweets - for a high-volume account like @FT
// that's barely two days, so a longer outage (2026-11-06..15, the login
// loop) can't be recovered from the timeline at all. Unset = timeline, as
// on every scheduled run.
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SEARCH_SINCE = DATE_RE.test(process.env.X_SEARCH_SINCE || '') ? process.env.X_SEARCH_SINCE : null;
const SEARCH_UNTIL = DATE_RE.test(process.env.X_SEARCH_UNTIL || '') ? process.env.X_SEARCH_UNTIL : null;
if ((process.env.X_SEARCH_SINCE || process.env.X_SEARCH_UNTIL) && !(SEARCH_SINCE && SEARCH_UNTIL)) {
  console.error('X_SEARCH_SINCE and X_SEARCH_UNTIL must both be YYYY-MM-DD - ignoring them, scraping timelines.');
}

async function scrapeTimeline(page, handle, maxScrolls = 15) {
  const cleanHandle = handle.replace('@', '');
  if (SEARCH_SINCE && SEARCH_UNTIL) {
    const query = `from:${cleanHandle} since:${SEARCH_SINCE} until:${SEARCH_UNTIL}`;
    console.log(`\nScraping search "${query}" for ${handle}...`);
    await page.goto(`https://x.com/search?q=${encodeURIComponent(query)}&src=typed_query&f=live`, { waitUntil: 'domcontentloaded' });
  } else {
    console.log(`\nScraping timeline for ${handle}...`);
    await page.goto(`https://x.com/${cleanHandle}`, { waitUntil: 'domcontentloaded' });
  }
  await page.waitForTimeout(5000);

  // Retry up to 3 times if Twitter shows "Something went wrong"
  for (let attempt = 0; attempt < 3; attempt++) {
    const errorEl = await page.$('span:has-text("Something went wrong")');
    if (!errorEl) break;
    console.log(`  Twitter error page detected, retrying (${attempt + 1}/3)...`);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(5000);
  }

  const seen = new Set();
  const tweets = [];
  let stoppedEarly = false;
  let lastAdded = 0;

  for (let scroll = 0; scroll < maxScrolls; scroll++) {
    // Handle mid-scroll "Something went wrong" errors
    const errorEl = await page.$('span:has-text("Something went wrong")');
    if (errorEl) {
      console.log('  Twitter error mid-scroll, reloading...');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(5000);
    }
    await page.waitForSelector(TIMELINE_ITEM_SELECTOR, { timeout: 10000 }).catch(() => {});

    // Layout-aware extraction (old data-testid markup or X's 2026-11-30
    // rewrite) lives in x_dom.js, shared with the other X scrapers.
    const newTweets = await page.evaluate(extractTimelineTweets);

    let addedCount = 0;
    for (const tweet of newTweets) {
      const key = tweet.tweetUrl || tweet.text;
      if (key && !seen.has(key)) { seen.add(key); tweets.push(tweet); addedCount++; }
    }

    console.log(`  Scroll ${scroll + 1}/${maxScrolls} — +${addedCount} new (total: ${tweets.length})`);
    lastAdded = addedCount;
    if (addedCount === 0 && scroll > 15) { console.log('  No new tweets after 15 empty scrolls, stopping early.'); stoppedEarly = true; break; }

    // Scroll to the last tweet element rather than a fixed pixel amount
    // This is more reliable with Twitter's virtualized rendering
    await page.evaluate(scrollToLastTimelineItem);
    await page.waitForTimeout(4000);
  }
  // A backfill window must be exhausted to be complete; the scheduled
  // timeline runs stop at their scroll budget by design, so only warn for
  // search windows.
  if (SEARCH_SINCE && SEARCH_UNTIL && !stoppedEarly && lastAdded > 0) {
    console.log(`  [WARN] Hit MAX_SCROLLS (${maxScrolls}) while the search was still returning new tweets - this window is probably incomplete; rerun it with a higher MAX_SCROLLS.`);
  }

  // Convert from X's raw UTC timestamp to Taiwan time so everything
  // downstream (CSV rows, 7-day refresh window, top-tweets-by-day grouping)
  // reflects Taiwan wall-clock time consistently.
  tweets.forEach(t => { t.timestamp = toTaiwanISOString(t.timestamp); });

  return tweets;
}

// X_HEADLESS=1 runs without a visible Chrome window (for manual catch-up
// runs while someone is working at the Mac). X rejects the stock
// "HeadlessChrome" user agent, so headless runs present the installed
// Chrome's normal UA. Scheduled runs are unchanged (visible window).
const HEADLESS = process.env.X_HEADLESS === '1';
function launchOptions() {
  return {
    headless: HEADLESS,
    channel: 'chrome', // real Google Chrome - see scraper.js main() for why
    args: ['--no-sandbox', '--disable-blink-features=AutomationControlled'],
  };
}
function headlessUserAgent(browser) {
  const major = browser.version().split('.')[0];
  return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

async function main() {
  const contextOptions = {
    viewport: { width: 1280, height: 900 },
  };
  if (fs.existsSync(SESSION_FILE)) contextOptions.storageState = SESSION_FILE;

  let browser = await chromium.launch(launchOptions());
  if (HEADLESS) contextOptions.userAgent = headlessUserAgent(browser);
  let context = await browser.newContext(contextOptions);
  let page = await context.newPage();

  // If the browser/page dies mid-run (observed 2026-07-07: an X error mid-scroll
  // triggered a reload that never came back, closing the page entirely and taking
  // the whole script down with it — nothing after that account ever scraped, and
  // the daily run silently stopped before watchlist/competitors/publish ever ran),
  // relaunch a fresh browser so the remaining accounts still get processed instead
  // of one account's crash aborting everything downstream.
  async function relaunchBrowser() {
    console.log('  Browser/page appears dead — relaunching a fresh one...');
    try { await browser.close(); } catch {}
    browser = await chromium.launch(launchOptions());
    context = await browser.newContext(contextOptions);
    page = await context.newPage();
  }

  const unread = new Set(INDIVIDUAL_ACCOUNTS);

  try {
    // Verify logged in - a fixed 2s wait after only 'domcontentloaded' (not
    // full render/hydration) intermittently misfired as "not logged in" on
    // a genuinely fresh, valid session (reproduced 2026-07-10 right after
    // the main scraper had just saved a working session.json). Wait for
    // the actual login-only element to appear instead of a fixed delay.
    //
    // One retry (fresh reload + a second wait) before giving up entirely:
    // observed 2026-07-14 20:35 - this exact check failed here, but
    // run_daily.sh's own "retry just @TrendForce" fallback (a brand-new
    // process invocation moments later, re-running this identical check)
    // succeeded - proving the session itself was fine and this was a
    // transient render-timing miss, not a dead session. That fallback only
    // ever covered @TrendForce specifically, silently skipping every
    // competitor account for the whole run on the same transient failure -
    // retrying the check itself here covers all of them, not just one.
    let isLoggedIn = await (async () => {
      await page.goto('https://x.com/home', { waitUntil: 'domcontentloaded' });
      return page.waitForSelector(LOGGED_IN_SELECTOR, { timeout: 15000 }).catch(() => null);
    })();
    if (!isLoggedIn) {
      console.log('Login check failed once, retrying after a fresh reload...');
      await page.waitForTimeout(3000);
      isLoggedIn = await (async () => {
        await page.goto('https://x.com/home', { waitUntil: 'domcontentloaded' });
        return page.waitForSelector(LOGGED_IN_SELECTOR, { timeout: 20000 }).catch(() => null);
      })();
    }
    if (!isLoggedIn) throw new Error('Not logged in. Please run the main scraper first to save a session.');

    for (const handle of INDIVIDUAL_ACCOUNTS) {
      try {
        await scrapeOneAccount(page, handle);
        unread.delete(handle);
      } catch (err) {
        console.error(`  [!] ${handle} failed: ${err.message}`);
        // A page/browser closure kills every subsequent page.* call the same
        // way, so detect that specifically and recover instead of letting it
        // silently take out every account after this one.
        if (page.isClosed() || /Target page|context or browser has been closed/i.test(err.message)) {
          try {
            await relaunchBrowser();
          } catch (relaunchErr) {
            console.error(`  [!] Could not relaunch browser: ${relaunchErr.message}. Aborting remaining accounts.`);
            break;
          }
        }
      }
    }

    // run_daily.sh looks for this line
    if (countsLookBroken(postsRead)) {
      console.log(`\n  [!] No likes, reposts or replies on any of the ${postsRead.length} posts read - X has probably changed its page again (see x_dom.js).`);
    }
  } catch (err) {
    console.error('Error:', err.message);
    if (!page.isClosed()) {
      await page.screenshot({ path: 'error-screenshot.png' }).catch(() => {});
    }
  } finally {
    await browser.close().catch(() => {});
  }

  // run_daily.sh gives these one more try. That includes accounts it never got
  // to: when X did not open at all, this used to end as if all was well.
  if (unread.size) {
    console.log(`\nNot read: ${[...unread].join(' ')}`);
    process.exitCode = 1;
  }
}

async function scrapeOneAccount(page, handle) {
  const cleanHandle = handle.replace('@', '');
  const csvFile = path.join(CSV_DIR, `${cleanHandle}.csv`);

  // Load existing rows, keyed by tweetUrl, so we can refresh stats in place.
  // Self-heals duplicate rows left behind by prior overlapping scrape runs:
  // if a URL already appeared, keep whichever row has the higher counts and
  // drop the other instead of silently leaving both in the file.
  const existingByUrl = new Map(); // url -> { cols, idx }
  const existingLines = [];
  const droppedIdx = new Set();
  if (fs.existsSync(csvFile)) {
    const lines = fs.readFileSync(csvFile, 'utf8').split('\n').filter(l => l.trim());
    let dupesFound = 0;
    for (const line of lines.slice(1)) {
      const cols = parseCsvLine(line);
      const idx = existingLines.push(line) - 1;
      const url = unquote(cols[7]);
      if (!url) continue;
      const prior = existingByUrl.get(url);
      if (!prior) {
        existingByUrl.set(url, { cols, idx });
        continue;
      }
      dupesFound++;
      const counts = (row) => row.slice(1, 5).reduce((sum, value) => sum + countOf(value), 0);
      if (counts(cols) > counts(prior.cols)) {
        droppedIdx.add(prior.idx);
        existingByUrl.set(url, { cols, idx });
      } else {
        droppedIdx.add(idx);
      }
    }
    if (dupesFound) console.log(`  ${handle}: cleaned up ${dupesFound} duplicate row(s) found in CSV.`);
    console.log(`${handle}: ${existingByUrl.size} existing tweets in CSV.`);
  }

  // Scrape recent timeline (fewer scrolls for daily top-up; override via
  // MAX_SCROLLS env var for a deeper one-off pass, e.g. onboarding a
  // brand-new account with no history yet)
  console.log(`${handle}: scraping recent tweets...`);
  // Cut 15 -> 8 -> 5 (2026-08-05/07): the account got suspended for
  // crawling too fast. Cumulative daily request volume across every
  // scraper hitting this one X account (accounts, watchlist, competitors,
  // video-discovery) is the real driver, not any single script's own
  // pace - cutting scroll depth everywhere reduces total volume. The
  // 12:30 daily-run slot was restored on the same day as this second cut,
  // trading run frequency back for per-run depth instead.
  const maxScrolls = parseInt(process.env.MAX_SCROLLS, 10) || 5;
  const tweets = await scrapeTimeline(page, handle, maxScrolls);
  postsRead.push(...tweets);

  // Split into: brand-new tweets to enrich+append, and existing tweets
  // (posted within the last 7 days) whose stats we refresh in place —
  // views/likes keep climbing for days after posting, so a one-time
  // scrape at first sight was undercounting them.
  const now = Date.now();
  const seenThisBatch = new Set();
  const newTweets = [];
  let updatedCount = 0;

  for (const t of tweets) {
    if (t.isRetweet) continue;
    if (!t.tweetUrl) continue;
    const urlHandle = t.tweetUrl.split('/')[3]?.toLowerCase();
    if (urlHandle !== cleanHandle.toLowerCase()) continue;
    if (seenThisBatch.has(t.tweetUrl)) continue;
    seenThisBatch.add(t.tweetUrl);

    const existing = existingByUrl.get(t.tweetUrl);
    if (existing) {
      const age = now - new Date(t.timestamp).getTime();
      if (age <= UPDATE_WINDOW_MS) {
        const [, views, likes, retweets, replies] = existing.cols;
        const counts = refreshedCounts({ views, likes, retweets, replies }, t);
        existing.cols[1] = counts.views;
        existing.cols[2] = counts.likes;
        existing.cols[3] = counts.retweets;
        existing.cols[4] = counts.replies;
        existing.cols[5] = t.hasImages ? 'yes' : 'no';
        // hasVideo is appended as column 10 (added after every other column
        // was already in place) - assigning past the end of an older row's
        // shorter cols array is safe in JS (it just extends the array), so
        // this refresh is what backfills hasVideo onto pre-existing rows
        // within their first 7 days (UPDATE_WINDOW_MS) rather than needing
        // a separate one-off backfill pass.
        existing.cols[10] = t.hasVideo ? 'yes' : 'no';
        existingLines[existing.idx] = existing.cols.join(',');
        updatedCount++;
      }
      continue;
    }
    newTweets.push(t);
  }

  // Always record follower count regardless of new/updated tweets
  const followerCount = await scrapeFollowers(page, handle);
  if (followerCount) recordFollowers(cleanHandle, followerCount);

  console.log(`  ${newTweets.length} new tweets, ${updatedCount} existing tweets refreshed.`);
  if (newTweets.length === 0 && updatedCount === 0 && droppedIdx.size === 0) {
    console.log(`  Nothing new, updated, or duplicated for ${handle}, skipping write.`);
    return;
  }

  let newRows = '';
  if (newTweets.length) {
    console.log(`  Enriching ${newTweets.length} new tweets...`);
    const enriched = enrichTweets(newTweets);
    newRows = enriched.map(t =>
      [t.timestamp, t.views ?? '0', t.likes, t.retweets, t.replies,
       t.hasImages ? 'yes' : 'no',
       safe(t.keywords), safe(t.tweetUrl), safe(t.text), safe(t.translatedText ?? ''),
       t.hasVideo ? 'yes' : 'no'].join(',')
    ).join('\n');
  }

  const header = 'timestamp,views,likes,retweets,replies,hasImages,keywords,tweetUrl,text,translated_text,hasVideo\n';
  const survivingLines = existingLines.filter((_, i) => !droppedIdx.has(i));
  // Newest first by timestamp (first column), not by insertion: a backfill
  // (a deep timeline scroll or an X_SEARCH window) finds tweets OLDER than
  // rows already stored, and simply prepending new rows - as this used to -
  // broke the file's newest-first order. The sort is stable, so rows with
  // the same timestamp keep their order.
  const rowTime = (line) => Date.parse(line.slice(0, line.indexOf(','))) || 0;
  const rows = [...(newRows ? newRows.split('\n') : []), ...survivingLines]
    .filter((line) => line.trim())
    .sort((a, b) => rowTime(b) - rowTime(a));
  const combined = header + rows.join('\n') + (rows.length ? '\n' : '');
  fs.writeFileSync(csvFile, combined);
  console.log(`Updated csv/${cleanHandle}.csv (+${newTweets.length} new, ${updatedCount} refreshed, ${droppedIdx.size} duplicates removed, ${existingByUrl.size + newTweets.length} total)`);
}

(async () => {
  await acquireLock();
  try {
    await main();
  } finally {
    releaseLock();
  }
})();
