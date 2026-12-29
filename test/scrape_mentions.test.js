// The X mention search, against hand-written snippets of X's search page
// (markup as of 2026-12-29) - no saved pages, no network. Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { readSearchPosts, expandSearchPosts } = require('../mentions_dom');
const { NAME_PATTERNS } = require('../mentions_store');
const {
  planLatest, planPopular, planGap, howItNamesUs, toMention, walkSearch, applyWalk, applyLatest, applyPopular,
} = require('../scrape_mentions');

const HOUR = 3600 * 1000;
const NOW = Date.parse('2026-12-29T08:00:00.000Z');
const ID = '2137814145001279990'; // 2026-12-29T07:33:55Z
const PATTERNS = NAME_PATTERNS.map((re) => [re.source, re.flags]);

let browser;
let page;
test.before(async () => {
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage();
  await page.route('**/*', (r) => r.abort());
});
test.after(async () => { await browser.close(); });

const row = (i, { handle = 'someone', id = ID, name = 'Some One', body = '', above = '', stats = '', extra = '' }) => `
  <li data-index="${i}">${above}
    <div role="article" data-href="/${handle}/status/${id}">
      <a href="/${handle}/status/${id}"></a>
      <article role="none">
        <a href="/${handle}"><img alt=""></a>
        <a href="/${handle}"><div dir="auto">${name}</div></a><a href="/${handle}"><span dir="ltr">@${handle}</span></a>
        <a href="/${handle}/status/${id}">11m</a>
        ${body}${extra}
        ${stats === null ? '<div><button aria-label="0 Likes. Like"></button></div>'
    : `<div role="group" aria-label="${stats}"><button aria-label="Like"></button></div>`}
      </article>
    </div>
  </li>`;
const words = (text, { lang = 'en', cut = '' } = {}) => `<div dir="auto"${lang ? ` lang="${lang}"` : ''}><span>${text}</span>${cut ? `<button type="button" onclick="this.parentElement.innerHTML='<span>${cut}</span>'">Show more</button>` : ''}</div>`;

async function read(rows) {
  await page.setContent(`<ul>${rows.join('')}</ul>`);
  return page.evaluate(readSearchPosts);
}

test('a plain result: who, when, text and the counts above 0', async () => {
  const [r] = await read([row(0, { handle: 'SamMobiles', name: 'SamMobile - Samsung news!', body: words('TrendForce expects\n\nmore HBM'), stats: '1 reply, 1,206 likes, 1 bookmark' })]);
  assert.deepEqual(toMention(r), {
    url: `https://x.com/SamMobiles/status/${ID}`,
    posted_at: r.postedAt,
    author: 'SamMobile - Samsung news!',
    handle: 'SamMobiles',
    author_url: 'https://x.com/SamMobiles',
    text: 'TrendForce expects\n\nmore HBM',
    lang: 'en',
    translated_from: '',
    how: 'text',
    likes: 1206,
    reposts: 0,
    comments: 1,
  });
  assert.equal(r.postedAt.slice(0, 16), '2026-12-29T07:33');
});

test('counts: short forms, reposts, and no label at all meaning zero', async () => {
  const [a, b] = await read([
    row(0, { body: words('TrendForce'), stats: '3 replies, 1.2K reposts, 2M likes, 69375 views' }),
    row(1, { id: '2137814145001279991', body: words('TrendForce'), stats: null }),
  ]);
  assert.deepEqual([a.comments, a.reposts, a.likes, a.hasStats], [3, 1200, 2000000, true]);
  assert.deepEqual([b.comments, b.reposts, b.likes, b.hasStats], [0, 0, 0, false]);
});

test('counts of a video post are not taken from its player', async () => {
  const player = '<div role="group" aria-label="Video player, 2 likes hidden"><button aria-label="Play"></button></div>';
  const [v] = await read([row(0, { body: words('TrendForce') + player, stats: '1 repost, 12 likes' })]);
  assert.deepEqual([v.likes, v.reposts], [12, 1]);
});

