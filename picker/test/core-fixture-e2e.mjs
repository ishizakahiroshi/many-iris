// Explicit integration check with a caller-supplied, pinned Core binary.
// Start at the board's normal MCP endpoint, use its single-request permit
// and local KV namespace, and read the result back after restarting the picker.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { openImprovementFixture } from "./improvement-fixture.mjs";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { fixtureTitle, openCapacity } from "../src/fixture-capacity.mjs";
import { verifiedFixtureBinary } from "../src/fixture-binary.mjs";
import { configFromEnv } from "../src/main.mjs";

const [binary, sha256, mode = "capture"] = process.argv.slice(2);
assert.ok(mode === "capture" || mode === "process", "select capture or process");
const pinned = verifiedFixtureBinary({PICKER_CORE_BINARY:binary, PICKER_CORE_SHA256:sha256});
const picker = fileURLToPath(new URL("../", import.meta.url));
const dir = await mkdtemp(join(tmpdir(),"iris-core-e2e-"));
let fixture;
try {
  fixture = await openImprovementFixture();
  const {board, url, project, initiator, target, keys, owner} = fixture;
  const {itemId, inputs, replay, history} = await fixture.promote(fixtureTitle);
  const keyFile = join(dir,"worker.key"), permitFile = join(dir,"one-request.json");
  const dbPath = join(dir,"capacity.sqlite");
  await writeFile(keyFile,keys[target],{mode:0o600});
  const env = {PICKER_CORE_BINARY:pinned, PICKER_CORE_SHA256:sha256, PICKER_CORE_PROJECT:project,
    PICKER_CAPACITY_DB:dbPath, PICKER_KEY_FILE:keyFile, PICKER_WRITER:target, PICKER_BOARD_URL:url,
    PICKER_PROJECTS:project, PICKER_EXECUTOR:"core-fixture", PICKER_CORE_FIXTURE_MODE:mode, PICKER_SINGLE_REQUEST_FILE:permitFile,
    PICKER_STATE_FILE:join(dir,"picker-state.json")};
  for (const name of ["SystemRoot","WINDIR","PATH","TMP","TEMP","TMPDIR"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  assert.throws(() => configFromEnv({...env, PICKER_CORE_FIXTURE_MODE:"unsupported"}), /fixture mode/);
  const invoke = (file,args,input) => new Promise((ok,fail)=>{
    const child = spawn(process.execPath,[resolve(picker,file),...args],{
      cwd:dir, env, windowsHide:true, stdio:["pipe","pipe","pipe"], timeout:30_000
    });
    let stdout="", stderr="";
    child.stdout.on("data", chunk => { stdout+=chunk; });
    child.stderr.on("data", chunk => { stderr+=chunk; });
    child.once("error",fail);
    child.once("close",code=>code===0 ? ok(stdout) : fail(Error(file+" exited "+code+": "+stderr)));
    child.stdin.end(input ? JSON.stringify(input) : undefined);
  });
  const before = await owner.call("board_list",{project,since_seq:0});
  assert.equal(before.items.length,1);
  assert.equal(before.items[0].item_id,itemId);
  assert.ok(!before.items[0].handoff?.request_id);
  assert.match(await invoke("src/main.mjs",["--once"]),/pass outcome: nothing/);
  const {item,handoff} = await owner.call("board_request_handoff",{item_id:itemId,to:target});
  const request = handoff.request_id;
  await writeFile(permitFile,JSON.stringify({board:url,actor:initiator,writer:target,project,
    created_at:item.created_at, item_id:itemId, request_id:request, expires_at:Date.now()+120_000}),{mode:0o600});
  const capacity = (action, input) => invoke("scripts/fixture-capacity.mjs",[action,dbPath],input);
  const pass = () => invoke("src/main.mjs",["--once"]);
  await capacity("init",{project,target,slots:1,startsPerDay:1,quotaPerDay:1,cooldownMs:0});
  assert.match(await pass(),/pass outcome: nothing/);
  const grant = JSON.parse(await capacity("reserve",{project,target,title:fixtureTitle,requestId:request}));
  assert.equal(grant.request,request);
  assert.match(await pass(),/pass outcome: accept-refused/);
  const kv = await board.getKVNamespace("DISPATCH_CAPACITY");
  await kv.put(JSON.stringify([project,target,request]),JSON.stringify(grant));
  assert.match(await pass(),/pass outcome: ran/);
  const snapshot = await owner.call("board_list",{project,since_seq:0});
  const finished = snapshot.items.find(i=>i.item_id===itemId);
  assert.equal(finished.state,"done");
  assert.equal(finished.handoff.state,"completed");
  assert.equal(finished.handoff.request_id,request);
  assert.equal(finished.handoff.generation,1);
  const summary = mode === "process" ? "Verified the local synthetic provider process." : "Verified the synthetic provider contract fixture.";
  assert.equal(snapshot.events.filter(e=>e.item_id===itemId && e.text?.includes(summary)).length,1);
  for (const input of inputs) assert.deepEqual((await history(input)).work,[
    {id:itemId,state:"done",handoff_state:"completed",request_id:request,generation:1}
  ]);
  await replay();
  assert.match(await pass(),/pass outcome: nothing/);
  const repeated = await owner.call("board_list",{project,since_seq:0});
  assert.deepEqual(repeated.items,snapshot.items);
  assert.deepEqual(repeated.events,snapshot.events);
  const db = openCapacity(dbPath);
  try {
    const row = db.prepare("SELECT id,phase,generation FROM reservations WHERE request=?").get(request);
    assert.equal(row.id,grant.reservationId);
    assert.equal(row.phase,"done");
    assert.equal(row.generation,1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reservations").get().n,1);
  } finally { db.close(); }
  console.log(JSON.stringify({mode,inputs:inputs.length,cards:1,itemId,request,unassigned:"skipped",core_sha256:sha256, missingLocalReservation:"skipped", missingBoardGrant:"refused",
    board:finished.handoff.state, generation:finished.handoff.generation, verifiedResults:1, replay:"skipped"}));
} finally {
  try { if (fixture) await fixture.dispose(); }
  finally { await rm(dir,{force:true,recursive:true,maxRetries:8,retryDelay:200}); }
}
