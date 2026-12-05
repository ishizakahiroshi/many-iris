// Unit tests for the picker against a fake board that reproduces the
// real board's handoff rules (accept conflict, generation fencing,
// idempotent re-accept). The end-to-end behaviour against the real
// board Worker is covered by picker-e2e.test.mjs.
//
//   node test/picker.test.mjs
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BoardRefusal, BoardUnreachable } from "../src/board-client.mjs";
import { CommandExecutor, RecordExecutor } from "../src/executors.mjs";
import { acquireLock, configFromEnv, versionsFromEnv } from "../src/main.mjs";
import { chatAnswer, eligible, fetchAttachments, privateTurnDir, runChatPass, runPass, runResult } from "../src/picker.mjs";

let passed = 0;
const failures = [];
function check(name, condition, detail = "") {
  if (condition) passed += 1;
  else failures.push(`${name}${detail ? ` -- ${detail}` : ""}`);
}

const baseConfig = {
  writer: "muse",
  projects: [],
  ownerOnly: true,
  heartbeatMs: 10,
  maxRunsPerDay: 6,
};

{
  const dir = mkdtempSync(join(tmpdir(), "iris-single-"));
  const path = join(dir, "permit.json");
  const old = process.env.PICKER_SINGLE_REQUEST_FILE;
  const config = { ...baseConfig, boardUrl: "https://example.test/board/mcp" };
  const task = item({ created_at: 123 }, { generation: 1, requested_by: "sender", to_set_by: "sender" });
  const grant = { actor: "sender", writer: config.writer, board: config.boardUrl, project: task.project,
    created_at: 123, item_id: task.item_id, request_id: task.handoff.request_id, expires_at: Date.now() + 60_000 };
  try {
    process.env.PICKER_SINGLE_REQUEST_FILE = path;
    check("missing permit refuses the sender", eligible(task, config) === null);
    writeFileSync(path, JSON.stringify(grant));
    check("one configured request is eligible", eligible(task, config)?.requestId === grant.request_id);
    for (const [key, value] of Object.entries({ board: "other", actor: "other", writer: "other", project: "other",
      created_at: 456, item_id: "other", request_id: "other", expires_at: 0 })) {
      writeFileSync(path, JSON.stringify({ ...grant, [key]: value }));
      check(`different permit ${key} is refused`, eligible(task, config) === null);
    }
  } finally {
    if (old === undefined) delete process.env.PICKER_SINGLE_REQUEST_FILE;
    else process.env.PICKER_SINGLE_REQUEST_FILE = old;
    rmSync(dir, { recursive: true, force: true });
  }
}

function item(overrides = {}, handoffOverrides = {}) {
  return {
    item_id: "task1",
    project: "demo",
    kind: "task",
    title: "Current title",
    state: "planned",
    handoff: {
      state: "requested",
      request_id: "REQ-1",
      to: "muse",
      requested_by: "page:owner",
      to_set_by: "page:owner",
      title: "Handed-over title",
      generation: null,
      lease_until: null,
      ...handoffOverrides,
    },
    ...overrides,
  };
}

/** A fake board with the real one's fence semantics for the tools the picker uses. */
class FakeBoard {
  constructor(items, actor = "muse") {
    this.items = items;
    this.actor = actor;
    this.calls = [];
    this.drop = new Map(); // tool -> number of BoardUnreachable to throw
    this.onHeartbeat = null; // hook after a successful heartbeat
    this.heartbeats = 0;
  }

  async listItems() {
    this.calls.push({ tool: "board_list" });
    return structuredClone(this.items);
  }

  fenceOf(args) {
    const it = this.items.find((i) => i.item_id === args.item_id);
    if (!it || !it.handoff) throw new BoardRefusal("NOT_FOUND", "No such item");
    const h = it.handoff;
    if (h.state !== "accepted" || h.request_id !== args.request_id) throw new BoardRefusal("HANDOFF_CONFLICT", "not the current run");
    if (h.accepted_by !== this.actor) throw new BoardRefusal("FORBIDDEN", "another writer took it");
    if (h.generation !== args.generation) throw new BoardRefusal("STALE_GENERATION", "a newer run replaced this one");
    return it;
  }

  async call(tool, args) {
    this.calls.push({ tool, args: structuredClone(args) });
    if ((this.drop.get(tool) ?? 0) > 0) {
      this.drop.set(tool, this.drop.get(tool) - 1);
      throw new BoardUnreachable(`fake drop of ${tool}`);
    }
    const it = this.items.find((i) => i.item_id === args.item_id);
    switch (tool) {
      case "board_report_requester_declined":
        it.handoff.requester_declined_at = Date.now();
        return { ok: true };
      case "board_accept_handoff": {
        if (!it || !it.handoff) throw new BoardRefusal("NOT_FOUND", "No such item");
        const h = it.handoff;
        if (h.state === "accepted" && h.request_id === args.request_id && h.accepted_by === this.actor) {
          return { ok: true, changed: false, handoff: structuredClone(h) };
        }
        if (h.state !== "requested" || h.request_id !== args.request_id) throw new BoardRefusal("HANDOFF_CONFLICT", "not open");
        if (h.to !== null && h.to !== this.actor) throw new BoardRefusal("FORBIDDEN", "for another writer");
        h.state = "accepted";
        h.accepted_by = this.actor;
        h.generation = (h.generation ?? 0) + 1;
        return { ok: true, changed: true, handoff: structuredClone(h) };
      }
      case "board_heartbeat_handoff": {
        this.fenceOf(args);
        this.heartbeats += 1;
        if (this.onHeartbeat) this.onHeartbeat(this.heartbeats);
        return this.stop ? { ok: true, stop: true, stop_reason: "paused" } : { ok: true };
      }
      case "board_release_handoff": {
        const target = this.fenceOf(args);
        target.handoff = null;
        target.state = "planned";
        return { ok: true, changed: true };
      }
      case "board_progress_handoff": {
        this.fenceOf(args);
        return { ok: true };
      }
      case "board_complete_handoff": {
        const target = this.fenceOf(args);
        target.handoff.state = "completed";
        target.state = args.outcome === "done" ? "done" : "stopped";
        return { ok: true };
      }
      default:
        throw new Error(`fake board does not know ${tool}`);
    }
  }

  callsOf(tool) {
    return this.calls.filter((c) => c.tool === tool);
  }
}

