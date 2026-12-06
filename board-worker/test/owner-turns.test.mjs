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
const { Store, DEFAULT_LIMITS, CHAT_TEXT_MAX, CHAT_GUIDANCE } = await import('../src/store.ts');

const owner = 'page:owner';
const worker = 'vps-claude';
function fixture(ciOwner = null) {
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

// --- a conversation card that was never handed over (the chat page's first message, 2026-12-05)
const stateOf = (store, item_id) => store.chatView(item_id).item.state;

test('a conversation card is in progress while a turn waits, and done once answered', () => {
  const { store, add, send } = fixture();
  const item_id = add('started with its first message');
  assert.equal(stateOf(store, item_id), 'planned');
  const seq = send(item_id, '一行目\n二行目も一緒に届く');
  assert.equal(stateOf(store, item_id), 'in_progress', 'the first message starts the conversation');
  const taken = store.chatTake(worker, { item_id, seq });
  assert.equal(taken.turn.text, '一行目\n二行目も一緒に届く', 'the first message reaches the worker whole');
  assert.equal(stateOf(store, item_id), 'in_progress');
  store.chatReply(worker, { item_id, seq, text: '答えの本文' });
  assert.equal(stateOf(store, item_id), 'done');
  assert.equal(store.chatView(item_id).messages.at(-1).text, '答えの本文', 'the answer is the chat message itself');
  const next = send(item_id, '続き');
  assert.equal(stateOf(store, item_id), 'in_progress', 'writing again reopens it');
  store.chatTake(worker, { item_id, seq: next });
  store.chatReply(worker, { item_id, seq: next, text: 'どちらにしますか？', owner_reply_required: true });
  assert.equal(stateOf(store, item_id), 'done', 'nothing runs; the wait for the owner is shown apart');
});

test('a late answer does not close a conversation that has a newer open turn', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, add, send } = fixture();
  const item_id = add('lost run');
  const seq = send(item_id, 'do it');
  store.chatTake(worker, { item_id, seq, attempt: uuid(1) });
  later(t, 41 * 60 * 1000);
  store.chatPending(worker);
  send(item_id, 'once more');
  store.chatReply(worker, { item_id, seq, text: 'late', attempt: uuid(1) });
  assert.equal(stateOf(store, item_id), 'in_progress');
});

test('work that was handed over, and a stopped card, keep their own state in a conversation', () => {
  const { store, write, add, send } = fixture();
  const handed = add('handed over');
  write({ op: 'hand', item_id: handed, to: worker });
  const first = send(handed, 'about the work');
  assert.equal(stateOf(store, handed), 'planned', 'the request decides this card\'s state');
  store.chatTake(worker, { item_id: handed, seq: first });
  store.chatReply(worker, { item_id: handed, seq: first, text: 'noted' });
  assert.equal(stateOf(store, handed), 'planned');
  write({ op: 'take_back', item_id: handed });
  send(handed, 'still the same work');
  assert.notEqual(stateOf(store, handed), 'in_progress', 'once handed over, it stays work');
  const stopped = add('frozen');
  store.upsertItem(owner, { item_id: stopped, state: 'stopped' }, true);
  const seq = send(stopped, 'a question');
  assert.equal(stateOf(store, stopped), 'stopped');
  store.chatTake(worker, { item_id: stopped, seq });
  store.chatReply(worker, { item_id: stopped, seq, text: 'an answer' });
  assert.equal(stateOf(store, stopped), 'stopped');
});

