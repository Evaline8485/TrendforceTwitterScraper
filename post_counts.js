// Likes, reposts, replies and views of posts that are already on file.

const REACTIONS = ['likes', 'retweets', 'replies'];
const UNITS = { K: 1e3, M: 1e6, B: 1e9 };
const MIN_POSTS_TO_JUDGE = 50;

// "1,206", "25.2K", 25 or "" as a number
function countOf(value) {
  const m = String(value ?? '').trim().replace(/,/g, '').match(/^(\d+(?:\.\d+)?)([KMB]?)$/i);
  return m ? Math.round(parseFloat(m[1]) * (UNITS[m[2].toUpperCase()] || 1)) : 0;
}

const hasReactions = (post) => REACTIONS.some((k) => countOf(post[k]) > 0);

/**
 * What to keep when a post on file is seen again. The new counts, except
 * where a 0 means "not shown" rather than none:
 *  - views: X took them out of its lists in December 2026, and every post has
 *    at least one, so a number read before then stays;
 *  - likes, reposts and replies all at 0 on a post that had some: the page
 *    could not be read. That wiped real counts for two weeks that month.
 */
function refreshedCounts(stored, seen) {
  const reactions = !hasReactions(seen) && hasReactions(stored) ? stored : seen;
  return {
    views: (countOf(seen.views) ? seen.views : stored.views) || '0',
    likes: reactions.likes,
    retweets: reactions.retweets,
    replies: reactions.replies,
  };
}

// A whole run in which not one post has a like, repost or reply: X has changed
// its page again. Zeros look like data, so nobody noticed the last time.
const countsLookBroken = (posts) => posts.length >= MIN_POSTS_TO_JUDGE && !posts.some(hasReactions);

module.exports = { countOf, refreshedCounts, countsLookBroken };
