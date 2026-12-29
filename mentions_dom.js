// Reading X's search results for scrape_mentions.js. Separate from
// x_dom.js's extractTimelineTweets because a mention needs things a tracked
// account's timeline doesn't: the end of a long post, translated posts,
// Articles, and whether TrendForce is named in a link or a quoted post.
//
// Layout (checked 2026-12-29):
//   row        ul > li[data-index]; a row without a [data-href*="/status/"]
//              is a "Who to follow" module
//   text       div[dir="auto"] outside any link. The lang attribute is only
//              there on posts shown in their own language: a post X translated
//              has none, plus a "Translated from Japanese" label
//   long post  cut, with a "Show more" button inside the text block; the click
//              fills in the rest in place
//   Article    no text block; title and first lines sit in a link to the post
//   counts     aria-label="1 reply, 6 likes, 1 bookmark" on the row of buttons:
//              only the ones above 0 are listed, and views are not shown at
//              all. No label at all = every count is 0. Found by its wording,
//              since a video player can have a labelled row of buttons too

// Runs in the page (page.evaluate) - must stay self-contained.
function readSearchPosts() {
  const EPOCH = 1288834974657n;
  const out = [];
  let section = 0; // headed blocks after the results ("Discover more") are not results
  for (const row of document.querySelectorAll('ul > li[data-index]')) {
    const post = row.querySelector('[data-href*="/status/"]');
    if (!post) continue;
    if (row.querySelector('h2')) section++;
    const m = (post.getAttribute('data-href') || '').match(/^\/([^/]+)\/status\/(\d+)/);
    if (!m) continue;
    const [, handle, id] = m;
    const own = (node) => node.closest('[data-href*="/status/"]') === post;
    const all = (selector) => [...post.querySelectorAll(selector)].filter(own);
    // Button captions ("Show more") are not part of the post.
    const words = (node) => [...node.childNodes]
      .filter((n) => n.nodeName !== 'BUTTON')
      .map((n) => n.textContent || '').join('');

    const blocks = all('div[dir="auto"]').filter((n) => !n.closest('a'));
    const card = all(`a[href$="/status/${id}"] div[dir="auto"]`).map((n) => n.textContent.trim()).filter(Boolean);
    const leaves = all('span, div').filter((n) => n.childElementCount === 0);
    const inText = (n) => blocks.some((b) => b.contains(n));
    const translated = leaves.map((n) => (n.textContent || '').trim().match(/^Translated from (.+)$/)).find(Boolean);
    const quote = post.querySelector('[data-href*="/status/"]');
    const quoteHref = quote ? (quote.getAttribute('data-href') || '') : '';
    const nameEl = all(`a[href="/${handle}" i] div[dir="auto"]`)[0];

    const stats = all('[aria-label]').find((n) => n.nodeName !== 'BUTTON'
      && /^\s*[\d.,]+[KMB]?\s+(?:repl(?:y|ies)|reposts?|quotes?|likes?|bookmarks?|views?)\b/i.test(n.getAttribute('aria-label')));
    const label = stats ? stats.getAttribute('aria-label') : '';
    const count = (word) => {
      const hit = label.match(new RegExp(`([\\d,.]+)([KMB]?)\\s+${word}\\b`, 'i'));
      if (!hit) return 0;
      return Math.round(parseFloat(hit[1].replace(/,/g, '')) * ({ K: 1e3, M: 1e6, B: 1e9 }[hit[2].toUpperCase()] || 1));
    };

    out.push({
      id,
      handle,
      author: nameEl ? nameEl.textContent.trim() : '',
      postedAt: new Date(Number((BigInt(id) >> 22n) + EPOCH)).toISOString(),
      text: blocks.map(words).join('\n').trim(),
      lang: (blocks[0] && blocks[0].getAttribute('lang')) || '',
      translatedFrom: translated ? translated[1] : '',
      cut: blocks.some((b) => b.querySelector('button')),
      article: card.join('\n'),
      linkText: all('a[href*="//t.co/"]').filter((n) => !inText(n)).map((n) => n.textContent.trim()).join('\n'),
      replyingTo: leaves.concat(all('a')).filter((n) => !inText(n)).map((n) => (n.textContent || '').trim())
        .filter((t) => /^@\w+$/.test(t) && t.slice(1).toLowerCase() !== handle.toLowerCase()).join(' '),
      quoteHandle: (quoteHref.match(/^\/([^/]+)\//) || [])[1] || '',
      quoteText: quote ? quote.textContent : '',
      likes: count('likes?'),
      reposts: count('reposts?'),
      comments: count('repl(?:y|ies)'),
      hasStats: Boolean(stats),
      isAd: leaves.some((n) => !inText(n) && /^(Ad|Promoted|Ad from \S+)$/i.test((n.textContent || '').trim())),
      section,
    });
  }
  return out;
}

// Runs in the page: opens up the long posts whose visible part does not name
// TrendForce (the name is further down), and switches posts X translated from
// Chinese back to the original. Returns how many buttons it clicked.
function expandSearchPosts(namePatterns) {
  const patterns = namePatterns.map(([source, flags]) => new RegExp(source, flags));
  let clicked = 0;
  for (const row of document.querySelectorAll('ul > li[data-index]')) {
    const post = row.querySelector('[data-href*="/status/"]');
    if (!post) continue;
    const own = (node) => node.closest('[data-href*="/status/"]') === post;
    const blocks = [...post.querySelectorAll('div[dir="auto"]')].filter((n) => own(n) && !n.closest('a'));
    if (!patterns.some((re) => re.test(blocks.map((b) => b.textContent).join('\n')))) {
      for (const button of blocks.flatMap((b) => [...b.querySelectorAll('button')])) { button.click(); clicked++; }
    }
    const label = [...post.querySelectorAll('span')].find((n) => own(n) && n.childElementCount === 0
      && /^Translated from .*Chinese/i.test((n.textContent || '').trim()));
    const back = label && [...label.parentElement.querySelectorAll('button')]
      .find((b) => /original/i.test(b.textContent || ''));
    if (back) { back.click(); clicked++; }
  }
  return clicked;
}

module.exports = { readSearchPosts, expandSearchPosts };