test('the worker gets how to write and what it can rely on, after the board\'s notices and before the conversation', () => {
  const { store, add, send } = fixture();
  const item_id = add('guided');
  const seq = send(item_id, 'question');
  const { transcript } = store.chatTake(worker, { item_id, seq });
  assert.deepEqual(transcript.map((e) => e.who), ['system', 'owner']);
  assert.equal(transcript[0].text, CHAT_GUIDANCE);
  assert.match(CHAT_GUIDANCE, /1行目に結論/);
  assert.match(CHAT_GUIDANCE, /消えない/);
  // A text-only executor's reply marker stays the first system entry (its wrapper reads it there).
  store.chatReply(worker, { item_id, seq, text: 'answer' });
  const next = send(item_id, 'again');
  const marked = store.chatTake(worker, { item_id, seq: next }, true).transcript;
  assert.deepEqual(marked.map((e) => e.who).slice(0, 2), ['system', 'system']);
  assert.match(marked[0].text, /\[iris-owner-reply:/);
  assert.equal(marked[1].text, CHAT_GUIDANCE);
  assert.equal(marked[2].who, 'owner');
});

// --- a request a worker proposes, sent by the owner's tap (2026-12-05) -------------
const block = (to, title, body = '') => `\n\n[iris-proposal${to ? ' to=' + to : ''}]\n題名: ${title}\n${body}\n[/iris-proposal]`;
function answered(store, send, item_id, text, extra = {}) {
  const seq = send(item_id, 'ask');
  store.chatTake(worker, { item_id, seq });
  store.chatReply(worker, { item_id, seq, text, ...extra });
  return store.chatView(item_id).messages.at(-1);
}

test('a proposal leaves the answer, and one tap hands it over as the owner, once', () => {
  const { store, write, add, send } = fixture();
  const item_id = add('needs the local PC');
  // The PC takes work without a project (its worker has a work folder, #70); without that the tap is refused.
  store.myWork('local-claude', { project: 'iris:no-project' });
  const answer = answered(store, send, item_id, 'ここではリポジトリが無いので、手元に回します。' + block('local-claude', 'workshop #66 を直して Draft PR を作る', '猫の PNG の ID を確かめる'));
  assert.equal(answer.text, 'ここではリポジトリが無いので、手元に回します。');
  assert.deepEqual(answer.proposal, { to: 'local-claude', title: 'workshop #66 を直して Draft PR を作る', body: '猫の PNG の ID を確かめる' });
  const next = send(item_id, 'next');
  const transcript = store.chatTake(worker, { item_id, seq: next }).transcript;
  assert.ok(transcript.some((e) => e.text.includes('［依頼の案］→ local-claude: workshop #66 を直して Draft PR を作る（持ち主はまだ出していない）')));
  store.chatReply(worker, { item_id, seq: next, text: 'ok' });

  const sent = write({ op: 'chat_proposal', item_id, seq: answer.seq });
  assert.equal(sent.changed, true);
  assert.equal(sent.item.project, 'chat');
  assert.equal(sent.item.title, 'workshop #66 を直して Draft PR を作る');
  assert.equal(sent.handoff.state, 'requested');
  assert.equal(sent.handoff.to, 'local-claude');
  assert.equal(sent.handoff.requested_by, owner, 'the owner handed it over on the page');
  const note = store.pageData().events.find((e) => e.item_id === sent.item.item_id && e.text.includes('猫の PNG'));
  assert.ok(note && note.text.includes('元の会話: ') && note.text.includes(encodeURIComponent(item_id)));
  const again = write({ op: 'chat_proposal', item_id, seq: answer.seq });
  assert.equal(again.changed, false);
  assert.equal(again.item.item_id, sent.item.item_id);
  assert.equal(store.chatView(item_id).messages.find((m) => m.seq === answer.seq).proposal.accepted_item, sent.item.item_id);
});

test('a proposal with an unknown worker, or on a failed turn, stays plain text', () => {
  const { store, write, add, send } = fixture();
  const item_id = add('no proposal');
  const odd = answered(store, send, item_id, 'answer' + block('nobody', 'x'));
  assert.equal(odd.proposal, undefined);
  assert.ok(odd.text.includes('[iris-proposal to=nobody]'));
  const failed = answered(store, send, item_id, 'stopped' + block('local-claude', 'y'), { failed: true });
  assert.equal(failed.proposal, undefined);
  const none = answered(store, send, item_id, 'plain answer');
  assert.equal(refused(() => write({ op: 'chat_proposal', item_id, seq: none.seq })), 'NOT_FOUND');
  const board = answered(store, send, item_id, block(null, 'the board chooses'));
  assert.equal(board.text, '依頼の案があります。');
  assert.equal(write({ op: 'chat_proposal', item_id, seq: board.seq }).handoff.to, null);
});

// --- the owner's PC takes only the projects on its list (board.json's repos), 2026-12-05 -------------
test('a request to the PC for a project not on its list is refused with the reason, before and after the tap', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, write, add, send } = fixture();
  const mine = write({ op: 'add', project: 'demo', title: 'a card in demo', new_repository: true }).item;
  const item_id = add('started without a project');
  const before = answered(store, send, item_id, 'これは手元で。' + block('local-claude', 'run it on the PC'));
  assert.equal(store.chatView(item_id).local_reach['local-claude'], undefined, 'no patrol yet: nothing is known');
  later(t, 60_000);
  store.myWork('local-claude', { project: 'demo' });
  const takes = store.localTakes()['local-claude'];
  assert.deepEqual(takes.projects, ['demo']);
  assert.equal(store.chatView(item_id).local_reach['local-claude'].takes, false);
  assert.equal(refused(() => write({ op: 'chat_proposal', item_id, seq: before.seq })), 'NOT_TAKEN');
  assert.equal(store.chatView(item_id).messages.find((m) => m.seq === before.seq).proposal.accepted_item, undefined, 'no card was made');
  assert.equal(refused(() => write({ op: 'hand', item_id: add('a chat card'), to: 'local-claude' })), 'NOT_TAKEN');
  const elsewhere = add('handed elsewhere');
  write({ op: 'hand', item_id: elsewhere, to: 'vps-claude' });
  assert.equal(refused(() => write({ op: 'route', item_id: elsewhere, to: 'local-claude' })), 'NOT_TAKEN');
  assert.equal(write({ op: 'hand', item_id: add('to the server'), to: 'vps-claude' }).handoff.to, 'vps-claude', 'other workers are not affected');

  // The worker is told the list, and the conversation's project.
  const next = send(item_id, 'もう一度');
  const lines = store.chatTake(worker, { item_id, seq: next }).transcript.filter((e) => e.who === 'system').map((e) => e.text);
  const told = lines.find((l) => l.startsWith('Irisの手元のPC'));
  assert.ok(told && told.includes('local-claude: demo（') && told.includes('この会話の案件は 決まっていない。') && told.includes('手元の管理リストに入っていないので'), told);
  assert.ok(!/\bchat\b/.test(told), 'the no-project marker is not shown as a project: ' + told);
  store.chatReply(worker, { item_id, seq: next, text: 'ok' });

  // Moved to a project on the list, the same proposal goes.
  write({ op: 'chat_project', item_id, project: mine.project });
  assert.equal(store.chatView(item_id).local_reach['local-claude'].takes, true);
  assert.equal(write({ op: 'chat_proposal', item_id, seq: before.seq }).handoff.to, 'local-claude');
});

