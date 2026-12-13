import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import { createECDH, generateKeyPairSync, randomBytes, hkdfSync, createDecipheriv } from 'node:crypto';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.startsWith(new URL('../src/', import.meta.url).href)
      && specifier.startsWith('./') && !specifier.endsWith('.ts')) return next(specifier + '.ts', context);
  return next(specifier, context);
} });
const { OwnerPush, conversationURL, ownerNoticeBody } = await import('../src/push.ts');
const origin = 'https://iris.example';
const key = JSON.stringify(generateKeyPairSync('ec',{namedCurve:'P-256'}).privateKey.export({format:'jwk'}));
function device(id) {
  const dh = createECDH('prime256v1');
  const pub = dh.generateKeys();
  const auth = randomBytes(16);
  const subscription = { endpoint:'https://fcm.googleapis.com/fcm/send/' + id, keys:{p256dh:pub.toString('base64url'),auth:auth.toString('base64url')} };
  // Independently open the RFC 8291 record as the receiving browser would.
  function open(body) {
    const bytes = Buffer.from(body);
    const server = bytes.subarray(21,21+bytes[20]);
    const data = bytes.subarray(21+bytes[20]);
    const ikm = hkdfSync('sha256', dh.computeSecret(server), auth, Buffer.concat([Buffer.from('WebPush: info\0'),pub,server]),32);
    const derive = (name,n) => hkdfSync('sha256',ikm,bytes.subarray(0,16),Buffer.from('Content-Encoding: '+name+'\0'),n);
    const dec = createDecipheriv('aes-128-gcm',Buffer.from(derive('aes128gcm',16)),Buffer.from(derive('nonce',12)));
    dec.setAuthTag(data.subarray(-16));
    const plain = Buffer.concat([dec.update(data.subarray(0,-16)),dec.final()]);
    return JSON.parse(plain.subarray(0,plain.lastIndexOf(2)).toString());
  }
  return { subscription, open };
}
function fixture() {
  const db = new DatabaseSync(':memory:');
  const push = new OwnerPush({sql:{exec(q,...args) {
    const stmt = db.prepare(q);
    const rows = stmt.columns().length ? stmt.all(...args) : [];
    const rowsWritten = stmt.columns().length ? 0 : stmt.run(...args).changes;
    return {toArray:()=>rows,one:()=>rows[0],rowsWritten};
  }}, transactionSync(fn) {
    db.exec('BEGIN');
    try {const result=fn(); db.exec('COMMIT'); return result;}
    catch(e) {db.exec('ROLLBACK'); throw e;}
  }},origin);
  push.init();
  return {push,db};
}
test('a redelivered event displays once and the click only opens its original HTTPS conversation', async () => {
  const handlers={}, receipts=new Map(), shown=[], opened=[];
  const cache = { match:async k=>receipts.get(k)?.clone(), put:async(k,v)=>receipts.set(k,v), keys:async()=>[...receipts.keys()], delete:async k=>receipts.delete(k) };
  const self={location:new URL(origin),registration:{showNotification:async(_title,opts)=>shown.push(opts)},clients:{openWindow:async u=>opened.push(u)},addEventListener:(name,fn)=>handlers[name]=fn};
  runInNewContext(readFileSync(new URL('../web/notifications-sw.js',import.meta.url),'utf8'),{self,caches:{open:async()=>cache},URL,Response,Date,Promise});
  const push = payload => new Promise((resolve,reject)=>handlers.push({data:{json:()=>payload},waitUntil:p=>p.then(resolve,reject)}));
  await Promise.all([push(event),push(event)]);
  await push({...event,id:'bad',url:'https://other.example/chat?item=a'});
  assert.equal(shown.length,1);
  const click = url => handlers.notificationclick({notification:{data:{url},close(){}},waitUntil:p=>p});
  click(shown[0].data.url);
  click(origin+'/chat?item=x&extra=1');
  assert.deepEqual(opened,[event.url]);
});
const event = {id:'reply:21',body:'返信を待っています。',url:conversationURL(origin,'project/task:42')};
test('every notice the board raises has fixed words that the outbox accepts; unknown kinds are not sent', () => {
  const {push} = fixture();
  push.register(device('phone').subscription);
  const kinds = ['reply','context','answered','failed','done','stopped'];
  for (const kind of kinds) {
    const body = ownerNoticeBody(kind);
    assert.ok(body && body.length <= 160 && !/[\r\n]/.test(body), kind);
    push.enqueue({id: kind + ':REQ-20261206-0a1b2c3d:2', body, url: conversationURL(origin,'project/task:42')});
  }
  assert.equal(new Set(kinds.map(ownerNoticeBody)).size, 5);
  for (const kind of ['', 'toString', 'constructor', 'unknown']) assert.equal(ownerNoticeBody(kind), null);
});
test('encrypted fanout retries only the failed device and sends a later request on the same item', async () => {
  const {push,db}=fixture();
  const a=device('desktop'), b=device('phone');
  for (const dev of [a,a,b]) push.register(dev.subscription);
  assert.throws(()=>push.register(device('third').subscription));
  push.enqueue(event); push.enqueue(event);
  const receives=[], calls=[];
  let offline=true;
  const send=async (url, req)=>{
    const dev = url===a.subscription.endpoint ? a : b;
    const data = dev.open(req.body);
    calls.push(url);
    assert.ok(new Headers(req.headers).get('Authorization').startsWith('vapid '));
    assert.equal(req.redirect,'error');
    if (dev===a && offline) return new Response(null,{status:503});
    receives.push([url,data]);
    return new Response(null,{status:201});
  };
  await Promise.all([push.flush(key,send),push.flush(key,send)]);
  assert.equal(calls.length,2);
  assert.deepEqual(receives,[[b.subscription.endpoint,event]]);
  offline=false;
  db.exec('UPDATE push_delivery SET next_at=0');
  push.enqueue(event);
  await push.flush(key,send);
  assert.deepEqual(receives.at(-1),[a.subscription.endpoint,event]);
  push.enqueue({...event,id:'reply:22'});
  await push.flush(key,send);
  assert.equal(receives.length,4);
  assert.equal(db.prepare('SELECT count(*) AS n FROM push_delivery').get().n,0);
  db.close();
});
test('only canonical chat links and permitted push services, revoke, expire, pause and resume', async () => {
  const {push,db}=fixture(); const a=device('a'), b=device('b');
  assert.throws(()=>push.register({...a.subscription,endpoint:'https://other.example/push'}));
  for (const url of ['https://other.example/chat?item=x',origin+'/chat?item=x&next=y',origin+'/board']) assert.throws(()=>push.enqueue({...event,url}));
  push.register(a.subscription);push.register(b.subscription);
  push.enqueue(event);
  const accepted=[];
  await push.flush(key,async url=>{
    accepted.push(url);
    return new Response(null,{status:url===a.subscription.endpoint?410:201});
  });
  assert.equal(accepted.length,2);
  assert.equal(push.registered(a.subscription.endpoint),false);
  push.enqueue({...event,id:'reply:23'});push.pause(true);
  push.enqueue({...event,id:'reply:24'});push.pause(false);
  assert.equal(db.prepare('SELECT count(*) AS n FROM push_delivery').get().n,0);
  push.enqueue({...event,id:'reply:25'});push.remove(b.subscription.endpoint);
  assert.equal(db.prepare('SELECT count(*) AS n FROM push_delivery').get().n,0);
  db.close();
});

