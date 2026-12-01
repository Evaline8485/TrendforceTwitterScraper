// Page-structure knowledge shared by the X scrapers.
//
// X shipped a rewritten web frontend around 2026-11-30 16:00 (Taiwan time):
// nearly every data-testid is gone (tweet, tweetText, User-Name,
// socialContext, like/retweet/reply, SideNav_AccountSwitcher_Button) and so
// are the <time> tags. From that run on, scrape_accounts.js reported "Not
// logged in" on a perfectly valid session (it waited for the account-switcher
// testid) and scraper.js --login-only fell into MANUAL LOGIN every run, so no
// account got new tweets after the 11/30 12:30 run.
//
// Everything here accepts BOTH layouts, so a rollback or an A/B bucket on the
// old markup keeps working too.
//
// New layout (checked 2026-12-01 on several profiles):
//   timeline row   ul > li[data-index]   ("Who to follow" rows have no post link)
//   post           [role="link"][data-href="/<handle>/status/<id>"]  - the first
//                  one in the row is the post itself, later ones are quotes
//   text           div[dir="auto"][lang] belonging to that post
//   stats          one element with aria-label like
//                  "43 replies, 154 reposts, 1160 likes, 90 bookmarks, 69375 views"
//   time           not in the DOM as a timestamp any more - taken from the
//                  status id, which is a Snowflake: (id >> 22) + 1288834974657
//                  is the creation time in ms. Exact, and layout-proof.
//   reposts        live on their own "Reposts" tab now; a "… reposted" label
//                  is still honoured if X ever mixes them back in.

const LOGGED_IN_SELECTOR = [
  '[data-testid="SideNav_AccountSwitcher_Button"]', // old layout
  'nav a[href="/notifications"]',                   // new layout, language-independent
  'button[aria-label="Account menu"]',              // new layout
].join(', ');

const TIMELINE_ITEM_SELECTOR = '[data-testid="tweet"], ul > li[data-index]';

const TWITTER_EPOCH_MS = 1288834974657n;

// Runs in the page (page.evaluate) - must stay self-contained.
function extractTimelineTweets() {
  const EPOCH = 1288834974657n;
  const out = [];

  // --- old layout ------------------------------------------------------
  for (const el of document.querySelectorAll('[data-testid="tweet"]')) {
    const textEl = el.querySelector('[data-testid="tweetText"]');
    const timeEl = el.querySelector('time');
    const linkEl = el.querySelector('a[href*="/status/"]');
    const stat = (id) => {
      const span = el.querySelector(`[data-testid="${id}"] span > span`);
      return span ? span.innerText : '0';
    };
    const socialContext = el.querySelector('[data-testid="socialContext"]');
    const userLinks = Array.from(el.querySelectorAll('[data-testid="User-Name"] a'));
    let views = '0';
    const viewsEl = el.querySelector('a[href*="/analytics"]');
    if (viewsEl) {
      const m = (viewsEl.getAttribute('aria-label') || '').match(/([\d,.]+[KMB]?)\s*view/i);
      views = m ? m[1] : ((viewsEl.querySelector('span > span') || {}).innerText || '0').trim();
    }
    const text = textEl ? textEl.innerText : '';
    out.push({
      text,
      timestamp: timeEl ? timeEl.getAttribute('datetime') : '',
      tweetUrl: linkEl ? 'https://x.com' + linkEl.getAttribute('href') : '',
      hasImages: el.querySelectorAll('[data-testid="tweetPhoto"] img').length > 0,
      hasVideo: el.querySelectorAll('[data-testid="videoPlayer"], [data-testid="videoComponent"]').length > 0,
      isRetweet: text.startsWith('RT @') || /repost|retweet/i.test(socialContext ? socialContext.innerText : ''),
      tweetHandle: userLinks[1] ? userLinks[1].innerText.toLowerCase() : '',
      views,
      likes: stat('like'),
      retweets: stat('retweet'),
      replies: stat('reply'),
    });
  }
  if (out.length) return out;

  // --- new layout (2026-11-30+) ------------------------------------------
  for (const row of document.querySelectorAll('ul > li[data-index]')) {
    const post = row.querySelector('[data-href*="/status/"]');
    if (!post) continue; // "Who to follow" and other non-post rows
    const m = (post.getAttribute('data-href') || '').match(/^\/([^/]+)\/status\/(\d+)/);
    if (!m) continue;
    const [, handle, id] = m;
    const ownedByPost = (node) => node.closest('[data-href*="/status/"]') === post;

    const textEl = Array.from(post.querySelectorAll('div[dir="auto"][lang]')).find(ownedByPost);
    const statsEl = Array.from(post.querySelectorAll('[aria-label]'))
      .find((n) => ownedByPost(n) && /\bviews?\b/i.test(n.getAttribute('aria-label')) && /\blikes?\b/i.test(n.getAttribute('aria-label')));
    const label = statsEl ? statsEl.getAttribute('aria-label') : '';
    const count = (word) => {
      const hit = label.match(new RegExp(`([\\d,]+)\\s+${word}`, 'i'));
      return hit ? hit[1].replace(/,/g, '') : '0';
    };
    const firstLine = (row.innerText || '').split('\n')[0] || '';

    out.push({
      text: textEl ? textEl.innerText : '',
      // whole seconds, matching what the old <time datetime> gave (and the CSVs hold)
      timestamp: new Date(Math.floor(Number((BigInt(id) >> 22n) + EPOCH) / 1000) * 1000).toISOString(),
      tweetUrl: `https://x.com/${handle}/status/${id}`,
      hasImages: post.querySelector('img[src*="pbs.twimg.com/media/"]') !== null,
      hasVideo: post.querySelector('video, img[src*="video_thumb"]') !== null,
      isRetweet: /\breposted\b/i.test(firstLine),
      tweetHandle: handle.toLowerCase(),
      views: count('views?'),
      likes: count('likes?'),
      retweets: count('reposts?'),
      replies: count('repl(?:y|ies)'),
    });
  }
  return out;
}

// Runs in the page: bring the last rendered timeline item into view so the
// virtualised list renders the next batch.
function scrollToLastTimelineItem() {
  const items = document.querySelectorAll('[data-testid="tweet"], ul > li[data-index]');
  if (items.length > 0) {
    items[items.length - 1].scrollIntoView({ behavior: 'instant', block: 'end' });
  } else {
    window.scrollBy(0, window.innerHeight * 2);
  }
}

function snowflakeToDate(id) {
  return new Date(Number((BigInt(id) >> 22n) + TWITTER_EPOCH_MS));
}

module.exports = {
  LOGGED_IN_SELECTOR,
  TIMELINE_ITEM_SELECTOR,
  extractTimelineTweets,
  scrollToLastTimelineItem,
  snowflakeToDate,
};
