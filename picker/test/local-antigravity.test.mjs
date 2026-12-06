// Tests for workers/local-antigravity.mjs. agy and Core are never started; every value is synthetic.
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { agyArgs, agyEnv, mayLaunch, resultOf } from "../workers/local-antigravity.mjs";

const worker = join(dirname(fileURLToPath(import.meta.url)), "..", "workers", "local-antigravity.mjs");
let passed = 0;
const failures = [];
const check = (name, ok) => { if (ok) passed += 1; else failures.push(name); };

const args = agyArgs("-rm everything", "model-x");
check("a prompt starting with - stays attached to -p", args[0] === "-p=-rm everything");
check("mode plan, sandbox, timeout and the pinned model are in the argv",
  args.includes("plan") && args.includes("--sandbox") && args.includes("--print-timeout") && args.at(-1) === "model-x");
check("no dangerous flag", !args.includes("--dangerously-skip-permissions") && !args.includes("--continue"));

const env = agyEnv({ PATH: "/bin", PICKER_KEY_FILE: "/k", LOCAL_WORKER_BOARD_JSON: "/b", ANTHROPIC_API_KEY: "x", GEMINI_API_KEY: "y", HOME: "/h" });
check("only the minimal environment reaches agy", Object.keys(env).sort().join() === "HOME,PATH");

check("only host_acceptance_required with the owner's acceptance may launch",
  mayLaunch({ blocked_by: "host_acceptance_required" }, { LOCAL_WORKER_AGY_ACCEPTED: "1" }).ok);
check("no acceptance means no launch", !mayLaunch({ blocked_by: "host_acceptance_required" }, {}).ok);
for (const reason of ["project_mismatch", "execution_binding_missing", "billing_unverified", "quota_unavailable", undefined])
  check(`${reason} blocks`, !mayLaunch({ blocked_by: reason }, { LOCAL_WORKER_AGY_ACCEPTED: "1" }).ok);

const ok = JSON.stringify({ conversation_id: "c", status: "SUCCESS", response: "ok\n" });
check("a clean SUCCESS is a reply", resultOf(ok, 0).text === "ok");
check("non-zero exit, ERROR, empty or garbled output are not replies",
  !resultOf(ok, 1).ok && !resultOf('{"status":"ERROR","response":"x"}', 0).ok &&
  !resultOf('{"status":"SUCCESS","response":" "}', 0).ok && !resultOf("not json", 0).ok &&
  !resultOf('{"status":"SUCCESS","response":"x","error":"boom"}', 0).ok);

// Refusals happen before anything is started.
const dir = mkdtempSync(join(tmpdir(), "agy-worker-"));
const folder = join(dir, "repo"); mkdirSync(folder);
const board = join(dir, "board.json");
const run = (boardObj, job = { kind: "chat", project: "p", title: "t", itemId: "i", turn: { text: "hi" } }) => {
  writeFileSync(board, JSON.stringify(boardObj));
  const r = spawnSync(process.execPath, [worker], { input: JSON.stringify(job), encoding: "utf8", env: { PATH: process.env.PATH, LOCAL_WORKER_BOARD_JSON: board } });
  return { code: r.status, out: r.stdout };
};
try {
  const base = { repos: [{ project: "p", path: folder }] };
  check("a project not in antigravity_projects is refused", run({ ...base, local_taker: { antigravity_projects: ["q"] } }).code === 7);
  check("no allowlist at all is refused", run(base).code === 7);
  check("a task (not a chat turn) is refused", run(base, { kind: "task", project: "p", title: "t" }).code === 7);
  check("attachments are refused", run({ ...base, local_taker: { antigravity_projects: ["p"] } }, { kind: "chat", project: "p", attachments: [{ name: "a" }] }).code === 7);
  check("a listed project without the pinned model is refused", run({ ...base, local_taker: { antigravity_projects: ["p"] } }).code === 3);
} finally { rmSync(dir, { recursive: true, force: true }); }

if (failures.length) { console.error(`FAIL ${failures.length}\n- ${failures.join("\n- ")}`); process.exit(1); }
console.log(`local-antigravity tests: ${passed} passed`);