test('the PC list is its last pass; a newer project and an unfiltered patrol are not refused', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, write } = fixture();
  for (const project of ['demo', 'gone']) write({ op: 'add', project, title: 'a card', new_repository: true });
  later(t, 60_000);
  store.myWork('local-claude', { project: 'demo' });
  store.myWork('local-claude', { project: 'gone' });
  later(t, 2 * 60 * 60_000);
  store.myWork('local-claude', { project: 'demo' });
  assert.deepEqual(store.localTakes()['local-claude'].projects, ['demo'], 'a project left out of the last pass is no longer on the list');
  assert.equal(store.localTakesProject('local-claude', 'gone'), false);
  later(t, 60_000);
  const fresh = write({ op: 'add', project: 'fresh', title: 'made after the pass', new_repository: true }).item;
  assert.equal(store.localTakesProject('local-claude', 'fresh'), null, 'made after the last pass: not known yet');
  assert.equal(write({ op: 'hand', item_id: fresh.item_id, to: 'local-claude' }).handoff.to, 'local-claude');
  store.myWork('local-claude', {});
  assert.equal(store.localTakes()['local-claude'].projects, null, 'an unfiltered patrol takes every project');
  assert.equal(store.localTakesProject('local-claude', 'gone'), true);
});

// --- work without a project goes to the PC when its worker has a work folder (#70) -----------------------
test('a PC that reads the work without a project takes it; an older one, or one never seen, does not', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, write, add } = fixture();
  const pc = 'local-claude';
  write({ op: 'add', project: 'demo', title: 'a card', new_repository: true });
  const loose = add('started without a project');
  assert.equal(refused(() => write({ op: 'chat_send', item_id: loose, text: 'x', to: pc })), 'NOT_TAKEN', 'never seen: not known to take it');

  // An older picker reads only the repositories on its list.
  later(t, 60_000);
  store.myWork(pc, { project: 'demo' });
  assert.deepEqual(store.localTakes()[pc], { projects: ['demo'], no_project: false, at: Date.now() });
  assert.equal(store.localTakesProject(pc, 'chat'), false);
  assert.equal(store.chatView(loose).local_reach[pc].takes, false);
  assert.equal(refused(() => write({ op: 'chat_send', item_id: loose, text: 'x', to: pc })), 'NOT_TAKEN');
  assert.equal(refused(() => write({ op: 'hand', item_id: add('a card without a project'), to: pc })), 'NOT_TAKEN');

  // A picker with a work folder says so (iris:no-project, first) and reads the work without a project.
  later(t, 60 * 60_000);
  store.myWork(pc, { project: 'iris:no-project' });
  store.myWork(pc, { project: 'demo' });
  store.myWork(pc, { project: 'chat' });
  const takes = store.localTakes()[pc];
  assert.deepEqual(takes.projects, ['demo'], 'the marker is not a repository on the list');
  assert.equal(takes.no_project, true);
  assert.equal(store.localTakesProject(pc, 'chat'), true);
  assert.equal(store.localTakesProject(pc, 'demo'), true, 'its repositories as before');
  assert.deepEqual(store.pageData().local_takes[pc], takes, 'the chat page knows it before a conversation exists');
  assert.equal(store.chatView(loose).local_reach[pc].takes, true);
  assert.equal(store.chatView(loose).local_reach[pc].no_project, true);
  const seq = write({ op: 'chat_send', item_id: loose, text: '表を作って', to: pc }).open.seq;
  assert.deepEqual(store.chatPending(pc, { projects: ['demo', 'chat'] }).turns.map((x) => x.item_id), [loose]);
  const taken = store.chatTake(pc, { item_id: loose, seq, projects: ['demo', 'chat'] });
  const told = taken.transcript.find((e) => e.text.startsWith('Irisの手元のPC')).text;
  assert.ok(told.includes('local-claude: demo。案件の決まっていない仕事も受ける') && told.includes('この会話の案件は 決まっていない。'), told);
  assert.ok(!/\bchat\b/.test(told), 'the marker is not shown as a project: ' + told);
  store.chatReply(pc, { item_id: loose, seq, text: '作りました' + block(pc, 'もう 1 つ作る') });
  const proposal = store.chatView(loose).messages.at(-1);
  assert.equal(write({ op: 'chat_proposal', item_id: loose, seq: proposal.seq }).handoff.to, pc, 'a proposal without a project goes to the PC');
  assert.equal(write({ op: 'hand', item_id: add('another card without a project'), to: pc }).handoff.to, pc);
  // A repository not on the list is still refused, and the list request is still not a repository.
  write({ op: 'add', project: 'other', title: 'a card', new_repository: true });
  later(t, 60_000);
  store.myWork(pc, { project: 'iris:no-project' });
  store.myWork(pc, { project: 'demo' });
  store.myWork(pc, { project: 'chat' });
  store.myWork(pc, { project: 'iris-local-list' });
  assert.deepEqual(store.localTakes()[pc].projects, ['demo'], 'neither the list requests nor the no-project reads are repositories');
  assert.equal(refused(() => write({ op: 'chat_send', item_id: write({ op: 'add', project: 'other', title: 'x' }).item.item_id, text: 'z', to: pc })), 'NOT_TAKEN');
});

