// Regression tests for x_dom.js against hand-written snippets of X's old
// (data-testid) and new (2026-11-30) markup - no saved pages, no network.
// Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const xdom = require('../x_dom');

let browser;
let page;
test.before(async () => {
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage();
  await page.route('**/*', (r) => r.abort());
});
test.after(async () => { await browser.close(); });

const row = (i, { handle, id, name, text, stats, media = '', label = '', extra = '' }) => `
  <li data-index="${i}">${label}
    <div role="link" data-href="/${handle}/status/${id}">
      <article>
        <a href="/${handle}"><img alt="@${handle}"></a>
        <a href="/${handle}"><div dir="auto">${name}</div></a> <span>@${handle}</span>
        <div dir="auto" lang="en">${text}</div>${media}${extra}
        <div aria-label="${stats}"></div>
      </article>
    </div>
  </li>`;

const NEW_PAGE = `<ul>
  ${row(0, { handle: 'nvidianewsroom', id: '2127486983433814464', name: 'NVIDIA Newsroom', text: 'Expanding AI infrastructure in Israel.',
    stats: '43 replies, 154 reposts, 1160 likes, 90 bookmarks, 69375 views',
    media: '<img src="https://pbs.twimg.com/media/HYZa?format=jpg&name=large">' })}
  <li data-index="1"><h2>Who to follow</h2><a href="/someone">x</a></li>
  ${row(2, { handle: 'Supermicro', id: '2120302629293048008', name: 'Supermicro', text: 'Enterprise AI', stats: '11 replies, 12 reposts, 133 likes, 24 bookmarks, 1945020 views',
    extra: '<span>Ad from supermicro.com</span>' })}
  ${row(3, { handle: 'MTSlive', id: '2127594082021351663', name: 'MTS', text: 'Quoting a post',
    stats: '1 reply, 2 reposts, 3 likes, 0 bookmarks, 1,234 views',
    media: '<img src="https://pbs.twimg.com/amplify_video_thumb/1/img/x.jpg">',
    extra: '<div data-href="/other/status/1"><div dir="auto" lang="en">quoted text</div></div>' })}
  ${row(4, { handle: 'trendforce', id: '2127612564863598734', name: 'TrendForce', text: 'Beyond DRAM', stats: '0 replies, 1 repost, 4 likes, 0 bookmarks, 900 views',
    label: '<h2>Discover more</h2>' })}
  ${row(5, { handle: 'reposter', id: '2127612564863598735', name: 'Name reposted things', text: 'Ad', stats: '0 replies, 0 reposts, 1 like, 0 bookmarks, 10 views' })}
  ${row(6, { handle: 'someone', id: '2127612564863598736', name: 'Someone', text: 'A repost', stats: '0 replies, 0 reposts, 1 like, 0 bookmarks, 10 views',
    label: '<span>Someone Else reposted</span>' })}
  </ul>
  <nav><a href="/notifications">Notifications</a></nav>
  <div><div><svg data-icon="icon-location-pin"></svg><span>Taipei City, Taiwan</span></div>
  <div><svg data-icon="icon-calendar"></svg>Joined October 2010</div></div>
  <span>25.2K Followers</span>`;

test('new layout: posts, exact counts, time from the status id', async () => {
  await page.setContent(NEW_PAGE);
  const tweets = await page.evaluate(xdom.extractTimelineTweets);
  assert.equal(tweets.length, 6); // "Who to follow" row skipped
  const [nv, ad, quote, discover, plain, repost] = tweets;
  assert.equal(nv.tweetUrl, 'https://x.com/nvidianewsroom/status/2127486983433814464');
  assert.equal(nv.timestamp, '2026-11-30T19:36:38.000Z');
  assert.deepEqual([nv.replies, nv.retweets, nv.likes, nv.views], ['43', '154', '1160', '69375']);
  assert.equal(nv.text, 'Expanding AI infrastructure in Israel.');
  assert.equal(nv.displayName, 'NVIDIA Newsroom');
  assert.equal(nv.handleDisplay, '@nvidianewsroom');
  assert.equal(nv.tweetHandle, 'nvidianewsroom');
  assert.equal(nv.hasImages, true);
  assert.equal(nv.isAd, false);
  assert.equal(ad.isAd, true);
  assert.equal(quote.hasVideo, true);
  assert.equal(quote.text, 'Quoting a post'); // not the quoted post's text
  assert.equal(quote.views, '1234');
  // heading-only "Who to follow" row doesn't start a section; "Discover more" does
  assert.deepEqual(tweets.map((t) => t.section), [0, 0, 0, 1, 1, 1]);
  assert.equal(discover.handleDisplay, '@trendforce');
  // a display name containing "reposted" / post text "Ad" are not labels
  assert.equal(plain.isRetweet, false);
  assert.equal(plain.isAd, false);
  assert.equal(repost.isRetweet, true);
});