test('a translated post has no lang attribute; its text and original language are read', async () => {
  const [r] = await read([row(0, {
    body: `<div><div><span>Translated from Japanese</span><button>Show original</button></div></div>${words('TrendForce’s updated report', { lang: '' })}`,
  })]);
  assert.equal(r.text, 'TrendForce’s updated report');
  assert.equal(r.translatedFrom, 'Japanese');
  assert.equal(toMention(r).translated_from, 'Japanese');
});

test('an Article has no text of its own: its title stands in, and the match is marked as inside it', async () => {
  const [r] = await read([row(0, {
    handle: 'QS_199',
    body: `<div><a href="/QS_199/status/${ID}"><div><span>Article</span><div dir="auto">What Apple is worth</div><div dir="auto">Free cash flow…</div></div></a></div>`,
  })]);
  assert.equal(r.text, '');
  const m = toMention(r);
  assert.equal(m.how, 'article');
  assert.equal(m.text, 'What Apple is worth\nFree cash flow…');
});

test('named only in a link card, by quoting our post, or by replying to us', async () => {
  const rows = await read([
    row(0, { id: '1000000000000000001', body: words('Worth a read'), extra: '<a href="https://t.co/x"><div dir="auto">DRAM outlook</div></a><a href="https://t.co/x"><div>From trendforce.com</div></a>' }),
    row(1, { id: '1000000000000000002', body: words('This.'), extra: '<div data-href="/TrendForce/status/5"><div dir="auto" lang="en">TrendForce: DRAM up</div></div>' }),
    row(2, { id: '1000000000000000003', body: `<div><span>Replying to</span> <a href="/TrendForce"><span>@TrendForce</span></a></div>${words('thanks!')}` }),
    row(3, { id: '1000000000000000004', body: words('This.'), extra: '<div data-href="/other/status/6"><div dir="auto" lang="en">TrendForce: DRAM up</div></div>' }),
  ]);
  assert.deepEqual(rows.map(howItNamesUs), ['link', 'quote', 'reply', null]);
  assert.equal(rows[1].text, 'This.', 'a quoted post is not the author’s own words');
});

test('left out: our own accounts, ads, account-name matches, and posts X adds after the results', async () => {
  const rows = await read([
    row(0, { handle: 'trendforce', body: words('TrendForce report') }),
    row(1, { handle: 'technews_tw', body: words('集邦科技') }),
    row(2, { id: '1000000000000000005', body: words('TrendForce course'), extra: '<div><span>Ad from example.com</span></div>' }),
    row(3, { handle: 'TrendForceFan', name: 'TrendForce fan', body: words('good morning') }),
    row(4, { id: '1000000000000000006', body: words('情報収集、邦人対応', { lang: 'ja' }) }),
    '<li data-index="5"><h2>Who to follow</h2><a href="/x">x</a></li>',
    row(6, { id: '1000000000000000007', above: '<h2>Discover more</h2>', body: words('TrendForce in passing') }),
  ]);
  assert.equal(rows.length, 6);
  assert.deepEqual(rows.map(toMention), [null, null, null, null, null, null]);
});

test('expanding: only a cut post that does not name us yet, and never twice', async () => {
  await page.setContent(`<ul>${[
    row(0, { id: '1000000000000000011', body: words('TrendForce says a lot', { cut: 'TrendForce says a lot and more' }) }),
    row(1, { id: '1000000000000000012', body: words('A long story', { cut: 'A long story that ends with 集邦 data' }) }),
  ].join('')}</ul>`);
  assert.equal(await page.evaluate(expandSearchPosts, PATTERNS), 1);
  assert.equal(await page.evaluate(expandSearchPosts, PATTERNS), 0);
  const [a, b] = await page.evaluate(readSearchPosts);
  assert.equal(a.text, 'TrendForce says a lot', 'the button caption is not part of the text');
  assert.equal(b.text, 'A long story that ends with 集邦 data');
  assert.equal(toMention(a).text, 'TrendForce says a lot…', 'saved without its end, and says so');
  assert.equal(toMention(b).text, 'A long story that ends with 集邦 data');
});