test('an older picker that reads "chat" (a repository of that name) is not taken to take work without a project', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, write, add } = fixture();
  const pc = 'local-claude';
  const loose = add('started without a project');
  later(t, 60_000);
  // Its board.json lists a repository called "chat": it reads "chat", and would run the work in that checkout.
  store.myWork(pc, { project: 'chat' });
  assert.deepEqual(store.localTakes()[pc], { projects: [], no_project: false, at: Date.now() });
  assert.equal(store.localTakesProject(pc, 'chat'), false);
  assert.equal(refused(() => write({ op: 'chat_send', item_id: loose, text: 'x', to: pc })), 'NOT_TAKEN');
  assert.equal(refused(() => write({ op: 'hand', item_id: add('a card without a project'), to: pc })), 'NOT_TAKEN');
  assert.equal(store.pageData().local_takes[pc].no_project, false, 'the chat page keeps asking for a project');
});

test('reading every project is not the signal; only the no-project read is, kept even before there is such work', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, write, add } = fixture();
  const pc = 'local-claude';
  const loose = add('started without a project');
  later(t, 60_000);
  store.myWork(pc, {});
  assert.equal(store.localTakes()[pc].projects, null, 'an unfiltered patrol takes every project');
  assert.equal(store.localTakes()[pc].no_project, false, 'but not the work without a project');
  assert.equal(refused(() => write({ op: 'chat_send', item_id: loose, text: 'x', to: pc })), 'NOT_TAKEN');

  const fresh = fixture().store;
  fresh.myWork(pc, { project: 'iris:no-project' });
  fresh.myWork(pc, { project: 'nowhere' });
  assert.deepEqual(fresh.localTakes()[pc], { projects: [], no_project: true, at: Date.now() }, 'kept with no work yet; an unknown name is not');
  assert.equal(fresh.localTakesProject(pc, 'chat'), true);
  // No project can be called by the signal's name, so no work can ever sit there.
  assert.equal(refused(() => write({ op: 'add', project: 'iris:no-project', title: 'x', new_repository: true })), 'INVALID');
  assert.equal(refused(() => store.upsertItem('vps-claude', { item_id: 'x/1', project: 'iris:no-project', kind: 'task', title: 't', state: 'planned', expected_revision: 0 })), 'INVALID');
});

