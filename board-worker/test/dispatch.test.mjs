// End-to-end test of the scheduled dispatcher against a stand-in Devin API
// (a local HTTP server whose answers this test controls), under
// `wrangler dev` with a real Durable Object. It covers what the stand-in
// tests in route.test.mjs cannot: the claim is written on the real board
// BEFORE the session starts, two scheduled ticks racing each other start
// one session, a lost start answer is never retried on its own and waits
// for board_resolve_dispatch, and work taken back while its session is
// still starting is refused to that session at accept time.
//
//   node test/dispatch.test.mjs
import { spawn, execFileSync } from "node:child_process";
import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { DISPATCH_DEDUPE_MS } from "../src/dispatch.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tempBase = process.env.BOARD_TEST_TEMP ?? tmpdir();
const temp = join(tempBase, `iris-board-dispatch-test-${Date.now()}`);
const port = 18000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;

const key = () => randomBytes(32).toString("hex");
const sha = (s) => createHash("sha256").update(s).digest("hex");
const K = { alpha: key(), devin: key() };
const writers = { schema_version: 1, writers: [
  { actor: "alpha", token_sha256: sha(K.alpha), enabled: true },
  { actor: "devin", token_sha256: sha(K.devin), enabled: true },
] };

// A stand-in for Cloudflare Access (same shape as test/board.test.mjs).
const certsPort = 19000 + Math.floor(Math.random() * 1000);
const team = `http://127.0.0.1:${certsPort}`;
const AUD = randomBytes(32).toString("hex");
const OWNER = "owner@example.com";
const signing = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KID = "test-kid-1";
const certsServer = createServer((req, res) => {
  if (req.url !== "/cdn-cgi/access/certs") { res.writeHead(404).end(); return; }
  const jwk = signing.publicKey.export({ format: "jwk" });
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys: [{ ...jwk, kid: KID, alg: "RS256", use: "sig" }] }));
});
const b64u = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
function jwt(claims = {}) {
  const now = Math.floor(Date.now() / 1000);
  const body = { iss: team, aud: [AUD], email: OWNER, iat: now, nbf: now, exp: now + 600, sub: "u1", type: "app", ...claims };
  const head = `${b64u({ alg: "RS256", kid: KID, typ: "JWT" })}.${b64u(body)}`;
  return `${head}.${createSign("RSA-SHA256").update(head).sign(signing.privateKey).toString("base64url")}`;
}
const jar = { "cf-access-jwt-assertion": jwt() };

// The Devin stand-in: records every start, and answers as this test says.
const devinPort = 17000 + Math.floor(Math.random() * 1000);
let devinMode = "ok";
let devinDelayMs = 0;
const devinPosts = [];
// "hang": the start never answers (its pass ends with the claim still claimed).
const hanging = [];
const devinServer = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const requestId = /request_id: (REQ-[0-9A-Za-z-]+)/.exec(body)?.[1] ?? "?";
  let prompt = "";
  try { prompt = String(JSON.parse(body).prompt ?? ""); } catch {}
  devinPosts.push({ request_id: requestId, at: Date.now(), prompt });
  if (devinMode === "hang") { hanging.push(res); return; }
  if (devinDelayMs) await new Promise((r) => setTimeout(r, devinDelayMs));
  if (devinMode === "fail") { res.writeHead(500).end("no"); return; }
  res.writeHead(200, { "content-type": "application/json" })
    .end(JSON.stringify({ session_id: `sess-${devinPosts.length}`, url: "https://app.devin.ai/sessions/x" }));
});
const postsFor = (request) => devinPosts.filter((p) => p.request_id === request).length;