const state = (runs = 0) => ({ runs, runsToday() { return this.runs; }, recordRun() { this.runs += 1; } });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// A short-lived worker can exit before the board acknowledges its launch.
{
  const phases = [];
  const command = new CommandExecutor({
    command: process.execPath,
    args: ["-e", "require('node:fs').writeSync(3, 'testing\\n')"],
  });
  const result = await command.run({ title: "fixture" }, { progress: async text => {
    phases.push(text);
    if (phases.length === 1) await wait(400);
  } });
  check("a short command keeps its buffered phase until the launch is acknowledged",
    result.outcome === "done" && phases.join("/") === "工程：作業コマンド起動/工程：テスト中", JSON.stringify(phases));
}

// --- eligibility ---------------------------------------------------
{
  const cfg = baseConfig;
  check("owner-handed work for this writer is eligible",
    eligible(item(), cfg)?.requestId === "REQ-1");
  check("work for another writer is not eligible",
    eligible(item({}, { to: "devin" }), cfg) === null);
  check("unrouted work is not eligible",
    eligible(item({}, { to: null }), cfg) === null);
  check("writer-handed work is refused while the owner gate is on",
    eligible(item({}, { requested_by: "alpha" }), cfg) === null);
  check("work routed by a writer is refused while the owner gate is on",
    eligible(item({}, { to_set_by: "dispatcher" }), cfg) === null);
  check("writer-handed work is eligible when the operator opens the gate",
    eligible(item({}, { requested_by: "alpha", to_set_by: "alpha" }), { ...cfg, ownerOnly: false }) !== null);
  const trustedCfg = { ...cfg, trustedRequesters: ["local-claude"] };
  check("work handed over and routed by a trusted writer is eligible",
    eligible(item({}, { requested_by: "local-claude", to_set_by: "local-claude" }), trustedCfg) !== null);
  check("owner-handed work stays eligible when trusted writers are named",
    eligible(item(), trustedCfg) !== null);
  check("a trusted writer's request routed by the dispatcher is refused",
    eligible(item({}, { requested_by: "local-claude", to_set_by: "dispatcher" }), trustedCfg) === null);
  check("an untrusted writer's request is refused when trusted writers are named",
    eligible(item({}, { requested_by: "alpha", to_set_by: "alpha" }), trustedCfg) === null);
  check("an untrusted writer cannot route a trusted writer's request here",
    eligible(item({}, { requested_by: "local-claude", to_set_by: "alpha" }), trustedCfg) === null);
  check("a non-task is not eligible", eligible(item({ kind: "note" }), cfg) === null);
  check("an already-taken request is not eligible",
    eligible(item({}, { state: "accepted" }), cfg) === null);
  check("a request without its handed-over title is not eligible",
    eligible(item({}, { title: null }), cfg) === null);
  check("an item without a handoff is not eligible",
    eligible({ item_id: "x", kind: "task", handoff: null }, cfg) === null);
}

// --- one full round -------------------------------------------------
{
  const board = new FakeBoard([item()]);
  const executor = new RecordExecutor();
  const outcome = await runPass({ client: board, config: baseConfig, executor, state: state() });
  check("a full round runs and finishes", outcome.kind === "ran" && outcome.finished === true, JSON.stringify(outcome));
  check("the executor got the handed-over title, not the current one",
    executor.jobs.length === 1 && executor.jobs[0].title === "Handed-over title");
  const complete = board.callsOf("board_complete_handoff")[0];
  check("completion carries the fence the accept returned",
    complete?.args.request_id === "REQ-1" && complete?.args.generation === 1 && complete?.args.outcome === "done",
    JSON.stringify(complete?.args));
  check("progress was written with the same fence",
    board.callsOf("board_progress_handoff").every((c) => c.args.generation === 1 && c.args.request_id === "REQ-1"));
  check("the item ends completed on the board",
    board.items[0].handoff.state === "completed" && board.items[0].state === "done");
}

// --- the PC's list (board.json repos) is read again on every pass (2026-12-05) ---
{
  const board = new FakeBoard([]);
  const asked = [];
  board.listMine = async (project) => { asked.push(project); return { paused: false, items: [] }; };
  const lists = [["demo", "iris-local-list"], ["demo", "added", "iris-local-list"]];
  const config = { ...baseConfig, projectsNow: () => lists.shift() };
  await runPass({ client: board, config, executor: new RecordExecutor(), state: state() });
  await runPass({ client: board, config, executor: new RecordExecutor(), state: state() });
  check("a repository added to the PC's list is read from the next pass, without a restart",
    JSON.stringify(asked) === JSON.stringify(["demo", "iris-local-list", "demo", "added", "iris-local-list"]), JSON.stringify(asked));
}

// --- unrelated work is left alone -----------------------------------
{
  const board = new FakeBoard([
    item({ item_id: "other1" }, { to: "devin", request_id: "REQ-2" }),
    item({ item_id: "other2" }, { state: "accepted", request_id: "REQ-3", accepted_by: "muse", generation: 4 }),
    { item_id: "plain", project: "demo", kind: "task", title: "No handoff", state: "planned", handoff: null },
  ]);
  const executor = new RecordExecutor();
  const outcome = await runPass({ client: board, config: baseConfig, executor, state: state() });
  check("nothing eligible means nothing taken", outcome.kind === "nothing", JSON.stringify(outcome));
  check("no accept was attempted for unrelated work", board.callsOf("board_accept_handoff").length === 0);
  check("the executor never ran", executor.jobs.length === 0);
}

{
  const board = new FakeBoard([item({}, { requested_by: "another-writer" })]);
  const executor = new RecordExecutor();
  for (let pass = 0; pass < 2; pass++)
    await runPass({ client: board, config: baseConfig, executor, state: state() });
  check("a requester refusal is reported once and never runs", board.callsOf("board_report_requester_declined").length === 1 && executor.jobs.length === 0);
}

// --- a second picker finds the work gone ----------------------------
{
  const board = new FakeBoard([item()]);
  let release;
  const gate = new Promise((r) => { release = r; });
  const slowExecutor = { async run(job, { signal }) { await gate; return { outcome: "done", text: "done" }; } };
  const first = runPass({ client: board, config: baseConfig, executor: slowExecutor, state: state() });
  await wait(30); // the first picker has accepted and is running
  const second = await runPass({ client: board, config: baseConfig, executor: new RecordExecutor(), state: state() });
  check("a concurrent pass takes nothing while the first runs", second.kind === "nothing", JSON.stringify(second));
  release();
  const firstOutcome = await first;
  check("the first pass still completes its run", firstOutcome.kind === "ran" && firstOutcome.finished === true);
  check("exactly one completion landed", board.callsOf("board_complete_handoff").length === 1);
}

