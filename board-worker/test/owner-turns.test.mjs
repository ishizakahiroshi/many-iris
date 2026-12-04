// The board's "あなたの番": which conversations wait for the owner (Store.chatSummary,
// shown through pageData). Offline Store tests with in-memory SQLite. No Worker or real keys.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.startsWith(new URL('../src/', import.meta.url).href)
      && specifier.startsWith('./') && !specifier.endsWith('.ts')) return next(specifier + '.ts', context);
  return next(specifier, context);
} });
const { Store, DEFAULT_LIMITS, CHAT_TEXT_MAX } = await import('../src/store.ts');

const owner = 'page:owner';
const worker = 'vps-claude';
function fixture() {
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
  }, DEFAULT_LIMITS, null, [], new Map());
  store.init();
  const write = (obj) => store.ownerWrite(owner, obj, (_day, prefix) => (prefix || 'test/') + ++n);
  const add = (title) => write({ op: 'add', project: 'chat', title }).item.item_id;
  const send = (item_id, text, extra = {}) => write({ op: 'chat_send', item_id, text, to: worker, ...extra }).open.seq;
  // The owner's wait as the board page gets it (pageData → item.chat.owner_wait).
  const pageWait = (item_id) => store.pageData().items.find((i) => i.item_id === item_id)?.chat?.owner_wait;
  return { db, store, write, add, send, pageWait };
}

test('a reply that asks for the owner waits until the owner writes again', () => {
  const { store, add, send, pageWait } = fixture();
  const asked = add('asks the owner');
  const quiet = add('answers only');
  for (const [item_id, needsOwner] of [[asked, true], [quiet, false]]) {
    const seq = send(item_id, 'A turn');
    store.chatTake(worker, { item_id, seq });
    store.chatReply(worker, { item_id, seq, text: 'Which date?', owner_reply_required: needsOwner });
  }
  const answer = store.chatView(asked).messages.at(-1);
  assert.deepEqual(store.chatSummary().get(asked).owner_wait, { kind: 'reply', at: answer.at });
  assert.deepEqual(pageWait(asked), { kind: 'reply', at: answer.at });
  assert.equal(pageWait(quiet), undefined);

  send(asked, 'Tomorrow');
  assert.equal(pageWait(asked), undefined, 'the owner answered: nothing waits for them');
  // The old reply keeps its status, but it is no longer the newest message.
  assert.equal(store.chatView(asked).messages.at(-2).status, 'owner_reply_required');
});

test('a held turn waits for the owner until they confirm a new instruction', () => {
  const { store, add, send, pageWait } = fixture();
  const item_id = add('long conversation');
  const long = 'a'.repeat(CHAT_TEXT_MAX);
  let held = null;
  for (let i = 0; i < 10 && held === null; i++) {
    const seq = send(item_id, long);
    const taken = store.chatTake(worker, { item_id, seq });
    if (taken.ok === false) {
      assert.equal(taken.error.code, 'CHAT_CONFIRMATION_REQUIRED');
      held = seq;
    } else {
      assert.equal(pageWait(item_id), undefined, 'an open turn waits for the worker, not the owner');
      store.chatReply(worker, { item_id, seq, text: long });
    }
  }
  assert.notEqual(held, null, 'the transcript limit holds a turn');
  const heldAt = store.chatView(item_id).messages.find((m) => m.seq === held).at;
  assert.deepEqual(pageWait(item_id), { kind: 'context', at: heldAt });

  send(item_id, '今回は下書きを読むだけで進めてください。', { context_confirmed: held });
  assert.equal(pageWait(item_id), undefined, 'the confirmed turn is open for the worker again');
});

test('a conversation without messages has no chat summary and no wait', () => {
  const { store, add, pageWait } = fixture();
  const item_id = add('no conversation yet');
  assert.equal(store.chatSummary().has(item_id), false);
  assert.equal(pageWait(item_id), undefined);
});