let passed = 0;
const failures = [];
function check(name, condition, detail = "") {
  if (condition) passed += 1;
  else failures.push(`${name}${detail ? ` -- ${detail}` : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(name, cond, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return true;
    await sleep(250);
  }
  return cond();
}

function wranglerJs() {
  const local = join(root, "node_modules", "wrangler", "bin", "wrangler.js");
  if (!existsSync(local)) throw new Error("Run pnpm install in board-worker first");
  return local;
}
let child = null;
async function start() {
  child = spawn(process.execPath, [wranglerJs(), "dev", "--local", "--ip", "127.0.0.1", "--port", String(port),
    "--local-upstream", `127.0.0.1:${port}`, "--upstream-protocol", "http",
    "--persist-to", join(temp, "state"), "--env-file", join(temp, "test.env"), "--show-interactive-dev-session=false", "--test-scheduled"],
    { cwd: root, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" } });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${base}/healthz`);
      if (r.ok) return;
    } catch {}
    if (child.exitCode !== null) break;
    await sleep(500);
  }
  throw new Error(`wrangler dev did not start:\n${log.slice(-3000)}`);
}
function stop() {
  if (child === null || child.exitCode !== null) return;
  if (process.platform === "win32") {
    try { execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
  } else child.kill("SIGTERM");
  child = null;
}

/** Moves the dispatcher's rows back in time in the stopped, temporary workerd
 * database (this test's synthetic rows only): all of them, or one request's.
 * Returns how many rows moved. */
function ageDispatchRows(ms, request = null) {
  for (const file of readdirSync(temp, { recursive: true }).filter((name) => String(name).endsWith(".sqlite"))) {
    const db = new DatabaseSync(join(temp, String(file)));
    try {
      if (!db.prepare("SELECT name FROM sqlite_master WHERE name='dispatch_log'").get()) continue;
      const moved = request === null
        ? db.prepare("UPDATE dispatch_log SET at=at-?").run(ms)
        : db.prepare("UPDATE dispatch_log SET at=at-? WHERE request_id=?").run(ms, request);
      return Number(moved.changes);
    } finally {
      db.close();
    }
  }
  throw new Error("Temporary dispatch database not found");
}
/** Stops the board, changes its stopped database, and starts it again. */
async function restartWith(change) {
  stop();
  await sleep(1500);
  const out = change();
  await start();
  return out;
}

let rpcId = 0;
async function call(token, tool, args) {
  const r = await fetch(`${base}/board/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name: tool, arguments: args } }),
  });
  const body = await r.json();
  if (body.error) return { rpcError: body.error };
  return body.result.structuredContent;
}
const code = (res) => res?.error?.code ?? res?.rpcError?.code ?? "OK";
const tick = () => fetch(`${base}/__scheduled?cron=*/10+*+*+*+*`);
const eventsOf = async (id) => (await call(K.alpha, "board_list", {})).events.filter((e) => e.item_id === id);
const handoffOf = async (id) => (await call(K.alpha, "board_list", { since_seq: 999999 })).items.find((i) => i.item_id === id)?.handoff;
const ownerPost = (body) => fetch(`${base}/api/board/item`, {
  method: "POST", headers: { "content-type": "application/json", origin: base, ...jar }, body: JSON.stringify(body),
});
const ownerCode = async (body) => { const a = await ownerPost(body); return `${a.status} ${(await a.json()).code ?? "OK"}`; };

async function main() {
  mkdirSync(temp, { recursive: true });
  writeFileSync(join(temp, "test.env"),
    `BOARD_WRITERS='${JSON.stringify(writers)}'\nACCESS_TEAM_DOMAIN=${team}\nACCESS_AUD=${AUD}\nBOARD_OWNERS=${OWNER}\nBOARD_PUBLIC_ORIGIN=${base}\nDEVIN_API_KEY=test-devin-key\nDEVIN_SESSIONS_URL=http://127.0.0.1:${devinPort}/sessions\n`);
  await new Promise((r) => certsServer.listen(certsPort, "127.0.0.1", r));
  await new Promise((r) => devinServer.listen(devinPort, "127.0.0.1", r));
  await start();

  await call(K.alpha, "board_upsert_item", { item_id: "dp", project: "demo", kind: "project", title: "Demo", state: "in_progress" });
  // The owner hands the work to devin on the page: only the owner's own
  // requests start Devin. The page's hand runs a dispatcher pass right away,
  // so the stand-in's answer is set before the work is piled.
  const pile = async (id) => {
    await call(K.alpha, "board_upsert_item", { item_id: id, project: "demo", kind: "task", title: `work ${id}`, state: "planned" });
    const hand = await (await ownerPost({ op: "hand", item_id: id, to: "devin" })).json();
    return hand.handoff?.request_id ?? "";
  };

  // --- only the owner's own requests start Devin. These run first, while the
  // day's cap has room, so a start that should not happen would show.
  await call(K.alpha, "board_upsert_item", { item_id: "dw", project: "demo", kind: "task", title: "work dw", state: "planned" });
  const reqW = (await call(K.alpha, "board_request_handoff", { item_id: "dw", to: "devin" })).handoff?.request_id ?? "";
  await tick();
  await sleep(1500);
  check("work a writer handed to devin starts no session", reqW.startsWith("REQ-") && postsFor(reqW) === 0, `posts=${postsFor(reqW)}`);

  await call(K.alpha, "board_upsert_item", { item_id: "db", project: "demo", kind: "task", title: "work db", state: "planned" });
  const reqB = (await (await ownerPost({ op: "hand", item_id: "db", to: "hold" })).json()).handoff?.request_id ?? "";
  await call(K.alpha, "board_route_handoff", { item_id: "db", to: null });
  check("a writer sending the owner's request back to the board's choice is recorded as the one who chose", (await handoffOf("db"))?.to_set_by === "alpha", JSON.stringify(await handoffOf("db")));
  await tick();
  await waitFor("routed", async () => (await handoffOf("db"))?.to != null);
  await sleep(1500);
  const routedBack = await handoffOf("db");
  // Nobody else is picking up, and devin is passed over for work it would
  // not start, so the order puts it on hold rather than parking it at devin.
  check("the board's pick for it names the dispatcher, not the owner, and is not devin", routedBack?.to === "hold" && routedBack?.to_set_by === "dispatcher", JSON.stringify(routedBack));
  check("the event says devin was passed over", (await eventsOf("db")).some((e) => e.actor === "dispatcher" && e.text.includes("devin passed over")));
  check("and it starts no session", reqB.startsWith("REQ-") && postsFor(reqB) === 0, `posts=${postsFor(reqB)}`);

  // --- a claimed start, confirmed by its answer. The owner hands the work
  // over on hold, a writer renames it and changes its reference, and the
  // owner then routes it to devin: the session is given the title the work
  // was handed over with, and not the reference written afterwards.
  await call(K.alpha, "board_upsert_item", { item_id: "dt1", project: "demo", kind: "task", title: "work dt1", state: "planned" });
  const req1 = (await (await ownerPost({ op: "hand", item_id: "dt1", to: "hold" })).json()).handoff?.request_id ?? "";
  await call(K.alpha, "board_upsert_item", { item_id: "dt1", title: "renamed dt1", source_ref: "https://example.com/renamed" });
  check("the owner routes the work to devin", (await ownerCode({ op: "route", item_id: "dt1", to: "devin" })) === "200 OK");
  check("work is handed to devin", req1.startsWith("REQ-"), req1);
  await tick();
  check("the dispatcher starts one session", await waitFor("post", () => postsFor(req1) === 1), `posts=${postsFor(req1)}`);
  const prompt1 = devinPosts.find((p) => p.request_id === req1)?.prompt ?? "";
  check("the session is given the title the work was handed over with", prompt1.includes(JSON.stringify("work dt1")) && !prompt1.includes("renamed"), prompt1);
  check("the session is not given a reference written after the handover", !prompt1.includes("example.com"), prompt1);
  check("the start is recorded on the board", await waitFor("event", async () =>
    (await eventsOf("dt1")).some((e) => e.actor === "dispatcher" && e.text.startsWith(`dispatched ${req1} to devin session`))));
  await tick();
  await sleep(1500);
  check("a started request is not started twice", postsFor(req1) === 1, `posts=${postsFor(req1)}`);
  // The session takes the work: the accept answer gives it the title kept
  // at the handover, and not the item's current title or reference.
  const taken1 = await call(K.devin, "board_accept_handoff", { item_id: "dt1", request_id: req1 });
  check("the devin session takes the work", taken1?.ok === true && taken1?.handoff?.accepted_by === "devin", JSON.stringify(taken1));
  check("the accept answer gives the title kept at the handover", taken1?.handoff?.title === "work dt1", JSON.stringify(taken1?.handoff));
  check("the accept answer leaves out the item's current title and reference",
    taken1?.item?.item_id === "dt1" && !("title" in (taken1?.item ?? {})) && !("source_ref" in (taken1?.item ?? {})) && !JSON.stringify(taken1).includes("renamed"), JSON.stringify(taken1?.item));
  const again1 = await call(K.devin, "board_accept_handoff", { item_id: "dt1", request_id: req1 });
  check("a retried accept leaves them out too", again1?.ok === true && again1?.changed === false && !("title" in (again1?.item ?? {})) && !JSON.stringify(again1).includes("example.com"), JSON.stringify(again1?.item));

  // --- two ticks racing: the atomic claim lets only one of them start it
  devinDelayMs = 900;
  const req2 = await pile("dt2");
  await Promise.all([tick(), tick()]);
  await waitFor("post", () => postsFor(req2) >= 1);
  await sleep(2500);
  devinDelayMs = 0;
  check("two racing ticks start one session", postsFor(req2) === 1, `posts=${postsFor(req2)}`);

  // --- the start's answer is lost: unknown, never retried, settled by a person
  devinMode = "fail";
  const req3 = await pile("dt3");
  await tick();
  check("the failing start was tried once", await waitFor("post", () => postsFor(req3) === 1), `posts=${postsFor(req3)}`);
  check("the board is told the outcome is unknown", await waitFor("event", async () =>
    (await eventsOf("dt3")).some((e) => e.actor === "dispatcher" && e.text.includes(`dispatch of ${req3}`) && e.text.includes("unknown"))));
  await tick();
  await sleep(1500);
  check("an unknown start is never retried on its own", postsFor(req3) === 1, `posts=${postsFor(req3)}`);
  check("settling a dispatch that is not unknown is refused",
    code(await call(K.alpha, "board_resolve_dispatch", { request_id: req1, resolution: "retry" })) === "HANDOFF_CONFLICT");
  const settled = await call(K.alpha, "board_resolve_dispatch", { request_id: req3, resolution: "retry" });
  check("a person settles the unknown start as not running", settled.ok === true && settled.changed === true, JSON.stringify(settled));
  devinMode = "ok";
  await tick();
  check("after the settlement the dispatcher starts it again", await waitFor("post", () => postsFor(req3) === 2), `posts=${postsFor(req3)}`);

  // --- settled as started: the session takes the work itself
  devinMode = "fail";
  const req4 = await pile("dt4");
  await tick();
  check("the second failing start was tried once", await waitFor("post", () => postsFor(req4) === 1), `posts=${postsFor(req4)}`);
  await waitFor("event", async () => (await eventsOf("dt4")).some((e) => e.text.includes("unknown")));
  const settledStarted = await call(K.alpha, "board_resolve_dispatch", { request_id: req4, resolution: "started", session_id: "sess-manual" });
  check("a person settles the unknown start as running", settledStarted.ok === true, JSON.stringify(settledStarted));
  check("the settlement is recorded on the item", (await eventsOf("dt4")).some((e) => e.text.includes("sess-manual")), "");
  check("settling it twice is refused", code(await call(K.alpha, "board_resolve_dispatch", { request_id: req4, resolution: "retry" })) === "HANDOFF_CONFLICT");
  devinMode = "ok";
  await tick();
  await sleep(1500);
  check("a session settled as started is not started again", postsFor(req4) === 1, `posts=${postsFor(req4)}`);

  // --- taken back while its session is still starting
  devinDelayMs = 1200;
  const req5 = await pile("dt5");
  const racing = tick();
  check("the start begins", await waitFor("post", () => postsFor(req5) === 1, 10000), `posts=${postsFor(req5)}`);
  check("the owner takes the work back while it is starting", (await ownerCode({ op: "take_back", item_id: "dt5" })) === "200 OK");
  await racing;
  await sleep(2500);
  devinDelayMs = 0;
  check("the work stays taken back", (await handoffOf("dt5")) === null);
  check("the started session is refused the work at accept time",
    code(await call(K.devin, "board_accept_handoff", { item_id: "dt5", request_id: req5 })) === "HANDOFF_CONFLICT");
  check("the session did start once (it cannot be unstarted)", postsFor(req5) === 1, `posts=${postsFor(req5)}`);

  // --- a taker of work that is not for devin still gets the item as it is
  await call(K.alpha, "board_upsert_item", { item_id: "dn", project: "demo", kind: "task", title: "work dn", state: "planned" });
  const reqN = (await call(K.alpha, "board_request_handoff", { item_id: "dn" })).handoff?.request_id ?? "";
  const takenN = await call(K.alpha, "board_accept_handoff", { item_id: "dn", request_id: reqN });
  check("a taker of other work still gets the item's title", takenN?.ok === true && takenN?.item?.title === "work dn", JSON.stringify(takenN));

  // --- a fresh day: the requests still waiting for devin are taken back, so
  // none of them starts again, and the rows above move a day back, so the
  // day's cap has room for the cases below.
  for (const id of ["dt2", "dt3", "dt4"]) await ownerPost({ op: "take_back", item_id: id });
  await restartWith(() => ageDispatchRows(25 * 60 * 60 * 1000));

  // --- a request taken back while another one of the same pass is starting
  // is not started: the claim reads the request as the board holds it now.
  check("the owner stops everything", (await ownerCode({ op: "pause", paused: true })) === "200 OK");
  const reqQ1 = await pile("dq1");
  const reqQ2 = await pile("dq2");
  await sleep(1500);
  check("nothing starts while everything is stopped", reqQ1.startsWith("REQ-") && reqQ2.startsWith("REQ-") && postsFor(reqQ1) === 0 && postsFor(reqQ2) === 0);
  devinDelayMs = 2000;
  check("the owner resumes, which runs one pass", (await ownerCode({ op: "pause", paused: false })) === "200 OK");
  check("the pass starts the first request", await waitFor("post", () => postsFor(reqQ1) === 1, 10000), `posts=${postsFor(reqQ1)}`);
  check("the owner takes the second back while the first is starting", (await ownerCode({ op: "take_back", item_id: "dq2" })) === "200 OK");
  await sleep(3500);
  devinDelayMs = 0;
  check("the request taken back in the middle of the pass is not started", postsFor(reqQ2) === 0, `posts=${postsFor(reqQ2)}`);
  await ownerPost({ op: "take_back", item_id: "dq1" });

  // --- a claim whose outcome was never written (the start never answered and
  // its pass ended) is settled by a person once it is older than a start takes.
  devinMode = "hang";
  const reqH = await pile("dh");
  check("the hanging start was tried once", await waitFor("post", () => postsFor(reqH) === 1, 10000), `posts=${postsFor(reqH)}`);
  check("a claim still in flight cannot be settled",
    code(await call(K.alpha, "board_resolve_dispatch", { request_id: reqH, resolution: "retry" })) === "HANDOFF_CONFLICT");
  devinMode = "ok";
  const aged = await restartWith(() => ageDispatchRows(DISPATCH_DEDUPE_MS + 60_000, reqH));
  for (const res of hanging.splice(0)) res.destroy();
  check("the claim was left behind", aged === 1, `rows=${aged}`);
  const statusH = await call(K.alpha, "board_request_status", { item_id: "dh" });
  check("a claim left without its outcome asks a person", statusH?.lifecycle?.stage === "dispatch_unknown", JSON.stringify(statusH?.lifecycle));
  const settledH = await call(K.alpha, "board_resolve_dispatch", { request_id: reqH, resolution: "retry" });
  check("a person settles a claim left without its outcome", settledH?.ok === true && settledH?.changed === true, JSON.stringify(settledH));
  await ownerPost({ op: "take_back", item_id: "dh" });

  // --- settling a request that reached its per-request cap says it will not be started again
  devinMode = "fail";
  const reqU = await pile("du");
  check("the failing start was tried", await waitFor("post", () => postsFor(reqU) === 1), `posts=${postsFor(reqU)}`);
  await waitFor("event", async () => (await eventsOf("du")).some((e) => e.text.includes("is unknown")));
  const firstSettle = await call(K.alpha, "board_resolve_dispatch", { request_id: reqU, resolution: "retry" });
  check("settling the first attempt says the dispatcher may start it again", firstSettle?.ok === true && firstSettle?.will_restart === true, JSON.stringify(firstSettle));
  await tick();
  check("the dispatcher starts it once more", await waitFor("post", () => postsFor(reqU) === 2), `posts=${postsFor(reqU)}`);
  await waitFor("event", async () => (await eventsOf("du")).filter((e) => e.text.includes("is unknown")).length === 2);
  const lastSettle = await call(K.alpha, "board_resolve_dispatch", { request_id: reqU, resolution: "retry" });
  const settleNotes = (await eventsOf("du")).filter((e) => e.text.includes("settled by")).map((e) => e.text);
  check("settling at the cap says the dispatcher will not start it again", lastSettle?.ok === true && lastSettle?.will_restart === false &&
    settleNotes.length === 2 && settleNotes.some((t) => t.includes("may start one again")) && settleNotes.some((t) => t.includes("will not start it again")), JSON.stringify({ lastSettle, settleNotes }));
  devinMode = "ok";
  await tick();
  await sleep(1500);
  check("a request at its cap is not started again", postsFor(reqU) === 2, `posts=${postsFor(reqU)}`);
}

let crashed = null;
try {
  await main();
} catch (e) {
  crashed = e;
} finally {
  stop();
  certsServer.close();
  devinServer.closeAllConnections?.();
  devinServer.close();
  await sleep(1000);
  if (existsSync(temp)) rmSync(temp, { recursive: true, force: true });
}
if (crashed) {
  console.error(`CRASHED: ${crashed.stack ?? crashed}`);
  console.error(`before the crash: passed ${passed}, failed ${failures.length}`);
  for (const f of failures) console.error(`FAIL ${f}`);
  process.exit(2);
}
console.log(`passed ${passed}, failed ${failures.length}`);
for (const f of failures) console.log(`FAIL ${f}`);
process.exit(failures.length ? 1 : 0);