// --- accept race -----------------------------------------------------
{
  const board = new FakeBoard([item()]);
  board.call = async (tool, args) => {
    if (tool === "board_accept_handoff") throw new BoardRefusal("HANDOFF_CONFLICT", "taken meanwhile");
    return FakeBoard.prototype.call.call(board, tool, args);
  };
  const executor = new RecordExecutor();
  const outcome = await runPass({ client: board, config: baseConfig, executor, state: state() });
  check("a refused accept ends the pass without running", outcome.kind === "accept-refused" && executor.jobs.length === 0, JSON.stringify(outcome));
}

// --- replaced mid-run: heartbeat meets a newer generation ------------
{
  const board = new FakeBoard([item()]);
  board.onHeartbeat = (n) => {
    if (n === 1) board.items[0].handoff.generation = 99; // a newer run replaced this one
  };
  let aborted = false;
  const executor = {
    async run(job, { signal }) {
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 500);
        signal.addEventListener("abort", () => { aborted = true; clearTimeout(t); resolve(); }, { once: true });
      });
      return { outcome: "done", text: "must not be written" };
    },
  };
  const outcome = await runPass({ client: board, config: baseConfig, executor, state: state() });
  check("a stale generation aborts the run", aborted === true);
  check("the pass reports fenced-out", outcome.kind === "fenced-out", JSON.stringify(outcome));
  check("no completion was attempted after the fence broke", board.callsOf("board_complete_handoff").length === 0);
  check("the board still shows the newer run's state", board.items[0].handoff.state === "accepted" && board.items[0].handoff.generation === 99);
}

// --- board unreachable mid-run ---------------------------------------
{
  const board = new FakeBoard([item()]);
  board.drop.set("board_heartbeat_handoff", 50);
  let aborted = false;
  const executor = {
    async run(job, { signal }) {
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 500);
        signal.addEventListener("abort", () => { aborted = true; clearTimeout(t); resolve(); }, { once: true });
      });
      return { outcome: "done", text: "must not be written" };
    },
  };
  const outcome = await runPass({ client: board, config: baseConfig, executor, state: state() });
  check("losing the board aborts the run", aborted === true);
  check("the pass reports unreachable", outcome.kind === "unreachable", JSON.stringify(outcome));
  check("no completion was attempted while the board was gone", board.callsOf("board_complete_handoff").length === 0);
}

// --- an unacknowledged milestone leaves the result unwritten ----------
{
  const board = new FakeBoard([item()]);
  let aborted = false;
  const executor = {
    async run(job, { signal, progress }) {
      board.drop.set("board_progress_handoff", 1);
      await progress("工程：テスト中");
      aborted = signal.aborted;
      return { outcome: "done", text: "must not be written" };
    },
  };
  const outcome = await runPass({ client: board, config: baseConfig, executor, state: state() });
  check("losing a phase acknowledgement aborts without completing", aborted && outcome.kind === "unreachable" && board.callsOf("board_complete_handoff").length === 0);
}

// --- a board without generations (pre-PR#4) --------------------------
{
  const board = new FakeBoard([item()]);
  const realCall = board.call.bind(board);
  board.call = async (tool, args) => {
    const out = await realCall(tool, args);
    if (tool === "board_accept_handoff") return { ok: true, changed: true, handoff: { state: "accepted", request_id: "REQ-1", generation: null } };
    return out;
  };
  const executor = new RecordExecutor();
  const outcome = await runPass({ client: board, config: baseConfig, executor, state: state() });
  check("an accept without a generation is not run unfenced", outcome.kind === "no-generation" && executor.jobs.length === 0, JSON.stringify(outcome));
}

// --- executor failure completes as stopped ----------------------------
{
  const board = new FakeBoard([item()]);
  const executor = { async run() { throw new Error("boom"); } };
  const outcome = await runPass({ client: board, config: baseConfig, executor, state: state() });
  check("an executor failure still finishes the handoff", outcome.kind === "ran" && outcome.finished === false, JSON.stringify(outcome));
  check("the completion says stopped", board.callsOf("board_complete_handoff")[0]?.args.outcome === "stopped");
}

// --- daily cap ---------------------------------------------------------
{
  const board = new FakeBoard([item()]);
  const outcome = await runPass({ client: board, config: baseConfig, executor: new RecordExecutor(), state: state(6) });
  check("the daily cap stops the pass before any board call", outcome.kind === "capped" && board.calls.length === 0, JSON.stringify(outcome));
}
{
  const env = { PICKER_BOARD_URL: "https://board.example.com/board/mcp", PICKER_KEY_FILE: "k", PICKER_WRITER: "muse" };
  check("PICKER_MAX_RUNS_PER_DAY=0 means no daily cap", configFromEnv({ ...env, PICKER_MAX_RUNS_PER_DAY: "0" }).maxRunsPerDay === Infinity);
  check("the daily cap stays 6 by default", configFromEnv(env).maxRunsPerDay === 6);
  let threw = false;
  try { configFromEnv({ ...env, PICKER_MAX_RUNS_PER_DAY: "-1" }); } catch { threw = true; }
  check("a negative daily cap is refused", threw);
  const board = new FakeBoard([item()]);
  const outcome = await runPass({ client: board, config: { ...baseConfig, maxRunsPerDay: Infinity }, executor: new RecordExecutor(), state: state(500) });
  check("with no daily cap, a pass still runs after many runs", outcome.kind === "ran", JSON.stringify(outcome));
}

// --- the entry point runs when started as a script ---------------------
// (On Windows the script path and import.meta.url differ in form; a plain
// string comparison made `node src/main.mjs` exit 0 without doing anything.)
{
  const main = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "main.mjs");
  const run = spawnSync(process.execPath, [main], { encoding: "utf8" });
  check("main.mjs without a mode prints the usage and exits 2", run.status === 2 && run.stderr.includes("usage:"), JSON.stringify({ status: run.status, stderr: run.stderr }));
}

// --- one pass at a time per state file ---------------------------------
{
  const dir = mkdtempSync(join(tmpdir(), "iris-picker-lock-"));
  const path = join(dir, "picker-state.json.lock");
  const first = acquireLock(path);
  check("the first pass gets the lock", typeof first === "function" && existsSync(path));
  check("a second pass while the first runs gets nothing", acquireLock(path) === null);
  first();
  check("releasing removes the lock", !existsSync(path));
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  writeFileSync(path, `${dead}\n`);
  const taken = acquireLock(path);
  check("a lock left by a process that is gone is taken over", typeof taken === "function");
  taken?.();
  rmSync(dir, { recursive: true, force: true });
}