test('a failed owner review rolls back the handoff, review note and item change together', () => {
  const { db, store, add, write } = fixture();
  const item_id = add('Review synthetic work');
  const { request_id } = write({ op: 'hand', item_id, to: worker }).handoff;
  const { generation } = store.acceptHandoff(worker, { item_id, request_id }).handoff;
  const fence = { item_id, request_id, generation };
  store.progressHandoff(worker, { ...fence, kind: 'note', text: '工程：成果検収待ち' });
  const { item } = store.upsertItem(worker, { ...fence, state: 'waiting', waiting_reason: 'inspect artifact' });
  const review = { op: 'review_done', ...fence, expected_revision: item.revision, evidence: 'fixture inspected', stopped_confirmed: true };
  const current = () => store.pageData().items.find(row => row.item_id === item_id);
  const before = current();
  db.exec("CREATE TRIGGER fail_review BEFORE UPDATE OF state ON board_items WHEN NEW.state='done' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
  assert.throws(() => write(review), /fixture failure/);
  assert.deepEqual(current(), before);
  assert.equal(db.prepare("SELECT count(*) AS n FROM board_events WHERE text LIKE '成果検収（%'").get().n, 0);
  db.exec('DROP TRIGGER fail_review');
  assert.equal(write(review).changed, true);
  assert.equal(current().state, 'done');
});

// --- who may read a turn, and which run may answer it ------------------
const uuid = (n) => `00000000-0000-4000-8000-00000000000${n}`;
const refused = (fn) => { try { fn(); return null; } catch (e) { return e.code; } };
const later = (t, ms) => t.mock.timers.setTime(Date.now() + ms);

test('a conversation of a project that became 手元だけ is not read outside the PC', () => {
  const { store, write, add, send } = fixture();
  const item_id = add('sent before the mark');
  const file = store.attachmentAdd(item_id, 'a'.repeat(32), 'note.txt', 10, 10, 'head').attachment.id;
  const seq = send(item_id, 'body', { attachments: [file] });
  assert.equal(store.chatPending(worker).turns.length, 1);
  write({ op: 'scope', project: 'chat', scope: 'local' });
  assert.deepEqual(store.chatPending(worker).turns, []);
  assert.equal(refused(() => store.chatTake(worker, { item_id, seq })), 'FORBIDDEN');
  assert.equal(refused(() => store.attachmentForWorker(worker, { attachment_id: file })), 'FORBIDDEN');
  write({ op: 'scope', project: 'chat', scope: 'any' });
  assert.equal(store.chatTake(worker, { item_id, seq }).turn.text.startsWith('body'), true, 'the turn waited');
});

test('only the run that took a turn repeats the take and answers it, once', () => {
  const { store, add, send } = fixture();
  const item_id = add('two runs');
  const seq = send(item_id, 'do it');
  store.chatTake(worker, { item_id, seq, attempt: uuid(1) });
  assert.equal(store.chatTake(worker, { item_id, seq, attempt: uuid(1) }).turn.seq, seq, 'a lost answer is repeated');
  assert.equal(refused(() => store.chatTake(worker, { item_id, seq, attempt: uuid(2) })), 'HANDOFF_CONFLICT');
  assert.equal(refused(() => store.chatTake(worker, { item_id, seq })), 'HANDOFF_CONFLICT');
  assert.equal(refused(() => store.chatReply(worker, { item_id, seq, text: 'other run', attempt: uuid(2) })), 'HANDOFF_CONFLICT');
  assert.equal(store.chatReply(worker, { item_id, seq, text: 'done', attempt: uuid(1) }).changed, true);
  assert.equal(store.chatReply(worker, { item_id, seq, text: 'done', attempt: uuid(1) }).changed, false);
  assert.deepEqual(store.chatView(item_id).messages.map((m) => m.text), ['do it', 'done']);
});

test('a turn whose run never answered is not run again, and the owner can go on', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, add, send, pageWait } = fixture();
  const item_id = add('lost run');
  const seq = send(item_id, 'do it');
  store.chatTake(worker, { item_id, seq, attempt: uuid(1) });
  later(t, 41 * 60 * 1000);
  assert.deepEqual(store.chatPending(worker).turns, []);
  assert.equal(refused(() => store.chatTake(worker, { item_id, seq, attempt: uuid(2) })), 'HANDOFF_CONFLICT');
  assert.equal(pageWait(item_id).kind, 'unknown');
  const next = send(item_id, 'once more');
  assert.equal(pageWait(item_id), undefined);
  // The first run was alive after all: its result is kept, on its own turn.
  assert.equal(store.chatReply(worker, { item_id, seq, text: 'late', attempt: uuid(1) }).changed, true);
  assert.deepEqual(store.chatPending(worker).turns.map((x) => x.seq), [next]);
});

test('turns of other projects do not hide the ones this worker takes', () => {
  const { store, write, add, send } = fixture();
  for (let i = 0; i < 20; i++) send(add('other ' + i), 'x');
  const mine = write({ op: 'add', project: 'mine', title: 'behind them', new_repository: true }).item.item_id;
  const seq = send(mine, 'y');
  assert.deepEqual(store.chatPending(worker, { projects: ['mine'] }).turns.map((x) => x.seq), [seq]);
  const other = store.chatPending(worker).turns[0];
  assert.equal(refused(() => store.chatTake(worker, { item_id: other.item_id, seq: other.seq, projects: ['mine'] })), 'FORBIDDEN');
});

test('an upload says how much room the conversation has left', () => {
  const { store, add } = fixture();
  const left = store.attachmentAdd(add('files'), 'b'.repeat(32), 'a.txt', 1024, 10, 'head').left;
  assert.deepEqual(left, { count: 19, bytes: 20 * 1024 * 1024 - 1024 });
});