// --- a 手元だけ project is not shown to writers off the owner's PC (agent-rules, 2026-12-05) -------------
test('writers off the PC do not see a 手元だけ project: not listed, no such item, no new card there', () => {
  const { store, write } = fixture();
  const secret = write({ op: 'add', project: 'secret', title: 'company work', new_repository: true }).item.item_id;
  store.addEvent(owner, { item_id: secret, kind: 'note', text: 'company detail' });
  const open = write({ op: 'add', project: 'open', title: 'open work', new_repository: true }).item.item_id;
  const handed = write({ op: 'add', project: 'secret', title: 'handed', new_repository: true }).item.item_id;
  const request = write({ op: 'hand', item_id: handed, to: 'local-claude' }).handoff.request_id;
  const projectsIn = (data) => [...new Set([...data.items.map((i) => i.project), ...data.events.map((e) => e.project)])].sort();
  assert.deepEqual(projectsIn(store.listForTool({}, 'vps-claude')), ['open', 'secret'], 'before the mark everyone sees it');
  write({ op: 'scope', project: 'secret', scope: 'local' });

  for (const outside of ['vps-claude', 'muse-main', 'dots']) {
    assert.deepEqual(projectsIn(store.listForTool({}, outside)), ['open'], outside);
    assert.deepEqual(projectsIn(store.listForTool({ project: 'secret' }, outside)), [], outside + ' asking by name');
    assert.equal(refused(() => store.hideLocalFrom(outside, 'board_add_event', { item_id: secret })), 'NOT_FOUND');
    assert.equal(refused(() => store.hideLocalFrom(outside, 'board_request_status', { item_id: handed })), 'NOT_FOUND');
    assert.equal(refused(() => store.hideLocalFrom(outside, 'board_resolve_dispatch', { request_id: request })), 'NOT_FOUND');
    assert.equal(refused(() => store.hideLocalFrom(outside, 'board_upsert_item', { item_id: 'x/1', project: 'secret', title: 't', kind: 'task' })), 'FORBIDDEN');
    assert.equal(refused(() => store.hideLocalFrom(outside, 'board_upsert_item', { item_id: open, project: 'secret' })), 'FORBIDDEN', 'nor moved into it');
    assert.equal(refused(() => store.hideLocalFrom(outside, 'board_upsert_item', { item_id: 'x/2', project: 'open', parent_id: secret })), 'PARENT_NOT_FOUND', 'a parent there is no such parent');
    assert.equal(refused(() => store.hideLocalFrom(outside, 'board_upsert_item', { item_id: 'x/2', project: 'open', parent_id: open })), null);
    assert.equal(refused(() => store.hideLocalFrom(outside, 'board_add_event', { item_id: open })), null, 'other projects as before');
    assert.deepEqual(store.myWork(outside, {}).scopes, {}, 'not even the name');
  }
  for (const inside of ['local-claude', owner]) {
    assert.deepEqual(projectsIn(store.listForTool({}, inside)), ['open', 'secret'], inside);
    assert.equal(refused(() => store.hideLocalFrom(inside, 'board_add_event', { item_id: secret })), null, inside);
  }
  assert.equal(store.myWork('local-claude', {}).items.some((i) => i.item_id === handed), true, 'the PC still gets its work');
  assert.deepEqual(store.myWork('local-claude', {}).scopes, { secret: 'local' });
  assert.deepEqual(projectsIn(store.listForTool({})), ['open', 'secret'], 'the owner (default) sees everything');
  write({ op: 'scope', project: 'secret', scope: 'any' });
  assert.deepEqual(projectsIn(store.listForTool({}, 'vps-claude')), ['open', 'secret'], 'unmarked, shown again');
});

