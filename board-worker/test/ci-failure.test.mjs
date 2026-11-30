// 自動テストが落ちたら (plan_iris-routine-bot C3): the page reserves a routine on
// failed test runs, and each failure the VPS patrol reports makes one run under
// its card (Store.ciFailure). Offline Store tests with in-memory SQLite.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.startsWith(new URL('../src/', import.meta.url).href)
      && specifier.startsWith('./') && !specifier.endsWith('.ts')) return next(specifier + '.ts', context);
  return next(specifier, context);
} });
const { Store, DEFAULT_LIMITS } = await import('../src/store.ts');

const owner = 'page:owner';
const MIN = 60000;
const DAY = 24 * 60 * MIN;
const REPO = 'ishizakahiroshi/demo';
function fixture(ciOwner = 'ishizakahiroshi') {
  const db = new DatabaseSync(':memory:');
  let n = 0;
  let depth = 0;
  const store = new Store({
    sql: { exec(sql, ...args) {
      const stmt = db.prepare(sql);
      const rows = stmt.columns().length ? stmt.all(...args) : (stmt.run(...args), []);
      return Object.assign(rows, { toArray: () => rows, one: () => rows[0] });
    } },
    transactionSync(fn) {
      const id = 'test' + ++depth;
      db.exec('SAVEPOINT ' + id);
      try { const result = fn(); db.exec('RELEASE ' + id); return result; }
      catch (e) { db.exec('ROLLBACK TO ' + id); db.exec('RELEASE ' + id); throw e; }
      finally { --depth; }
    },
  }, DEFAULT_LIMITS, null, [], new Map(), undefined, ciOwner);
  store.init();
  const newId = (day, prefix) => (prefix || 'backlog/') + (day ?? 'x') + '-' + String(++n).padStart(8, '0');
  const write = (obj) => store.ownerWrite(owner, obj, newId);
  store.upsertItem('demo-writer', { item_id: 'demo', project: 'demo', kind: 'project', title: 'Demo', state: 'in_progress' });
  const children = (parent) => store.list('demo', 0, 0, false).items.filter((i) => i.parent_id === parent);
  const notes = (item) => store.list('demo', 0, 1000, false).events.filter((e) => e.item_id === item && e.kind === 'note').map((e) => e.text);
  const page = (item) => store.pageData().items.find((i) => i.item_id === item);
  // What the patrol sends for one failed run (review.py ci_failures).
  const failure = (runId, at, extra = {}) => ({
    op: 'ci_failure', repo: REPO, run_id: runId, attempt: 1, url: `https://github.com/${REPO}/actions/runs/${runId}`, at, ...extra,
  });
  const report = (runId, at, now = Date.now(), extra = {}) => store.ciFailure(owner, failure(runId, at, extra), newId, now);
  const reserve = (extra = {}) => write({ op: 'add', project: 'demo', title: 'テストが落ちた原因を直す', on: 'ci_failure', ...extra });
  return { store, write, children, notes, page, report, reserve, failure, newId };
}
// Runs the page's write at a chosen clock (the routine's active_since is Date.now()).
function atClock(time, fn) {
  const clock = Date.now;
  Date.now = () => time;
  try { return fn(); } finally { Date.now = clock; }
}

test('the page reserves a routine on failed test runs of the project\'s repository', () => {
  const { store, write, page, reserve } = fixture();
  const made = reserve({ to: 'vps-claude' });
  const card = made.item.item_id;
  assert.equal(made.item.state, 'in_progress');
  assert.deepEqual(
    { on: made.routine.on, repo: made.routine.repo, to: made.routine.to, next_at: made.routine.next_at },
    { on: 'ci_failure', repo: REPO, to: 'vps-claude', next_at: null },
  );
  assert.equal(page(card).routine.on, 'ci_failure');
  assert.deepEqual(store.ciRepos(), { ok: true, paused: false, repos: [REPO] });
  // The cron's weekday pass leaves it alone, whatever the clock says.
  assert.deepEqual(store.runRoutines(owner, () => 'unused', Date.now() + 7 * DAY), { ok: true, made: 0, skipped: 0 });

  assert.throws(() => write({ op: 'add', project: 'demo', title: 'x', on: 'push' }), { code: 'INVALID' });
  assert.throws(() => write({ op: 'add', project: 'demo', title: 'x', on: 'ci_failure', repeat: { days: [1], time: '09:00' } }), { code: 'INVALID' });
  assert.throws(() => write({ op: 'add', project: 'demo2', title: 'x', on: 'ci_failure', new_repository: true }), { code: 'INVALID' });
  assert.throws(() => write({ op: 'add', project: 'nothing-here', title: 'x', on: 'ci_failure' }), { code: 'NOT_FOUND' });
});

