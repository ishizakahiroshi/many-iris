// Executors: the replaceable boundary between "the picker took a
// piece of work" and "something does the work". An executor gets the
// job ({ itemId, project, requestId, title }) plus { signal, progress }
// and resolves { outcome: "done" | "stopped", text } (a command that exited
// non-zero also gives its last output line as lastLine). After a stop, the
// answer waits until the command has ended; exitConfirmed: false says that it
// could not be confirmed, so the work may still be going on.
//
// The title is the name of the work — data handed over on the board —
// never instructions to the picker itself. Executors that pass it on
// (the command executor) hand it over on stdin, like many-ai-cli's
// taker does, never as a command-line argument and never through a
// shell.
//
// No executor here talks to a real external AI service by itself:
// - RecordExecutor (the default) only records that the job would have
//   run. It exists so the picker can be tried and tested end to end —
//   board flow included — without anything doing real work.
// - CommandExecutor runs one operator-configured local command (for
//   example a `claude -p` wrapper script the operator wrote) and
//   reports its exit state. Configuring that command, and giving it
//   whatever credentials it needs through its own environment, is the
//   operator's step, outside this repository's code.

import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";

export class RecordExecutor {
  constructor() {
    this.jobs = [];
  }

  async run(job, { signal } = {}) {
    this.jobs.push(job);
    if (signal?.aborted) return { outcome: "stopped", text: "aborted before the recorded run started" };
    return {
      outcome: "done",
      text: `記録のみ: 「${job.title}」は実行系が未設定のため記録だけを行った（実作業はしていない）`,
    };
  }
}

// The tail of the output is kept: the last line is the answer, and a
// conversation answer may be 20,000 characters long.
const OUTPUT_MAX = 256 * 1024;

// fd 3 is for explicit milestones. Worker stdout/stderr may contain private data.
const phases = new Map([
  ["worker_started", "担当AI起動"], ["checking_submission", "提出前検査中"],
  ["investigating", "調査中"], ["implementing", "実装中"], ["testing", "テスト中"], ["awaiting_input", "回答待ち"],
]);
async function forwardPhases(pipe, progress, signal) {
  if (signal?.aborted) return;
  // Consume fd 3 immediately. Node drains child stdio on exit, even when
  // the board has not acknowledged the launch note yet.
  await pipeline(pipe, new PassThrough(), input => reportPhases(input, progress, signal));
}
async function reportPhases(input, progress, signal) {
  await progress("工程：作業コマンド起動");
  let last = "";
  let line = "";
  for await (const chunk of input) {
    for (const byte of chunk) {
      if (signal?.aborted) return;
      if (byte !== 10) {
        // Keep an oversized line invalid until its newline without buffering it all.
        if (line.length <= 32) line += String.fromCharCode(byte);
        continue;
      }
      const label = phases.get(line.replace(/\r$/, ""));
      line = "";
      if (label && label !== last) {
        await progress("工程：" + label);
        last = label;
      }
    }
  }
}

// Stops the command and what it started. On Windows a kill ends only the
// process itself and its SIGTERM handler never runs. A node worker's own
// children still end with it (node keeps them in a job that closes with it;
// seen 2026-11-23), but a worker that is not node would leave its `claude`
// working, so the whole tree is ended with taskkill.
export function stopTree(child, { platform = process.platform, run = spawn, signal = "SIGTERM" } = {}) {
  if (platform === "win32" && child.pid) {
    try {
      const killer = run("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      killer.on?.("error", () => child.kill(signal));
      return;
    } catch {
      /* fall back to the plain kill */
    }
  }
  child.kill(signal);
}

/** After a stop: how long the command may end by itself, and how long its end is awaited once it is killed. */
const STOP_GRACE_MS = 10_000;
const STOP_CONFIRM_MS = 5_000;

export class CommandExecutor {
  /**
   * @param {{ command: string, args?: string[], cwd?: string, timeoutMs?: number, stopGraceMs?: number, stopConfirmMs?: number }} opts
   * The command is a single executable path from the operator's
   * configuration; it is spawned directly (no shell), the job is
   * given to it as one JSON line on stdin, and its last stdout line
   * (truncated) becomes the reported result text.
   */
  constructor({ command, args = [], cwd, timeoutMs = 30 * 60 * 1000, stopGraceMs = STOP_GRACE_MS, stopConfirmMs = STOP_CONFIRM_MS }) {
    if (typeof command !== "string" || command.length === 0) throw new Error("command executor needs a command");
    this.command = command;
    this.args = args;
    this.cwd = cwd;
    this.timeoutMs = timeoutMs;
    this.stopGraceMs = stopGraceMs;
    this.stopConfirmMs = stopConfirmMs;
  }

  async run(job, { signal, progress } = {}) {
    if (signal?.aborted) return { outcome: "stopped", text: "run aborted before the command started" };
    return new Promise((resolve) => {
      const report = !job.turn && typeof progress === "function";
      let child;
      try {
        child = spawn(this.command, this.args, {
          cwd: this.cwd,
          stdio: report ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
          env: process.env,
          windowsHide: true,
        });
      } catch (error) {
        resolve({ outcome: "stopped", text: `command could not be started: ${error.message}` });
        return;
      }
      let output = "";
      let settled = false;
      let stopText = null;
      let stopTimer;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(stopTimer);
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      };
      // Asking a command to stop does not end it. The answer is given when its
      // output has closed (nothing it started still holds it), by force if it
      // does not end by itself, and says so when the end is not seen.
      const stop = (text) => {
        if (settled || stopText !== null) return;
        stopText = text;
        clearTimeout(timer);
        stopTree(child);
        stopTimer = setTimeout(() => {
          stopTree(child, { signal: "SIGKILL" });
          stopTimer = setTimeout(() => {
            finish({ outcome: "stopped", text: `${text}; its end could not be confirmed`, exitConfirmed: false });
          }, this.stopConfirmMs);
        }, this.stopGraceMs);
      };
      const onAbort = () => stop("run aborted (the picker was fenced out, stopped or lost the board)");
      const timer = setTimeout(() => stop(`command did not finish within ${Math.round(this.timeoutMs / 1000)}s and was stopped`), this.timeoutMs);
      // Decoded as one stream, so a character split between two reads stays whole.
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        output = (output + chunk).slice(-OUTPUT_MAX);
      });
      child.stderr.on("data", () => {});
      let reported = Promise.resolve();
      if (report) child.once("spawn", () => {
        reported = forwardPhases(child.stdio[3], progress, signal).catch(() => {
          stop("工程を看板に報告できなかったため停止しました");
        });
      });
      child.on("error", (error) => {
        // Also raised when a kill fails: then the command's end is still awaited.
        if (stopText === null) finish({ outcome: "stopped", text: `command failed to run: ${error.message}` });
      });
      child.on("close", async (code) => {
        if (stopText !== null) return finish({ outcome: "stopped", text: stopText });
        await reported;
        const lastLine = output.trim().split("\n").filter((line) => line.trim().length > 0).at(-1) ?? "";
        if (code === 0) finish({ outcome: "done", text: lastLine || "command finished without output" });
        // The last line is also given apart: a worker that failed still says why in its own JSON line.
        else finish({ outcome: "stopped", text: `command exited with code ${code}${lastLine ? `: ${lastLine}` : ""}`, ...(lastLine ? { lastLine } : {}) });
      });
      child.stdin.on("error", () => {});
      child.stdin.end(`${JSON.stringify(job)}\n`);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }
}
