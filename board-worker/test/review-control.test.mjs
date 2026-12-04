// Exercises the shipped board page in a disposable headless Chromium profile.
// Usage: node test/review-control.test.mjs <path-to-Chromium>
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const web = join(dirname(fileURLToPath(import.meta.url)), "../web");
const profile = await mkdtemp(join(tmpdir(), "iris-review-ui-"));
const now = Date.now(), requests = [];
const item = { item_id: "ui-review-job", title: "Review fixture", project: "demo", kind: "task", state: "waiting",
  revision: 7, updated_at: now, created_at: now, updated_by: "local-claude", waiting_reason: "review",
  handoff: { state: "unknown", phase: "成果検収待ち", request_id: "REQ-ui", generation: 3, accepted_by: "local-claude" } };
const exercise = `<script type="module">
const wait = () => new Promise(resolve => setTimeout(resolve, 10));
let card;
for (let i = 0; !card && i < 200; i++) { card = document.querySelector('[data-item-id="ui-review-job"] .board-write input[aria-label="確認した成果"]')?.closest('details'); if (!card) await wait(); }
if (card) {
  card.querySelector('summary').click();
  const text = card.querySelector('input:not([type=checkbox])'), check = card.querySelector('[type=checkbox]'), button = card.querySelector('button');
  button.click();
  if (card.querySelector('[role=status]').textContent.includes('記入')) {
    text.value = '  Independently inspected fixture  ';
    button.click();
    check.click();
    button.click();
    for (let i = 0; button.disabled && i < 200; i++) await wait();
    document.body.dataset.reviewTest = 'submitted';
  }
}
</script>`;
const types = { js: "text/javascript", css: "text/css", html: "text/html" };
const server = createServer(async (req, res) => {
  const path = new URL(req.url, "http://localhost").pathname;
  const json = data => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(data));
  if (path === "/api/board/item" && req.method === "POST") {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    return json({ ok: true });
  }
  if (path === "/api/board") return json({ items: [item], events: [], generated_at: now, revision: 1,
    next_since_seq: 0, history_epoch: "ui", can_write: true });
  if (path.startsWith("/api/")) return json({ items: [], events: [], confirmations: [] });
  const name = path === "/" ? "board.html" : path.slice(1);
  if (!/^[a-z-]+\.(?:js|css|html)$/.test(name)) return res.writeHead(404).end();
  try {
    let content = await readFile(join(web, name), "utf8");
    if (name === "board.html") content = content.replace("</body>", exercise + "</body>");
    res.writeHead(200, { "content-type": types[name.split(".").pop()] + "; charset=utf-8" }).end(content);
  } catch { res.writeHead(404).end(); }
});
try {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { stdout } = await promisify(execFile)(process.argv[2], ["--headless", "--disable-gpu", "--disable-background-networking",
    "--no-first-run", "--no-default-browser-check", "--user-data-dir=" + profile, "--dump-dom", "--virtual-time-budget=5000",
    "http://127.0.0.1:" + server.address().port], { timeout: 45000, maxBuffer: 4 * 1024 * 1024 });
  assert.ok(stdout.includes('data-review-test="submitted"'), "held card rendered and clicked");
  assert.match(stdout, /成果物と担当の作業終了を確認し、カードで検収してください。/);
  assert.deepEqual(requests, [{ op: "review_done", item_id: item.item_id, request_id: "REQ-ui", generation: 3,
    expected_revision: 7, evidence: "Independently inspected fixture", stopped_confirmed: true }]);
  console.log("review-control.test: form validation, owner submission and generation fence passed");
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
}
