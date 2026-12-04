// Exercises normal picker and owner entry points against persisted local Wrangler storage.
// node test/picker-e2e.test.mjs [<Core binary> <SHA-256> [<many-ai-cli Rust test binary>]]
// The optional runs exercise the pinned picker and the CLI taker using test-only providers.
import { spawn, execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once as eventOnce } from "node:events";
import { createHash, generateKeyPairSync, sign, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BoardClient, BoardUnreachable } from "../src/board-client.mjs";
import { CommandExecutor, RecordExecutor } from "../src/executors.mjs";
import { runPass } from "../src/picker.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const boardRoot = join(here, "..", "..", "board-worker");
const temp = join(tmpdir(), `iris-picker-e2e-${Date.now()}`);
const port = 19000 + Math.floor(Math.random() * 900);
const base = `http://127.0.0.1:${port}`;

const key = () => randomBytes(32).toString("hex");
const sha = (s) => createHash("sha256").update(s).digest("hex");
const K = { alpha: key(), picker: key(), restricted: key(), local: key() };
const writers = {
  schema_version: 1,
  writers: [
    { actor: "local-claude", token_sha256: sha(K.local), enabled: true },
    { actor: "alpha", token_sha256: sha(K.alpha), enabled: true },
    { actor: "muse", token_sha256: sha(K.picker), enabled: true },
    { actor: "grokbot", token_sha256: sha(K.restricted), enabled: true, policy: "restricted" },
  ],
};

let passed = 0;
const failures = [];
function check(name, condition, detail = "") {
  if (condition) passed += 1;
  else failures.push(`${name}${detail ? ` -- ${detail}` : ""}`);
}