// --- takeover: the executor learns which session it continues --------
{
  const session = { item_id: "session/1933", project: "demo", kind: "task", title: "11-19 claude: stopped work", state: "in_progress", created_at: 1795000000000, handoff: null };
  const board = new FakeBoard([item({}, { title: "session/1933 の続き" }), session]);
  const executor = new RecordExecutor();
  const outcome = await runPass({ client: board, config: baseConfig, executor, state: state() });
  const takeover = executor.jobs[0]?.takeover;
  check("a takeover round still runs and finishes", outcome.kind === "ran" && outcome.finished === true, JSON.stringify(outcome));
  check("the executor gets the session item's creation time and project",
    takeover?.itemId === "session/1933" && takeover?.createdAt === 1795000000000 && takeover?.project === "demo" && takeover?.missing === undefined,
    JSON.stringify(takeover));
  check("the session item was found in the list already read (no second list)", board.callsOf("board_list").length === 1);
}
{
  const board = new FakeBoard([item({}, { title: "session/42 の続き" })]);
  const executor = new RecordExecutor();
  await runPass({ client: board, config: baseConfig, executor, state: state() });
  check("a session the board does not have is passed on as missing",
    executor.jobs[0]?.takeover?.itemId === "session/42" && executor.jobs[0]?.takeover?.missing === true,
    JSON.stringify(executor.jobs[0]?.takeover));
}
{
  const board = new FakeBoard([item()]);
  const executor = new RecordExecutor();
  await runPass({ client: board, config: baseConfig, executor, state: state() });
  check("ordinary work carries no takeover", executor.jobs[0] !== undefined && !("takeover" in executor.jobs[0]));
}