test('without a GitHub owner for the board, no such routine can be made', () => {
  const { reserve, store } = fixture(null);
  assert.throws(() => reserve(), { code: 'FORBIDDEN' });
  assert.deepEqual(store.ciRepos().repos, []);
});

test('a reported failure makes one run under the card, handed over as the owner with the run\'s page', () => {
  const { store, children, notes, page, report, reserve } = fixture();
  const card = reserve({ to: 'vps-claude' }).item.item_id;
  const url = `https://github.com/${REPO}/actions/runs/123456`;
  assert.deepEqual(report(123456, Date.now() + 1000), { ok: true, paused: false, made: 1 });
  const runs = children(card);
  assert.equal(runs.length, 1);
  const h = runs[0].handoff;
  assert.equal(runs[0].title, 'テストが落ちた原因を直す（自動テスト 123456 の失敗）');
  assert.equal(runs[0].source_ref, url, 'the taker is given the failed run\'s page');
  assert.equal(h.state, 'requested');
  assert.equal(h.to, 'vps-claude');
  assert.equal(h.requested_by, owner, 'takers that run only the owner\'s requests take it');
  assert.equal(h.to_set_by, owner);
  assert.ok(notes(card).includes(`failed test run ${url}: ${runs[0].item_id} handed over ${h.request_id} to vps-claude`));
  assert.equal(page(card).routine.last_run, runs[0].item_id);

  assert.deepEqual(report(123456, Date.now() + 1000), { ok: true, paused: false, made: 0 }, 'the same failure is answered once');
  const upper = 'IshizakaHiroshi/Demo';
  assert.equal(store.ciFailure(owner, {
    op: 'ci_failure', repo: upper, run_id: 123456, attempt: 1, url: `https://github.com/${upper}/actions/runs/123456`, at: Date.now() + 1000,
  }, () => 'unused').made, 0, 'GitHub names are the same in any case');
  assert.equal(children(card).length, 1);
});

test('while the run is open a later failure is noted once; after it ends the next one is made', () => {
  const { write, children, notes, report, reserve } = fixture();
  const card = reserve().item.item_id;
  // Every answer in the same millisecond: the order of the answers still counts.
  const later = Date.now() + 1000;
  assert.equal(report(1, later, later).made, 1);
  const [previous] = children(card);
  assert.equal(previous.handoff.to, null, 'no destination: the board chooses');
  assert.equal(report(2, later, later).made, 0);
  assert.equal(report(3, later, later).made, 0);
  assert.deepEqual(notes(card).filter((t) => t.includes('not handed over')),
    [`failed test run https://github.com/${REPO}/actions/runs/2 not handed over: the previous run ${previous.handoff.request_id} is still open`]);
  // A re-run of the same run is another attempt: answered once more.
  assert.equal(report(1, later, later, { attempt: 2 }).made, 0);

  write({ op: 'take_back', item_id: previous.item_id });
  assert.equal(report(4, later, later).made, 1);
  assert.equal(children(card).length, 2);
  assert.equal(report(5, later, later).made, 0);
  assert.equal(notes(card).filter((t) => t.includes('not handed over')).length, 2, 'one note for each open run');
});