test('a post translated from Chinese is switched back to the original; other languages stay translated', async () => {
  const translated = (id, language) => row(0, {
    id, body: `<div><span>Translated from ${language}</span><button onclick="document.body.dataset.clicked=(document.body.dataset.clicked||'')+'${language};'"><span>Show original</span></button></div>${words('TrendForce', { lang: '' })}`,
  });
  await page.setContent(`<ul>${translated('1000000000000000021', 'Chinese')}${translated('1000000000000000022', 'Korean')}</ul>`);
  assert.equal(await page.evaluate(expandSearchPosts, PATTERNS), 1);
  assert.equal(await page.evaluate(() => document.body.dataset.clicked), 'Chinese;');
});

test('plan: first run reads 32 hours, later ones back to the last run, --since overrides', () => {
  const first = planLatest([], NOW);
  assert.equal(first.targetMs, NOW - 32 * HOUR);
  assert.match(first.query, /-from:TrendForce -from:technews_tw since:2026-12-27$/);
  const later = planLatest([['2026-12-28T00:00:00.000Z', '2026-12-29T04:40:00.000Z']], NOW);
  assert.equal(later.targetMs, Date.parse('2026-12-29T04:40:00.000Z'));
  assert.match(later.query, /since:2026-12-28$/, 'half a day of slack, so an older post shows it has caught up');
  assert.equal(planLatest([], NOW, 5).targetMs, 5);
});

test('plan: the likes search runs once a day, a month back the first time', () => {
  assert.match(planPopular({}, NOW).query, /min_faves:50 since:2026-11-29$/);
  assert.equal(planPopular({ last_popular: '2026-12-29T01:00:00.000Z' }, NOW), null);
  assert.match(planPopular({ last_popular: '2026-12-28T08:00:00.000Z' }, NOW).query, /min_faves:10 since:2026-12-26$/);
  // the Mac was off for a week: reach back to the last one
  assert.match(planPopular({ last_popular: '2026-12-22T08:00:00.000Z' }, NOW).query, /since:2026-12-22$/);
});

const walked = (stopped, oldest, rows = []) => ({ startedMs: NOW, stopped, oldestMs: oldest && Date.parse(oldest), rows });

test('coverage only claims what was read', () => {
  const store = { platform: 'X', coverage: [['2026-12-28T00:00:00.000Z', '2026-12-28T20:00:00.000Z']], posts: [] };
  const target = Date.parse('2026-12-28T20:00:00.000Z');
  assert.deepEqual(applyLatest(store, walked('caught up', '2026-12-28T19:00:00.000Z'), target).coverage,
    [['2026-12-28T00:00:00.000Z', '2026-12-29T08:00:00.000Z']]);
  assert.deepEqual(applyLatest(store, walked('scroll limit', '2026-12-29T02:00:00.000Z'), target).coverage,
    [['2026-12-28T00:00:00.000Z', '2026-12-28T20:00:00.000Z'], ['2026-12-29T02:00:00.000Z', '2026-12-29T08:00:00.000Z']]);
  assert.equal(applyLatest(store, walked('end of results', '2026-12-29T02:00:00.000Z'), target).coverage.length, 2);
});

test('plan: a stretch no run got to is searched on its own, the newest first, for a week', () => {
  const c = [['2026-12-20T00:00:00.000Z', '2026-12-23T00:00:00.000Z'], ['2026-12-24T00:00:00.000Z', '2026-12-26T10:00:00.000Z'],
    ['2026-12-28T00:00:00.000Z', '2026-12-29T04:40:00.000Z']];
  const gap = planGap(c, NOW);
  assert.deepEqual([gap.targetMs, gap.endMs], [Date.parse('2026-12-26T10:00:00Z'), Date.parse('2026-12-28T00:00:00Z')]);
  assert.ok(gap.query.endsWith(` since_time:${Date.parse('2026-12-25T22:00:00Z') / 1000} until_time:${Date.parse('2026-12-28T00:01:00Z') / 1000}`), gap.query);
  assert.equal(planGap(c.slice(2), NOW), null);
  assert.equal(planGap(c, NOW + 7 * 24 * HOUR), null, 'after a week it is left as it is');
  // read to the end: the gap closes. Read half-way: the rest is next time's gap.
  const store = { coverage: c, posts: [] };
  assert.equal(applyWalk(store, walked('caught up', '2026-12-26T08:00:00.000Z'), gap.targetMs, gap.endMs).coverage.length, 2);
  const half = applyWalk(store, walked('scroll limit', '2026-12-27T06:00:00.000Z'), gap.targetMs, gap.endMs).coverage;
  assert.deepEqual([planGap(half, NOW).targetMs, planGap(half, NOW).endMs], [gap.targetMs, Date.parse('2026-12-27T06:00:00Z')]);
});

