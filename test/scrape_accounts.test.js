// Which accounts scrape_accounts.js says it could not read. The real script,
// in a folder of its own with a pretend browser - no X, no csv/ of ours.
// Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.join(__dirname, '..');
const FILES = ['scrape_accounts.js', 'tz_util.js', 'x_dom.js', 'post_counts.js'];
const PRETEND_BROWSER = `
const unreachable = (process.env.UNREACHABLE || '').split(' ');
const loggedIn = process.env.LOGGED_IN !== 'no';
const page = {
  goto: async (url) => { if (unreachable.includes(url)) throw new Error('page.goto: Timeout 30000ms exceeded.'); },
  evaluate: async (fn) => (fn.name === 'extractTimelineTweets' ? [] : null),
  waitForSelector: async () => { if (!loggedIn) throw new Error('page.waitForSelector: Timeout 15000ms exceeded.'); return {}; }, waitForTimeout: async () => {}, $: async () => null, reload: async () => {},
  isClosed: () => false, screenshot: async () => {},
};
const context = { newPage: async () => page };
exports.chromium = { launch: async () => ({ newContext: async () => context, close: async () => {}, version: () => '1' }) };`;

function scrape(t, { unreachable = [], handles = [], loggedIn = 'yes' } = {}) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'x-accounts-'));
  t.after(() => fs.rmSync(top, { recursive: true, force: true }));
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(top, file)), { recursive: true });
    fs.writeFileSync(path.join(top, file), text);
  };
  write('TrendForceDash/accounts_config.json', JSON.stringify({ X: { own: ['TrendForce'], competitors: ['one', 'two'] } }));
  write('x/node_modules/playwright/index.js', PRETEND_BROWSER);
  write('x/node_modules/dotenv/index.js', 'exports.config = () => {};');
  for (const f of FILES) fs.copyFileSync(path.join(REPO, f), path.join(top, 'x', f));
  const { status, stdout } = spawnSync(process.execPath, ['scrape_accounts.js', ...handles], {
    cwd: path.join(top, 'x'), encoding: 'utf8', env: { ...process.env, LOGGED_IN: loggedIn, UNREACHABLE: unreachable.map((p) => `https://x.com/${p}`).join(' ') },
  });
  return { status, notRead: (stdout.match(/^Not read: (.*)$/m) || [])[1], stdout };
}

test('all read', (t) => {
  const { status, notRead } = scrape(t);
  assert.equal(status, 0);
  assert.equal(notRead, undefined);
});

test('one page does not open: that account is named, the others are read', (t) => {
  const { status, notRead, stdout } = scrape(t, { unreachable: ['one'] });
  assert.equal(status, 1);
  assert.equal(notRead, '@one');
  assert.match(stdout, /@two: scraping recent tweets/);
});

test('X does not open at all: every account is named', (t) => {
  // On 12 runs in December 2026 this ended as if all was well.
  const { status, notRead } = scrape(t, { unreachable: ['home'] });
  assert.equal(status, 1);
  assert.equal(notRead, '@TrendForce @one @two');
});

test('not logged in: every account is named', (t) => {
  const { status, notRead, stdout } = scrape(t, { loggedIn: 'no' });
  assert.equal(status, 1);
  assert.equal(notRead, '@TrendForce @one @two');
  assert.doesNotMatch(stdout, /scraping recent tweets/);
});

test('only the accounts asked for', (t) => {
  assert.equal(scrape(t, { handles: ['@two'], unreachable: ['one'] }).status, 0);
  assert.equal(scrape(t, { handles: ['@one', '@two'], unreachable: ['one'] }).notRead, '@one');
});
