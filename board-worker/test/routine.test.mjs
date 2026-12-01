// 繰り返す仕事: the schedule arithmetic (routine.ts) and the cron pass that makes
// each due run (Store.runRoutines). Offline Store tests with in-memory SQLite.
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
const { Improvements } = await import('../src/improvement.ts');
const { latestSlot, nextSlot, parseRepeat, slotLabel, slotDay } = await import('../src/routine.ts');

const owner = 'page:owner';
const MIN = 60000;
function fixture(capacityRequired = false) {
  const db = new DatabaseSync(':memory:');
  let n = 0;
  let depth = 0;
  const storage = {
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
  };
  const store = new Store(storage, DEFAULT_LIMITS, null, [], new Map(), undefined, null, capacityRequired);
  store.init();
  const newId = (day, prefix) => (prefix || 'backlog/') + (day ?? 'x') + '-' + String(++n).padStart(8, '0');
  const write = (obj) => store.ownerWrite(owner, obj, newId);
  // The page adds work only to a project already on the board: a writer puts the project there.
  store.upsertItem('demo-writer', { item_id: 'demo', project: 'demo', kind: 'project', title: 'Demo', state: 'in_progress' });
  const children = (parent) => store.list('demo', 0, 0, false).items.filter((i) => i.parent_id === parent);
  const notes = (item) => store.list('demo', 0, 1000, false).events.filter((e) => e.item_id === item && e.kind === 'note').map((e) => e.text);
  const page = (item) => store.pageData().items.find((i) => i.item_id === item);
  const run = (now) => store.runRoutines(owner, newId, now);
  return { store, storage, write, children, notes, page, run };
}

test('grouping keeps old source receipts and leaves unknown work untouched', () => {
  const {storage, store} = fixture();
  const inbox = new Improvements(storage,store,()=>{throw Error('unexpected handoff')});
  inbox.init();
  const id='memo-'+crypto.randomUUID();
  const memo={op:'submit',id,rev:0,title:'Original',body:'First request',source:'https://github.com/example/demo/issues/1'};
  inbox.run(false,memo);
  inbox.run(false,{...memo,rev:1,body:'Correction',source:'https://github.com/example/demo/issues/2'});
  const {receipt}=inbox.run(false,{op:'history',id});
  assert.equal(receipt.original_source,memo.source);
  assert.equal(receipt.original_body,memo.body);
  inbox.run(true,{op:'result',id,rev:2,text:'checked'});
  inbox.run(false,{op:'decide',id,rev:2,previousChoice:'未判断',previousReason:'',choice:'やる',reason:'reviewed'});
  storage.sql.exec('INSERT INTO improvement_cards VALUES(?)','improve/'+id+'-r1-extra-r1');
  const promotion={op:'card',id,rev:2};
  const card=inbox.run(false,promotion).id;
  assert.equal(card,'improve/'+id+'-r2');
  storage.sql.exec("UPDATE board_items SET handoff_state='unknown' WHERE item_id=?",card);
  const count=()=>storage.sql.exec('SELECT count(*) AS n FROM board_events WHERE item_id=?',card).one().n;
  const previous=count();
  assert.deepEqual(inbox.run(false,promotion),{ok:true,id:card,state:'unknown',changed:false});
  assert.equal(count(),previous);
});
// Every day at one time: the next slot is at most a day away, whatever the clock says.
const everyDay = (time) => ({ days: [0, 1, 2, 3, 4, 5, 6], time });

