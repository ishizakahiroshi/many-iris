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