// --- conversations (runChatPass)
{
  class ChatBoard {
    constructor(turns, { pendingError = null } = {}) { this.turns = turns; this.calls = []; this.pendingError = pendingError; this.replies = []; }
    async call(tool, args) {
      this.calls.push({ tool, args });
      if (tool === "board_chat_pending") { if (this.pendingError) throw this.pendingError; return { ok: true, turns: this.turns }; }
      if (tool === "board_chat_take") {
        const t = this.turns.find((x) => x.seq === args.seq);
        if (!t || t.taken) throw new BoardRefusal("HANDOFF_CONFLICT", "not open");
        t.taken = true;
        if (t.contextWaiting) throw new BoardRefusal("CHAT_CONFIRMATION_REQUIRED", "the owner must confirm");
        return { ok: true, turn: { item_id: t.item_id, seq: t.seq, text: t.text, attachments: t.attachments ?? [] }, item: { item_id: t.item_id, project: "demo", title: "Item title" },
          ...t.context,
          handoff: { request_id: "REQ-9", title: "Handed title" }, transcript: [{ at: 1, who: "owner", actor: "page:owner", text: t.text }] };
      }
      if (tool === "board_chat_reply") { this.replies.push(args); return { ok: true }; }
      throw new Error(`unexpected ${tool}`);
    }
    async readAttachment(id) {
      if (id === "img") return { name: "shot.png", mime: "image/png", bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]) };
      if (id === "txt") return { name: "../メモ.txt", mime: "text/plain", bytes: Buffer.from("中身", "utf8") };
      throw new BoardRefusal("NOT_FOUND", "gone");
    }
  }
  const executorOf = (result) => ({ jobs: [], async run(job) { this.jobs.push(job); if (result instanceof Error) throw result; return result; } });

  const empty = new ChatBoard([]);
  check("no turn: nothing to do", (await runChatPass({ client: empty, executor: executorOf({}) })).kind === "nothing");
  const old = new ChatBoard([], { pendingError: new BoardUnreachable("old board") });
  check("a board without conversations reads as nothing (the work pass still runs)", (await runChatPass({ client: old, executor: executorOf({}) })).kind === "nothing");

  const board = new ChatBoard([{ item_id: "task1", seq: 7, text: "もう少し短くして" }]);
  const ex = executorOf({ outcome: "done", text: JSON.stringify({ reply: "短くしました\n2 行目", ref: "https://github.com/example/repo/pull/3" }) });
  const out = await runChatPass({ client: board, executor: ex });
  check("a turn is taken, run as a chat job, and answered", out.kind === "chatted" && out.finished === true &&
    board.replies[0]?.text === "短くしました\n2 行目" && board.replies[0]?.ref === "https://github.com/example/repo/pull/3" && board.replies[0]?.seq === 7 && !("failed" in board.replies[0]), JSON.stringify(board.replies));
  const job = ex.jobs[0];
  check("the chat job carries the turn, the handed-over title, the request and the transcript",
    job?.kind === "chat" && job.turn.text === "もう少し短くして" && job.title === "Handed title" && job.requestId === "REQ-9" && job.transcript.length === 1, JSON.stringify(job));

  const asking = new ChatBoard([{item_id:"task1",seq:19,text:"continue"}]);
  await runChatPass({client:asking,executor:executorOf({outcome:"done",text:JSON.stringify({reply:"Which date?",owner_reply_required:true})})});
  check("the picker relays an explicit request for an owner reply",asking.replies[0]?.owner_reply_required===true);
  const held = new ChatBoard([{ item_id: "task1", seq: 20, text: "continue", contextWaiting: true }]);
  const heldExecutor = executorOf({ outcome: "done", text: "should not run" });
  const heldResult = await runChatPass({ client: held, executor: heldExecutor });
  check("a context refusal never starts the executor or sends a worker reply",
    heldResult.code === "CHAT_CONFIRMATION_REQUIRED" && heldExecutor.jobs.length === 0 && held.replies.length === 0);
  const resumed = new ChatBoard([{ item_id: "task1", seq: 21, text: "read only", context: {
    transcript_truncated: true, chat_url: "https://example.com/chat#task1", result_refs: ["https://example.com/result"],
  } }]);
  const resumedExecutor = executorOf({ outcome: "done", text: "read only" });
  await runChatPass({ client: resumed, executor: resumedExecutor });
  const resumedJob = resumedExecutor.jobs[0];
  check("the executor gets the truncation flag and original refs without changing the owner's latest instruction",
    resumedJob?.transcriptTruncated === true && resumedJob.chatUrl === "https://example.com/chat#task1" &&
      resumedJob.resultRefs[0] === "https://example.com/result" && resumedJob.turn.text === "read only");

  const failing = new ChatBoard([{ item_id: "task1", seq: 8, text: "x" }]);
  await runChatPass({ client: failing, executor: executorOf({ outcome: "stopped", text: "command exited with code 4: [失敗] だめだった" }) });
  check("a failed run answers the turn as failed, with the reason", failing.replies[0]?.failed === true && failing.replies[0]?.text.includes("だめだった"), JSON.stringify(failing.replies));

  const thrown = new ChatBoard([{ item_id: "task1", seq: 9, text: "x" }]);
  await runChatPass({ client: thrown, executor: executorOf(new Error("boom")) });
  check("an executor that throws still answers the turn as failed", thrown.replies[0]?.failed === true && thrown.replies[0]?.text.includes("boom"));

  const raced = new ChatBoard([{ item_id: "task1", seq: 10, text: "x", taken: true }]);
  const r = await runChatPass({ client: raced, executor: executorOf({ outcome: "done", text: "y" }) });
  check("a turn someone else took is left alone", r.kind === "chat-refused" && raced.replies.length === 0);

  // attachments: fetched into files for the executor, removed after the run
  const { existsSync, readFileSync, mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const attachDir = mkdtempSync(join(tmpdir(), "picker-att-"));
  const withFiles = new ChatBoard([{ item_id: "task/1", seq: 11, text: "見て", attachments: [{ id: "img", name: "shot.png" }, { id: "txt", name: "メモ.txt" }, { id: "gone", name: "old.png" }] }]);
  let seen = null;
  const looking = { async run(job) { seen = job.attachments?.map((a) => ({ ...a, there: a.path ? existsSync(a.path) : false, body: a.path ? readFileSync(a.path) : null })); return { outcome: "done", text: "見ました" }; } };
  await runChatPass({ client: withFiles, executor: looking, attachDir });
  check("the turn's attachments reach the executor as files", seen?.length === 3 && seen[0].there && seen[0].mime === "image/png" && seen[0].body.length === 4 &&
    seen[1].there && seen[1].body.toString("utf8") === "中身" && seen[1].path.startsWith(attachDir) && !seen[1].path.includes("..") && seen[2].error === "NOT_FOUND" && !seen[2].path, JSON.stringify(seen?.map((a) => ({ ...a, body: undefined }))));
  check("the files are removed after the run", seen?.every((a) => !a.path || !existsSync(a.path)));
  check("the turn is still answered", withFiles.replies[0]?.text === "見ました");
  const noDir = new ChatBoard([{ item_id: "task1", seq: 12, text: "x", attachments: [{ id: "img", name: "shot.png" }] }]);
  const plain = executorOf({ outcome: "done", text: "y" });
  await runChatPass({ client: noDir, executor: plain });
  check("without an attachment folder the job carries no files", plain.jobs[0] && !("attachments" in plain.jobs[0]));

  // the attachment folder sits in a shared /tmp: nothing can be planted in it ahead of the run
  const { lstatSync, statSync, symlinkSync, readdirSync } = await import("node:fs");
  const { basename } = await import("node:path");
  const posix = typeof process.getuid === "function";
  const base = join(mkdtempSync(join(tmpdir(), "picker-base-")), "many-iris-attachments-test");
  let turnSeen = null;
  const peek = { async run(job) { const p = job.attachments?.find((a) => a.path)?.path; turnSeen = p ? { dir: dirname(p), dirMode: statSync(dirname(p)).mode & 0o777, fileMode: statSync(p).mode & 0o777 } : null; return { outcome: "done", text: "ok" }; } };
  await runChatPass({ client: new ChatBoard([{ item_id: "task/1", seq: 13, text: "x", attachments: [{ id: "img", name: "shot.png" }] }]), executor: peek, attachDir: base });
  check("each turn gets its own unpredictable folder under the base",
    turnSeen && dirname(turnSeen.dir) === base && /^task_1-13-[A-Za-z0-9]{6}$/.test(basename(turnSeen.dir)), JSON.stringify(turnSeen));
  if (posix) {
    check("the base, the turn folder and the files are this user's only",
      (statSync(base).mode & 0o777) === 0o700 && turnSeen?.dirMode === 0o700 && turnSeen?.fileMode === 0o600, JSON.stringify({ base: (statSync(base).mode & 0o777).toString(8), ...turnSeen }));
  }
  check("the turn folder is removed after the run", turnSeen && !existsSync(turnSeen.dir) && readdirSync(base).length === 0);

  const target = mkdtempSync(join(tmpdir(), "picker-target-"));
  const link = join(mkdtempSync(join(tmpdir(), "picker-link-")), "many-iris-attachments-test");
  let linked = true;
  try { symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir"); } catch { linked = false; }
  if (linked && lstatSync(link).isSymbolicLink()) {
    check("a base that is a link is refused", privateTurnDir(link, "t-1") === null && readdirSync(target).length === 0);
    const viaLink = executorOf({ outcome: "done", text: "y" });
    const refused = new ChatBoard([{ item_id: "task1", seq: 14, text: "x", attachments: [{ id: "img", name: "shot.png" }] }]);
    await runChatPass({ client: refused, executor: viaLink, attachDir: link });
    check("a refused base still answers, telling the worker the files could not be given",
      viaLink.jobs[0]?.attachments?.[0]?.error === "attachment folder is not safe" && !viaLink.jobs[0].attachments[0].path && readdirSync(target).length === 0 && refused.replies.length === 1);
  } else {
    console.log("skip: could not make a link here (the link case is covered on Linux CI)");
  }

  const planted = mkdtempSync(join(tmpdir(), "picker-planted-"));
  writeFileSync(join(planted, "1-shot.png"), "keep");
  const got = await fetchAttachments(new ChatBoard([]), [{ id: "img", name: "shot.png" }], planted);
  const { readFileSync: readKeep } = await import("node:fs");
  check("a file already at the path is not written over", got[0]?.error && !got[0].path && readKeep(join(planted, "1-shot.png"), "utf8") === "keep", JSON.stringify(got));
  // the link's folder first (removing it drops the link, not what it points at), then the rest
  for (const dir of [dirname(link), dirname(base), target, planted, attachDir]) rmSync(dir, { recursive: true, force: true });

  check("plain text is the answer as it is", chatAnswer({ outcome: "done", text: "plain" }).reply === "plain");
  check("an answer longer than the board keeps is cut", chatAnswer({ outcome: "done", text: JSON.stringify({ reply: "あ".repeat(25000) }) }).reply.length === 20000);
  check("an empty answer says so", chatAnswer({ outcome: "done", text: "" }).reply === "（返事が空でした）");
  check("a non-https ref is dropped", chatAnswer({ outcome: "done", text: JSON.stringify({ reply: "a", ref: "http://x" }) }).ref === null);

  // The answer is cleaned to the board's rules before it is sent, and a refusal of
  // its form closes the turn as failed instead of leaving it to be run again.
  class StrictChatBoard extends ChatBoard {
    constructor(turns, { refuseFirst = false } = {}) { super(turns); this.refuseFirst = refuseFirst; this.refused = 0; }
    async call(tool, args) {
      if (tool === "board_chat_reply") {
        const hidden = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/u;
        const badRef = args.ref !== undefined && (/\s/u.test(args.ref) || hidden.test(args.ref) || args.ref.length > 500);
        if ((this.refuseFirst && this.refused === 0) || hidden.test(args.text) || args.text.trim() === "" || badRef) {
          this.refused += 1;
          this.calls.push({ tool, args });
          throw new BoardRefusal("INVALID", "the answer does not fit the board's rules");
        }
      }
      return super.call(tool, args);
    }
  }
  const messy = new StrictChatBoard([{ item_id: "task1", seq: 30, text: "x" }]);
  const messyOut = await runChatPass({ client: messy, executor: executorOf({ outcome: "done", text: JSON.stringify({ reply: "直しました 👨\u200d👩\u200d👧 \u001b[0m完了\n次へ", ref: "https://example.com/a b" }) }) });
  check("an answer with hidden characters and a spaced link is cleaned and lands", messyOut.kind === "chatted" && messy.replies.length === 1 &&
    messy.replies[0].text === "直しました 👨👩👧 [0m完了\n次へ" && !("ref" in messy.replies[0]) && messy.refused === 0, JSON.stringify({ messyOut, replies: messy.replies }));
  const refusedOnce = new StrictChatBoard([{ item_id: "task1", seq: 31, text: "x" }], { refuseFirst: true });
  const refusedOut = await runChatPass({ client: refusedOnce, executor: executorOf({ outcome: "done", text: "ふつうの返事" }) });
  check("a refused answer is sent once more as a fixed failed reply, closing the turn", refusedOut.kind === "chatted" && refusedOut.finished === false &&
    refusedOnce.replies.length === 1 && refusedOnce.replies[0].failed === true && refusedOnce.replies[0].text !== "ふつうの返事" && refusedOnce.refused === 1, JSON.stringify({ refusedOut, replies: refusedOnce.replies }));

  // A worker that exits non-zero still gives its JSON last line (U4-B5).
  const exited = chatAnswer({ outcome: "stopped", text: `command exited with code 4: ${JSON.stringify({ reply: "[失敗] claude -p が終わらなかった" })}`, lastLine: JSON.stringify({ reply: "[失敗] claude -p が終わらなかった" }) });
  check("a failed worker's JSON reply is read from its last line", exited.reply === "[失敗] claude -p が終わらなかった" && exited.failed === true, JSON.stringify(exited));
  const early = chatAnswer({ outcome: "stopped", text: `command exited with code 7: ${JSON.stringify({ summary: "[失敗] 案件が無い" })}`, lastLine: JSON.stringify({ summary: "[失敗] 案件が無い" }) });
  check("a worker's early failure line is read as the reply", early.reply === "[失敗] 案件が無い" && early.failed === true, JSON.stringify(early));

  // --- a conversation turn runs once ---------------------------------------
  {
    const dir = mkdtempSync(join(tmpdir(), "picker-answer-"));
    const config = { stateFile: join(dir, "state.json"), projects: ["mine"] };
    const turns = [{ item_id: "other", seq: 40, text: "x", project: "theirs" }, { item_id: "task1", seq: 41, text: "x", project: "mine" }];
    const board = new ChatBoard(turns);
    let down = true;
    const call = board.call.bind(board);
    board.call = async (tool, args) => {
      board.seen = [...(board.seen ?? []), { tool, args }];
      if (tool === "board_chat_reply" && down) throw new BoardUnreachable("lost");
      const answer = await call(tool, tool === "board_chat_take" ? { item_id: args.item_id, seq: args.seq } : args);
      return tool === "board_chat_pending" ? { ...answer, attempts: true } : answer;
    };
    const worker = executorOf({ outcome: "done", text: "answer" });
    check("a lost reply leaves the answer unsent", (await runChatPass({ client: board, executor: worker, config })).kind === "unreachable" && board.replies.length === 0);
    down = false;
    const again = await runChatPass({ client: board, executor: worker, config });
    check("the next pass sends the kept answer without running the turn again", again.kind === "chatted" && worker.jobs.length === 1 &&
      board.replies.length === 1 && board.replies[0].text === "answer" && board.replies[0].seq === 41, JSON.stringify(board.replies));
    const took = board.seen.find((c) => c.tool === "board_chat_take").args;
    check("the take and the answer name the same run", typeof took.attempt === "string" && took.attempt === board.replies[0].attempt);
    check("only the configured projects are asked for and taken", took.item_id === "task1" && took.projects?.join() === "mine" && board.seen[0].args.projects?.join() === "mine");
    check("the kept answer is removed once the board has it", readdirSync(dir).length === 0, readdirSync(dir).join());
    // The board answers everything else, but this one answer never gets through.
    turns.push({ item_id: "task2", seq: 42, text: "y", project: "mine" });
    turns.splice(0, 2);
    down = true;
    await runChatPass({ client: board, executor: worker, config });
    turns.splice(0, 1, { item_id: "task3", seq: 43, text: "z", project: "mine" });
    check("a recent answer is tried again before other turns", (await runChatPass({ client: board, executor: worker, config })).kind === "nothing" && worker.jobs.length === 2);
    const old = new Date(Date.now() - 11 * 60 * 1000);
    utimesSync(join(dir, "state.json.answer"), old, old);
    await runChatPass({ client: board, executor: worker, config });
    check("an answer that never gets through is kept aside and the next turn runs", worker.jobs.length === 3 && worker.jobs[2].itemId === "task3" &&
      JSON.parse(readFileSync(join(dir, "state.json.answer-42"), "utf8")).text === "answer", readdirSync(dir).join());
    rmSync(dir, { recursive: true, force: true });
  }
  {
    const stopping = (result) => {
      const board = new ChatBoard([{ item_id: "task1", seq: 50, text: "x" }]);
      const call = board.call.bind(board);
      let asked = 0;
      board.call = async (tool, args) => (tool === "board_chat_pending" && ++asked > 1 ? { ok: true, turns: [], paused: true } : call(tool, args));
      const executor = { run: (job, { signal }) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(result))) };
      return { board, done: runChatPass({ client: board, executor, config: { heartbeatMs: 10 } }) };
    };
    const ended = stopping({ outcome: "stopped", text: "x" });
    await ended.done;
    check("全部止める ends a running answer and says so", ended.board.replies.length === 1 && ended.board.replies[0].failed === true && ended.board.replies[0].text.startsWith("[停止]"), JSON.stringify(ended.board.replies));
    const finished = stopping({ outcome: "done", text: "made it" });
    await finished.done;
    check("an answer that was finished when the stop came is kept", finished.board.replies[0]?.text === "made it" && finished.board.replies[0].failed !== true);
    const unsure = stopping({ outcome: "stopped", text: "x", exitConfirmed: false });
    check("an answer whose worker may still run is left for the owner", (await unsure.done).kind === "exit-unconfirmed" && unsure.board.replies.length === 0);
  }
}
// --- a stop is over when the work has ended ------------------------------
{
  const dir = mkdtempSync(join(tmpdir(), "picker-stop-"));
  const pidFile = join(dir, "pid");
  // Ignores SIGTERM, as a worker busy with its own child can.
  const stubborn = new CommandExecutor({ command: process.execPath, stopGraceMs: 300, args: ["-e",
    `process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`] });
  const abort = new AbortController();
  const running = stubborn.run({ title: "x" }, { signal: abort.signal });
  while (!existsSync(pidFile) || readFileSync(pidFile, "utf8") === "") await wait(20);
  const pid = Number(readFileSync(pidFile, "utf8"));
  abort.abort();
  const result = await running;
  let alive = true;
  try { process.kill(pid, 0); } catch { alive = false; }
  check("a stopped command has ended when the stop is reported", result.outcome === "stopped" && result.exitConfirmed !== false && !alive, JSON.stringify({ result, alive }));
  rmSync(dir, { recursive: true, force: true });
}
{
  const board = new FakeBoard([item()]);
  board.onHeartbeat = () => { board.stop = true; };
  const stuck = { run: (job, { signal }) => new Promise((resolve) => signal.addEventListener("abort", () => resolve({ outcome: "stopped", text: "x", exitConfirmed: false }))) };
  const outcome = await runPass({ client: board, config: baseConfig, executor: stuck, state: state() });
  check("work whose end is not confirmed is neither given back nor completed", outcome.kind === "exit-unconfirmed" &&
    board.callsOf("board_release_handoff").length === 0 && board.callsOf("board_complete_handoff").length === 0, JSON.stringify(outcome));
}
{
  const board = new FakeBoard([item()]);
  board.onHeartbeat = () => { board.stop = true; };
  const finished = { run: (job, { signal }) => new Promise((resolve) => signal.addEventListener("abort", () => resolve({ outcome: "done", text: "made it" }))) };
  const outcome = await runPass({ client: board, config: baseConfig, executor: finished, state: state() });
  check("work that had finished when the stop came keeps its result", outcome.kind === "ran" && outcome.finished === true &&
    board.callsOf("board_complete_handoff")[0]?.args.text === "made it" && board.callsOf("board_release_handoff").length === 0, JSON.stringify(outcome));
}