test('a conversation partner off the PC is told the PC list without its 手元だけ projects', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, write, add, send } = fixture();
  for (const project of ['demo', 'secret']) write({ op: 'add', project, title: 'a card', new_repository: true });
  write({ op: 'scope', project: 'secret', scope: 'local' });
  later(t, 60_000);
  store.myWork('local-claude', { project: 'demo' });
  store.myWork('local-claude', { project: 'secret' });
  const item_id = add('a chat');
  const seq = send(item_id, 'hi');
  const told = store.chatTake(worker, { item_id, seq }).transcript.find((e) => e.who === 'system' && e.text.startsWith('Irisの手元のPC')).text;
  assert.ok(told.includes('local-claude: demo（') && !told.includes('secret'), told);
  assert.deepEqual(store.chatView(item_id).local_reach['local-claude'].projects, ['demo', 'secret'], 'the owner\'s page still shows the whole list');
});

// --- the owner's PC is a conversation partner, the only one for a 手元だけ project (2026-12-06) -----------
test('a 手元だけ project is talked over with the PC only, and the PC takes only the projects on its list', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { store, write, add } = fixture();
  const pc = 'local-claude';
  for (const project of ['demo', 'secret', 'other']) write({ op: 'add', project, title: 'a card', new_repository: true });
  write({ op: 'scope', project: 'secret', scope: 'local' });
  later(t, 60_000);
  store.myWork(pc, { project: 'demo' });
  store.myWork(pc, { project: 'secret' });

  const company = write({ op: 'add', project: 'secret', title: 'company work' }).item.item_id;
  assert.equal(store.chatView(company).partner, pc, 'the PC is the partner of a 手元だけ project by default');
  for (const outside of ['vps-claude', 'vps-devin', 'duet'])
    assert.equal(refused(() => write({ op: 'chat_send', item_id: company, text: 'x', to: outside })), 'FORBIDDEN', outside);
  const seq = write({ op: 'chat_send', item_id: company, text: 'the company detail' }).open.seq;
  assert.equal(store.chatView(company).messages.at(-1).to, pc);
  assert.deepEqual(store.chatPending(pc, { projects: ['demo', 'secret'] }).turns.map((x) => x.item_id), [company]);
  for (const outside of ['vps-claude', 'duet']) assert.deepEqual(store.chatPending(outside).turns, [], outside);
  const taken = store.chatTake(pc, { item_id: company, seq, projects: ['demo', 'secret'] });
  assert.ok(taken.transcript.some((e) => e.text === 'the company detail'));
  assert.ok(taken.transcript.find((e) => e.text.startsWith('Irisの手元のPC')).text.includes('local-claude: demo・secret'), 'the PC is told its whole list');
  store.chatReply(pc, { item_id: company, seq, text: '直しました' });
  assert.equal(store.chatView(company).messages.at(-1).text, '直しました');

  // An ordinary project goes to the PC too, when it is on the list; one that is not is refused with the reason.
  const open = write({ op: 'add', project: 'demo', title: 'open work' }).item.item_id;
  write({ op: 'chat_send', item_id: open, text: 'y', to: pc });
  assert.equal(store.chatView(open).messages.at(-1).to, pc);
  const elsewhere = write({ op: 'add', project: 'other', title: 'not on the list' }).item.item_id;
  assert.equal(refused(() => write({ op: 'chat_send', item_id: elsewhere, text: 'z', to: pc })), 'NOT_TAKEN');
  assert.equal(refused(() => write({ op: 'chat_send', item_id: add('no project'), text: 'z', to: pc })), 'NOT_TAKEN', 'a chat without a project');
  assert.equal(write({ op: 'chat_send', item_id: elsewhere, text: 'z', to: 'vps-claude' }).open.seq > 0, true, 'other partners as before');

  // A conversation moves into a 手元だけ project, and not out of one.
  const moving = add('moves in');
  write({ op: 'chat_project', item_id: moving, project: 'secret' });
  assert.equal(store.chatView(moving).partner, pc);
  assert.equal(refused(() => write({ op: 'chat_project', item_id: moving, project: 'demo' })), 'FORBIDDEN');
  assert.equal(refused(() => write({ op: 'chat_project', item_id: company, project: 'demo' })), 'FORBIDDEN');
});