function notificationsPage({ search = '', initialStatus, handlers }) {
  const ids = ['item', 'back', 'enable', 'install', 'status', 'remove', 'send', 'pause', 'message', 'test'];
  const elements = Object.fromEntries(ids.map(id => [id, { id, textContent: '', value: '', href: '', hidden: false, disabled: false, onclick: null, onsubmit: null }]));
  elements.remove.hidden = true;
  elements.enable.disabled = true;
  elements.send.disabled = true;
  elements.pause.disabled = true;
  const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/dev2', toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/fcm/send/dev2', keys: { p256dh: 'a', auth: 'b' } }), unsubscribe: async () => true };
  let currentSub = null;
  const reg = {
    pushManager: {
      getSubscription: async () => currentSub,
      subscribe: async () => { currentSub = sub; return sub; },
    },
  };
  const calls = [];
  let statusCount = 0;
  const fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    if (body.op === 'status') {
      statusCount += 1;
      if (statusCount === 1 && initialStatus) return new Response(JSON.stringify(initialStatus), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const res = await handlers(body, calls);
    return new Response(JSON.stringify(res.body), { status: res.status ?? 200, headers: { 'content-type': 'application/json' } });
  };
  const sandbox = {
    document: { getElementById: id => elements[id] },
    location: { search },
    navigator: { userAgent: 'Mozilla/5.0', platform: 'Linux', maxTouchPoints: 0, serviceWorker: { register: async () => {}, ready: Promise.resolve(reg) } },
    matchMedia: () => ({ matches: true }),
    Notification: { requestPermission: async () => 'granted' },
    PushManager: function() {},
    URLSearchParams,
    Uint8Array,
    atob: s => Buffer.from(s, 'base64').toString('binary'),
    crypto: { randomUUID: () => '11111111-1111-4111-8111-111111111111' },
    fetch,
    encodeURIComponent,
    Error,
  };
  sandbox.window = sandbox;
  runInNewContext(readFileSync(new URL('../web/notifications.js', import.meta.url), 'utf8'), sandbox);
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r)); };
  return { elements, calls, settle };
}

