#!/usr/bin/env node
// Worker for a picker on the owner's own PC (writer local-antigravity): answers
// ONE conversation turn with the official, unmodified `agy` in headless mode.
//
// Allowed only by the owner's 2026-12-06 limited exception (agent-rules
// personal.md): a turn the owner chose in Iris, a project the owner listed as
// public/synthetic, on this PC. It refuses, without starting agy, unless
//  - the project is in board.json local_taker.antigravity_projects and has a folder,
//  - the host evidence file (LOCAL_WORKER_AGY_EVIDENCE, non-secret) passes Many AI
//    Core's `preflight` as consistent for this host/user/project, and
//  - the owner accepted this host (LOCAL_WORKER_AGY_ACCEPTED=1).
// Checked against agy 1.5.22 (2026-12-07): the prompt is one `-p=<prompt>` argument
// (stdin is not read with -p), `--output-format json` prints one JSON object
// {conversation_id,status,response,...}. Last stdout line: {"reply": "..."}.
import { spawn } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { chatPrompt, coreRequest, folderFor } from "./local-claude.mjs";

const PROMPT_MAX = 24_000; // one argv string; Windows allows ~32k in all
const REPLY_MAX = 20_000;
const TIMEOUT_SECS = 300;
const KEEP_ENV = /^(?:PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|USER|USERNAME|LANG|LC_.*)$/i;

const fail = (code, text) => {
  console.log(JSON.stringify({ reply: `[失敗] ${text}` }));
  process.exit(code);
};

/** The fixed argv. The prompt is attached to -p so a leading "-" is never an option. */
export function agyArgs(prompt, model) {
  return [`-p=${prompt}`, "--output-format", "json", "--mode", "plan", "--sandbox", "--print-timeout", `${TIMEOUT_SECS}s`, "--model", model];
}

/** Only an agy-only, minimal environment: no picker settings, no board keys, no API keys. */
export function agyEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) => KEEP_ENV.test(k)));
}

/** The host evidence is accepted for launch only when Core found nothing but the host's own acceptance left. */
export function mayLaunch(preflight, env) {
  if (preflight?.blocked_by !== "host_acceptance_required") return { ok: false, why: `Core の確認で止まった（${preflight?.blocked_by ?? "不明"}）` };
  if (env.LOCAL_WORKER_AGY_ACCEPTED !== "1") return { ok: false, why: "この PC の受入（LOCAL_WORKER_AGY_ACCEPTED=1）が無い" };
  return { ok: true };
}

/** Reads `agy -p --output-format json`; only a clean SUCCESS with text is a reply. */
export function resultOf(stdout, code) {
  const failure = { ok: false, why: `exit ${code}、結果を確認できなかった` };
  try {
    const parsed = JSON.parse(String(stdout).trim().split("\n").at(-1));
    if (code !== 0 || parsed?.status !== "SUCCESS" || typeof parsed.response !== "string" || !parsed.response.trim() || parsed.error) return failure;
    return { ok: true, text: parsed.response.trim() };
  } catch { return failure; }
}

async function main() {
  process.stdin.setEncoding("utf8");
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  let job;
  try { job = JSON.parse(input.trim()); } catch { fail(2, "仕事の形が読めなかった"); }
  if (job.kind !== "chat") fail(7, "会話の 1 往復だけを扱う。作業の依頼は扱わない。何もしていない");
  if (job.takeover) fail(7, "続き（takeover）は扱わない。何もしていない");
  if (Array.isArray(job.attachments) && job.attachments.length) fail(7, "添付は未対応。何もしていない");

  const boardPath = process.env.LOCAL_WORKER_BOARD_JSON;
  if (!boardPath || !isAbsolute(boardPath)) fail(3, "LOCAL_WORKER_BOARD_JSON が設定されていない");
  let board;
  try { board = JSON.parse(readFileSync(boardPath, "utf8")); } catch { fail(3, "board.json を読めなかった"); }
  const project = String(job.project ?? "");
  const allowed = board.local_taker?.antigravity_projects;
  if (!Array.isArray(allowed) || !allowed.includes(project)) fail(7, `案件 ${project} は antigravity_projects（公開 OSS・合成データの案件）に無い。何もしていない`);
  const folder = folderFor(board, project);
  try { if (!folder || !lstatSync(folder).isDirectory()) throw new Error(); } catch { fail(7, `案件 ${project} のフォルダが無い。何もしていない`); }
  const model = process.env.LOCAL_WORKER_AGY_MODEL;
  if (!model || !/^[\w.:-]{1,64}$/.test(model)) fail(3, "LOCAL_WORKER_AGY_MODEL（固定するモデル名）が無い");

  let evidence;
  try { evidence = JSON.parse(readFileSync(process.env.LOCAL_WORKER_AGY_EVIDENCE, "utf8")); } catch { fail(3, "LOCAL_WORKER_AGY_EVIDENCE（この PC の確認結果）を読めなかった"); }
  let verdict;
  try {
    verdict = await coreRequest(process.env, "preflight", {
      request: { protocol_version: 1, run_id: `chat-${Date.now()}`, provider: "antigravity", mode: "headless", billing: "subscription_required",
        permission_preset: "bounded", profile: String(evidence.profile ?? ""), cwd: folder, prompt: "turn", timeout_ms: TIMEOUT_SECS * 1000, log_policy: "minimal" },
      evidence,
    });
  } catch { fail(3, "Core の preflight を実行できなかった。agy は始めていない"); }
  const gate = mayLaunch(verdict, process.env);
  if (!gate.ok) fail(3, `${gate.why}。agy は始めていない`);

  const prompt = chatPrompt(job);
  if (prompt.length > PROMPT_MAX) fail(7, "会話が長すぎて 1 回で渡せない。何もしていない");

  const named = process.env.LOCAL_WORKER_AGY;
  let command = ["agy"];
  if (named) {
    try { command = named.startsWith("[") ? JSON.parse(named) : [named]; } catch { fail(3, "LOCAL_WORKER_AGY が読めなかった"); }
    if (!Array.isArray(command) || !command.length || !command.every((c) => typeof c === "string" && c)) fail(3, "LOCAL_WORKER_AGY が読めなかった");
  }
  const controller = new AbortController();
  process.once("SIGTERM", () => controller.abort());
  process.once("SIGINT", () => controller.abort());
  const child = spawn(command[0], [...command.slice(1), ...agyArgs(prompt, model)], {
    cwd: folder, env: agyEnv(process.env), stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
  });
  let out = "";
  let overflow = false;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (d) => { if (out.length + d.length > 4_000_000) overflow = true; if (!overflow) out += d; });
  controller.signal.addEventListener("abort", () => child.kill("SIGTERM"), { once: true });
  const code = await new Promise((r) => { child.on("error", () => r(-1)); child.on("close", r); });
  if (controller.signal.aborted) fail(4, "実行中に停止しました");
  const result = overflow ? { ok: false, why: "出力が上限を超えた" } : resultOf(out, code);
  // An unknown outcome is reported, never retried.
  if (!result.ok) fail(4, `agy が終わらなかった（${result.why}）`);
  console.log(JSON.stringify({ reply: result.text.slice(0, REPLY_MAX) }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