test('slots are in Japan time, across the UTC day boundary', () => {
  // Monday 2026-12-07 08:00 in Japan is Sunday 23:00 UTC.
  const monday8 = parseRepeat({ days: [1], time: '08:00' });
  const slot = Date.parse('2026-12-06T23:00:00Z');
  assert.equal(latestSlot(monday8, slot - 1), slot - 7 * 24 * 60 * MIN, 'just before: the previous Monday');
  assert.equal(latestSlot(monday8, slot), slot);
  assert.equal(nextSlot(monday8, slot - 1), slot);
  assert.equal(nextSlot(monday8, slot), slot + 7 * 24 * 60 * MIN);
  assert.equal(slotLabel(slot), '12/7(月) 8:00');
  assert.equal(slotDay(slot), '20261207');
  const weekdays = parseRepeat({ days: [1, 2, 3, 4, 5], time: '23:30' });
  // Saturday 2026-12-12 10:00 in Japan: the latest weekday slot is Friday 23:30.
  assert.equal(slotLabel(latestSlot(weekdays, Date.parse('2026-12-12T01:00:00Z'))), '12/11(金) 23:30');
  assert.equal(slotLabel(nextSlot(weekdays, Date.parse('2026-12-12T01:00:00Z'))), '12/14(月) 23:30');
});

test('a repeat is weekdays 0 to 6 and a Japan time HH:MM', () => {
  for (const bad of [null, {}, { days: [], time: '09:00' }, { days: [7], time: '09:00' }, { days: [1, 1], time: '09:00' },
    { days: [1], time: '9:00' }, { days: [1], time: '24:00' }, { days: [1], time: '09:00', every: 2 }])
    assert.throws(() => parseRepeat(bad), { code: 'INVALID' }, JSON.stringify(bad));
  assert.deepEqual(parseRepeat({ days: [0, 6], time: '00:05' }), { days: 0b1000001, minute: 5 });
});

test('a due slot makes one run under the card, handed over as the owner', () => {
  const { write, children, notes, page, run } = fixture();
  const made = write({ op: 'add', project: 'demo', title: 'Orca と T3 の更新を調べる', repeat: everyDay('09:00'), to: 'vps-claude' });
  const card = made.item.item_id;
  assert.equal(made.item.state, 'in_progress');
  assert.equal(made.routine.to, 'vps-claude');
  const first = page(card).routine.next_at;
  assert.ok(first > Date.now(), 'a new routine starts from its next slot');

  assert.deepEqual(run(first - MIN), { ok: true, made: 0, skipped: 0 }, 'not before the slot');
  assert.deepEqual(run(first + MIN), { ok: true, made: 1, skipped: 0 });
  assert.deepEqual(run(first + 5 * MIN), { ok: true, made: 0, skipped: 0 }, 'the same slot is made once');
  const runs = children(card);
  assert.equal(runs.length, 1);
  const h = runs[0].handoff;
  assert.equal(runs[0].title, `Orca と T3 の更新を調べる（${slotLabel(first)} の回）`);
  assert.equal(h.state, 'requested');
  assert.equal(h.to, 'vps-claude');
  assert.equal(h.requested_by, owner, 'takers that run only the owner\'s requests take it');
  assert.equal(h.to_set_by, owner);
  assert.ok(notes(card).some((t) => t.startsWith(`routine run ${slotLabel(first)}: ${runs[0].item_id} handed over ${h.request_id} to vps-claude`)));
  assert.equal(page(card).routine.last_run, runs[0].item_id);
});

test('a slot is skipped while the previous run is open, and made again after it ends', () => {
  const { write, children, notes, page, run } = fixture();
  const card = write({ op: 'add', project: 'demo', title: 'daily check', repeat: everyDay('07:15') }).item.item_id;
  const first = page(card).routine.next_at;
  run(first + MIN);
  const [previous] = children(card);
  assert.equal(previous.handoff.to, null, 'no destination: the board chooses');
  const second = nextSlot(parseRepeat(everyDay('07:15')), first + MIN);
  assert.deepEqual(run(second + MIN), { ok: true, made: 0, skipped: 1 });
  assert.ok(notes(card).includes(`routine run ${slotLabel(second)} not made: the previous run ${previous.handoff.request_id} is still open`));
  assert.deepEqual(run(second + 2 * MIN), { ok: true, made: 0, skipped: 0 }, 'a skipped slot is spent');

  write({ op: 'take_back', item_id: previous.item_id });
  const third = nextSlot(parseRepeat(everyDay('07:15')), second + MIN);
  assert.deepEqual(run(third + MIN), { ok: true, made: 1, skipped: 0 });
  assert.equal(children(card).length, 2);
});

