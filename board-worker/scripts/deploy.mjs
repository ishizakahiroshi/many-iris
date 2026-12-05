// Deploy the committed candidate only if it preserves the active release's history or equivalent changes.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { activeRelease as readRelease } from "./active-release.mjs";

const cwd = fileURLToPath(new URL("../", import.meta.url));
const wrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const cf = (...args) => execFileSync(process.execPath, [wrangler, ...args], { cwd, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });

function activeRelease() {
  const etagOf = (version) => JSON.parse(cf("versions", "view", version, "--json")).resources?.script?.etag;
  const live = readRelease(JSON.parse(cf("deployments", "list", "--json")), etagOf);
  return { ...live, commit: git("rev-parse", "--verify", live.hash + "^{commit}") };
}

const apply = process.argv[2] === "--apply";
const secretsFile = apply && process.argv[3] === "--secrets-file" && process.argv.length === 5 ? process.argv[4] : null;
const compare = process.argv[2] === "--candidate" && process.argv.length === 4;
if (!compare && !secretsFile && process.argv.length !== (apply ? 3 : 2)) throw Error("Usage: deploy.mjs [--apply [--secrets-file <path>] | --candidate <revision>]");
if (git("status", "--porcelain", "--untracked-files=normal")) throw Error("Deploy from a clean worktree.");
const candidate = git("rev-parse", "--verify", "--end-of-options", (compare ? process.argv[3] : "HEAD") + "^{commit}");
const live = activeRelease();
console.log("Active version", live.version, "Git", live.commit, "candidate", candidate);
if (live.secretChanges) console.log(`Git commit read from the deployment before ${live.secretChanges} secret change(s); the active Worker runs the same script.`);
console.log(git("diff", "--stat", live.commit, candidate) || "Identical trees");
if (git("merge-tree", "--write-tree", candidate, live.commit) !== git("rev-parse", candidate + "^{tree}")) {
  throw Error("The candidate omits active changes. Reconcile the two commits and rerun.");
}
// The deployed source must also live on origin, not only on this machine: a candidate on no
// remote-tracking branch would leave production running code that a lost disk takes with it.
const onOrigin = git("branch", "-r", "--contains", candidate);
console.log(onOrigin ? "Candidate is on origin" : "Candidate is on no origin branch: push it (a work branch is enough) before --apply");
if (apply) {
  if (!onOrigin) throw Error("The candidate is on no origin branch. Push it first so the deployed source does not live only on this machine, then rerun.");
  if (activeRelease().version !== live.version || git("rev-parse", "HEAD") !== candidate || git("status", "--porcelain")) {
    throw Error("Deployment inputs changed during the check.");
  }
  const secrets = secretsFile ? ["--secrets-file", secretsFile] : [];
  execFileSync(process.execPath, [wrangler, "deploy", "--keep-vars", ...secrets, "--tag", candidate, "--message", `Deploy board (${candidate})`], { cwd, stdio: "inherit" });
}
