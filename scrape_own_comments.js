require('dotenv').config();
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { TIMELINE_ITEM_SELECTOR, extractTimelineTweets } = require('./x_dom');
const { toTaiwanISOString } = require('./tz_util');

// Scrapes the actual reply/comment text under our own tweets, so
// TrendForceDash's FR-05 reply queue can show real comment content
// instead of just a reply count. Scoped deliberately narrow: only the
// specific tweet URLs passed in (TrendForceDash decides which of our own
// posts currently qualify - see account_comment_management.py's
// NEEDS_RESPONSE_THRESHOLD / RECENT_WITHIN_DAYS), not a general scrape.
//
// Usage: node scrape_own_comments.js <tweetUrl1> [tweetUrl2 ...]
//   or:  node scrape_own_comments.js --file urls.json   (a JSON array of URLs)
//
// Output: own_comments.json, keyed by tweet URL:
//   { "<tweetUrl>": [{ author, text, timestamp, likes }, ...] }

const SESSION_FILE = path.join(__dirname, 'session.json');
const OUT_FILE = path.join(__dirname, 'own_comments.json');
const MAX_COMMENTS_PER_POST = 20;

function parseArgs() {
  const argv = process.argv.slice(2);
  if (argv[0] === '--file') {
    return JSON.parse(fs.readFileSync(argv[1], 'utf8'));
  }
  return argv.filter(a => a.startsWith('http'));
}

async function scrapeCommentsForUrl(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(TIMELINE_ITEM_SELECTOR, { timeout: 15000 }).catch(() => {});
  // Give replies a moment to stream in below the main tweet.
  await page.waitForTimeout(2500);

  // Shared, layout-aware extraction (x_dom.js; X's 2026-11-30 redesign
  // removed the data-testid hooks this used to read). The post itself is
  // told apart by its status id rather than by being "the first card": in
  // the new layout the focal post isn't a timeline row at all. Promoted
  // posts shown among the replies are skipped, and so is X's "Discover
  // more" block below the replies (other posts - section 1+).
  const ownId = (url.match(/\/status\/(\d+)/) || [])[1];
  const comments = (await page.evaluate(extractTimelineTweets))
    .filter((t) => t.section === 0 && !t.isAd && !(ownId && t.tweetUrl.includes(`/status/${ownId}`)))
    .slice(0, MAX_COMMENTS_PER_POST)
    .map((t) => ({ author: t.handleDisplay, text: t.text, timestamp: t.timestamp, likes: t.likes }))
    .filter((c) => c.text);

  return comments.map(c => ({ ...c, timestamp: c.timestamp ? toTaiwanISOString(c.timestamp) : '' }));
}

async function main() {
  const urls = parseArgs();
  if (!urls.length) {
    console.log('Usage: node scrape_own_comments.js <tweetUrl1> [tweetUrl2 ...]');
    console.log('   or: node scrape_own_comments.js --file urls.json');
    process.exit(1);
  }

  const contextOptions = {
    viewport: { width: 1280, height: 900 },
  };
  if (fs.existsSync(SESSION_FILE)) contextOptions.storageState = SESSION_FILE;

  const browser = await chromium.launch({ headless: false, channel: 'chrome', args: ['--no-sandbox', '--disable-blink-features=AutomationControlled'] });
  const context = await browser.newContext(contextOptions);
  const page = await context.newPage();

  const results = fs.existsSync(OUT_FILE) ? JSON.parse(fs.readFileSync(OUT_FILE, 'utf8')) : {};

  for (const url of urls) {
    console.log(`Scraping comments for ${url} ...`);
    try {
      const comments = await scrapeCommentsForUrl(page, url);
      results[url] = comments;
      console.log(`  Found ${comments.length} comment(s).`);
    } catch (err) {
      console.log(`  [!] Failed: ${err.message}`);
    }
  }

  fs.writeFileSync(OUT_FILE, JSON.stringify(results, null, 2));
  console.log(`Saved to ${OUT_FILE}`);

  await browser.close();
}

main();