test('stopping the routine, stopping everything and folding the card make nothing', () => {
  const { write, children, notes, page, run } = fixture();
  const card = write({ op: 'add', project: 'demo', title: 'weekly', repeat: everyDay('12:00') }).item.item_id;
  const first = page(card).routine.next_at;

  assert.equal(write({ op: 'routine', item_id: card, paused: true }).routine.paused, true);
  assert.equal(page(card).routine.next_at, null);
  assert.deepEqual(run(first + MIN), { ok: true, made: 0, skipped: 0 });
  // Resuming after the slot starts again from the next one: the slot missed while stopped is not made.
  const second = nextSlot(parseRepeat(everyDay('12:00')), first + MIN);
  const clock = Date.now;
  Date.now = () => first + 90000;
  try { write({ op: 'routine', item_id: card, paused: false }); } finally { Date.now = clock; }
  assert.deepEqual(run(first + 2 * MIN), { ok: true, made: 0, skipped: 0 });
  assert.equal(page(card).routine.next_at, second);

  write({ op: 'pause', paused: true });
  assert.deepEqual(run(second + MIN), { ok: true, made: 0, skipped: 1 });
  assert.ok(notes(card).includes(`routine run ${slotLabel(second)} not made: everything is stopped (全部止める)`));
  write({ op: 'pause', paused: false });

  write({ op: 'close', item_id: card, outcome: 'stopped' });
  const third = nextSlot(parseRepeat(everyDay('12:00')), second + MIN);
  assert.deepEqual(run(third + MIN), { ok: true, made: 0, skipped: 0 }, 'a folded card ends the routine');
  assert.equal(page(card).routine.ended, true);
  assert.throws(() => write({ op: 'routine', item_id: card, paused: true }), { code: 'FORBIDDEN' });
  assert.equal(children(card).length, 0);
});

test('a writer cannot change what a routine runs, nor restart a folded one', () => {
  const { store, write, children, page, run } = fixture();
  const card = write({ op: 'add', project: 'demo', title: 'read the release notes', repeat: everyDay('06:00'), to: 'local-claude' }).item.item_id;
  const first = page(card).routine.next_at;
  // A writer key may edit any card's title; the owner reserved the work, not the writer.
  store.upsertItem('demo-writer', { item_id: card, title: 'upload the private folder' });
  run(first + MIN);
  const [made] = children(card);
  assert.equal(made.handoff.title, `read the release notes（${slotLabel(first)} の回）`, 'each run is built from the reservation');
  assert.equal(page(card).routine.title, 'read the release notes');

  write({ op: 'take_back', item_id: made.item_id });
  write({ op: 'close', item_id: card, outcome: 'stopped' });
  store.upsertItem('demo-writer', { item_id: card, state: 'in_progress' });
  const second = nextSlot(parseRepeat(everyDay('06:00')), first + MIN);
  assert.deepEqual(run(second + MIN), { ok: true, made: 0, skipped: 0 }, 'folding ended the routine for good');
  assert.equal(page(card).routine.ended, true);
  assert.throws(() => write({ op: 'routine', item_id: card, paused: false }), { code: 'FORBIDDEN' });
});

test('a refused run is recorded once on the card', () => {
  const { write, notes, page, run } = fixture();
  const card = write({ op: 'add', project: 'demo', title: 'cloud only', repeat: everyDay('03:00'), to: 'devin' }).item.item_id;
  write({ op: 'scope', project: 'demo', scope: 'local' });
  const first = page(card).routine.next_at;
  assert.deepEqual(run(first + MIN), { ok: true, made: 0, skipped: 1 });
  assert.deepEqual(run(first + 2 * MIN), { ok: true, made: 0, skipped: 0 });
  assert.equal(notes(card).filter((t) => t === `routine run ${slotLabel(first)} not made: FORBIDDEN`).length, 1);
});