test('notifications page separates registration, status refresh, and test scheduling failures (#73)', async () => {
  const pubKey = Buffer.from('test-key').toString('base64url');
  const guidedSearch = '?item=proj/task:1&trial=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  // 1. 2nd device register succeeds, guided test scheduling fails -> shows registered 2 devices + failure, allows test-only retry
  {
    let failTest = true;
    const page = notificationsPage({
      search: guidedSearch,
      initialStatus: { ok: true, registered: false, deviceCount: 1, paused: false, publicKey: pubKey },
      handlers: body => {
        if (body.op === 'register') return { body: { ok: true } };
        if (body.op === 'status') return { body: { ok: true, registered: true, deviceCount: 2, paused: false, publicKey: pubKey } };
        if (body.op === 'test') return failTest ? { status: 500, body: { ok: false, code: 'INTERNAL' } } : { body: { ok: true } };
        return { body: { ok: true } };
      },
    });
    await page.settle();
    assert.equal(page.elements.enable.hidden, false);
    assert.equal(page.elements.send.disabled, true);
    await page.elements.enable.onclick();
    await page.settle();
    assert.match(page.elements.status.textContent, /登録済み.*2台/);
    assert.equal(page.elements.enable.hidden, true, 'must hide register button once registered');
    assert.equal(page.elements.send.disabled, false, 'must enable test retry button');
    assert.match(page.elements.message.textContent, /登録.*テスト|試験/);

    // Retry test only -> must NOT call register again
    failTest = false;
    await page.elements.test.onsubmit({ preventDefault() {} });
    await page.settle();
    assert.equal(page.calls.filter(c => c.op === 'register').length, 1);
    assert.equal(page.calls.filter(c => c.op === 'test').length, 2);
  }

  // 2. Register succeeds, immediate status query fails -> must NOT keep unregistered state or ask for re-registration
  {
    const page = notificationsPage({
      search: guidedSearch,
      initialStatus: { ok: true, registered: false, deviceCount: 1, paused: false, publicKey: pubKey },
      handlers: body => {
        if (body.op === 'register') return { body: { ok: true } };
        if (body.op === 'status') return { status: 503, body: { ok: false, code: 'UNAVAILABLE' } };
        return { body: { ok: true } };
      },
    });
    await page.settle();
    await page.elements.enable.onclick();
    await page.settle();
    assert.match(page.elements.status.textContent, /登録済み/);
    assert.equal(page.elements.enable.hidden, true, 'must not ask to re-register when only status query failed');
    assert.equal(page.elements.send.disabled, false, 'test button stays usable after successful register');
    assert.equal(page.calls.filter(c => c.op === 'register').length, 1);
  }

  // 3. Register itself fails -> stays unregistered with 1 device and test disabled
  {
    const page = notificationsPage({
      search: guidedSearch,
      initialStatus: { ok: true, registered: false, deviceCount: 1, paused: false, publicKey: pubKey },
      handlers: body => {
        if (body.op === 'register') return { status: 400, body: { ok: false, detail: 'Remove an existing device before registering a third' } };
        return { body: { ok: true } };
      },
    });
    await page.settle();
    await page.elements.enable.onclick();
    await page.settle();
    assert.match(page.elements.status.textContent, /未登録.*1台/);
    assert.equal(page.elements.enable.hidden, false);
    assert.equal(page.elements.send.disabled, true);
  }

  // 4. Normal guided 2nd device success (control)
  {
    const page = notificationsPage({
      search: guidedSearch,
      initialStatus: { ok: true, registered: false, deviceCount: 1, paused: false, publicKey: pubKey },
      handlers: body => {
        if (body.op === 'register') return { body: { ok: true } };
        if (body.op === 'status') return { body: { ok: true, registered: true, deviceCount: 2, paused: false, publicKey: pubKey } };
        if (body.op === 'test') return { body: { ok: true } };
        return { body: { ok: true } };
      },
    });
    await page.settle();
    await page.elements.enable.onclick();
    await page.settle();
    assert.match(page.elements.status.textContent, /登録済み.*2台/);
    assert.equal(page.elements.enable.hidden, true);
    assert.equal(page.elements.send.disabled, false);
    assert.match(page.elements.message.textContent, /約1分後/);
    assert.equal(page.calls.filter(c => c.op === 'register').length, 1);
    assert.equal(page.calls.filter(c => c.op === 'test').length, 1);
  }

  // 5. Paused state after register -> skips guided test, test button stays disabled
  {
    const page = notificationsPage({
      search: guidedSearch,
      initialStatus: { ok: true, registered: false, deviceCount: 1, paused: true, publicKey: pubKey },
      handlers: body => {
        if (body.op === 'register') return { body: { ok: true } };
        if (body.op === 'status') return { body: { ok: true, registered: true, deviceCount: 2, paused: true, publicKey: pubKey } };
        return { body: { ok: true } };
      },
    });
    await page.settle();
    await page.elements.enable.onclick();
    await page.settle();
    assert.match(page.elements.status.textContent, /登録済み.*2台.*停止中/);
    assert.equal(page.elements.enable.hidden, true);
    assert.equal(page.elements.send.disabled, true);
    assert.equal(page.calls.filter(c => c.op === 'test').length, 0);
  }
});
