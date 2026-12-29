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
//   stats          one element with aria-label like "43 replies, 154 reposts,
//                  1160 likes, 90 bookmarks". A count of 0 is left out, and so
//                  are views since mid-December 2026 (they came last)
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
    const imageUrls = Array.from(el.querySelectorAll('[data-testid="tweetPhoto"] img'))
      .map((img) => img.src).filter((src) => src && src.includes('pbs.twimg.com'));
    out.push({
      text,
      timestamp: timeEl ? timeEl.getAttribute('datetime') : '',
      tweetUrl: linkEl ? 'https://x.com' + linkEl.getAttribute('href') : '',
      hasImages: imageUrls.length > 0,
      imageUrls,
      hasVideo: el.querySelectorAll('[data-testid="videoPlayer"], [data-testid="videoComponent"]').length > 0,
      isRetweet: text.startsWith('RT @') || /repost|retweet/i.test(socialContext ? socialContext.innerText : ''),
      isAd: /^(Ad|Promoted)$/i.test((socialContext ? socialContext.innerText : '').trim()),
      section: 0,
      tweetHandle: userLinks[1] ? userLinks[1].innerText.replace(/^@/, '').toLowerCase() : '',
      handleDisplay: userLinks[1] ? userLinks[1].innerText : '',
      displayName: userLinks[0] ? userLinks[0].innerText : '',
      views,
      likes: stat('like'),
      retweets: stat('retweet'),
      replies: stat('reply'),
    });
  }
  if (out.length) return out;

  // --- new layout (2026-11-30+) ------------------------------------------
  // `section` counts headed blocks of posts inside the list: on a post's
  // page, replies are section 0 and X's "Discover more" block (other posts)
  // is a row holding both an <h2> and the block's first post - section 1.
  // Heading-only rows ("Who to follow" modules) don't start a section, so
  // replies after such a module stay in section 0.
  let section = 0;
  for (const row of document.querySelectorAll('ul > li[data-index]')) {
    const post = row.querySelector('[data-href*="/status/"]');
    if (!post) continue; // "Who to follow" and other non-post rows
    if (row.querySelector('h2')) section++;
    const m = (post.getAttribute('data-href') || '').match(/^\/([^/]+)\/status\/(\d+)/);
    if (!m) continue;
    const [, handle, id] = m;
    const ownedByPost = (node) => node.closest('[data-href*="/status/"]') === post;

    const textEl = Array.from(post.querySelectorAll('div[dir="auto"][lang]')).find(ownedByPost);
    // The label on the post's row of buttons. It lists only the counts above
    // 0, so any one of them can be missing (all of them, when nothing has
    // happened yet) - match on its wording, never on a particular count being
    // there. A video player may have a labelled group of its own.
    const statsEl = Array.from(post.querySelectorAll('[aria-label]'))
      .find((n) => ownedByPost(n) && n.nodeName !== 'BUTTON'
        && /^\s*[\d.,]+[KMB]?\s+(?:repl(?:y|ies)|reposts?|quotes?|likes?|bookmarks?|views?)\b/i.test(n.getAttribute('aria-label')));
    const label = statsEl ? statsEl.getAttribute('aria-label') : '';
    const count = (word) => {
      const hit = label.match(new RegExp(`([\\d.,]+)([KMB]?)\\s+${word}\\b`, 'i'));
      if (!hit) return '0';
      const unit = { K: 1e3, M: 1e6, B: 1e9 }[hit[2].toUpperCase()] || 1;
      return String(Math.round(parseFloat(hit[1].replace(/,/g, '')) * unit));
    };
    // A repost label sits in the row above the post, outside the post's own
    // link block - read only that text, so a display name or post text
    // containing "reposted" can't trigger it.
    const labelText = Array.from(row.querySelectorAll('span, div'))
      .filter((n) => n.childElementCount === 0 && !post.contains(n))
      .map((n) => n.textContent || '').join(' ');
    // Author name: the bold dir="auto" text inside the post's own link to
    // the author's profile (the avatar link to the same profile has none).
    const nameEl = Array.from(post.querySelectorAll(`a[href="/${handle}" i] div[dir="auto"]`)).find(ownedByPost);
    const imageUrls = Array.from(post.querySelectorAll('img[src*="pbs.twimg.com/media/"]')).map((img) => img.src);
    // Promoted posts (e.g. among a post's replies) carry "Ad from <site>".
    const isAd = Array.from(post.querySelectorAll('span, div'))
      .some((n) => n.childElementCount === 0 && !(textEl && textEl.contains(n))
        && /^(Ad|Promoted|Ad from \S+)$/i.test((n.textContent || '').trim()));

    out.push({
      text: textEl ? textEl.innerText : '',
      // whole seconds, matching what the old <time datetime> gave (and the CSVs hold)
      timestamp: new Date(Math.floor(Number((BigInt(id) >> 22n) + EPOCH) / 1000) * 1000).toISOString(),
      tweetUrl: `https://x.com/${handle}/status/${id}`,
      hasImages: imageUrls.length > 0,
      imageUrls,
      hasVideo: post.querySelector('video, img[src*="video_thumb"]') !== null,
      isRetweet: /\breposted\b/i.test(labelText),
      isAd,
      section,
      tweetHandle: handle.toLowerCase(),
      handleDisplay: `@${handle}`,
      displayName: nameEl ? nameEl.textContent.trim() : '',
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

// Present once a profile page has rendered its header, in either layout
// (every profile shows a "Joined <month year>" item).
const PROFILE_READY_SELECTOR = '[data-testid="primaryColumn"], svg[data-icon="icon-calendar"]';

// Runs in the page on x.com/<handle>: follower count as displayed ("25.2K")
// and the profile's location, or null. Old layout: followers link +
// UserLocation testid. New layout: "25.2K Followers" text + the header item
// whose icon is icon-location-pin.
function extractProfileHeader() {
  const followerLink = document.querySelector('a[href$="/verified_followers"], a[href$="/followers"]');
  let followers = followerLink ? followerLink.innerText.trim().split(/\s+/)[0] : '';
  if (!followers) {
    const m = (document.body.innerText || '').match(/([\d,.]+[KMB]?)\s+Followers\b/i);
    followers = m ? m[1] : 'unknown';
  }
  const oldLoc = document.querySelector('[data-testid="UserProfileHeader_Items"] [data-testid="UserLocation"]');
  const pin = document.querySelector('svg[data-icon="icon-location-pin"]');
  const newLoc = pin ? pin.parentElement : null;
  const locEl = oldLoc || newLoc;
  const location = locEl ? (locEl.innerText || locEl.textContent || '').trim() || null : null;
  return { followers, location };
}

function snowflakeToDate(id) {
  return new Date(Number((BigInt(id) >> 22n) + TWITTER_EPOCH_MS));
}

module.exports = {
  LOGGED_IN_SELECTOR,
  TIMELINE_ITEM_SELECTOR,
  PROFILE_READY_SELECTOR,
  extractTimelineTweets,
  extractProfileHeader,
  scrollToLastTimelineItem,
  snowflakeToDate,
};
