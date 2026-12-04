import assert from "node:assert/strict";
import {test} from "node:test";
import {Worker} from "node:worker_threads";
import {once} from "node:events";
import {mkdtempSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";

import {fixtureTitle,openCapacity,initializeCapacity,reserve,take,settle} from "../src/fixture-capacity.mjs";

const policy = {project:"example",target:"local-claude",slots:1,startsPerDay:2,quotaPerDay:2,cooldownMs:0};
const job = id => ({project:policy.project,target:policy.target,title:fixtureTitle,requestId:id});

function fixture(override={}) {
  const dir = mkdtempSync(join(tmpdir(),"receiver-capacity-"));
  const file = join(dir,"receiver.db");
  const db = openCapacity(file,true);
  initializeCapacity(db,{...policy,...override});
  return {db,file,close:()=>{db.close();rmSync(dir,{recursive:true,force:true});}};
}

test("receiver holds one durable slot and rejects replay, unauthorized work and stale receipts", () => {
  const f=fixture(); const now=Date.now();
  try {
    assert.throws(()=>reserve(f.db,{...job("one"),title:"unlisted"},now));
    const grant=reserve(f.db,job("one"),now);
    assert.deepEqual(reserve(f.db,job("one"),now+5),grant);
    assert.equal(reserve(f.db,job("two"),now),null);
    const run={...job("one"),generation:1,reservationId:grant.reservationId};
    assert.equal(take(f.db,{...run,reservationId:"different"},now),false);
    assert.equal(take(f.db,{...run,generation:0},now),false);
    assert.equal(take(f.db,run,now+1),true);
    const other=openCapacity(f.file);
    try { assert.equal(take(other,run,now+2),false); } finally {other.close();}
    assert.equal(settle(f.db,{...run,generation:2},true),false);
    assert.equal(settle(f.db,run,false),true);
    assert.equal(reserve(f.db,job("other"),now+2*86400000),null,"unknown retains slot");
  } finally {f.close();}
});

test("expiry, settled run, rolling quota and cooldown",()=>{
  const f=fixture({slots:2,quotaPerDay:1,cooldownMs:100});const now=Date.now();
  try {
    const grant=reserve(f.db,job("one"),now);
    assert.equal(take(f.db,{...job("one"),generation:1,reservationId:grant.reservationId},grant.expiresAt),false);
    const two=reserve(f.db,job("two"),grant.expiresAt);
    const run={...job("two"),generation:3,reservationId:two.reservationId};
    assert.equal(take(f.db,run,grant.expiresAt+1),true);
    assert.equal(settle(f.db,run,true),true);
    assert.equal(reserve(f.db,job("three"),grant.expiresAt+101),null);
    assert.ok(reserve(f.db,job("three"),grant.expiresAt+1+86400000));
    assert.equal(reserve(f.db,job("one"),grant.expiresAt+1+86400000),null,"old request never reissued");
  } finally {f.close();}
});

test("independent SQLite connections race for one reservation",async()=>{
  const f=fixture();
  const code=`import {parentPort,workerData} from "node:worker_threads";
    const m=await import(workerData.module);
    const db=m.openCapacity(workerData.file);
    parentPort.postMessage("ready");
    parentPort.once("message",()=>{try{parentPort.postMessage(m.reserve(db,workerData.job));}finally{db.close();}});`;
  const workers=[];
  try {
    const ready=[];
    for (const id of ["first","second"]) {
      const w=new Worker(new URL("data:text/javascript,"+encodeURIComponent(code)),{
        workerData:{file:f.file,module:new URL("../src/fixture-capacity.mjs",import.meta.url).href,job:job(id)}});
      workers.push(w);
      ready.push(once(w,"message"));
    }
    await Promise.all(ready);
    const result=workers.map(w=>once(w,"message"));
    workers.forEach(w=>w.postMessage("start"));
    const rows=await Promise.all(result);
    assert.equal(rows.filter(([proof])=>proof?.reserved).length,1);
  } finally {await Promise.all(workers.map(w=>w.terminate()));f.close();}
});
