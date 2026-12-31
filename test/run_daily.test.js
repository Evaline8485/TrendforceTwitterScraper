// The launchd entry point, with every step replaced by a stand-in that writes
// down when it was called. Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.join(__dirname, '..');

// node prints READS_1 the first time it is asked for accounts and READS_2 the
// second time; the clock says 00 until the wait is over, then 09.
const STAND_INS = `
say() { echo "$*" >> "$EVENTS"; }
npm() { say "npm $2"; [ "$2" != login ] || sleep 0.3; }
node() {
  say "node $*"
  [ "$1" = scrape_accounts.js ] || return 0
  n=$(grep -c '^node scrape_accounts.js' "$EVENTS"); reads="READS_$n"; code="EXIT_$n"
  printf '%s\\n' "\${!reads}"; return "\${!code:-0}"
}
date() { if [ "$1" = "+%H" ]; then grep -q '^wait' "$EVENTS" 2>/dev/null && echo 09 || echo 00; else command date "$@"; fi; }
caffeinate() { say "caffeinate"; }
sudo() { return 1; }
nohup() { say "nohup"; }
export -f say npm node date caffeinate sudo nohup
exec /bin/bash "$0"`;

function daily(t, env = {}, { dash = true } = {}) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'x-daily-'));
  t.after(() => fs.rmSync(top, { recursive: true, force: true }));
  const events = path.join(top, 'events.log');
  for (const d of ['x', 'TrendForceDash']) fs.mkdirSync(path.join(top, d));
  fs.copyFileSync(path.join(REPO, 'run_daily.sh'), path.join(top, 'x', 'run_daily.sh'));
  fs.writeFileSync(path.join(top, 'x', 'publish.sh'), 'say publish');
  fs.writeFileSync(path.join(top, 'x', 'alert.sh'), 'say "alert $2"');
  if (dash) fs.writeFileSync(path.join(top, 'TrendForceDash', 'wait_until_awake.py'), 'import os, sys\nopen(os.environ["EVENTS"], "a").write(f"wait {sys.argv[1]}\\n")\n');
  const { stdout, status } = spawnSync('/bin/bash', ['-c', STAND_INS, path.join(top, 'x', 'run_daily.sh')],
    { encoding: 'utf8', env: { ...process.env, EVENTS: events, ...env } });
  assert.equal(status, 0);
  const all = fs.readFileSync(events, 'utf8').trim().split('\n');
  return { stdout, all, steps: all.filter((e) => !['caffeinate', 'nohup'].includes(e)) };
}
const alerts = (steps) => steps.filter((e) => e.startsWith('alert'));

test('waits until the Mac is awake, reads every account once, publishes', (t) => {
  const { steps, stdout } = daily(t);
  assert.deepEqual(steps.slice(0, 4), ['wait x.com', 'npm login', 'node scrape_accounts.js', 'npm scrape:watchlist']);
  assert.equal(steps.filter((e) => e.startsWith('node scrape_accounts.js')).length, 1);
  assert.equal(steps.at(-1), 'publish');
  assert.deepEqual(alerts(steps), []);
  // TrendForceDash/catchup_missed_runs.py goes by these two lines
  assert.match(stdout, /^\[[-\d]{10} [:\d]{8}\] Starting daily run/m);
  assert.match(stdout, /^\[[-\d]{10} [:\d]{8}\] Daily run complete/m);
});

test('the 00:30 run that had to wait until morning is still the 00:30 run', (t) => {
  const { steps } = daily(t);
  for (const step of ['wait x.com', 'npm scrape:watchlist', 'npm scrape:competitors']) assert.ok(steps.includes(step), step);
});

test('the Mac may fall asleep while it waits, not while it reads', (t) => {
  const { all } = daily(t);
  assert.equal(all[0], 'wait x.com');
  assert.ok(all.includes('caffeinate') && all.indexOf('caffeinate') < all.indexOf('node scrape_accounts.js'), all.join(' | '));
});

test('accounts that could not be read get one more try, and only those', (t) => {
  const { steps } = daily(t, { READS_1: 'Not read: @TrendForce @one', EXIT_1: '1' });
  const i = steps.indexOf('node scrape_accounts.js');
  assert.deepEqual(steps.slice(i + 1, i + 4), ['wait x.com', 'node scrape_accounts.js @TrendForce @one', 'npm scrape:watchlist']);
  assert.deepEqual(alerts(steps), []);
});

test('still not read: says which', (t) => {
  const { steps } = daily(t, { READS_1: 'Not read: @TrendForce @one', EXIT_1: '1', READS_2: 'Not read: @one', EXIT_2: '1' });
  assert.deepEqual(alerts(steps), ['alert Steps that failed: X accounts not read: @one. Check cron.log.']);
});

test('it broke off without saying which: not again, some may have been read', (t) => {
  const { steps } = daily(t, { READS_1: '@TrendForce: scraping recent tweets...', EXIT_1: '137' });
  assert.equal(steps.filter((e) => e.startsWith('node scrape_accounts.js')).length, 1);
  assert.deepEqual(alerts(steps), ['alert Steps that failed: X accounts not read: unknown - the scraper broke off. Check cron.log.']);
});

test('counts that all read as 0 are still reported', (t) => {
  const { steps } = daily(t, { READS_1: '  [!] No likes, reposts or replies on any of the 60 posts read' });
  assert.deepEqual(alerts(steps), ['alert Steps that failed: X likes and reposts all read as 0. Check cron.log.']);
});

test('without TrendForceDash next to it, it just runs', (t) => {
  const { steps } = daily(t, {}, { dash: false });
  assert.deepEqual(steps.slice(0, 2), ['npm login', 'node scrape_accounts.js']);
});