const aud = key(), signing = generateKeyPairSync("rsa", { modulusLength: 2048 });
const certs = createServer((req, res) => {
  if (req.url !== "/cdn-cgi/access/certs") return res.writeHead(404).end();
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
    keys: [{ ...signing.publicKey.export({ format: "jwk" }), kid: "owner", alg: "RS256", use: "sig" }],
  }));
});
let issuer;
function ownerPost(body, authorized = true) {
  const headers = { "content-type": "application/json", origin: base };
  if (authorized) {
    const now = Math.floor(Date.now() / 1000), encode = obj => Buffer.from(JSON.stringify(obj)).toString("base64url");
    const head = encode({ alg: "RS256", kid: "owner", typ: "JWT" }) + "." +
      encode({ iss: issuer, aud: [aud], email: "owner@example.com", iat: now, nbf: now, exp: now + 600, sub: "u1", type: "app" });
    headers["cf-access-jwt-assertion"] = head + "." + sign("RSA-SHA256", Buffer.from(head), signing.privateKey).toString("base64url");
  } else headers.authorization = "Bearer " + K.alpha;
  return fetch(base + "/api/board/item", { method: "POST", headers, body: JSON.stringify(body) });
}
const artifactBytes = "verified synthetic work\n";
function reviewed(item, artifact) {
  const bytes = readFileSync(artifact);
  assert.equal(bytes.toString("utf8"), artifactBytes, "independent artifact contents");
  return { op: "review_done", item_id: item.item_id, request_id: item.handoff.request_id,
    generation: item.handoff.generation, expected_revision: item.revision, stopped_confirmed: true,
    evidence: "Verified review-artifact.txt contents and SHA-256 " + sha(bytes) };
}
async function verifyReview(client, item, artifact) {
  assert.throws(() => reviewed(item, artifact + ".missing"), { code: "ENOENT" });
  const request = reviewed(item, artifact);
  assert.equal((await ownerPost(request, false)).status, 401);
  for (const change of [{ evidence: " " }, { stopped_confirmed: false }, { generation: request.generation + 1 },
    { request_id: "superseded" }, { expected_revision: request.expected_revision + 1 }]) {
    assert.ok(!(await ownerPost({ ...request, ...change })).ok, JSON.stringify(change));
  }
  const responses = await Promise.all([ownerPost(request), ownerPost(request)]);
  const results = await Promise.all(responses.map(res => res.json()));
  assert.deepEqual(results.map(r => r.changed).sort(), [false, true], JSON.stringify(results));
  const board = await client.call("board_list", { since_seq: 0 });
  const final = board.items.find(i => i.item_id === item.item_id);
  assert.equal(final.state, "done");
  assert.equal(final.revision, item.revision + 1);
  assert.equal(final.waiting_reason, null);
  assert.equal(final.handoff.state, "completed");
  assert.equal(final.handoff.phase, "検収済み");
  assert.equal(final.handoff.request_id, request.request_id);
  assert.equal(final.handoff.generation, request.generation);
  const status = await client.call("board_request_status", { item_id: item.item_id });
  assert.equal(status.lifecycle.stage, "completed");
  assert.equal(status.request_id, request.request_id);
  assert.equal(board.events.filter(e => e.item_id === item.item_id && e.text.includes(request.evidence)).length, 1);
}
let child = null;
async function start() {
  const wranglerJs = join(boardRoot, "node_modules", "wrangler", "bin", "wrangler.js");
  if (!existsSync(wranglerJs)) throw new Error("Run npm install in board-worker first");
  mkdirSync(temp, { recursive: true });
  writeFileSync(join(temp, "test.env"),
    `BOARD_WRITERS='${JSON.stringify(writers)}'\nACCESS_TEAM_DOMAIN=${issuer}\nACCESS_AUD=${aud}\nBOARD_OWNERS=owner@example.com\nBOARD_LEASE_MS=3000\nBOARD_PUBLIC_ORIGIN=${base}\n`);
  child = spawn(process.execPath, [wranglerJs, "dev", "--local", "--ip", "127.0.0.1", "--port", String(port),
    "--local-upstream", `127.0.0.1:${port}`, "--upstream-protocol", "http",
    "--persist-to", join(temp, "state"), "--env-file", join(temp, "test.env"), "--show-interactive-dev-session=false"],
    { cwd: boardRoot, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" } });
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
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`wrangler dev did not start:\n${log.slice(-3000)}`);
}
async function stop() {
  if (child === null || child.exitCode !== null) return;
  const closed = eventOnce(child, "exit");
  if (process.platform === "win32") {
    try { execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
  } else child.kill("SIGTERM");
  await closed;
  child = null;
}

const freshState = () => {
  const s = { runs: 0 };
  return { runsToday: () => s.runs, recordRun: () => { s.runs += 1; } };
};

try {
  await new Promise(r => certs.listen(0, "127.0.0.1", r));
  issuer = "http://127.0.0.1:" + certs.address().port;
  await start();
  const alpha = new BoardClient({ url: `${base}/board/mcp`, key: K.alpha });
  const pickerClient = new BoardClient({ url: `${base}/board/mcp`, key: K.picker });
  const config = { writer: "muse", projects: [], ownerOnly: false, heartbeatMs: 200, maxRunsPerDay: 6 };

  // Work handed to the picker, and work handed to somebody else.
  await alpha.call("board_upsert_item", { item_id: "job1", project: "demo", kind: "task", title: "Write the summary", state: "planned" });
  const handed = await alpha.call("board_request_handoff", { item_id: "job1", to: "muse" });
  check("the handoff was issued", handed?.handoff?.state === "requested" && typeof handed.handoff.request_id === "string", JSON.stringify(handed?.handoff));
  await alpha.call("board_upsert_item", { item_id: "job2", project: "demo", kind: "task", title: "Not for the picker", state: "planned" });
  await alpha.call("board_request_handoff", { item_id: "job2", to: "devin" });

  const executor = new RecordExecutor();
  const outcome = await runPass({ client: pickerClient, config, executor, state: freshState() });
  check("the pass ran the picker's job", outcome.kind === "ran" && outcome.finished === true, JSON.stringify(outcome));
  check("the executor received the handed-over title", executor.jobs.length === 1 && executor.jobs[0].title === "Write the summary");

  const items = await pickerClient.listItems();
  const job1 = items.find((i) => i.item_id === "job1");
  const job2 = items.find((i) => i.item_id === "job2");
  check("job1 is done on the board", job1?.state === "done", JSON.stringify(job1?.state));
  check("job1's handoff is completed with a generation", job1?.handoff?.state === "completed" && job1?.handoff?.generation === 1, JSON.stringify(job1?.handoff));
  check("job2 was left exactly as it was", job2?.state === "planned" && job2?.handoff?.state === "requested", JSON.stringify(job2?.handoff));

  const second = await runPass({ client: pickerClient, config, executor: new RecordExecutor(), state: freshState() });
  check("a second pass finds nothing to take", second.kind === "nothing", JSON.stringify(second));

  // The record of the run is on the board as events.
  const withEvents = await pickerClient.call("board_list", { since_seq: 0 });
  const texts = (withEvents.events ?? []).filter((e) => e.item_id === "job1").map((e) => e.text ?? "");
  check("the run's start and record are events on job1",
    texts.some((t) => t.includes("開始")) && texts.some((t) => t.includes("記録のみ")),
    JSON.stringify(texts));

  await alpha.call("board_upsert_item", { item_id: "phase-job", project: "demo", kind: "task", title: "Check fixtures", state: "planned" });
  await alpha.call("board_request_handoff", { item_id: "phase-job", to: "muse" });
  const fixture = `
    const { writeSync } = require('node:fs');
    console.error('awaiting_input');
    writeSync(3, 'investig');
    writeSync(3, 'ating\\n' + 'x'.repeat(128) + 'testing\\n' + 'testing\\ntesting\\n');
    writeSync(3, 'worker_started\\nchecking_submission\\n');
    console.log('fixture result');
  `;
  const command = new CommandExecutor({ command: process.execPath, args: ["-e", fixture] });
  const phaseRun = await runPass({ client: pickerClient, config, executor: command, state: freshState() });
  check("a real command with milestones still completes", phaseRun.finished === true);
  const phaseBoard = await alpha.call("board_list", { since_seq: 0 });
  const phaseNotes = phaseBoard.events.filter(e => e.item_id === "phase-job" && e.text.startsWith("工程："));
  check("only explicit changes are published, in order, before completion",
    phaseNotes.map(e => e.text).join("/") === "工程：作業コマンド起動/工程：調査中/工程：テスト中/工程：担当AI起動/工程：提出前検査中", JSON.stringify(phaseNotes));
  const latest = phaseBoard.items.find(i => i.item_id === "phase-job").handoff;
  check("the stored phase has its own report time", latest.phase === "提出前検査中" && latest.phase_at === phaseNotes.at(-1)?.at);

  const restrictedClient = new BoardClient({ url: `${base}/board/mcp`, key: K.restricted });
  // Optional: a pinned Core and a stand-in Claude behind the normal --once CLI.
  if (process.argv.length > 2) {
    const [binary, digest] = process.argv.slice(2);
    const boardFile = join(temp, "worker-board.json");
    const envFile = join(temp, "worker.env"), keyFile = join(temp, "worker.key");
    const fake = join(temp, "review-fixture.mjs"), checkout = join(temp, "checkout");
    mkdirSync(checkout);
    writeFileSync(keyFile, K.picker);
    writeFileSync(envFile, "ANTHROPIC_API_KEY=synthetic-only\n");
    writeFileSync(boardFile, JSON.stringify({ repos: [{ project: "demo", path: checkout }], local_taker: { env_file: envFile } }));
    writeFileSync(fake, `import { writeFileSync } from "node:fs"; for await (const _ of process.stdin) {}\nwriteFileSync("review-artifact.txt", ${JSON.stringify(artifactBytes)}, {flag:"wx"}); console.log(JSON.stringify({type:"result",subtype:"success",result:"Finished https://github.com/example/demo/pull/999"}));`);
    const env = Object.fromEntries(["SystemRoot", "WINDIR", "PATH", "TMP", "TEMP", "TMPDIR"]
      .filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));
    Object.assign(env, { PICKER_BOARD_URL: `${base}/board/mcp`, PICKER_KEY_FILE: keyFile, PICKER_WRITER: "muse",
      PICKER_PROJECTS: "demo", PICKER_OWNER_ONLY: "0", PICKER_STATE_FILE: join(temp, "review-picker-state.json"),
      PICKER_EXECUTOR: "command", PICKER_COMMAND: process.execPath, PICKER_COMMAND_ARGS: JSON.stringify([join(here, "..", "workers", "local-claude.mjs")]),
      LOCAL_WORKER_CLAUDE: JSON.stringify([process.execPath, fake]), LOCAL_WORKER_BOARD_JSON: boardFile,
      LOCAL_WORKER_CLAUDE_PLANNER: "core", PICKER_CORE_BINARY: binary, PICKER_CORE_SHA256: digest });
    await alpha.call("board_upsert_item", { item_id: "review-job", project: "demo", kind: "task", title: "Review changes", state: "planned" });
    const issued = await alpha.call("board_request_handoff", { item_id: "review-job", to: "muse" });
    const once = () => execFileSync(process.execPath, [join(here, "..", "src", "main.mjs"), "--once"], { env, cwd: temp, encoding: "utf8", timeout: 30_000 });
    once();
    const board = await alpha.call("board_list", { since_seq: 0 });
    const item = board.items.find((i) => i.item_id === "review-job");
    check("a Core job with only a successful self-report ends on the board awaiting evidence", item?.state === "stopped" &&
      item.handoff.state === "completed" && item.handoff.request_id === issued.handoff.request_id && item.handoff.generation === 1 &&
      board.events.some(e => e.item_id === "review-job" && e.text.includes("要確認") && e.text.includes("Finished")), JSON.stringify(item));
    check("a claimed PR is not stored as a verified result reference", !item?.handoff?.result?.ref && !item?.handoff?.result?.commit);
    check("the review hold does not requeue the provider", once().includes("pass outcome: nothing"));
    await stop();
    await start();
    assert.equal((await alpha.listItems()).find(i => i.item_id === item.item_id).handoff.phase, "成果検収待ち");
    await verifyReview(alpha, item, join(checkout, "review-artifact.txt"));
    assert.ok(once().includes("pass outcome: nothing"));
    check("owner independently verifies the picker artifact once across restart", true);
  }
  if (process.argv[4]) {
    const runner = process.argv[4], root = join(temp, "cli");
    mkdirSync(root);
    const runCli = expectation => {
      const out = execFileSync(runner, ["--ignored", "--exact", "application::board_sync::tests::taker_review_on_isolated_iris", "--nocapture"],
        { encoding: "utf8", timeout: 45000, env: { ...process.env, MANY_AI_TEST_IRIS_PORT: String(port),
          MANY_AI_TEST_IRIS_KEY: K.local, MANY_AI_TEST_IRIS_ROOT: root, MANY_AI_TEST_IRIS_EXPECT: expectation } });
      assert.match(out, /1 passed/);
    };
    const id = "cli-review-job";
    const getItem = async () => (await alpha.listItems()).find(i => i.item_id === id);
    await alpha.call("board_upsert_item", { item_id: id, title: "Check synthetic fixture", project: "cli-review-fixture", kind: "task", state: "planned" });
    const hand = await ownerPost({ op: "hand", item_id: id, to: "local-claude" });
    assert.ok(hand.ok, await hand.text());
    runCli("review");
    let held = await getItem();
    assert.equal(held.state, "waiting");
    assert.equal(held.handoff.state, "accepted");
    assert.equal(held.handoff.phase, "成果検収待ち");
    runCli("idle");
    await stop();
    await start();
    await new Promise(r => setTimeout(r, Math.max(0, held.handoff.lease_until - Date.now() + 100)));
    const quarantine = await ownerPost({ op: "mark_unknown", item_id: id, request_id: held.handoff.request_id });
    assert.ok(quarantine.ok, await quarantine.text());
    const fence = { item_id: id, request_id: held.handoff.request_id };
    await assert.rejects(alpha.call("board_accept_handoff", fence), err => err.code === "HANDOFF_CONFLICT");
    runCli("idle");
    held = await getItem();
    assert.equal(held.handoff.state, "unknown");
    await verifyReview(alpha, held, join(root, "review-artifact.txt"));
    await stop();
    await start();
    runCli("idle");
    await assert.rejects(alpha.call("board_accept_handoff", fence), err => err.code === "HANDOFF_CONFLICT");
    assert.equal((await getItem()).handoff.phase, "検収済み");
    // Reopen the same item deliberately. An old verified generation cannot close its replacement.
    const oldReview = reviewed(held, join(root, "review-artifact.txt"));
    await alpha.call("board_upsert_item", { item_id: id, state: "planned" });
    const replacement = await ownerPost({ op: "hand", item_id: id, to: "local-claude" });
    assert.ok(replacement.ok, await replacement.text());
    const replaced = await getItem();
    assert.notEqual(replaced.handoff.request_id, oldReview.request_id);
    assert.equal((await ownerPost({ ...oldReview, expected_revision: replaced.revision })).status, 409);
    assert.equal((await getItem()).handoff.state, "requested");
    check("CLI review survives expiry, competitor, concurrent owner retry and board/taker restart", true);
  }
  const restrictedMine = await restrictedClient.listMine();
  check("restricted picker discovery uses the restricted credential successfully", restrictedMine.items.length === 0);
  const fallbackCalls = [];
  const oldBoardFallback = new BoardClient({ url: `${base}/board/mcp`, key: K.restricted, fetchImpl: async (url, init) => {
    const request = JSON.parse(init.body);
    const tool = request.params.name;
    fallbackCalls.push(tool);
    if (tool === "board_my_work") {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32602, message: "Unknown or invalid tool" } }), { status: 200 });
    }
    return fetch(url, init);
  } });
  let fallbackRefused = false;
  try { await oldBoardFallback.listMine(); } catch (error) { fallbackRefused = error instanceof BoardUnreachable; }
  check("legacy picker fallback is denied by the actual restricted Worker", fallbackRefused && fallbackCalls.join(",") === "board_my_work,board_list");
} finally {
  await stop();
  if (certs.listening) await new Promise(r => certs.close(r));
  // Windows keeps the state directory locked for a moment after wrangler dev is killed
  // (same wait as board-worker/test/board.test.mjs).
  await new Promise((r) => setTimeout(r, 1000));
  if (existsSync(temp)) rmSync(temp, { recursive: true, force: true });
}

console.log(`picker-e2e.test: ${passed} passed, ${failures.length} failed`);
for (const failure of failures) console.log(`  FAIL ${failure}`);
process.exitCode = failures.length === 0 ? 0 : 1;