test('the owner asks the PC to add a repository to its list; a company repository becomes 手元だけ', () => {
  const { store, write } = fixture('me-owner');
  const mine = write({ op: 'local_list_add', repo: 'tool', day: '20261205' });
  assert.equal(mine.item.project, 'iris-local-list');
  assert.equal(mine.item.title, '手元の管理リストに足す: me-owner/tool', 'a name alone is the owner\'s own account');
  assert.equal(mine.handoff.to, 'local-claude');
  assert.equal(mine.handoff.requested_by, owner, 'handed over by the owner on the page');
  assert.equal(mine.local_only, false);
  assert.deepEqual(store.projectScopes(), { 'iris-local-list': 'local' }, 'the requests themselves stay on the PC side');
  const again = write({ op: 'local_list_add', repo: 'me-owner/tool' });
  assert.equal(again.changed, false, 'one open request per repository');
  assert.equal(again.item.item_id, mine.item.item_id);

  const company = write({ op: 'local_list_add', repo: 'acme-corp/sab' });
  assert.equal(company.item.title, '手元の管理リストに足す: acme-corp/sab');
  assert.equal(company.local_only, true);
  assert.equal(store.projectScopes().sab, 'local', 'another account\'s repository is 手元だけ at once');
  for (const outside of ['vps-claude', 'muse-main'])
    assert.ok(!store.listForTool({}, outside).items.some((i) => i.project === 'iris-local-list'), outside + ' does not see the requests');
  for (const repo of ['a/b/c', '../x', 'acme/..', '-x/y', 'acme/x.git', 'acme/', ''])
    assert.equal(refused(() => write({ op: 'local_list_add', repo })), 'INVALID', repo);
  assert.equal(refused(() => store.ownerWrite('vps-claude', { op: 'local_list_add', repo: 'acme/x' }, () => 'x/1')), 'FORBIDDEN');
  assert.equal(refused(() => fixture().write({ op: 'local_list_add', repo: 'tool' })), 'INVALID', 'a name alone needs the owner\'s account');

  // The PC reads its requests, but they are not a repository on its list.
  store.myWork('local-claude', { project: 'iris-local-list' });
  assert.deepEqual(store.localTakes()['local-claude'].projects, []);
});

test('a conversation moves to another project between turns only', () => {
  const { store, write, add, send } = fixture();
  const other = write({ op: 'add', project: 'demo', title: 'a card in demo', new_repository: true }).item;
  const item_id = add('started without a project');
  const seq = send(item_id, 'ask');
  assert.equal(refused(() => write({ op: 'chat_project', item_id, project: 'demo' })), 'HANDOFF_CONFLICT', 'not while a turn waits');
  store.chatTake(worker, { item_id, seq });
  store.chatReply(worker, { item_id, seq, text: 'answer' });
  assert.equal(write({ op: 'chat_project', item_id, project: other.project }).item.project, 'demo');
  assert.equal(refused(() => write({ op: 'chat_project', item_id, project: 'unknown-repo' })), 'NOT_FOUND');
  assert.equal(write({ op: 'chat_project', item_id, project: 'new-repo', new_repository: true }).item.project, 'new-repo');
  assert.equal(refused(() => write({ op: 'chat_project', item_id, project: 'bad name', new_repository: true })), 'INVALID');
  const handed = add('handed over');
  write({ op: 'hand', item_id: handed, to: worker });
  assert.equal(refused(() => write({ op: 'chat_project', item_id: handed, project: 'demo' })), 'FORBIDDEN', 'an open request keeps its project');
});