// --- #46 段 2: 全部止める, the read of one's own work, versions and results
{
  // A board with board_my_work: the picker reads only that.
  const board = new FakeBoard([item()]);
  board.listMine = async () => { board.calls.push({ tool: "board_my_work" }); return { paused: true, items: structuredClone(board.items) }; };
  const outcome = await runPass({ client: board, config: baseConfig, executor: new RecordExecutor(), state: state() });
  check("nothing is taken while the owner stopped everything", outcome.kind === "paused" && board.callsOf("board_accept_handoff").length === 0, JSON.stringify(outcome));
  check("the paused pass read board_my_work, not board_list", board.callsOf("board_my_work").length === 1 && board.callsOf("board_list").length === 0);
}
{
  const board = new FakeBoard([item()]);
  board.listMine = async () => ({ paused: false, items: structuredClone(board.items) });
  const outcome = await runPass({ client: board, config: { ...baseConfig, versions: "picker=abc1234,rules=def5678" }, executor: new RecordExecutor(), state: state() });
  check("the accept carries the versions", outcome.kind === "ran" && board.callsOf("board_accept_handoff")[0]?.args.versions === "picker=abc1234,rules=def5678",
    JSON.stringify(board.callsOf("board_accept_handoff")[0]?.args));
}
{
  // The board says stop at a heartbeat: the run is aborted and gives the work back.
  const board = new FakeBoard([item()]);
  board.onHeartbeat = () => { board.stop = true; };
  const slow = { async run(job, { signal }) { await new Promise((resolve) => { const t = setTimeout(resolve, 2000); signal.addEventListener("abort", () => { clearTimeout(t); resolve(); }); }); return { outcome: signal.aborted ? "stopped" : "done", text: "x" }; } };
  const outcome = await runPass({ client: board, config: baseConfig, executor: slow, state: state() });
  check("a stop at the heartbeat ends the run as paused", outcome.kind === "paused", JSON.stringify(outcome));
  check("the stopped run gives the work back, and does not complete it",
    board.callsOf("board_release_handoff").length === 1 && board.callsOf("board_complete_handoff").length === 0 && board.items[0].state === "planned");
  check("the release carries the run's fence", board.callsOf("board_release_handoff")[0]?.args.generation === 1);
}
{
  const board = new FakeBoard([item()]);
  const executor = { async run() { return { outcome: "done", text: JSON.stringify({ summary: "直しました", ref: "https://github.com/example/repo/pull/3", commit: "0a1b2c3d" }) }; } };
  await runPass({ client: board, config: baseConfig, executor, state: state() });
  const done = board.callsOf("board_complete_handoff")[0]?.args;
  check("a JSON result gives the completion its summary, link and commit", done?.text === "直しました" && done?.ref === "https://github.com/example/repo/pull/3" && done?.commit === "0a1b2c3d", JSON.stringify(done));
}
{
  check("a pull request link in plain text becomes the result link", runResult({ text: "opened https://github.com/example/repo/pull/9 for review" }).ref === "https://github.com/example/repo/pull/9");
  check("plain text without a link has no result link", runResult({ text: "done" }).ref === null && runResult({ text: "done" }).commit === null);
  check("a bad commit in JSON is dropped", runResult({ text: JSON.stringify({ summary: "s", commit: "XYZ" }) }).commit === null);
  check("a non-https ref in JSON is dropped", runResult({ text: JSON.stringify({ summary: "s", ref: "http://x" }) }).ref === null);
  const commits = { "/r": "a".repeat(40), "/s": null };
  const commitOf = (dir) => (dir in commits ? commits[dir] : "b".repeat(40));
  check("versions name the picker and the named folders", versionsFromEnv({ PICKER_VERSION_DIRS: "rules=/r,skills=/s" }, commitOf) === `picker=${"b".repeat(40)},rules=${"a".repeat(40)}`);
  check("no versions when nothing is known", versionsFromEnv({}, () => null) === null);
  let threw = false;
  try { versionsFromEnv({ PICKER_VERSION_DIRS: "picker=/r" }, commitOf); } catch { threw = true; }
  check("PICKER_VERSION_DIRS may not name picker", threw);
}