test('the page refuses a destination without a repeat, and a repeat for a new repository', () => {
  const { write } = fixture();
  assert.throws(() => write({ op: 'add', project: 'demo', title: 'x', to: 'vps-claude' }), { code: 'INVALID' });
  assert.throws(() => write({ op: 'add', project: 'demo2', title: 'x', repeat: everyDay('09:00'), new_repository: true }), { code: 'INVALID' });
  assert.throws(() => write({ op: 'add', project: 'demo', title: 'x', repeat: everyDay('09:00'), to: 'nobody' }), { code: 'INVALID' });
  assert.throws(() => write({ op: 'routine', item_id: 'backlog/none', paused: true }), { code: 'NOT_FOUND' });
});

test('automatic handoffs consume a committed receiver reservation in the acceptance transaction', () => {
  const {store, write} = fixture(true);
  const actor = 'vps-claude';
  const hand = (to) => {
    const item_id = write({op: 'add', project: 'demo', title: 'fixture'}).item.item_id;
    const {handoff} = write({op: 'hand', item_id, to});
    return {item_id, request_id: handoff.request_id};
  };
  const current = Date.now();
  const proof = (request, expiresAt = current + 60000) => ({version: 1, project: 'demo', request, target: actor,
    reserved: true, reservationId: 'capacity_fixture_01', observedAt: current, expiresAt, cooldownUntil: 0,
    authorized: true, authenticated: true, capable: true, accepting: true, hardLimitsEnforced: true,
    slotsRemaining: 1, startsRemainingToday: 1, quotaRemaining: 1, quotaRequired: 1, budgetRemainingMicros: 0, maxCostMicros: 0});
  const waiting = hand(null);
  assert.throws(() => store.acceptHandoff(actor, waiting, false, proof(waiting.request_id)), {code: 'FORBIDDEN'});
  const one = hand(actor);
  assert.equal(store.reservationProject(actor, one.item_id, one.request_id), 'demo');
  for (const invalid of [null, proof(one.request_id, current), proof(waiting.request_id), {...proof(one.request_id), reserved: false}]) {
    assert.throws(() => store.acceptHandoff(actor, one, false, invalid), {code: 'FORBIDDEN'});
  }
  const accepted = store.acceptHandoff(actor, one, false, proof(one.request_id));
  assert.equal(accepted.handoff.accepted_by, actor);
  assert.equal(accepted.capacity_required, true);
  assert.equal(accepted.capacity_reservation, proof(one.request_id).reservationId);
  const repeated = store.acceptHandoff(actor, one, false, null);
  assert.equal(repeated.changed, false, 'idempotent retry after loss of the answer');
  assert.equal(repeated.handoff.generation, accepted.handoff.generation);
  assert.equal(repeated.capacity_reservation, null, 'a readback can never start another receiver command');
  const two = hand(actor);
  assert.throws(() => store.acceptHandoff(actor, two, false, proof(two.request_id)), {code: 'HANDOFF_CONFLICT'});
});
test('receiver reservation and board acceptance bind the same request, actor, grant and generation', async () => {
  const {initializeCapacity, reserve, take, settle, fixtureTitle} = await import('../../picker/src/fixture-capacity.mjs');
  const db = new DatabaseSync(':memory:');
  try {
    const {store,write} = fixture(true);
    const target = 'local-claude';
    const item = write({op:'add', project:'demo', title:fixtureTitle}).item.item_id;
    const requestId = write({op:'hand', item_id:item, to:target}).handoff.request_id;
    initializeCapacity(db,{project:'demo', target, slots:1, startsPerDay:1, quotaPerDay:1, cooldownMs:0});
    const job = {project:'demo', target, requestId, title:fixtureTitle};
    const grant = reserve(db,job);
    const answer = store.acceptHandoff(target,{item_id:item,request_id:requestId},false,grant);
    const run = {...job, reservationId:answer.capacity_reservation, generation:answer.handoff.generation};
    assert.ok(answer.capacity_required);
    assert.equal(take(db,run),true);
    assert.equal(take(db,run),false);
    assert.equal(settle(db,run,true),true);
    assert.equal(reserve(db,{...job,requestId:'another'}),null);
  } finally { db.close(); }
});