// Since 2026-12-09..15 the label lists only the counts above 0, and no views.
test('counts: any of them can be missing from the label, or all of them', async () => {
  const post = (i, stats, more = {}) => row(i, { handle: 'a', id: `212748698343381446${i}`, name: 'A', text: 'x', stats, ...more });
  await page.setContent(`<ul>
    ${post(0, '1 reply, 6 likes, 1 bookmark')}
    ${post(1, '1 repost')}
    ${post(2, '1.2K reposts, 3,401 likes, 2M views')}
    ${post(3, '', { extra: '<button aria-label="0 Likes. Like"></button>' })}
    ${post(4, '10 likes', { extra: '<div role="group" aria-label="Video player, 2 views of the chip"><button aria-label="Play"></button></div>' })}
    ${post(5, '7 likes', { extra: '<div data-href="/other/status/1"><div aria-label="99 replies, 99 likes"></div></div>' })}
    </ul>`);
  const tweets = await page.evaluate(xdom.extractTimelineTweets);
  assert.deepEqual(tweets.map((t) => [t.replies, t.retweets, t.likes]), [
    ['1', '0', '6'], ['0', '1', '0'], ['0', '1200', '3401'], ['0', '0', '0'], ['0', '0', '10'], ['0', '0', '7'],
  ]);
  assert.equal(tweets[2].views, '2000000');
});

test('new layout: logged-in marker and profile header', async () => {
  await page.setContent(NEW_PAGE);
  assert.ok(await page.$(xdom.LOGGED_IN_SELECTOR));
  assert.ok(await page.$(xdom.PROFILE_READY_SELECTOR));
  assert.deepEqual(await page.evaluate(xdom.extractProfileHeader), { followers: '25.2K', location: 'Taipei City, Taiwan' });
});

test('old layout still parses', async () => {
  await page.setContent(`
    <div data-testid="primaryColumn"></div>
    <div data-testid="SideNav_AccountSwitcher_Button"></div>
    <a href="/Old/followers">1,234 Followers</a>
    <div data-testid="UserProfileHeader_Items"><span data-testid="UserLocation">Seoul</span></div>
    <div data-testid="tweet">
      <div data-testid="User-Name"><a>Old Name</a><a>@Old</a></div>
      <a href="/Old/status/1"><time datetime="2026-11-01T00:00:00.000Z"></time></a>
      <div data-testid="tweetText">hello</div>
      <div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/x.jpg"></div>
      <div data-testid="like"><span><span>5</span></span></div>
    </div>`);
  const [t] = await page.evaluate(xdom.extractTimelineTweets);
  assert.equal(t.text, 'hello');
  assert.equal(t.likes, '5');
  assert.equal(t.handleDisplay, '@Old');
  assert.equal(t.displayName, 'Old Name');
  assert.deepEqual(t.imageUrls, ['https://pbs.twimg.com/media/x.jpg']);
  assert.ok(await page.$(xdom.LOGGED_IN_SELECTOR));
  assert.deepEqual(await page.evaluate(xdom.extractProfileHeader), { followers: '1,234', location: 'Seoul' });
});

test('snowflakeToDate', () => {
  assert.equal(xdom.snowflakeToDate('2124865060397019480').toISOString(), '2026-11-23T13:58:03.139Z');
});
