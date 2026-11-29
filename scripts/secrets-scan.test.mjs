// The pre-commit scan (--staged) in a throwaway git repository: it must scan
// what the commit holds (the index), including a file renamed and edited in
// the same commit. Only the structural patterns run here (KB_ROOT and
// FAMILY_ROOT are cleared for the scanner), and the value that must be caught
// is put together at run time so this file holds none.
//
//   node scripts/secrets-scan.test.mjs
// SECRETS_SCAN_TEST_TEMP changes where the repository is made (default: the
// OS temp folder); it is removed at the end.
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const scanner = process.env.SECRETS_SCAN_SCRIPT ?? join(dirname(fileURLToPath(import.meta.url)), "secrets-scan.mjs");
const repo = join(process.env.SECRETS_SCAN_TEST_TEMP ?? tmpdir(), `secrets-scan-test-${Date.now()}`);
// An RFC1918 address, made here so the file itself has none.
const leak = ["192", "168", "0", "77"].join(".");
const body = Array.from({ length: 20 }, (_, i) => `line ${i + 1} of a synthetic note`).join("\n") + "\n";

let passed = 0;
const failures = [];
function check(name, condition, detail = "") {
  if (condition) passed += 1;
  else failures.push(`${name}${detail ? ` -- ${detail}` : ""}`);
}

const git = (...args) => execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
function scan(cwd = repo) {
  const env = { ...process.env, KB_ROOT: "", FAMILY_ROOT: "" };
  const r = spawnSync(process.execPath, [scanner, "--staged", "--block"], { cwd, env, encoding: "utf8" });
  return r.status;
}
// A commit made with the plumbing commands, so no hook of this machine runs.
function commitIndex(message) {
  const tree = git("write-tree");
  let parent = [];
  try { parent = ["-p", git("rev-parse", "--verify", "HEAD")]; } catch { /* first commit */ }
  const commit = git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit-tree", tree, ...parent, "-m", message);
  git("update-ref", "HEAD", commit);
}

try {
  mkdirSync(repo, { recursive: true });
  git("init", "-q");
  writeFileSync(join(repo, "a.txt"), body);
  writeFileSync(join(repo, "c.txt"), body);
  writeFileSync(join(repo, "d.txt"), body);
  git("add", "a.txt", "c.txt", "d.txt");
  commitIndex("start");

  check("a clean staged change passes", (() => {
    appendFileSync(join(repo, "c.txt"), "a clean line\n");
    git("add", "c.txt");
    return scan() === 0;
  })());
  git("reset", "-q");
  git("checkout", "-q", "--", "c.txt");

  check("a file renamed and edited in one commit is scanned", (() => {
    git("mv", "a.txt", "b.txt");
    appendFileSync(join(repo, "b.txt"), `host ${leak}\n`);
    git("add", "b.txt");
    return scan() === 1;
  })());
  git("reset", "-q", "--hard");

  check("the staged contents are scanned, not the working tree's cleaned copy", (() => {
    appendFileSync(join(repo, "c.txt"), `host ${leak}\n`);
    git("add", "c.txt");
    writeFileSync(join(repo, "c.txt"), body);
    return scan() === 1;
  })());
  git("reset", "-q", "--hard");

  check("a staged file deleted from the working tree is still scanned", (() => {
    appendFileSync(join(repo, "d.txt"), `host ${leak}\n`);
    git("add", "d.txt");
    unlinkSync(join(repo, "d.txt"));
    return scan() === 1;
  })());
  git("reset", "-q", "--hard");

  check("an unstaged edit does not block a clean staged change", (() => {
    appendFileSync(join(repo, "c.txt"), "a clean line\n");
    git("add", "c.txt");
    appendFileSync(join(repo, "c.txt"), `host ${leak}\n`);
    return scan() === 0;
  })());
  git("reset", "-q", "--hard");

  check("run from a subfolder, the staged contents are still found and scanned", (() => {
    mkdirSync(join(repo, "sub"), { recursive: true });
    writeFileSync(join(repo, "sub", "e.txt"), `host ${leak}\n`);
    git("add", "sub/e.txt");
    return scan(join(repo, "sub")) === 1;
  })());
  git("reset", "-q", "--hard");
} catch (e) {
  failures.push(`crashed: ${e.stack ?? e}`);
} finally {
  rmSync(repo, { recursive: true, force: true });
}

console.log(`passed ${passed}, failed ${failures.length}`);
for (const f of failures) console.log(`FAIL ${f}`);
process.exit(failures.length ? 1 : 0);