// --- the result is sent in the board's form (U4-B1, U4-B5) --------------
{
  check("a spaced link in JSON is not the result link", runResult({ text: JSON.stringify({ summary: "ok", ref: "https://github.com/example/repo/pull/1 (draft)" }) }).ref === null);
  check("hidden characters are taken out of the result text", runResult({ text: JSON.stringify({ summary: "a\u200bb\u001bc\td" }) }).text === "abc\td");
  check("a failed worker's JSON summary is read from its last line",
    runResult({ outcome: "stopped", text: `command exited with code 4: ${JSON.stringify({ summary: "[失敗] だめだった" })}`, lastLine: JSON.stringify({ summary: "[失敗] だめだった" }) }).text === "[失敗] だめだった");

  /** A fake board that checks the completion as the real one does (text and ref rules). */
  class StrictBoard extends FakeBoard {
    constructor(items, { refuseFirst = false } = {}) { super(items); this.refuseFirst = refuseFirst; this.refused = 0; }
    async call(tool, args) {
      if (tool === "board_complete_handoff") {
        const hidden = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/u;
        const badText = args.text !== undefined && (hidden.test(args.text) || args.text.trim() === "");
        const badRef = args.ref !== undefined && (/\s/u.test(args.ref) || hidden.test(args.ref) || args.ref.length > 500);
        if ((this.refuseFirst && this.refused === 0) || badText || badRef) {
          this.refused += 1;
          this.calls.push({ tool, args: structuredClone(args) });
          throw new BoardRefusal("INVALID", "the completion does not fit the board's rules");
        }
      }
      return super.call(tool, args);
    }
  }
  const runWith = async (board, text) => {
    try {
      return await runPass({ client: board, config: baseConfig, executor: { async run() { return { outcome: "done", text }; } }, state: state() });
    } catch (error) {
      return { kind: "threw", message: error.message };
    }
  };

  const messy = new StrictBoard([item()]);
  const messyOut = await runWith(messy, JSON.stringify({ summary: "README を直しました 👨\u200d👩\u200d👧 \u001b[0m", ref: "https://github.com/example/repo/pull/1 (draft)" }));
  const messyDone = messy.callsOf("board_complete_handoff").at(-1)?.args;
  check("a result with hidden characters and a spaced link is cleaned and lands", messyOut.kind === "ran" && messy.refused === 0 &&
    messyDone?.text === "README を直しました 👨👩👧 [0m" && !("ref" in messyDone), JSON.stringify({ messyOut, messyDone }));

  const blank = new StrictBoard([item()]);
  const blankOut = await runWith(blank, JSON.stringify({ summary: " " }));
  check("a blank result is sent without a text", blankOut.kind === "ran" && blank.refused === 0 && blank.callsOf("board_complete_handoff").at(-1)?.args.text === undefined, JSON.stringify(blankOut));

  const refusedOnce = new StrictBoard([item()], { refuseFirst: true });
  const refusedOut = await runWith(refusedOnce, JSON.stringify({ summary: "直しました", ref: "https://github.com/example/repo/pull/2", commit: "0a1b2c3d" }));
  const sent = refusedOnce.callsOf("board_complete_handoff");
  check("a refused completion is sent once more with a fixed text and the same outcome", refusedOut.kind === "ran" && sent.length === 2 &&
    sent[1].args.outcome === "done" && typeof sent[1].args.text === "string" && sent[1].args.text !== "直しました" && !("ref" in sent[1].args) && !("commit" in sent[1].args) &&
    sent[1].args.generation === 1 && refusedOnce.items[0].handoff.state === "completed", JSON.stringify({ refusedOut, sent }));
}