test('the likes search adds posts but never claims coverage', () => {
  const store = { platform: 'X', coverage: [], posts: [], last_checked: 'before' };
  const next = applyPopular(store, walked('caught up', '2026-12-01T00:00:00.000Z', [{
    id: ID, handle: 'a', author: 'A', postedAt: '2026-12-29T07:33:55.000Z', text: 'TrendForce', lang: 'en', translatedFrom: '', article: '',
    linkText: '', replyingTo: '', quoteHandle: '', likes: 60, reposts: 0, comments: 0, isAd: false, section: 0,
  }]));
  assert.equal(next.posts.length, 1);
  assert.deepEqual(next.coverage, []);
  assert.equal(next.last_checked, 'before');
  assert.equal(next.last_popular, new Date(NOW).toISOString());
});

// --- walking a whole search, on a stand-in for x.com that loads 6 posts at a time ---
const EPOCH = 1288834974657n;
const idAt = (ms) => String((BigInt(ms) - EPOCH) << 22n);
const tenMinutesApart = (n, body = words('TrendForce says')) => Array.from({ length: n }, (_, i) => row(i, { id: idAt(NOW - i * 600000), body }));
const NAV = '<nav><a href="/notifications">Notifications</a></nav>';

async function walk(rows, plan, { nav = NAV, note = '' } = {}) {
  await page.route('https://x.com/search**', (r) => r.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: `<style>li{height:300px}</style>${nav}${note}<ul></ul><script>
      const rows = ${JSON.stringify(rows).replace(/</g, '\\u003c')}; let shown = 0;
      const more = () => { document.querySelector('ul').insertAdjacentHTML('beforeend', rows.slice(shown, shown += 6).join('')); };
      more(); addEventListener('scroll', more);</script>`,
  }));
  try {
    return await walkSearch(page, { query: 'q', ...plan }, { pauseMs: () => 40, loadMs: 600 });
  } finally {
    await page.unroute('https://x.com/search**');
  }
}

test('walk: reads back to the target and stops there', async () => {
  const w = await walk(tenMinutesApart(60), { targetMs: NOW - 2 * HOUR });
  assert.equal(w.stopped, 'caught up');
  assert.ok(w.rows.length >= 14 && w.rows.length <= 24, `${w.rows.length} posts read, 60 there`);
  assert.ok(w.oldestMs <= NOW - 2 * HOUR);
});

test('walk: stops at the scroll limit, and at the end of the results', async () => {
  const limited = await walk(tenMinutesApart(60), { targetMs: NOW - 9 * HOUR, maxScrolls: 3 });
  assert.equal(limited.stopped, 'scroll limit');
  assert.equal(limited.oldestMs, NOW - 17 * 600000);
  const ended = await walk(tenMinutesApart(10), { targetMs: NOW - 9 * HOUR });
  assert.equal(ended.stopped, 'end of results');
  assert.equal(ended.rows.length, 10);
});

test('walk: one stray old post at the top does not end it', async () => {
  const stray = row(99, { id: idAt(NOW - 48 * HOUR), body: words('TrendForce, pinned') });
  const w = await walk([stray, ...tenMinutesApart(30)], { targetMs: NOW - 3 * HOUR });
  assert.ok(w.rows.length >= 20, `${w.rows.length} posts read`);
});

test('walk: an empty search, a logged-out page and a changed layout are errors, not "nobody mentioned us"', async () => {
  await assert.rejects(walk([], { targetMs: NOW - HOUR }, { note: '<p>No results for q</p>' }), /showed no posts.*No results for q/);
  await assert.rejects(walk([], { targetMs: NOW - HOUR }, { nav: '' }), /not logged in/);
  await assert.rejects(walk(tenMinutesApart(20, '<div class="new">TrendForce says</div>'), { targetMs: NOW - HOUR }), /only 0 of \d+ results name TrendForce/);
});