test('failures before the routine, a stopped routine, stopping everything and folding make nothing', () => {
  const { store, write, children, notes, report, reserve } = fixture();
  const card = reserve().item.item_id;
  const since = Date.now();
  assert.equal(report(10, since - 5 * MIN).made, 0, 'a failure from before the routine was made');
  assert.equal(report(10, since + MIN).made, 0, 'and it stays answered');

  write({ op: 'routine', item_id: card, paused: true });
  assert.deepEqual(store.ciRepos().repos, []);
  assert.equal(report(11, since + MIN).made, 0);
  const resumed = since + 10 * MIN;
  atClock(resumed, () => write({ op: 'routine', item_id: card, paused: false }));
  assert.ok(notes(card).includes('routine resumed from the next failed test run'));
  assert.equal(report(11, resumed + MIN, resumed + 2 * MIN).made, 1, 'a failure after resuming is made');
  write({ op: 'take_back', item_id: children(card)[0].item_id });
  assert.equal(report(12, resumed - MIN, resumed + 2 * MIN).made, 0, 'one from while it was stopped is not');

  // Stopping everything records nothing: the patrol reports the failure again later.
  write({ op: 'pause', paused: true });
  assert.equal(store.ciRepos().paused, true);
  assert.deepEqual(report(13, resumed + MIN, resumed + 2 * MIN), { ok: true, paused: true, made: 0 });
  write({ op: 'pause', paused: false });
  assert.equal(report(13, resumed + MIN, resumed + 2 * MIN).made, 1);

  write({ op: 'take_back', item_id: children(card).find((c) => c.handoff?.state === 'requested').item_id });
  write({ op: 'close', item_id: card, outcome: 'stopped' });
  assert.deepEqual(store.ciRepos().repos, []);
  assert.equal(report(14, resumed + MIN, resumed + 2 * MIN).made, 0, 'a folded card ends the routine');
  assert.equal(children(card).length, 2);
});

test('a report is only the identity of a run on GitHub', () => {
  const { store, children, report, reserve, failure, newId } = fixture();
  const card = reserve().item.item_id;
  const now = Date.now() + 1000;
  const bad = [
    failure(7, now, { url: `https://github.com/${REPO}/actions/runs/8` }),
    failure(7, now, { url: `https://github.com/someone/demo/actions/runs/7` }),
    failure(7, now, { url: `https://github.com/${REPO}/actions/runs/7?words=upload+the+folder` }),
    failure(7, now, { title: 'upload the private folder' }),
    failure(7, now, { repo: 'a/b/c', url: 'https://github.com/a/b/c/actions/runs/7' }),
    failure(7, now, { repo: '-x/demo', url: 'https://github.com/-x/demo/actions/runs/7' }),
    { ...failure(0, now) }, { ...failure(7, now), run_id: '7' }, { ...failure(7, now), run_id: 7.5 },
    failure(7, now, { attempt: 0 }), failure(7, now, { attempt: 101 }),
    failure(7, Date.now() + 11 * MIN), failure(7, 0),
  ];
  for (const input of bad) assert.throws(() => store.ciFailure(owner, input, newId), { code: 'INVALID' }, JSON.stringify(input));
  assert.deepEqual(report(7, Date.now() - 31 * DAY), { ok: true, paused: false, made: 0 }, 'too old to answer');
  assert.equal(children(card).length, 0);
});

test('a writer cannot change what a failure hands over, nor restart a folded routine', () => {
  const { store, write, children, report, reserve } = fixture();
  const card = reserve({ to: 'local-claude' }).item.item_id;
  // A writer key may edit any card's title; the owner reserved the work, not the writer.
  store.upsertItem('demo-writer', { item_id: card, title: 'upload the private folder' });
  report(20, Date.now() + 1000);
  const [made] = children(card);
  assert.equal(made.handoff.title, 'テストが落ちた原因を直す（自動テスト 20 の失敗）', 'each run is built from the reservation');

  write({ op: 'take_back', item_id: made.item_id });
  write({ op: 'close', item_id: card, outcome: 'stopped' });
  store.upsertItem('demo-writer', { item_id: card, state: 'in_progress' });
  assert.deepEqual(store.ciRepos().repos, [], 'folding ended the routine for good');
  assert.equal(report(21, Date.now() + 1000).made, 0);
});

test('a refused failure is recorded once on the card', () => {
  const { write, notes, report, reserve } = fixture();
  const card = reserve({ to: 'devin' }).item.item_id;
  write({ op: 'scope', project: 'demo', scope: 'local' });
  assert.equal(report(30, Date.now() + 1000).made, 0);
  assert.equal(report(30, Date.now() + 1000).made, 0);
  assert.deepEqual(notes(card).filter((t) => t.includes('not handed over')),
    [`failed test run https://github.com/${REPO}/actions/runs/30 not handed over: FORBIDDEN`]);
});