// --- a heartbeat refused for another reason stops the run (U4-B3) ------
{
  const board = new FakeBoard([item()]);
  const realCall = board.call.bind(board);
  board.call = async (tool, args) => {
    if (tool === "board_heartbeat_handoff") {
      board.calls.push({ tool, args });
      throw new BoardRefusal("STORAGE", "the board failed");
    }
    return realCall(tool, args);
  };
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  let aborted = false;
  const executor = {
    async run(job, { signal }) {
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 500);
        signal.addEventListener("abort", () => { aborted = true; clearTimeout(t); resolve(); }, { once: true });
      });
      return { outcome: "done", text: "must not be written" };
    },
  };
  let outcome;
  try {
    outcome = await runPass({ client: board, config: baseConfig, executor, state: state() });
  } catch (error) {
    outcome = { kind: "threw", message: error.message };
  }
  await wait(30);
  process.off("unhandledRejection", onUnhandled);
  check("a heartbeat refused for another reason aborts the run", aborted === true && outcome.kind === "refused", JSON.stringify(outcome));
  check("a refused heartbeat leaves no unhandled rejection", unhandled.length === 0, String(unhandled[0]));
  check("no completion is attempted after a refused heartbeat", board.callsOf("board_complete_handoff").length === 0);
}

{
  const board = new FakeBoard([item()]);
  const result = await runPass({client:board,config:baseConfig,state:state(),executor:{
    canAccept:async()=>false, run:async()=>{throw Error("unreserved job was executed");}
  }});
  check("a receiver without a local reservation does not take the job", result.kind === "nothing" && board.callsOf("board_accept_handoff").length === 0);
}
console.log(`picker.test: ${passed} passed, ${failures.length} failed`);
for (const failure of failures) console.log(`  FAIL ${failure}`);
process.exitCode = failures.length === 0 ? 0 : 1;
