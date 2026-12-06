// The board store inside one SQLite-backed Durable Object. A Durable Object
// runs one request at a time, and each write runs in `transactionSync`, so a
// failed write leaves nothing behind.
import {
  BoardError, HANDOFF_TARGETS, ITEM_COLUMNS, LIST_EVENT_LIMIT, MAX_DEPTH, MAX_EVENTS, MAX_ITEMS,
  NO_PROJECT_POLL, PAGE_EVENT_LIMIT, WRITER_EVENT_KINDS, applyPatch, asObject, clearable, has, invalid,
  nonNegativeInteger, onlyKeys, optionalStr, requiredStr, sameContent, validHttpsUrl,
  validItemId, validLine, validateItem, type Item,
} from "./rules";
import {
  ATTACHMENT_MAX_BYTES, ATTACHMENT_MAX_COUNT, ATTACHMENT_MAX_UNSENT, ATTACHMENT_PER_MESSAGE, ATTACHMENT_TOTAL_BYTES,
  ATTACHMENT_TTL_MS, ATTACHMENT_UNSENT_MS, IMAGE_MAX_BYTES, READ_MAX_CHARS, isImageType, markerText, validAttachmentId,
} from "./attachments";
import { deriveLifecycle, type LifecycleInput } from "./lifecycle";
import type { ConfiguredHandoff } from "./configured-handoff";
import { DISPATCH_DEDUPE_MS, DISPATCH_MAX_PER_REQUEST } from "./dispatch";
import { hasCapacity } from "./capacity";
import { pollView } from "./poll";
import { MUSE_DEV, ALIVE_MS, DEFAULT_ORDER, ORDERABLE, isAlive, isInteractiveTarget, isLocalTarget, parseOrder, parseVersions } from "./route";
import {
  HANDOFF_LEASE_MS, canMarkUnknown, canReleaseUnknown, canResumeUnknown, checkFence,
  checkGenericWrite, isLegacyRun, leaseExpired, nextGeneration, type GenericFence, type HandoffView,
} from "./resume";
import {
  STATUS_ONLY_COMPLETION, STATUS_ONLY_PROGRESS, statusOnlyActors, type StatusOnlyEntry,
} from "./status-only";
import { JST_OFFSET_MS, latestSlot, nextSlot, parseRepeat, repeatView, slotDay, slotLabel, type Repeat } from "./routine";

export interface Limits {
  items: number;
  events: number;
  /** Test-only override of the handoff lease (resume.ts HANDOFF_LEASE_MS). */
  leaseMs?: number;
  /** Test-only override of how long an unsent attachment keeps its place (attachments.ts ATTACHMENT_UNSENT_MS). */
  unsentAttachmentMs?: number;
}
export const DEFAULT_LIMITS: Limits = { items: MAX_ITEMS, events: MAX_EVENTS };

// `owner` and `hold` are not writers: nobody takes such a request until the
// owner routes it again. No destination (NULL) means "let the board choose";
// until the board can choose, such a request can be taken by any writer as before.
const UNTAKEN_TARGETS = new Set(["owner", "hold"]);

/** The optional `to` argument: absent or null means no destination. */
function handoffTarget(obj: Record<string, unknown>): string | null {
  if (!has(obj, "to") || obj.to === null) return null;
  if (typeof obj.to !== "string" || !(HANDOFF_TARGETS as readonly string[]).includes(obj.to))
    throw invalid(`to must be one of ${HANDOFF_TARGETS.join(", ")} (or null for the board to choose)`);
  return obj.to;
}
/** The progress events one run may write (board_progress_handoff), counted
 * from its accept, so one narrow key cannot spend the whole board's event
 * limit. The picker writes one per run. */
export const RUN_EVENT_MAX = 500;
/** The share of the event limit kept for hand-offs, state changes and
 * recovery: writers' free-form events stop short of it (insertEvent). */
export const EVENT_RESERVE_SHARE = 0.01;
/** The item of a session on the owner's PC (many-ai-cli's board sync names them so). */
const SESSION_ITEM = /^session\/\d+(?:\/\d+)?$/;
const handedText = (request: string, to: string | null) => (to === null ? `handed over ${request}` : `handed over ${request} to ${to}`);

const SCHEMA = [
  // Who created a card through the own-cards permission (upsertOwnCard).
  // updated_by cannot say this: it changes with every later writer.
  `CREATE TABLE IF NOT EXISTS card_owners(item_id TEXT PRIMARY KEY, actor TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS interactive_claims(
    item_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, actor TEXT NOT NULL, attempt_hash TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS board_items(
    item_id TEXT PRIMARY KEY NOT NULL,
    project TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('project','plan','context','issue','pr','task')),
    title TEXT NOT NULL,
    source_ref TEXT,
    parent_id TEXT REFERENCES board_items(item_id),
    state TEXT NOT NULL CHECK(state IN ('planned','in_progress','waiting','done','stopped')),
    waiting_reason TEXT,
    planned_start TEXT,
    planned_end TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    updated_by TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision >= 1)
  )`,
  `CREATE INDEX IF NOT EXISTS board_items_project ON board_items(project)`,
  `CREATE INDEX IF NOT EXISTS board_items_parent ON board_items(parent_id)`,
  // Events are never deleted, so the rowid alias only grows.
  `CREATE TABLE IF NOT EXISTS board_events(
    seq INTEGER PRIMARY KEY,
    item_id TEXT NOT NULL REFERENCES board_items(item_id),
    at INTEGER NOT NULL,
    actor TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('session_start','session_end','note','state_change')),
    text TEXT NOT NULL,
    ref TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS board_events_item ON board_events(item_id, seq)`,
  `CREATE TRIGGER IF NOT EXISTS board_events_no_update BEFORE UPDATE ON board_events
   BEGIN SELECT RAISE(ABORT, 'board events are append-only'); END`,
  `CREATE TRIGGER IF NOT EXISTS board_events_no_delete BEFORE DELETE ON board_events
   BEGIN SELECT RAISE(ABORT, 'board events are append-only'); END`,
  `CREATE TRIGGER IF NOT EXISTS board_items_no_delete BEFORE DELETE ON board_items
   BEGIN SELECT RAISE(ABORT, 'board items are never deleted'); END`,
  // The dispatcher's memory of every session it started, one row per start:
  // it keeps a request that is still 'requested' between spawn and accept from
  // being sent twice, and caps retries and the number of starts per day.
  `CREATE TABLE IF NOT EXISTS dispatch_log(
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id TEXT NOT NULL,
    at INTEGER NOT NULL
  )`,
  // The calls of the Clef-flash router the board used until 2026-11-21 (the
  // owner's order replaced it). Nothing writes it any more; it stays as the
  // record of those calls.
  `CREATE TABLE IF NOT EXISTS route_usage(
    day TEXT PRIMARY KEY NOT NULL,
    calls INTEGER NOT NULL,
    neurons REAL NOT NULL,
    counted_calls INTEGER NOT NULL
  )`,
  // The owner's settings from the page, one JSON value per key. Today one key:
  // `route_order`, the order "おまかせ" goes down (route.ts).
  `CREATE TABLE IF NOT EXISTS board_settings(
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    updated_by TEXT NOT NULL
  )`,
  // When each writer last came to the board (any tool call with its key), so
  // the owner's order can pass over a taker that is not running (route.ts isAlive).
  `CREATE TABLE IF NOT EXISTS writer_seen(
    actor TEXT PRIMARY KEY NOT NULL,
    at INTEGER NOT NULL
  )`,
  // Successful queue observations only (an empty project means an unfiltered read).
  `CREATE TABLE IF NOT EXISTS writer_poll(
    actor TEXT NOT NULL,
    project TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY(actor, project)
  )`,
];

/** Conversations with the server's AI workers ("話す"), kept apart from the
 * events: a message may be far longer than an event (CHAT_TEXT_MAX), and the
 * events keep the Rust board's limits. Owner messages are turns waiting for
 * an answer (status waiting → taken → answered | failed, context_waiting
 * when the owner must confirm a new turn, or unknown when the run that took it
 * never answered); agent messages are the answers. Never deleted.
 * `attempt` names the one run that took a turn: only that run answers it. */
const CHAT_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS chat_messages(
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id TEXT NOT NULL REFERENCES board_items(item_id),
    at INTEGER NOT NULL,
    actor TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('owner','agent')),
    to_target TEXT,
    text TEXT NOT NULL,
    ref TEXT,
    status TEXT,
    taken_by TEXT,
    taken_at INTEGER,
    context_confirmed INTEGER NOT NULL DEFAULT 0,
    owner_reply_marker TEXT,
    attempt TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS chat_messages_item ON chat_messages(item_id, seq)`,
  `CREATE INDEX IF NOT EXISTS chat_messages_open ON chat_messages(status, to_target)`,
  // Text attachments: the body is in R2 (key att/<att_id>); only the name, the
  // sizes and the first lines are kept here. seq is NULL until the message
  // that carries it is sent.
  `CREATE TABLE IF NOT EXISTS chat_attachments(
    att_id TEXT PRIMARY KEY NOT NULL,
    item_id TEXT NOT NULL REFERENCES board_items(item_id),
    seq INTEGER,
    at INTEGER NOT NULL,
    name TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    chars INTEGER NOT NULL,
    head TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS chat_attachments_item ON chat_attachments(item_id, seq)`,
];
/** 繰り返す仕事 (routine.ts): one row per reserved piece of work, keyed by its
 * card. Only the owner's page writes the reservation. Each due slot makes one
 * run under the card and hands it over as the owner (Store.runRoutines);
 * `last_slot` is the slot last made or skipped, so a slot is never made twice.
 * A slot before `active_since` (when the routine was made or resumed) is never
 * made.
 *
 * Any writer key may edit a card, so the card is not the reservation: `title`
 * and `project` are the owner's, kept when the routine is made, and every run
 * is built from them. Otherwise a writer could rename the card and have its
 * words handed over as the owner's request (takers run only those unattended).
 * Folding the card (done or stopped, by anyone) sets `ended` for good
 * (ROUTINE_END), so reopening the card does not restart the routine.
 *
 * `event` NULL is a reservation by weekdays and time. `event` 'ci_failure'
 * (plan_iris-routine-bot C3) is made by an event instead: a failed GitHub
 * Actions run on the default branch of `repo` (the configured GitHub owner and
 * the project's name, fixed when made), reported by the VPS patrol
 * (Store.ciFailure). Its days and minute are 0 and unused. */
const ROUTINE_SCHEMA = `CREATE TABLE IF NOT EXISTS routines(
  item_id TEXT PRIMARY KEY REFERENCES board_items(item_id),
  project TEXT NOT NULL,
  title TEXT NOT NULL,
  days INTEGER NOT NULL,
  minute INTEGER NOT NULL,
  target TEXT,
  paused INTEGER NOT NULL DEFAULT 0,
  ended INTEGER NOT NULL DEFAULT 0,
  active_since INTEGER NOT NULL,
  last_slot INTEGER,
  last_run TEXT,
  updated_at INTEGER NOT NULL,
  event TEXT,
  repo TEXT
)`;
/** Each event a routine answered, once: run id and attempt for a CI failure. */
const ROUTINE_EVENTS = `CREATE TABLE IF NOT EXISTS routine_events(
  item_id TEXT NOT NULL REFERENCES board_items(item_id),
  event_key TEXT NOT NULL,
  outcome TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY(item_id, event_key)
)`;
/** A routine's previous run is open while its request is in one of these states: no next run is made. */
const OPEN_HANDOFF = ["requested", "accepted", "unknown"];
/** At most this many repositories are watched for failed test runs (Store.ciRepos). */
export const CI_REPOS_MAX = 20;
/** A failed test run is answered only within this long after it finished; its record is kept as long. */
const CI_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** How far ahead of the board's clock a reported finish time may be (the VPS clock may run fast). */
const CI_SKEW_MS = 10 * 60 * 1000;
/** A GitHub owner (user or organization) name. */
export const GITHUB_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const GITHUB_REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;
const ROUTINE_END = `CREATE TRIGGER IF NOT EXISTS routine_end AFTER UPDATE OF state ON board_items
  WHEN NEW.state IN ('done','stopped')
  BEGIN UPDATE routines SET ended=1 WHERE item_id=NEW.item_id AND ended=0; END`;
/** The longest message in a conversation (characters). */
export const CHAT_TEXT_MAX = 20000;
/** The project of a chat started with no project (the chat page's 案件なし). */
export const CHAT_PROJECT = "chat";
/** The project of the owner's requests to add a repository to the PC's list (board.json repos), 2026-12-05.
 * It is 手元だけ: a company repository's name in a title is not shown off the owner's PC. */
export const LOCAL_LIST_PROJECT = "iris-local-list";
/** The title the PC's worker reads (picker/workers/local-claude.mjs keeps the same form). */
export const LOCAL_LIST_TITLE = "手元の管理リストに足す: ";
const GITHUB_REPO = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9_][A-Za-z0-9._-]{0,99})$/;
/** The server's workers, on the owner's own server (owner decision 2026-11-21). */
const SERVER_CHAT_TARGETS = ["vps-claude", "vps-devin"] as const;
/** Claude on the owner's PC, the one partner a 手元だけ project's work is talked over with (owner decision 2026-12-06).
 * It answers while the PC is on, and only for the projects on its list (board.json's repos). */
const LOCAL_CHAT_TARGET = "local-claude";
/** Who can be talked to: the server's workers and Claude Duet (owner decision 2026-12-01), and the owner's PC.
 * Duet answers when it next looks at the board (every few hours), not within a minute. */
/** Antigravity on the owner's PC (owner decision 2026-12-06, limited exception). Its name does NOT start with
 * "local-": Google receives what it is sent, so it must never count as the PC's writers that see 手元だけ work
 * (isLocalTarget). It talks over only the projects the owner listed as public or synthetic on the PC. */
export const ANTIGRAVITY_CHAT_TARGET = "pc-antigravity";
const CHAT_TARGETS = [...SERVER_CHAT_TARGETS, "duet", LOCAL_CHAT_TARGET, ANTIGRAVITY_CHAT_TARGET] as const;
const CHAT_WORKERS = [...CHAT_TARGETS, MUSE_DEV];
const MUSE_CHAT_ID = /^chat-muse\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** A turn taken this long ago without an answer may be taken again by the same worker (its run died). */
export const CHAT_TAKE_MS = 40 * 60 * 1000;
const MAX_CHAT_MESSAGES = 100000;
/** What a worker is given as the conversation so far: the newest entries up to this many characters. */
const CHAT_TRANSCRIPT_CHARS = 120000;
const CHAT_RESULT_LINKS = 10;
/** Given to the worker with every conversation turn (board_chat_take), after the board's
 * other notices: how the owner wants answers written, and what the worker can rely on.
 * The 2026-12-05 review of 48 conversations found long, technical answers that asked
 * several questions at once, and workers that did not know the board keeps conversations. */
export const CHAT_GUIDANCE = [
  "Irisの書き方（持ち主への返事）。日本語で書き、1行目に結論を書く。長さは500字を目安にし、細かい経過は聞かれたら出す。質問は1回に1つだけにし、おすすめを先に書く。作業の途中経過や独り言は書かず、最後の答えだけを返す。sandbox・writer key・picker・deny のような仕組みの言葉は使わず、持ち主がする操作の言葉で書く。",
  "Irisの前提。この会話の発言は消えない（添付だけ30日で消える）。あなたはこの会話から、ほかの担当への依頼を看板に直接は出せない。できないと分かったら、最初の返事の1〜2行でそう書く。持ち主は声で入力することがあり、AIの名前が聞き違えで届く（例: デ ペン・デビン＝Devin、ミューズ＝Muse・MuseDev、ドッツ＝dots、デュエット＝Claude Duet）。",
  "Irisの依頼の案。ほかの担当に回すべき仕事なら、返事の最後に次の形で書く（返信の印を付けるときは印の前）。持ち主が画面で1回押すと、同じ案件で看板の依頼になる。宛先は local-claude（持ち主のPCのClaude）・vps-claude・vps-devin・muse-dev・dots のどれか。to= を省くと看板が選ぶ。",
  "[iris-proposal to=local-claude]",
  "題名: 依頼の中身を1行・200字以内で",
  "本文（任意。そのカードのメモに残る）",
  "[/iris-proposal]",
  "下書きや、持ち主が手元に渡す文は、ファイルに置かず、この返事の中に ``` で囲んで書く（持ち主は画面でコピーできる）。",
].join("\n");
/** A request a worker proposes for another worker (see CHAT_GUIDANCE), kept on its answer until the owner taps it. */
export type Proposal = { to: string | null; title: string; body: string; accepted_item?: string; accepted_at?: number };
/** The proposal's body goes to the new card's note (2,000 characters) with the conversation's address. */
const PROPOSAL_BODY_MAX = 1700;
const PROPOSAL_RE = /(?:^|\n)\[iris-proposal(?:[ \t]+to=([A-Za-z0-9._-]+))?\][ \t]*\r?\n([\s\S]*?)\r?\n\[\/iris-proposal\][ \t]*$/;
/** The proposal at the end of a worker's answer, and the answer without it; null when there is none or it is not valid. */
export function parseProposal(text: string): { proposal: Proposal; rest: string } | null {
  const trimmed = text.trimEnd();
  const m = PROPOSAL_RE.exec(trimmed);
  if (!m) return null;
  const to = m[1] ?? null;
  if (to !== null && !(HANDOFF_TARGETS as readonly string[]).includes(to)) return null;
  const lines = m[2].split(/\r?\n/);
  const first = lines.findIndex((l) => l.trim() !== "");
  if (first === -1) return null;
  const title = lines[first].trim().replace(/^題名\s*[:：]\s*/, "").replace(/\s+/g, " ").trim();
  if (!validLine(title, 200, false)) return null;
  const body = lines.slice(first + 1).join("\n").trim();
  return {
    proposal: { to, title, body: body.length > PROPOSAL_BODY_MAX ? body.slice(0, PROPOSAL_BODY_MAX - 1) + "…" : body },
    rest: trimmed.slice(0, m.index).trimEnd(),
  };
}
const isChatTarget = (v: unknown): v is string => typeof v === "string" && (CHAT_TARGETS as readonly string[]).includes(v);
/** The run that takes a turn names itself with a UUID of its own (optional: a person's AI client has none). */
const chatAttempt = (obj: Record<string, unknown>): string | null => {
  const attempt = optionalStr(obj, "attempt");
  if (attempt !== null && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(attempt)) throw invalid("attempt must be a UUID");
  return attempt;
};
const isServerWorker = (v: unknown): boolean => typeof v === "string" && (SERVER_CHAT_TARGETS as readonly string[]).includes(v);

/** writer_seen is written at most this often per writer, not on every call. */
const SEEN_EVERY_MS = 30 * 1000;
/** A writer's queue reads within this time of its newest one make up its last pass (localTakes). */
const LOCAL_PASS_MS = 30 * 60 * 1000;
/** What a writer on the owner's PC takes (Store.localTakes): the repositories on its list (null: every
 * project), and whether it takes work without a project (in its work folder, #70). */
export type LocalTakes = { projects: string[] | null; no_project: boolean; at: number };
/** The owner's PC writers' lists for the worker, with the last pass in Japan time (2026-12-05). */
export function localTakesText(takes: Record<string, LocalTakes>, project: string): string {
  const when = (at: number) => new Date(at + JST_OFFSET_MS).toISOString().slice(0, 16).replace("T", " ") + "（日本時間）";
  return [
    "Irisの手元のPC（管理リスト）。持ち主のPCで動く担当は、次の案件の仕事だけを受ける。",
    ...Object.entries(takes).map(([actor, t]) => `${actor}: ${t.projects === null ? "すべての案件" : t.projects.join("・") || "なし"}` +
      `${t.no_project ? "。案件の決まっていない仕事も受ける（PCの作業用フォルダで動く）" : ""}（最後の見回り ${when(t.at)}）`),
    `この会話の案件は ${project === CHAT_PROJECT ? "決まっていない" : project}。依頼の案はこの会話の案件で作られる。`,
    "手元に回す仕事の案件がこのリストに無いときは、依頼の案を書かず、返事の1行目に「〈案件〉は手元の管理リストに入っていないので、手元には回せません」と書き、持ち主は画面の「手元の管理リストに足す」で足せると添える。案件がこの会話の案件と違うときは、持ち主に見出しの「案件を変える」で変えてもらう。",
    "案件の決まっていない仕事を手元に回せるのは、上で「案件の決まっていない仕事も受ける」と書かれた担当だけ（PCの作業用フォルダで動き、リポジトリには触れない）。そう書かれていない担当には、案件の決まっていない仕事の依頼の案を書かず、持ち主に見出しの「案件を変える」で案件を決めてもらう。",
  ].join("\n");
}

type Row = Record<string, SqlStorageValue>;
const str = (v: SqlStorageValue) => v as string;
const strOrNull = (v: SqlStorageValue) => (v === null ? null : (v as string));
const num = (v: SqlStorageValue) => Number(v);

/** The hand-off columns, in the order handoffOf reads them (loadHandoff and list select these). */
const HANDOFF_COLUMNS = [
  "handoff_state", "handoff_request", "handoff_at", "handoff_actor", "handoff_accepted_at", "handoff_to", "handoff_by",
  "handoff_to_by", "handoff_title", "handoff_generation", "handoff_heartbeat_at", "handoff_lease_until",
  "handoff_versions", "handoff_result_ref", "handoff_result_commit", "handoff_phase", "handoff_phase_at", "handoff_declined_at", "handoff_route_revision", "handoff_verify_via",
];
// Only exact notes from the current, fenced run can change its reported phase.
const PHASE_NOTE = /^工程：(作業コマンド起動|担当AI起動|調査中|実装中|テスト中|回答待ち|提出前検査中|成果検収待ち)$/u;
/** A finished run's result link and commit, or null when it gave neither. */
function resultOf(r: Row, prefix: string): { ref: string | null; commit: string | null } | null {
  const ref = r[prefix + "handoff_result_ref"] ?? null;
  const commit = r[prefix + "handoff_result_commit"] ?? null;
  return ref === null && commit === null ? null : { ref: ref === null ? null : String(ref), commit: commit === null ? null : String(commit) };
}
/** A commit id as a run reports it: 7 to 40 lowercase hex characters. */
const COMMIT = /^[0-9a-f]{7,40}$/;
/** An event text kept within the 2,000 characters an event may have. */
const truncateLine = (s: string) => ([...s].length <= 2000 ? s : `${[...s].slice(0, 1999).join("")}…`);

function withoutParent<T extends { parent_id?: unknown }>(item: T): Omit<T, "parent_id"> {
  const { parent_id: _parentId, ...safe } = item;
  return safe;
}

/** The item in an accept answer. A run the board started itself (a request
 * for `devin`, dispatch.ts) works from the title kept at the handover
 * (handoff.title): the item's current title and reference, which any writer
 * may have changed while the request waited, are left out of its answer. */
function takerView(item: Item | null, handoff: Record<string, unknown> | null, restricted: boolean): Record<string, unknown> | null {
  if (item === null) return null;
  const view: Record<string, unknown> = restricted ? withoutParent(item) : { ...item };
  if (handoff !== null && handoff.to === "devin") {
    delete view.title;
    delete view.source_ref;
  }
  return view;
}

function rowItem(r: Row, prefix = ""): Item {
  const g = (c: string) => r[prefix + c] ?? null;
  return {
    item_id: str(g("item_id")), project: str(g("project")), kind: str(g("kind")),
    title: str(g("title")), source_ref: strOrNull(g("source_ref")), parent_id: strOrNull(g("parent_id")),
    state: str(g("state")), waiting_reason: strOrNull(g("waiting_reason")),
    planned_start: strOrNull(g("planned_start")), planned_end: strOrNull(g("planned_end")),
    created_at: num(g("created_at")), updated_at: num(g("updated_at")),
    updated_by: str(g("updated_by")), revision: num(g("revision")),
  };
}

/** A routine's latest slot when it is due and not spent yet (see ROUTINE_SCHEMA), else null. */
function dueSlot(r: Row, repeat: Repeat, now: number): number | null {
  const slot = latestSlot(repeat, now);
  if (slot === null || slot < num(r.active_since) || (r.last_slot !== null && slot <= num(r.last_slot))) return null;
  return slot;
}
/** A routines row (joined with its card's state as item_state) as the page shows it.
 * `next_at`: the slot the next cron pass makes — a due one first — or null while
 * the routine is stopped or has ended (its card folded). */
function routineOf(r: Row, now: number): Record<string, unknown> {
  const repeat: Repeat = { days: num(r.days), minute: num(r.minute) };
  const ended = num(r.ended) === 1 || r.item_state === "done" || r.item_state === "stopped";
  const paused = num(r.paused) === 1;
  const common = { title: str(r.title), to: strOrNull(r.target), paused, ended, last_run: strOrNull(r.last_run) };
  if (r.event === "ci_failure") return { ...common, on: "ci_failure", repo: strOrNull(r.repo), next_at: null };
  return {
    ...common, ...repeatView(repeat),
    next_at: paused || ended ? null : dueSlot(r, repeat, now) ?? nextSlot(repeat, Math.max(now, num(r.active_since) - 1)),
  };
}

export class Store {
  /** project -> its status-only takers (#50). From the Worker's environment, never from a request. */
  private statusOnlyMap: Map<string, Set<string>>;
  constructor(
    private storage: DurableObjectStorage,
    private limits: Limits,
    private chatOrigin: string | null = null,
    statusOnlyEntries: StatusOnlyEntry[] = [],
    private pollCadences = new Map<string, number>(),
    /** Something the owner should hear about on their devices, inside the write's transaction: "reply" and
     * "context" (a conversation waits for the owner), "answered" and "failed" (a partner answered the owner's
     * turn), "done" and "stopped" (work the owner handed over finished). `key` is unique per notice. */
    private onOwnerNotice?: (kind: string, key: string | number, item: string) => void,
    /** The GitHub owner whose repositories "自動テストが落ちたら" routines watch (BOARD_CI_OWNER), or null: none can be made. */
    private ciOwner: string | null = null,
    private capacityRequired = false,
  ) {
    this.statusOnlyMap = statusOnlyActors(statusOnlyEntries);
  }

  private get sql() {
    return this.storage.sql;
  }
  private get leaseMs(): number {
    return this.limits.leaseMs ?? HANDOFF_LEASE_MS;
  }

  init(): void {
    // A missing taker registration must hold previously restricted work, including after a restart.
    this.sql.exec("CREATE TABLE IF NOT EXISTS status_only_projects(project TEXT PRIMARY KEY)");
    for (const project of this.statusOnlyMap.keys()) this.sql.exec("INSERT OR IGNORE INTO status_only_projects VALUES(?)", project);
    for (const row of this.sql.exec("SELECT project FROM status_only_projects")) {
      const project = str(row.project);
      if (!this.statusOnlyMap.has(project)) this.statusOnlyMap.set(project, new Set());
    }
    for (const statement of SCHEMA) this.sql.exec(statement);
    for (const statement of CHAT_SCHEMA) this.sql.exec(statement);
    // Once a board uses reservations, losing its binding must not reopen unattended takes.
    if (this.capacityRequired) {
      this.sql.exec("INSERT OR IGNORE INTO board_settings(key,value,updated_at,updated_by) VALUES('capacity_gate','true',?,'dispatcher')", Date.now());
    } else {
      this.capacityRequired = this.setting("capacity_gate") !== null;
    }
    if (this.capacityRequired) {
      this.sql.exec("CREATE TABLE IF NOT EXISTS capacity_claims(reservation_id TEXT PRIMARY KEY)");
    }
    this.sql.exec(ROUTINE_SCHEMA);
    // Routines made before events existed (2026-12-01) get the two columns here.
    for (const column of ["event", "repo"]) {
      try { this.sql.exec(`SELECT ${column} FROM routines LIMIT 0`); } catch { this.sql.exec(`ALTER TABLE routines ADD COLUMN ${column} TEXT`); }
    }
    this.sql.exec(ROUTINE_EVENTS);
    this.sql.exec(ROUTINE_END);
    try { this.sql.exec("SELECT context_confirmed FROM chat_messages LIMIT 0"); } catch {
      this.sql.exec("ALTER TABLE chat_messages ADD COLUMN context_confirmed INTEGER NOT NULL DEFAULT 0");
    }
    try { this.sql.exec("SELECT owner_reply_marker FROM chat_messages LIMIT 0"); } catch {
      this.sql.exec("ALTER TABLE chat_messages ADD COLUMN owner_reply_marker TEXT");
    }
    try { this.sql.exec("SELECT attempt FROM chat_messages LIMIT 0"); } catch {
      this.sql.exec("ALTER TABLE chat_messages ADD COLUMN attempt TEXT");
    }
    try { this.sql.exec("SELECT browser FROM chat_messages LIMIT 0"); } catch {
      this.sql.exec("ALTER TABLE chat_messages ADD COLUMN browser TEXT");
    }
    // A worker's proposal of a request for another worker (JSON, see parseProposal), 2026-12-05.
    try { this.sql.exec("SELECT proposal FROM chat_messages LIMIT 0"); } catch {
      this.sql.exec("ALTER TABLE chat_messages ADD COLUMN proposal TEXT");
    }
    // The owner's order of the pile. Added after the first boards were made, so
    // an existing table gets the column here (NULL = not ordered yet). It is not
    // one of the writers' fields: the Rust board does not have it.
    this.addColumn("pile_rank", "INTEGER");
    // Images came after text: a row without a type is text.
    try { this.sql.exec("SELECT mime FROM chat_attachments LIMIT 0"); } catch { this.sql.exec("ALTER TABLE chat_attachments ADD COLUMN mime TEXT"); }
    // Handing a piece of work to an AI: the owner asks (requested), one writer
    // takes it (accepted). Kept beside the item so that taking it is one
    // atomic step and no second writer can take the same request.
    this.addColumn("handoff_state", "TEXT");
    this.addColumn("handoff_request", "TEXT");
    // Private receipt on the approved card. Withdrawals and later runs leave it intact.
    this.addColumn("single_sender_receipt", "TEXT");
    this.addColumn("handoff_at", "INTEGER");
    this.addColumn("handoff_actor", "TEXT");
    this.addColumn("handoff_accepted_at", "INTEGER");
    // Who the request is for (HANDOFF_TARGETS); NULL = no destination yet.
    this.addColumn("handoff_to", "TEXT");
    // Who asked (the owner's page or a writer), who set the current destination
    // (the asker, a writer that routed it, or the dispatcher's router), and the
    // title as it was when the work was handed over. A taker that runs work
    // unattended reads these instead of trusting a title that may change later.
    this.addColumn("handoff_by", "TEXT");
    this.addColumn("handoff_to_by", "TEXT");
    this.addColumn("handoff_title", "TEXT");
    // Safe resumption of an accepted run (resume.ts): a fencing generation that
    // only grows, and a lease the run keeps alive by heartbeating. The
    // generation is never cleared, not even when the handoff itself is, so a
    // token from an earlier run can never match a later one.
    this.addColumn("handoff_generation", "INTEGER");
    this.addColumn("handoff_heartbeat_at", "INTEGER");
    this.addColumn("handoff_lease_until", "INTEGER");
    // The dispatcher's claim on a start (dispatch.ts): a row is written
    // BEFORE the session is started, with its outcome as the status —
    // claimed, started, unknown (the start's answer was lost; never retried
    // on its own), refused (Devin answered no, so nothing started) or
    // resolved (a person cleared an unknown claim). Rows
    // written before claims existed have no status and count as started:
    // recording used to happen after the start, so that is what they were.
    this.addDispatchColumn("status", "TEXT");
    this.addDispatchColumn("session_id", "TEXT");
    // What the taker said it runs with (picker, rules, skills commits; Q8 of
    // #46), and the run's result link and commit, so the card can show them.
    this.addColumn("handoff_versions", "TEXT");
    this.addColumn("handoff_result_ref", "TEXT");
    this.addColumn("handoff_result_commit", "TEXT");
    this.addColumn("handoff_phase", "TEXT");
    this.addColumn("handoff_phase_at", "INTEGER");
    this.addColumn("handoff_declined_at", "INTEGER");
    this.addColumn("handoff_route_revision", "INTEGER");
    this.addColumn("handoff_verify_via", "TEXT");
    // Every tool call looks for requested handoffs (watchTargets, after each
    // answer) and the dispatcher does every ten minutes; without this index
    // each look read the whole item table (issue #38).
    this.sql.exec("CREATE INDEX IF NOT EXISTS board_items_handoff ON board_items(handoff_state)");
    this.initCounts();
    // The snapshot covers items, events, the chat summary and the routines. Presence and
    // owner settings are cheap live fields, independent of this revision.
    this.sql.exec("CREATE TABLE IF NOT EXISTS page_revision(id INTEGER PRIMARY KEY CHECK(id=1), epoch TEXT NOT NULL, version INTEGER NOT NULL)");
    this.sql.exec("INSERT OR IGNORE INTO page_revision VALUES(1,lower(hex(randomblob(16))),0)");
    for (const [table, operations] of [
      ["board_items", ["INSERT", "UPDATE"]],
      ["board_events", ["INSERT"]],
      ["chat_messages", ["INSERT", "UPDATE", "DELETE"]],
      ["routines", ["INSERT", "UPDATE", "DELETE"]],
    ] as const) {
      for (const op of operations) this.sql.exec(`CREATE TRIGGER IF NOT EXISTS page_${table}_${op} AFTER ${op} ON ${table}
        BEGIN UPDATE page_revision SET version=version+1 WHERE id=1; END`);
    }
    // Older notes remain activity. Only a recorded handoff operation may
    // label a note as a request or an acceptance on the historical timeline.
    try { this.sql.exec("SELECT milestone FROM board_events LIMIT 0"); } catch {
      this.sql.exec("ALTER TABLE board_events ADD COLUMN milestone TEXT");
    }
  }
  /** The item and event counts the limits are checked against, kept in
   * `board_counts` by insert triggers (rows are never deleted, see the
   * no-delete triggers). A board made before the table counts its rows once,
   * here; after that a count is one row instead of the whole table. */
  private initCounts(): void {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS board_counts(
      name TEXT PRIMARY KEY NOT NULL CHECK(name IN ('board_items','board_events')),
      n INTEGER NOT NULL CHECK(n >= 0)
    )`);
    for (const table of ["board_items", "board_events"] as const) {
      this.sql.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_count AFTER INSERT ON ${table}
        BEGIN UPDATE board_counts SET n=n+1 WHERE name='${table}'; END`);
      const known = this.sql.exec("SELECT 1 FROM board_counts WHERE name=?", table).toArray().length > 0;
      if (!known) this.sql.exec(`INSERT INTO board_counts(name,n) SELECT '${table}',COUNT(*) FROM ${table}`);
    }
  }
  /** Adds a column to `dispatch_log` when an older board does not have it yet. */
  private addDispatchColumn(name: string, type: "INTEGER" | "TEXT"): void {
    try {
      this.sql.exec(`SELECT ${name} FROM dispatch_log LIMIT 0`);
    } catch {
      this.sql.exec(`ALTER TABLE dispatch_log ADD COLUMN ${name} ${type}`);
    }
  }
  /** Adds a column to `board_items` when an older board does not have it yet. */
  private addColumn(name: string, type: "INTEGER" | "TEXT"): void {
    try {
      this.sql.exec(`SELECT ${name} FROM board_items LIMIT 0`);
    } catch {
      this.sql.exec(`ALTER TABLE board_items ADD COLUMN ${name} ${type}`);
    }
  }
  /** Items whose handoff is still waiting to be taken (dispatcher's view).
   * `title` is the title kept when the work was handed over (null for a
   * request from before the board kept one), never the item's current title,
   * which any writer may change while the request waits; the item's current
   * reference is not given out for the same reason. `to_set_by` is who chose
   * the destination. */
  pendingHandoffs(): Record<string, unknown> {
    const rows = this.sql.exec(
      "SELECT item_id,project,handoff_title,handoff_request,handoff_at,handoff_to,handoff_by,handoff_to_by FROM board_items WHERE handoff_state='requested' ORDER BY handoff_at",
    ).toArray() as Row[];
    const items = rows.filter(r => !this.statusOnlyFor(str(r.project))).map((r) => ({
      item_id: str(r.item_id), project: str(r.project), title: strOrNull(r.handoff_title ?? null),
      request_id: strOrNull(r.handoff_request), requested_at: num(r.handoff_at),
      to: strOrNull(r.handoff_to ?? null), requested_by: strOrNull(r.handoff_by ?? null),
      to_set_by: strOrNull(r.handoff_to_by ?? null),
    }));
    return { ok: true, items };
  }

  /** Actors that have work waiting for them right now: a requested handoff
   * addressed to them, or a waiting conversation turn. The board's WebSocket
   * watch uses this to wake only the watchers it concerns. */
  watchTargets(): string[] {
    // While the owner has stopped everything, nobody is woken: nothing may be taken.
    if (this.pauseState().paused) return [];
    const actors = new Set<string>();
    for (const r of this.sql.exec(
      "SELECT DISTINCT handoff_to AS a FROM board_items WHERE handoff_state='requested' AND handoff_to IS NOT NULL",
    ).toArray() as Row[]) { const a = strOrNull(r.a); if (a !== null) actors.add(a); }
    for (const r of this.sql.exec(
      "SELECT DISTINCT to_target AS a FROM chat_messages WHERE role='owner' AND status='waiting'",
    ).toArray() as Row[]) { const a = strOrNull(r.a); if (a !== null) actors.add(a); }
    return [...actors];
  }

  /** One dispatch_log row, with the pre-claim rows (status NULL) read as started. */
  private dispatchRows(request: string): { at: number; status: string }[] {
    return (this.sql.exec("SELECT at,status FROM dispatch_log WHERE request_id=?", request).toArray() as Row[])
      .map((r) => ({ at: num(r.at), status: r.status === null ? "started" : str(r.status) }));
  }

  /** What the dispatcher already did for a request: when a session was last
   * confirmed started, how many attempts were made, how many rows were
   * written since `since` in total, and whether a claim is in flight or an
   * outcome is unknown (either one blocks any new start). */
  dispatchState(request: string, since: number): Record<string, unknown> {
    const rows = this.dispatchRows(request);
    const started = rows.filter((r) => r.status === "started");
    const all = this.sql.exec("SELECT COUNT(*) AS n FROM dispatch_log WHERE at>=?", since).toArray() as Row[];
    return {
      ok: true,
      at: started.length ? Math.max(...started.map((r) => r.at)) : null,
      count: rows.length,
      total_since: num(all[0]?.n ?? 0),
      blocked: rows.some((r) => r.status === "claimed" || r.status === "unknown"),
    };
  }

  /**
   * Claims a request for one start, atomically: the check and the insert run
   * in one transaction inside the Durable Object, so two dispatcher ticks
   * racing each other cannot both claim the same request. The claim is
   * written BEFORE anything is started; what happens next is recorded on
   * the same row (confirmDispatch / markDispatchUnknown). A request with a
   * claim in flight or an unknown outcome is never claimed again on its
   * own — an unknown outcome waits for a person (resolveDispatch).
   *
   * The dispatcher decided from a list read at the start of its pass, and a
   * pass waits on each start in turn, so the request is read again here, in
   * the same transaction: it must still be open (requested, the same
   * request), still for devin, handed over and routed by the same names the
   * pass checked, and not in a 手元だけ project. Otherwise nothing is
   * claimed. The claim answers with the title kept at the handover, read in
   * this transaction, for the session's prompt.
   */
  claimDispatch(
    request: string, at: number,
    limits: { dedupeMs: number; maxPerRequest: number; daySince: number; maxPerDay: number },
    expect: { item_id: string; requested_by: string | null; to_set_by: string | null },
  ): Record<string, unknown> {
    return this.tx(() => {
      if (this.capacityRequired) return { ok: true, claimed: false, reason: "unbounded_cloud_start" };
      // 全部止める: no Devin session is started while it is on.
      if (this.pauseState().paused) return { ok: true, claimed: false, reason: "paused" };
      const held = (this.sql.exec(
        "SELECT project,handoff_state,handoff_request,handoff_to,handoff_by,handoff_to_by,handoff_title FROM board_items WHERE item_id=?",
        expect.item_id,
      ).toArray() as Row[])[0];
      if (
        held === undefined || held.handoff_state !== "requested" || strOrNull(held.handoff_request ?? null) !== request ||
        strOrNull(held.handoff_to ?? null) !== "devin" || strOrNull(held.handoff_by ?? null) !== expect.requested_by ||
        strOrNull(held.handoff_to_by ?? null) !== expect.to_set_by || this.projectIsLocal(str(held.project))
      )
        return { ok: true, claimed: false, reason: "moved" };
      const title = strOrNull(held.handoff_title ?? null);
      if (title === null || title.length === 0) return { ok: true, claimed: false, reason: "moved" };
      const rows = this.dispatchRows(request);
      if (rows.some((r) => r.status === "claimed" || r.status === "unknown"))
        return { ok: true, claimed: false, reason: "blocked" };
      if (rows.length >= limits.maxPerRequest) return { ok: true, claimed: false, reason: "per_request_cap" };
      const started = rows.filter((r) => r.status === "started");
      if (started.length && at - Math.max(...started.map((r) => r.at)) < limits.dedupeMs)
        return { ok: true, claimed: false, reason: "dedupe" };
      const day = this.sql.exec("SELECT COUNT(*) AS n FROM dispatch_log WHERE at>=?", limits.daySince).toArray() as Row[];
      if (num(day[0]?.n ?? 0) >= limits.maxPerDay) return { ok: true, claimed: false, reason: "day_cap" };
      const row = this.sql.exec(
        "INSERT INTO dispatch_log(request_id,at,status) VALUES(?,?,?) RETURNING seq", request, at, "claimed",
      ).one() as Row;
      return { ok: true, claimed: true, claim_id: num(row.seq), title };
    });
  }

  /** Records the claim's session: the start answered, with its session id. */
  confirmDispatch(claimId: number, sessionId: string | null): Record<string, unknown> {
    return this.tx(() => {
      const rows = this.sql.exec("SELECT status FROM dispatch_log WHERE seq=?", claimId).toArray() as Row[];
      if (!rows.length || rows[0].status !== "claimed") return { ok: true, changed: false };
      this.sql.exec("UPDATE dispatch_log SET status='started',session_id=? WHERE seq=?", sessionId, claimId);
      return { ok: true, changed: true };
    });
  }

  /** Records that the start's outcome is unknown (the call failed or its
   * answer was lost after the claim). Nothing retries this on its own; the
   * claim blocks the dispatcher until a person resolves it. */
  markDispatchUnknown(claimId: number): Record<string, unknown> {
    return this.tx(() => {
      const rows = this.sql.exec("SELECT status FROM dispatch_log WHERE seq=?", claimId).toArray() as Row[];
      if (!rows.length || rows[0].status !== "claimed") return { ok: true, changed: false };
      this.sql.exec("UPDATE dispatch_log SET status='unknown' WHERE seq=?", claimId);
      return { ok: true, changed: true };
    });
  }

  /** Records that Devin refused the start (it answered with a 4xx), so no
   * session exists. Unlike an unknown outcome this blocks nothing and needs
   * no person; the row still counts toward the per-request and day caps. */
  refuseDispatch(claimId: number): Record<string, unknown> {
    return this.tx(() => {
      const rows = this.sql.exec("SELECT status FROM dispatch_log WHERE seq=?", claimId).toArray() as Row[];
      if (!rows.length || rows[0].status !== "claimed") return { ok: true, changed: false };
      this.sql.exec("UPDATE dispatch_log SET status='refused' WHERE seq=?", claimId);
      return { ok: true, changed: true };
    });
  }

  /** The dispatcher's own note on an item about a start it made (started,
   * refused or unknown). It is the board's record of a hand-off, not a
   * writer's free-form event, so it may use the last part of the event limit
   * (insertEvent). Reached only from the scheduled dispatcher, never from a
   * tool. */
  dispatchNote(actor: string, itemId: string, text: string, ref: string | null): Record<string, unknown> {
    if (!validLine(text, 2000, true)) throw invalid("text must be 1 to 2000 characters");
    const reference = ref !== null && validHttpsUrl(ref) ? ref : null;
    return this.tx(() => {
      if (this.loadItem(itemId) === null) throw new BoardError("NOT_FOUND", "No such item");
      const seq = this.insertEvent(itemId, Date.now(), actor, "note", text, reference);
      return { ok: true, seq };
    });
  }

  /**
   * The `board_resolve_dispatch` tool: a person settles a dispatch whose
   * outcome was unknown, after looking at the Devin side themselves.
   * `retry` states that no session is running for the request, so the
   * dispatcher may claim it again (the settled attempt still counts toward
   * the per-request cap: a request that reached it is not started again, and
   * the answer and the event say so). `started` states that a session IS
   * running, with its id: it will take the work itself with
   * board_accept_handoff, and the dispatcher leaves the request alone. An
   * `unknown` row can be resolved, and so can a `claimed` one older than a
   * start takes (DISPATCH_DEDUPE_MS): its outcome was never written because
   * the start never answered or its pass ended first, and nothing else will
   * ever write it. Anything else means there is nothing waiting for a person.
   */
  resolveDispatch(actor: string, input: unknown): Record<string, unknown> {
    const obj = asObject(input);
    onlyKeys(obj, ["request_id", "resolution", "session_id"]);
    const request = requiredStr(obj, "request_id");
    const resolution = requiredStr(obj, "resolution");
    if (resolution !== "retry" && resolution !== "started") throw invalid("resolution must be retry or started");
    const sessionId = optionalStr(obj, "session_id");
    if (resolution === "started" && (sessionId === null || !validLine(sessionId, 200, false)))
      throw invalid("session_id is required when the resolution is started");
    if (resolution === "retry" && sessionId !== null) throw invalid("session_id is only for the started resolution");
    return this.tx(() => {
      const now = Date.now();
      const rows = this.sql.exec(
        "SELECT seq FROM dispatch_log WHERE request_id=? AND (status='unknown' OR (status='claimed' AND at<?)) ORDER BY seq DESC",
        request, now - DISPATCH_DEDUPE_MS,
      ).toArray() as Row[];
      if (!rows.length)
        throw new BoardError("HANDOFF_CONFLICT", "No dispatch of this request is waiting for a person: its outcome is not unknown");
      const seq = num(rows[0].seq);
      if (resolution === "retry") this.sql.exec("UPDATE dispatch_log SET status='resolved' WHERE seq=?", seq);
      else this.sql.exec("UPDATE dispatch_log SET status='started',session_id=? WHERE seq=?", sessionId, seq);
      // The settled attempt still counts toward the per-request cap, so a
      // request that reached it is not started again by the dispatcher.
      const attempts = this.dispatchRows(request).length;
      const willRestart = resolution === "retry" && attempts < DISPATCH_MAX_PER_REQUEST;
      const items = this.sql.exec("SELECT item_id FROM board_items WHERE handoff_request=?", request).toArray() as Row[];
      if (items.length) {
        this.insertEvent(str(items[0].item_id), now, actor, "note",
          resolution === "started"
            ? `dispatch of ${request} settled by ${actor}: session ${sessionId} is running and will take the work itself`
            : willRestart
              ? `dispatch of ${request} settled by ${actor}: no session is running, so the dispatcher may start one again`
              : `dispatch of ${request} settled by ${actor}: no session is running. It was started ${attempts} times, the most for one request, so the dispatcher will not start it again: take it back and hand it over again, or send it elsewhere`, null);
      }
      return { ok: true, changed: true, request_id: request, resolution, will_restart: willRestart };
    });
  }

  /** Notes that a writer came to the board (at most every SEEN_EVERY_MS). */
  noteSeen(actor: string, now: number): void {
    this.sql.exec(
      `INSERT INTO writer_seen(actor,at) VALUES(?,?)
       ON CONFLICT(actor) DO UPDATE SET at=excluded.at WHERE excluded.at - writer_seen.at >= ?`,
      actor, now, SEEN_EVERY_MS,
    );
  }

  /** One owner setting as parsed JSON, with when and by whom it was set; `bad` when the stored value does not parse. */
  private setting(key: string): { value: unknown; bad: boolean; at: number; by: string } | null {
    const rows = this.sql.exec("SELECT value,updated_at,updated_by FROM board_settings WHERE key=?", key).toArray() as Row[];
    if (!rows.length) return null;
    let value: unknown = null;
    let bad = false;
    try { value = JSON.parse(str(rows[0].value)); } catch { bad = true; }
    return { value, bad, at: num(rows[0].updated_at), by: str(rows[0].updated_by) };
  }
  private putSetting(key: string, value: unknown, actor: string): void {
    this.sql.exec(
      `INSERT INTO board_settings(key,value,updated_at,updated_by) VALUES(?,?,?,?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at,updated_by=excluded.updated_by`,
      key, JSON.stringify(value), Date.now(), actor,
    );
  }

  /**
   * The owner's "全部止める" (#46 Q7, owner decision 2026-11-22). While it is
   * on, no handed-over work and no conversation turn is taken, the
   * dispatcher starts no Devin session, nobody is woken, and every run is
   * told at its next heartbeat to stop (`stop: true`). A stored value that
   * does not parse counts as on: when in doubt, nothing starts.
   */
  pauseState(): { paused: boolean; at: number | null; by: string | null } {
    const s = this.setting("paused");
    if (s === null) return { paused: false, at: null, by: null };
    return { paused: s.bad || s.value === true, at: s.at, by: s.by };
  }
  private refuseWhilePaused(): void {
    if (this.pauseState().paused)
      throw new BoardError("PAUSED", "The owner stopped everything on the board (全部止める): nothing is taken until the owner resumes");
  }
  /** What a run's answer carries while everything is stopped: the run stops at this heartbeat. */
  private stopSignal(): Record<string, unknown> {
    return this.pauseState().paused ? { stop: true, stop_reason: "paused" } : {};
  }

  /**
   * Projects the owner marked 手元だけ (#46 Q6, owner decision 2026-11-22):
   * their work is taken only on the owner's PC (local-* writers). Every
   * other project is どこでもよい. A stored value that does not parse is
   * read as no marks, and the page shows the setting as it is read.
   */
  projectScopes(): Record<string, "local"> {
    const s = this.setting("project_scopes");
    const out: Record<string, "local"> = {};
    if (s === null || s.bad || s.value === null || typeof s.value !== "object" || Array.isArray(s.value)) return out;
    for (const [project, scope] of Object.entries(s.value as Record<string, unknown>)) if (scope === "local") out[project] = "local";
    return out;
  }
  private projectIsLocal(project: string): boolean {
    return this.projectScopes()[project] === "local";
  }
  /** Nothing of a 手元だけ project's conversation is handed to a partner off the owner's PC, also when the
   * project was marked after the owner sent the message. The PC itself (local-claude) reads it. */
  private refuseLocalConversation(project: string, actor: string): void {
    if (this.projectIsLocal(project) && !this.seesLocalProjects(actor))
      throw new BoardError("FORBIDDEN", `Project ${project} is 手元だけ: its conversation is not read outside the PC`);
  }
  /** Who sees a 手元だけ project: the owner's page and the writers on the owner's PC (local-*). Writers elsewhere
   * (the VPS, outside AIs) are not shown its cards, notes or name (agent-rules common.md, 2026-12-05). */
  seesLocalProjects(actor: string): boolean {
    return actor === "page:owner" || isLocalTarget(actor);
  }
  /**
   * Before a writer's tool runs: a card of a 手元だけ project, named by item_id or request_id, is "no such
   * item" to a writer off the owner's PC, and such a writer cannot put a new card in that project.
   * Conversations and attachments refuse them on their own (refuseLocalConversation).
   */
  hideLocalFrom(actor: string, tool: string, args: Record<string, unknown>): void {
    if (this.seesLocalProjects(actor) || Object.keys(this.projectScopes()).length === 0) return;
    const rows = typeof args.item_id === "string"
      ? this.sql.exec("SELECT project FROM board_items WHERE item_id=?", args.item_id).toArray() as Row[]
      : typeof args.request_id === "string"
        ? this.sql.exec("SELECT project FROM board_items WHERE handoff_request=?", args.request_id).toArray() as Row[]
        : [];
    if (rows.length && this.projectIsLocal(str(rows[0].project))) throw new BoardError("NOT_FOUND", "No such item");
    // A parent in such a project is "no such parent", as a missing one is (no answer tells it apart).
    if (typeof args.parent_id === "string") {
      const parent = this.sql.exec("SELECT project FROM board_items WHERE item_id=?", args.parent_id).toArray() as Row[];
      if (parent.length && this.projectIsLocal(str(parent[0].project))) throw new BoardError("PARENT_NOT_FOUND", "The parent item does not exist");
    }
    // Neither a new card nor a moved one goes into such a project from off the PC.
    if (tool === "board_upsert_item" && typeof args.project === "string" && this.projectIsLocal(args.project))
      throw new BoardError("FORBIDDEN", "Operation unavailable");
  }
  /** Refuses a destination outside a 手元だけ project's range (owner and hold are not takers, so they stay allowed). */
  private checkScope(project: string, to: string | null): void {
    if (to === null || UNTAKEN_TARGETS.has(to) || isLocalTarget(to) || !this.projectIsLocal(project)) return;
    throw new BoardError("FORBIDDEN", `Project ${project} is 手元だけ: only the owner's PC (local-*) takes its work, not ${to}`);
  }

  /**
   * What each writer on the owner's PC (local-*) takes, read from its patrols (writer_poll, 2026-12-05):
   * the projects its last pass read (the queue reads within LOCAL_PASS_MS of its newest), or every
   * project (null) when it reads without one. The list itself stays on the PC (board.json's repos,
   * which the picker's launcher turns into the projects it reads); the board only reads the patrols.
   */
  localTakes(): Record<string, LocalTakes> {
    const rows = (this.sql.exec("SELECT actor,project,at FROM writer_poll").toArray() as Row[]).filter((r) => isLocalTarget(str(r.actor)));
    const out: Record<string, LocalTakes> = {};
    for (const actor of [...new Set(rows.map((r) => str(r.actor)))].sort()) {
      const mine = rows.filter((r) => str(r.actor) === actor);
      const at = Math.max(...mine.map((r) => num(r.at)));
      // The PC also reads its "add to the list" requests (LOCAL_LIST_PROJECT): not a repository on its list.
      const read = mine.filter((r) => num(r.at) >= at - LOCAL_PASS_MS).map((r) => str(r.project));
      const pass = read.filter((p) => p !== LOCAL_LIST_PROJECT && p !== NO_PROJECT_POLL && p !== CHAT_PROJECT);
      // Work without a project goes to a PC whose last pass read NO_PROJECT_POLL, which only a picker with a
      // work folder sends (#70). Reading "chat" says nothing (an older picker with a repository of that name
      // reads it, and would run the work in that checkout), nor does reading every project.
      out[actor] = { projects: read.includes("") ? null : [...new Set(pass)].sort(), no_project: read.includes(NO_PROJECT_POLL), at };
    }
    return out;
  }
  /** Whether a writer on the owner's PC takes a project's work: false only when its last pass came after
   * the project existed and did not read it; null when that is not known (never seen, or a newer project).
   * Work without a project: whether its last pass read NO_PROJECT_POLL (true or false), null when never seen. */
  localTakesProject(to: string, project: string): boolean | null {
    const takes = this.localTakes()[to];
    if (!takes) return null;
    if (project === CHAT_PROJECT) return takes.no_project;
    if (takes.projects === null || takes.projects.includes(project)) return true;
    const first = (this.sql.exec("SELECT MIN(created_at) AS at FROM board_items WHERE project=?", project).one() as Row).at;
    return typeof first === "number" && first < takes.at ? false : null;
  }
  /** Refuses the owner's request to a writer on the PC for a project that is not on its list (管理リスト).
   * Work without a project goes to the PC only when its last pass read NO_PROJECT_POLL: an older picker
   * would never take it, or would take it into a repository called "chat"; without a work folder the PC
   * has no folder for it (#70). */
  private checkLocalTakes(project: string, to: string | null): void {
    if (to === null || !isLocalTarget(to)) return;
    const takes = this.localTakesProject(to, project);
    if (project === CHAT_PROJECT && takes !== true)
      throw new BoardError("NOT_TAKEN", `This work has no project: ${to} takes work without a project only when its worker has a work folder (local_taker.work_root). Choose the project first`);
    if (takes !== false) return;
    const list = this.localTakes()[to]?.projects ?? [];
    throw new BoardError("NOT_TAKEN", `Project ${project} is not on the list of ${to} (the PC's board.json repos: ${list.join(", ") || "none"})`);
  }

  /** The owner's order (or the default until one is set) and when each writer last came. */
  routeOrder(): Record<string, unknown> {
    const rows = this.sql.exec("SELECT value,updated_at FROM board_settings WHERE key='route_order'").toArray() as Row[];
    let order: string[] | null = null;
    if (rows.length) {
      try { order = parseOrder(JSON.parse(str(rows[0].value))); } catch { order = null; }
    }
    const seen: Record<string, number> = {};
    for (const r of this.sql.exec("SELECT actor,at FROM writer_seen").toArray() as Row[]) seen[str(r.actor)] = num(r.at);
    return {
      ok: true, order: order ?? [...DEFAULT_ORDER], set_by_owner: order !== null,
      updated_at: rows.length ? num(rows[0].updated_at) : null, seen, scopes: this.projectScopes(),
    };
  }

  /** The order and, for every destination that can be in it, whether it is picking up now (for the page). */
  private routeView(route: Record<string, unknown>, devinReady: boolean, now: number): Record<string, unknown> {
    const seen = route.seen as Record<string, number>;
    const targets = ORDERABLE.map((target) => ({
      target, alive: isAlive(target, seen, now, devinReady), seen_at: target === "devin" ? null : (seen[target] ?? null),
    }));
    return { order: route.order, set_by_owner: route.set_by_owner, updated_at: route.updated_at, alive_ms: ALIVE_MS, targets };
  }

  // --- conversations ("話す") ------------------------------------------

  /** The sent attachments of an item, by the seq of the message that carries them. */
  private attachmentsBySeq(itemId: string): Map<number, Record<string, unknown>[]> {
    const out = new Map<number, Record<string, unknown>[]>();
    const expired = Date.now() - ATTACHMENT_TTL_MS;
    for (const r of this.sql.exec(
      "SELECT att_id,seq,at,name,bytes,chars,head,mime FROM chat_attachments WHERE item_id=? AND seq IS NOT NULL ORDER BY at, att_id", itemId,
    ).toArray() as Row[]) {
      const list = out.get(num(r.seq)) ?? [];
      list.push({ id: str(r.att_id), name: str(r.name), bytes: num(r.bytes), chars: num(r.chars), head: str(r.head), mime: strOrNull(r.mime ?? null), expired: num(r.at) < expired });
      out.set(num(r.seq), list);
    }
    return out;
  }
  private chatRows(itemId: string): Record<string, unknown>[] {
    const attachments = this.attachmentsBySeq(itemId);
    return (this.sql.exec(
      "SELECT seq,at,actor,role,to_target,text,ref,status,browser,proposal FROM chat_messages WHERE item_id=? ORDER BY seq", itemId,
    ).toArray() as Row[]).map((r) => ({
      seq: num(r.seq), at: num(r.at), actor: str(r.actor), role: str(r.role), to: strOrNull(r.to_target ?? null),
      text: str(r.text), ref: strOrNull(r.ref ?? null), status: strOrNull(r.status ?? null),
      ...(r.browser ? { browser: str(r.browser) } : {}),
      ...(r.proposal ? { proposal: JSON.parse(str(r.proposal)) } : {}),
      attachments: attachments.get(num(r.seq)) ?? [],
    }));
  }
  /** A message as the worker reads it: its text, then a marker per attachment (never the body). */
  private withMarkers(m: Record<string, unknown>): string {
    const list = (m.attachments as Record<string, unknown>[] | undefined) ?? [];
    const marks = list.map((a) => markerText(a as { id: string; name: string; bytes: number; chars: number; head: string; mime: string | null }));
    const p = m.proposal as Proposal | undefined;
    const proposed = p ? [`［依頼の案］→ ${p.to ?? "おまかせ"}: ${p.title}${p.accepted_item ? `（持ち主が出した: ${p.accepted_item}）` : "（持ち主はまだ出していない）"}`] : [];
    return [m.text as string, ...marks, ...proposed].filter((t) => t !== "").join("\n");
  }

  /** Reserve an uploaded text (the body goes to R2 right after). One conversation holds a bounded number and total size. */
  attachmentAdd(itemId: string, id: string, name: string, bytes: number, chars: number, head: string, mime: string | null = null): Record<string, unknown> {
    if (!validItemId(itemId) || !validAttachmentId(id)) throw invalid("item_id or attachment id is not valid");
    if (mime !== null && !isImageType(mime)) throw invalid("mime is not an image type");
    const max = mime === null ? ATTACHMENT_MAX_BYTES : IMAGE_MAX_BYTES;
    if (bytes < 1 || bytes > max) throw invalid(`An attachment is 1 to ${max} bytes`);
    return this.tx(() => {
      const item = this.loadItem(itemId);
      if (item === null) throw new BoardError("NOT_FOUND", "No such item");
      if (item.kind !== "task") throw new BoardError("FORBIDDEN", "Only work (kind task) has a conversation");
      this.requireChatAllowed(item.project);
      // An upload left unsent past its window (the page that held it was closed
      // or reloaded, so nobody can send or drop it any more) gives its place back.
      const at = Date.now();
      this.sql.exec("DELETE FROM chat_attachments WHERE item_id=? AND seq IS NULL AND at<?", itemId, at - (this.limits.unsentAttachmentMs ?? ATTACHMENT_UNSENT_MS));
      const sums = this.sql.exec(
        "SELECT COUNT(*) AS n, COALESCE(SUM(bytes),0) AS b, COALESCE(SUM(CASE WHEN seq IS NULL THEN 1 ELSE 0 END),0) AS u FROM chat_attachments WHERE item_id=?", itemId,
      ).one() as Row;
      if (num(sums.n) >= ATTACHMENT_MAX_COUNT) throw new BoardError("BOARD_EVENT_LIMIT", "This conversation holds as many attachments as it may");
      if (num(sums.b) + bytes > ATTACHMENT_TOTAL_BYTES) throw new BoardError("BOARD_EVENT_LIMIT", "The attachments of this conversation are full");
      if (num(sums.u) >= ATTACHMENT_MAX_UNSENT) throw new BoardError("BOARD_EVENT_LIMIT", "Too many attachments wait to be sent");
      this.sql.exec("INSERT INTO chat_attachments(att_id,item_id,seq,at,name,bytes,chars,head,mime) VALUES(?,?,NULL,?,?,?,?,?,?)", id, itemId, at, name, bytes, chars, head, mime);
      return {
        ok: true, attachment: { id, name, bytes, chars, head, mime, at },
        left: { count: ATTACHMENT_MAX_COUNT - num(sums.n) - 1, bytes: ATTACHMENT_TOTAL_BYTES - num(sums.b) - bytes },
      };
    });
  }
  /** Forget an attachment that was not sent yet (the owner took the card away, or the R2 write failed). */
  attachmentDrop(itemId: string, id: string): Record<string, unknown> {
    if (!validItemId(itemId) || !validAttachmentId(id)) throw invalid("item_id or attachment id is not valid");
    return this.tx(() => {
      const rows = this.sql.exec("SELECT seq FROM chat_attachments WHERE att_id=? AND item_id=?", id, itemId).toArray() as Row[];
      if (!rows.length) throw new BoardError("NOT_FOUND", "No such attachment");
      if (rows[0].seq !== null) throw new BoardError("FORBIDDEN", "A sent attachment stays");
      this.sql.exec("DELETE FROM chat_attachments WHERE att_id=?", id);
      return { ok: true, changed: true };
    });
  }
  /** One attachment's record, or NOT_FOUND (also once it is older than the 30 days). */
  attachmentMeta(id: string): { id: string; item_id: string; name: string; bytes: number; chars: number; mime: string | null } {
    if (!validAttachmentId(id)) throw invalid("attachment id is not valid");
    const rows = this.sql.exec("SELECT att_id,item_id,at,name,bytes,chars,mime FROM chat_attachments WHERE att_id=?", id).toArray() as Row[];
    if (!rows.length) throw new BoardError("NOT_FOUND", "No such attachment");
    if (num(rows[0].at) < Date.now() - ATTACHMENT_TTL_MS) throw new BoardError("NOT_FOUND", "This attachment has expired");
    return { id, item_id: str(rows[0].item_id), name: str(rows[0].name), bytes: num(rows[0].bytes), chars: num(rows[0].chars), mime: strOrNull(rows[0].mime ?? null) };
  }
  /** The `board_chat_attachment` tool's checks: only the conversation partners read attachments.
   * Claude Duet runs outside the owner's machines, so it reads only the attachments of the
   * conversations the owner talked to it in. */
  attachmentForWorker(actor: string, input: unknown): { meta: ReturnType<Store["attachmentMeta"]>; offset: number; limit: number } {
    const obj = asObject(input);
    onlyKeys(obj, ["attachment_id", "offset", "limit"]);
    if (!isChatTarget(actor)) throw new BoardError("FORBIDDEN", "Only the conversation partners read attachments");
    const meta = this.attachmentMeta(requiredStr(obj, "attachment_id"));
    if (!isServerWorker(actor) && !this.talkedTo(meta.item_id, actor))
      throw new BoardError("FORBIDDEN", `${actor} reads only the attachments of the conversations it was talked to in`);
    const project = this.loadItem(meta.item_id)?.project ?? null;
    this.requireChatAllowed(project);
    if (project !== null) this.refuseLocalConversation(project, actor);
    const offset = has(obj, "offset") ? obj.offset : 0;
    const limit = has(obj, "limit") ? obj.limit : READ_MAX_CHARS;
    if (!nonNegativeInteger(offset)) throw invalid("offset must be a non-negative integer");
    if (!nonNegativeInteger(limit) || (limit as number) < 1) throw invalid("limit must be a positive integer");
    return { meta, offset: offset as number, limit: Math.min(limit as number, READ_MAX_CHARS) };
  }
  /** Whether the owner sent this partner a message in the item's conversation. */
  private talkedTo(itemId: string, partner: string): boolean {
    return this.sql.exec(
      "SELECT 1 FROM chat_messages WHERE item_id=? AND role='owner' AND to_target=? LIMIT 1", itemId, partner,
    ).toArray().length > 0;
  }
  /** The item's notes written by the conversation partners and MuseDev (its runs' progress and results), oldest first. */
  private workerNotes(itemId: string): Record<string, unknown>[] {
    return (this.sql.exec(
      `SELECT seq,at,actor,text,ref FROM board_events WHERE item_id=? AND kind<>'state_change' AND actor IN (${CHAT_WORKERS.map(() => "?").join(",")}) ORDER BY seq`,
      itemId, ...CHAT_WORKERS,
    ).toArray() as Row[]).map((r) => ({ seq: num(r.seq), at: num(r.at), actor: str(r.actor), text: str(r.text), ref: strOrNull(r.ref ?? null) }));
  }
  /** Who the next message goes to by default: the last one talked to, else the worker the work was handed to.
   * A 手元だけ project's conversation goes to the owner's PC, whoever was talked to before it was marked. */
  private chatPartner(itemId: string, handoff: Record<string, unknown> | null): string {
    const project = this.loadItem(itemId)?.project;
    if (project !== undefined && this.projectIsLocal(project)) return LOCAL_CHAT_TARGET;
    const last = this.sql.exec(
      "SELECT to_target FROM chat_messages WHERE item_id=? AND role='owner' ORDER BY seq DESC LIMIT 1", itemId,
    ).toArray() as Row[];
    if (last.length && isChatTarget(last[0].to_target)) return str(last[0].to_target);
    if (handoff && isChatTarget(handoff.accepted_by)) return handoff.accepted_by as string;
    if (handoff && isChatTarget(handoff.to)) return handoff.to as string;
    return CHAT_TARGETS[0];
  }
  /** One conversation for the page: the work, what the workers reported, the messages, and the open turn. */
  chatView(itemId: string): Record<string, unknown> {
    const item = this.loadItem(itemId);
    if (item === null) throw new BoardError("NOT_FOUND", "No such item");
    const handoff = this.loadHandoff(itemId);
    const messages = this.chatRows(itemId);
    const open = messages.find((m) => m.role === "owner" && (m.status === "waiting" || m.status === "taken")) ?? null;
    return {
      ok: true,
      item: { item_id: item.item_id, project: item.project, title: item.title, state: item.state, kind: item.kind },
      handoff, notes: this.workerNotes(itemId), messages, open,
      project_local: this.projectIsLocal(item.project),
      // Per writer on the owner's PC: whether it takes this conversation's project (null: not known), its list,
      // and whether it takes work without a project.
      local_reach: Object.fromEntries(Object.entries(this.localTakes()).map(([actor, t]) =>
        [actor, { takes: this.localTakesProject(actor, item.project), projects: t.projects, no_project: t.no_project, at: t.at }])),
      paused: this.pauseState().paused,
      partner: this.chatPartner(itemId, handoff), targets: [...CHAT_TARGETS], text_max: CHAT_TEXT_MAX,
      attachment_limits: {
        max_bytes: ATTACHMENT_MAX_BYTES, image_max_bytes: IMAGE_MAX_BYTES, total_bytes: ATTACHMENT_TOTAL_BYTES, max_count: ATTACHMENT_MAX_COUNT,
        per_message: ATTACHMENT_PER_MESSAGE, ttl_days: Math.round(ATTACHMENT_TTL_MS / 86400000),
      },
    };
  }
  /** Per item: how many messages, whether a turn waits for an answer, and the newest message's time (cards and the chat list).
   * `owner_wait` says that the conversation waits for the owner, with the same rules as the chat page:
   * "reply" when the newest message asks for the owner's reply, "context" when the owner's newest
   * message was held because earlier conversation would be omitted (one open turn per item, so a
   * held newest owner message leaves no open turn), "unknown" when the run that took that message
   * never answered. Absent when nothing waits for the owner. */
  chatSummary(): Map<string, { messages: number; open: boolean; last_at: number; owner_wait?: { kind: "reply" | "context" | "unknown"; at: number } }> {
    const out = new Map<string, { messages: number; open: boolean; last_at: number; owner_wait?: { kind: "reply" | "context" | "unknown"; at: number } }>();
    for (const r of this.sql.exec(
      "SELECT item_id,COUNT(*) AS n,SUM(CASE WHEN status IN ('waiting','taken') THEN 1 ELSE 0 END) AS o,MAX(at) AS last_at FROM chat_messages GROUP BY item_id",
    ).toArray() as Row[]) out.set(str(r.item_id), { messages: num(r.n), open: num(r.o) > 0, last_at: num(r.last_at) });
    // These statuses stay on old rows, so only the newest (owner) message counts.
    for (const r of this.sql.exec(
      `SELECT m.item_id,m.status,m.at FROM chat_messages m
       WHERE m.status IN ('owner_reply_required','context_waiting','unknown')
         AND m.seq=(SELECT MAX(seq) FROM chat_messages WHERE item_id=m.item_id AND (m.status='owner_reply_required' OR role='owner'))`,
    ).toArray() as Row[]) {
      const summary = out.get(str(r.item_id));
      if (summary) summary.owner_wait = {
        kind: r.status === "owner_reply_required" ? "reply" : r.status === "unknown" ? "unknown" : "context", at: num(r.at),
      };
    }
    return out;
  }
  /** The owner sends a message (from the page only: ownerWrite). One open turn per item. */
  private chatSend(actor: string, obj: Record<string, unknown>, browser: string): Record<string, unknown> {
    onlyKeys(obj, ["op", "item_id", "text", "to", "attachments", "context_confirmed"]);
    const itemId = requiredStr(obj, "item_id");
    // Attachments (ids from the upload). With at least one, the text may be empty.
    const ids = has(obj, "attachments") ? obj.attachments : [];
    if (!Array.isArray(ids) || ids.length > ATTACHMENT_PER_MESSAGE || !ids.every(validAttachmentId) || new Set(ids).size !== ids.length)
      throw invalid(`attachments must be up to ${ATTACHMENT_PER_MESSAGE} distinct attachment ids`);
    const typed = has(obj, "text") ? obj.text : "";
    if (typeof typed !== "string") throw invalid("text must be text");
    const text = ids.length > 0 && typed.trim() === "" ? "" : requiredStr(obj, "text");
    if (text !== "" && !validLine(text, CHAT_TEXT_MAX, true)) throw invalid(`text must be 1 to ${CHAT_TEXT_MAX} characters`);
    const confirmed = has(obj, "context_confirmed") ? obj.context_confirmed : 0;
    if (!nonNegativeInteger(confirmed) || (has(obj, "context_confirmed") && confirmed === 0))
      throw invalid("context_confirmed must be the number of the waiting turn");
    if (confirmed && text.trim() === "") throw invalid("A confirmation needs a new written instruction");
    const to = has(obj, "to") ? obj.to : null;
    if (to !== null && !isChatTarget(to)) throw invalid(`to must be one of ${CHAT_TARGETS.join(", ")}`);
    return this.tx(() => {
      const item = this.loadItem(itemId);
      if (item === null) throw new BoardError("NOT_FOUND", "No such item");
      if (item.kind !== "task") throw new BoardError("FORBIDDEN", "Only work (kind task) has a conversation");
      this.requireChatAllowed(item.project);
      const target = (to as string | null) ?? this.chatPartner(itemId, this.loadHandoff(itemId));
      // The server's workers and Claude Duet run outside the owner's PC: a 手元だけ project's work is
      // talked over with the PC only (2026-12-06).
      if (this.projectIsLocal(item.project) && !isLocalTarget(target))
        throw new BoardError("FORBIDDEN", `Project ${item.project} is 手元だけ: its work is talked over only with the owner's PC (${LOCAL_CHAT_TARGET})`);
      // The PC takes only the projects on its list (board.json's repos): refused here with the reason.
      // A conversation without a project goes to it only when it works in a work folder of its own (#70).
      this.checkLocalTakes(item.project, target);
      const activeHandoff = this.loadHandoff(itemId);
      if (MUSE_CHAT_ID.test(itemId) && activeHandoff?.state !== "completed")
        throw new BoardError("HANDOFF_CONFLICT", "The linked request is not complete");
      const open = num((this.sql.exec(
        "SELECT COUNT(*) AS n FROM chat_messages WHERE item_id=? AND status IN ('waiting','taken')", itemId,
      ).one() as Row).n);
      if (open > 0) throw new BoardError("HANDOFF_CONFLICT", "The last message has not been answered yet");
      if (confirmed) {
        const lastOwner = this.sql.exec("SELECT seq,status FROM chat_messages WHERE item_id=? AND role='owner' ORDER BY seq DESC LIMIT 1", itemId).toArray() as Row[];
        if (lastOwner[0]?.status !== "context_waiting" || num(lastOwner[0].seq) !== confirmed)
          throw new BoardError("HANDOFF_CONFLICT", "The turn waiting for confirmation has changed");
      }
      if (num((this.sql.exec("SELECT COUNT(*) AS n FROM chat_messages").one() as Row).n) >= MAX_CHAT_MESSAGES)
        throw new BoardError("BOARD_EVENT_LIMIT", "The conversations are full");
      this.sql.exec(
        "INSERT INTO chat_messages(item_id,at,actor,role,to_target,text,status,context_confirmed,browser) VALUES(?,?,?,'owner',?,?,'waiting',?,?)",
        itemId, Date.now(), actor, target, text, confirmed, browser,
      );
      if (ids.length > 0) {
        const seq = num((this.sql.exec("SELECT MAX(seq) AS s FROM chat_messages").one() as Row).s);
        for (const id of ids as string[]) {
          const own = this.sql.exec("SELECT att_id FROM chat_attachments WHERE att_id=? AND item_id=? AND seq IS NULL", id, itemId).toArray();
          if (!own.length) throw new BoardError("NOT_FOUND", "An attachment was not found (or was sent already)");
          this.sql.exec("UPDATE chat_attachments SET seq=? WHERE att_id=?", seq, id);
        }
      }
      this.followConversation(actor, itemId);
      return this.chatView(itemId);
    });
  }
  /**
   * A card that was never handed over as work is a conversation (the chat page starts
   * one with its first message, owner decision 2026-12-05): its state follows the
   * conversation, in_progress while a turn waits for an answer and done once none does,
   * so it does not sit on the board as planned. Work that was ever handed over, the
   * MuseDev chats, and cards that are waiting or stopped keep their own state.
   */
  private followConversation(actor: string, itemId: string): void {
    if (MUSE_CHAT_ID.test(itemId) || this.loadGeneration(itemId) !== null || this.loadHandoff(itemId) !== null) return;
    const item = this.loadItem(itemId);
    if (item === null) return;
    const open = num((this.sql.exec(
      "SELECT COUNT(*) AS n FROM chat_messages WHERE item_id=? AND status IN ('waiting','taken')", itemId,
    ).one() as Row).n) > 0;
    const to = open ? (item.state === "planned" || item.state === "done" ? "in_progress" : null) : (item.state === "in_progress" ? "done" : null);
    if (to !== null) this.upsertItem(actor, { item_id: itemId, state: to }, true);
  }
  /** The projects a partner limits itself to (its own setting), or null for all. */
  private chatProjects(obj: Record<string, unknown>): string[] | null {
    if (!has(obj, "projects")) return null;
    const projects = obj.projects;
    if (!Array.isArray(projects) || projects.length < 1 || projects.length > 64 || !projects.every((p) => typeof p === "string" && p.length > 0 && p.length <= 80))
      throw invalid("projects must be 1 to 64 project names");
    return projects as string[];
  }
  /**
   * The `board_chat_pending` tool: turns waiting for this worker, oldest first. A turn whose run has
   * not answered for CHAT_TAKE_MS is not offered again: whether its work was done is not known, so it
   * becomes `unknown` and the owner decides. An answer that still arrives from that run is kept.
   */
  chatPending(actor: string, input: unknown = {}): Record<string, unknown> {
    if (!isChatTarget(actor)) return { ok: true, turns: [] };
    if (this.pauseState().paused) return { ok: true, turns: [], paused: true };
    const projects = this.chatProjects(asObject(input));
    const local = this.projectScopes();
    this.sql.exec("UPDATE chat_messages SET status='unknown' WHERE status='taken' AND taken_at<?", Date.now() - CHAT_TAKE_MS);
    // Filtered before the limit: turns this worker does not take must not hide the ones behind them.
    const turns = (this.sql.exec(
      `SELECT c.seq,c.item_id,c.at,i.project,i.title FROM chat_messages c JOIN board_items i ON i.item_id=c.item_id
       WHERE c.role='owner' AND c.to_target=? AND c.status='waiting'
       AND NOT EXISTS (SELECT 1 FROM status_only_projects p WHERE p.project=i.project)
       ORDER BY c.seq`,
      actor,
    ).toArray() as Row[])
      .map((r) => ({ item_id: str(r.item_id), seq: num(r.seq), at: num(r.at), project: str(r.project), title: str(r.title) }))
      // A 手元だけ project's turns go only to the owner's PC (seesLocalProjects).
      .filter((t) => (local[t.project] !== "local" || this.seesLocalProjects(actor)) && (projects === null || projects.includes(t.project)))
      .slice(0, 20);
    return { ok: true, turns, attempts: true };
  }
  /** The `board_chat_take` tool: take one turn (atomically) and get the conversation so far. */
  chatTake(actor: string, input: unknown, offerTextReplyMarker = false): Record<string, unknown> {
    const obj = asObject(input);
    onlyKeys(obj, ["item_id", "seq", "attempt", "projects"]);
    const itemId = requiredStr(obj, "item_id");
    if (!nonNegativeInteger(obj.seq)) throw invalid("seq must be the turn's number");
    const seq = obj.seq as number;
    const attempt = chatAttempt(obj);
    const projects = this.chatProjects(obj);
    if (!isChatTarget(actor)) throw new BoardError("FORBIDDEN", "Only the conversation partners answer conversations");
    return this.tx(() => {
      this.refuseWhilePaused();
      const rows = this.sql.exec(
        "SELECT role,to_target,status,taken_by,context_confirmed,attempt FROM chat_messages WHERE seq=? AND item_id=?", seq, itemId,
      ).toArray() as Row[];
      if (!rows.length || rows[0].role !== "owner") throw new BoardError("NOT_FOUND", "No such turn");
      const r = rows[0];
      if (r.to_target !== actor) throw new BoardError("FORBIDDEN", `This turn is for ${String(r.to_target)}, not for ${actor}`);
      // A lost answer to a take may be asked for again by the run that took the turn, and by no other run.
      const mine = r.status === "taken" && r.taken_by === actor && strOrNull(r.attempt ?? null) === attempt;
      if (!(r.status === "waiting" || mine)) throw new BoardError("HANDOFF_CONFLICT", "This turn is not open");
      const item = this.loadItem(itemId) as Item;
      this.requireChatAllowed(item.project);
      this.refuseLocalConversation(item.project, actor);
      if (projects !== null && !projects.includes(item.project))
        throw new BoardError("FORBIDDEN", `Project ${item.project} is not one this worker takes`);
      const handoff = this.loadHandoff(itemId);
      // The conversation so far, oldest first: the work as handed over, what
      // the workers reported on the item, and the messages. The newest
      // entries are kept when it is longer than CHAT_TRANSCRIPT_CHARS.
      const messages = this.chatRows(itemId);
      const turn = messages.find((m) => m.seq === seq)!;
      const entries: { at: number; who: string; actor: string; text: string; ref: string | null }[] = [];
      for (const n of this.workerNotes(itemId)) entries.push({ at: n.at as number, who: "agent", actor: n.actor as string, text: n.text as string, ref: n.ref as string | null });
      for (const m of messages) {
        const text = this.withMarkers(m);
        entries.push({ at: m.at as number, who: m.role as string, actor: m.actor as string,
          text: m.status === "context_waiting" ? `［判断待ちだった発言］${text}` : m.status === "unknown" ? `［実行されたか不明な発言］${text}` : text, ref: m.ref as string | null });
      }
      entries.sort((a, b) => a.at - b.at);
      let total = 0;
      const kept: typeof entries = [];
      for (let i = entries.length - 1; i >= 0; i--) {
        total += entries[i].text.length;
        if (total > CHAT_TRANSCRIPT_CHARS && kept.length) break;
        kept.unshift(entries[i]);
      }
      const truncated = kept.length < entries.length;
      if (truncated && num(r.context_confirmed) === 0) {
        this.sql.exec("UPDATE chat_messages SET status='context_waiting',taken_by=NULL,taken_at=NULL WHERE seq=?", seq);
        this.onOwnerNotice?.("context", seq, itemId);
        // Return, rather than throw, so the wait is committed with the refusal.
        return { ok: false, error: { code: "CHAT_CONFIRMATION_REQUIRED", detail: "Earlier conversation was omitted. The owner must confirm a new turn." } };
      }
      this.sql.exec("UPDATE chat_messages SET status='taken',taken_by=?,taken_at=?,attempt=? WHERE seq=?", actor, Date.now(), attempt, seq);
      // Text-only executors can explicitly request a reply without changing
      // the owner's message or guessing intent from punctuation.
      if (offerTextReplyMarker) {
        const marker = "[iris-owner-reply:" + crypto.randomUUID() + "]";
        this.sql.exec("UPDATE chat_messages SET owner_reply_marker=? WHERE seq=?", marker, seq);
        kept.unshift({ at: 0, who: "system", actor: "iris", ref: null,
          text: "Irisの返信形式。持ち主がこの会話で答えないと続けられない場合だけ、具体的な質問を書き、返事本文の最終行に次の印をそのまま付けてください。通常の報告・任意の提案・正式な承認には印を付けません。\n" + marker });
      }
      const chatPath = `/chat#${encodeURIComponent(itemId)}`;
      const chatUrl = (this.chatOrigin ?? "") + chatPath;
      const resultRefs = [...new Set(entries.slice().reverse().flatMap(({ ref }) => ref ? [ref] : []))].slice(0, CHAT_RESULT_LINKS);
      // Existing workers already consume transcript entries, including when a
      // wrapper does not yet read the structured context fields.
      if (truncated || resultRefs.length) {
        const notice = [
          truncated ? "古いやり取りは一部省略されています。持ち主は今回の指示を確認して送り直しました。必要な承認が今回の指示に無ければ、実行せず確認を求めてください。" : "",
          `元の会話: ${chatUrl}`,
          resultRefs.length ? `最近の成果リンク（参照用）: ${JSON.stringify(resultRefs)}` : "",
        ].filter(Boolean).join("\n");
        kept.unshift({ at: 0, who: "system", actor: "iris", text: notice, ref: null });
      }
      // After the board's other notices (a wrapper may read the first one), before the conversation.
      const lead = kept.findIndex((e) => e.who !== "system");
      // What the owner's PC takes, once a writer there has come to the board (2026-12-05). A partner
      // off the PC is not told the names of 手元だけ projects on that list (seesLocalProjects).
      const sees = this.seesLocalProjects(actor);
      const takes = Object.fromEntries(Object.entries(this.localTakes()).map(([writer, t]) =>
        [writer, sees || t.projects === null ? t : { ...t, projects: t.projects.filter((p) => !this.projectIsLocal(p)) }]));
      kept.splice(lead === -1 ? kept.length : lead, 0, { at: 0, who: "system", actor: "iris", text: CHAT_GUIDANCE, ref: null },
        ...(Object.keys(takes).length ? [{ at: 0, who: "system", actor: "iris", text: localTakesText(takes, item.project), ref: null }] : []));
      return {
        ok: true,
        turn: {
          item_id: itemId, seq, text: this.withMarkers(turn),
          attachments: ((turn.attachments ?? []) as Record<string, unknown>[])
            .map((a) => ({ id: a.id, name: a.name, bytes: a.bytes, chars: a.chars, mime: a.mime ?? null })),
        },
        item: { item_id: item.item_id, project: item.project, title: item.title, source_ref: item.source_ref },
        handoff: handoff === null ? null : { request_id: handoff.request_id, title: handoff.title, accepted_by: handoff.accepted_by },
        transcript: kept, transcript_truncated: truncated, chat_url: chatUrl, result_refs: resultRefs,
      };
    });
  }
  /** The `board_chat_reply` tool: answer the turn this worker took. The run that named itself at the
   * take (`attempt`) may send the same answer again after a lost reply: it is written once. */
  chatReply(actor: string, input: unknown): Record<string, unknown> {
    const obj = asObject(input);
    onlyKeys(obj, ["item_id", "seq", "text", "ref", "failed", "owner_reply_required", "attempt"]);
    const attempt = chatAttempt(obj);
    const itemId = requiredStr(obj, "item_id");
    this.requireChatAllowed(this.loadItem(itemId)?.project ?? null);
    if (!nonNegativeInteger(obj.seq)) throw invalid("seq must be the turn's number");
    const seq = obj.seq as number;
    const text = requiredStr(obj, "text");
    if (!validLine(text, CHAT_TEXT_MAX, true)) throw invalid(`text must be 1 to ${CHAT_TEXT_MAX} characters`);
    const ref = optionalStr(obj, "ref");
    if (ref !== null && !validHttpsUrl(ref)) throw invalid("ref must be an https URL");
    if (has(obj, "failed") && typeof obj.failed !== "boolean") throw invalid("failed must be true or false");
    const failed = obj.failed === true;
    if (has(obj, "owner_reply_required") && typeof obj.owner_reply_required !== "boolean")
      throw invalid("owner_reply_required must be true or false");
    if (obj.owner_reply_required === true && failed) throw invalid("A failed turn cannot request a reply");
    return this.tx(() => {
      const rows = this.sql.exec("SELECT role,status,taken_by,owner_reply_marker,attempt FROM chat_messages WHERE seq=? AND item_id=?", seq, itemId).toArray() as Row[];
      if (!rows.length || rows[0].role !== "owner") throw new BoardError("NOT_FOUND", "No such turn");
      const { status } = rows[0];
      if (rows[0].taken_by !== actor || strOrNull(rows[0].attempt ?? null) !== attempt)
        throw new BoardError("HANDOFF_CONFLICT", "This run has not taken this turn");
      if (attempt !== null && (status === "answered" || status === "failed")) return { ok: true, changed: false, seq };
      if (status !== "taken" && status !== "unknown") throw new BoardError("HANDOFF_CONFLICT", "This worker has not taken this turn");
      const marker = rows[0].owner_reply_marker;
      const trimmed = text.trimEnd();
      const marked = typeof marker === "string" && trimmed.endsWith("\n" + marker);
      const unmarked = marked ? trimmed.slice(0, -marker.length).trimEnd() : text;
      // A request the worker proposes for another worker leaves the text and waits for the owner's tap.
      const proposed = failed ? null : parseProposal(unmarked);
      const answer = proposed ? (proposed.rest || "依頼の案があります。") : unmarked;
      if (!answer.trim()) throw invalid("A reply request needs a question");
      const needsOwner = !failed && (obj.owner_reply_required === true || marked);
      this.sql.exec("UPDATE chat_messages SET status=?,owner_reply_marker=NULL WHERE seq=?", failed ? "failed" : "answered", seq);
      this.sql.exec(
        "INSERT INTO chat_messages(item_id,at,actor,role,text,ref,status,proposal) VALUES(?,?,?,'agent',?,?,?,?)",
        itemId, Date.now(), actor, answer, ref, needsOwner ? "owner_reply_required" : null,
        proposed ? JSON.stringify(proposed.proposal) : null,
      );
      this.followConversation(actor, itemId);
      // Every turn is the owner's message, so its answer is what the owner waits for (2026-12-06).
      this.onOwnerNotice?.(needsOwner ? "reply" : failed ? "failed" : "answered", seq, itemId);
      return { ok: true, changed: true, seq };
    });
  }

  /**
   * The router's answer for a request without a destination: sets it, unless the
   * request was taken, taken back or given a destination by the owner meanwhile.
   */
  routeHandoff(actor: string, itemId: string, request: string, to: string, text: string, toSetBy: string = actor): Record<string, unknown> {
    if (!(HANDOFF_TARGETS as readonly string[]).includes(to)) throw invalid("unknown destination");
    return this.tx(() => {
      const handoff = this.loadHandoff(itemId);
      if (handoff === null || handoff.state !== "requested" || handoff.request_id !== request || handoff.to !== null)
        return { ok: true, changed: false, handoff };
      this.sql.exec("UPDATE board_items SET handoff_to=?,handoff_to_by=?,handoff_declined_at=NULL,handoff_verify_via=NULL,handoff_route_revision=COALESCE(handoff_route_revision,0)+1 WHERE item_id=?", to, toSetBy, itemId);
      this.insertEvent(itemId, Date.now(), actor, "note", text, null);
      return { ok: true, changed: true, handoff: this.loadHandoff(itemId) };
    });
  }
  /** The hand-off columns of one item, or `null` when the work was not handed to anyone. */
  private handoffOf(r: Row, prefix = ""): Record<string, unknown> | null {
    const state = r[prefix + "handoff_state"] ?? null;
    if (state === null) return null;
    const at = r[prefix + "handoff_at"] ?? null;
    const acceptedAt = r[prefix + "handoff_accepted_at"] ?? null;
    const generation = r[prefix + "handoff_generation"] ?? null;
    const heartbeatAt = r[prefix + "handoff_heartbeat_at"] ?? null;
    const leaseUntil = r[prefix + "handoff_lease_until"] ?? null;
    const view: HandoffView = {
      state: str(state), request_id: strOrNull(r[prefix + "handoff_request"] ?? null),
      accepted_by: strOrNull(r[prefix + "handoff_actor"] ?? null),
      generation: generation === null ? null : num(generation),
      lease_until: leaseUntil === null ? null : num(leaseUntil),
    };
    return {
      state: view.state, request_id: view.request_id,
      ...(this.statusOnlyFor(str(r[prefix + "project"])) ? { report_mode: "status_only" } : {}),
      requested_at: at === null ? null : num(at),
      accepted_by: view.accepted_by,
      accepted_at: acceptedAt === null ? null : num(acceptedAt),
      to: strOrNull(r[prefix + "handoff_to"] ?? null),
      requested_by: strOrNull(r[prefix + "handoff_by"] ?? null),
      to_set_by: strOrNull(r[prefix + "handoff_to_by"] ?? null),
      title: strOrNull(r[prefix + "handoff_title"] ?? null),
      generation: view.generation,
      heartbeat_at: heartbeatAt === null ? null : num(heartbeatAt),
      phase: r[prefix + "handoff_phase"] ?? null,
      ...(state === "requested" && r[prefix + "handoff_declined_at"] != null ? { requester_declined_at: num(r[prefix + "handoff_declined_at"]) } : {}),
      ...(state === "requested" ? { route_revision: num(r[prefix + "handoff_route_revision"] ?? 0) } : {}),
      ...(state === "requested" && r[prefix + "handoff_verify_via"] ? { identity_reply_via: r[prefix + "handoff_verify_via"] } : {}),
      phase_at: r[prefix + "handoff_phase_at"] ?? null,
      lease_until: view.lease_until,
      lease_expired: leaseExpired(view, Date.now()),
      legacy_run: isLegacyRun(view),
      versions: parseVersions(strOrNull(r[prefix + "handoff_versions"] ?? null)),
      result: resultOf(r, prefix),
    };
  }
  private loadHandoff(id: string): Record<string, unknown> | null {
    const rows = this.sql.exec(
      `SELECT project,${HANDOFF_COLUMNS.join(",")} FROM board_items WHERE item_id=?`, id,
    ).toArray() as Row[];
    return rows.length ? this.handoffOf(rows[0]) : null;
  }
  /** The typed view of one item's handoff for the resume.ts decisions. */
  private handoffView(id: string): HandoffView | null {
    const h = this.loadHandoff(id);
    if (h === null) return null;
    return {
      state: h.state as string, request_id: h.request_id as string | null,
      accepted_by: h.accepted_by as string | null,
      generation: h.generation as number | null, lease_until: h.lease_until as number | null,
    };
  }
  /** The last generation ever used on this item (kept after a handoff ends). */
  private loadGeneration(id: string): number | null {
    const rows = this.sql.exec("SELECT handoff_generation FROM board_items WHERE item_id=?", id).toArray() as Row[];
    if (!rows.length) return null;
    const g = rows[0].handoff_generation ?? null;
    return g === null ? null : num(g);
  }
  /** Clears a handoff back to the pile. The generation stays, on purpose. */
  private clearHandoff(itemId: string): void {
    this.sql.exec(
      "UPDATE board_items SET handoff_state=NULL,handoff_request=NULL,handoff_at=NULL,handoff_actor=NULL,handoff_accepted_at=NULL,handoff_to=NULL,handoff_by=NULL,handoff_to_by=NULL,handoff_title=NULL,handoff_heartbeat_at=NULL,handoff_lease_until=NULL,handoff_versions=NULL,handoff_result_ref=NULL,handoff_result_commit=NULL,handoff_phase=NULL,handoff_phase_at=NULL,handoff_declined_at=NULL,handoff_verify_via=NULL,handoff_route_revision=COALESCE(handoff_route_revision,0)+1 WHERE item_id=?",
      itemId,
    );
  }

  /** The actors registered status-only for a project, or null when the project is not registered. */
  private statusOnlyFor(project: string | null): Set<string> | null {
    if (project === null) return null;
    return this.statusOnlyMap.get(project) ?? null;
  }

  private requireChatAllowed(project: string | null): void {
    if (this.statusOnlyFor(project)) throw new BoardError("FORBIDDEN", "Conversations are disabled for status-only work");
  }
  private loadItem(id: string): Item | null {
    const rows = this.sql.exec(`SELECT ${ITEM_COLUMNS.join(",")} FROM board_items WHERE item_id=?`, id).toArray();
    return rows.length ? rowItem(rows[0] as Row) : null;
  }
  /** Reads the kept count (board_counts): one row, where COUNT(*) read the
   * whole table on every list and every write (issue #38). */
  private count(table: "board_items" | "board_events"): number {
    return num((this.sql.exec("SELECT n FROM board_counts WHERE name=?", table).one() as Row).n);
  }

  /** Runs `fn` in one transaction; a thrown error rolls everything back.
   * Called inside another one, `fn` joins it, so a write made of two steps
   * (a hand-off and the item's state, say) lands whole or not at all. */
  private tx<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.txDepth += 1;
    try {
      return this.storage.transactionSync(fn);
    } finally {
      this.txDepth -= 1;
    }
  }
  private txDepth = 0;

  /** The optional fence a plain write carries (see checkGenericWrite). The
   * two fields come together or not at all. */
  private parseFence(obj: Record<string, unknown>): GenericFence {
    if (!has(obj, "request_id") && !has(obj, "generation")) return null;
    if (!has(obj, "request_id") || !has(obj, "generation"))
      throw invalid("request_id and generation must be sent together (the fence of the run writing this)");
    const request = requiredStr(obj, "request_id");
    if (!nonNegativeInteger(obj.generation) || (obj.generation as number) < 1)
      throw invalid("generation must be the positive integer the accept returned (handoff.generation)");
    return { request_id: request, generation: obj.generation as number };
  }
  /** Refuses a plain write that a stale run could hide behind (resume.ts
   * checkGenericWrite decides; only the run writer's own plain writes to an
   * item it is running are fenced). Runs inside the write's transaction. */
  private guardGenericWrite(actor: string, itemId: string, fence: GenericFence): void {
    const view = this.handoffView(itemId);
    if (view === null) return;
    const verdict = checkGenericWrite(view, actor, fence);
    if (!verdict.ok) throw new BoardError(verdict.code, verdict.detail);
  }

  private ownsCard(actor: string, itemId: string): boolean {
    return this.sql.exec("SELECT 1 FROM card_owners WHERE item_id=? AND actor=?", itemId, actor).toArray().length === 1;
  }

  /** upsertItem for a taker that may write only the cards it made: ids under
   * its own name, parents among its own cards, and no rewriting a card whose
   * request is open with someone else. */
  upsertOwnCard(actor: string, input: unknown): { ok: boolean; changed: boolean; item: Item } {
    const obj = asObject(input);
    const itemId = requiredStr(obj, "item_id");
    const refuse = (detail: string) => new BoardError("FORBIDDEN", detail);
    if (!itemId.startsWith(`${actor}/`)) throw refuse(`item_id must start with ${actor}/`);
    return this.tx(() => {
      const existing = this.loadItem(itemId);
      if (existing !== null) {
        if (!this.ownsCard(actor, itemId)) throw refuse("Only cards you created can be updated");
        const open = this.loadHandoff(itemId);
        if (open !== null && ["requested", "accepted", "unknown"].includes(String(open.state)) && open.accepted_by !== actor)
          throw refuse("A request on this card is open with someone else");
      }
      const parent = obj.parent_id;
      if (typeof parent === "string" && !this.ownsCard(actor, parent)) throw refuse("parent_id must be a card you created");
      const written = this.upsertItem(actor, input);
      if (existing === null) this.sql.exec("INSERT INTO card_owners(item_id,actor) VALUES(?,?)", itemId, actor);
      // A parent someone else attached is theirs: do not hand its id back.
      const item = written.item.parent_id !== null && !this.ownsCard(actor, written.item.parent_id)
        ? { ...written.item, parent_id: null } : written.item;
      return { ...written, item };
    });
  }

  /** Creates or updates one item. `actor` comes from the writer's key.
   * `internal` marks the store's own follow-up writes (the accept flipping
   * the item to in progress), which are part of a fenced operation already
   * and must not be fenced a second time. */
  upsertItem(actor: string, input: unknown, internal = false): { ok: boolean; changed: boolean; item: Item } {
    const obj = asObject(input);
    onlyKeys(obj, [
      "item_id", "project", "kind", "title", "source_ref", "parent_id", "state",
      "waiting_reason", "planned_start", "planned_end", "expected_revision",
      "request_id", "generation",
    ]);
    const fence = this.parseFence(obj);
    const itemId = requiredStr(obj, "item_id");
    if (!validItemId(itemId)) throw invalid("item_id must match ^[A-Za-z0-9._:/-]{1,128}$");
    const project = optionalStr(obj, "project");
    const kind = optionalStr(obj, "kind");
    const title = optionalStr(obj, "title");
    const state = optionalStr(obj, "state");
    const sourceRef = clearable(obj, "source_ref");
    const parentId = clearable(obj, "parent_id");
    const waitingReason = clearable(obj, "waiting_reason");
    const plannedStart = clearable(obj, "planned_start");
    const plannedEnd = clearable(obj, "planned_end");
    let expected: number | null = null;
    if (has(obj, "expected_revision")) {
      if (!nonNegativeInteger(obj.expected_revision)) throw invalid("expected_revision must be a non-negative integer");
      expected = obj.expected_revision;
    }
    const now = Date.now();
    return this.tx(() => {
      const existing = this.loadItem(itemId);
      if (!internal && (this.statusOnlyFor(existing?.project ?? null)?.has(actor) || this.statusOnlyFor(project)?.has(actor)
          || (existing && project && project !== existing.project && this.statusOnlyFor(existing.project))))
        throw new BoardError("FORBIDDEN", "Status-only takers use the fenced reporting tools");
      if (!internal && existing !== null) this.guardGenericWrite(actor, itemId, fence);
      // The project decides where the work runs (the picker's folder, the
      // 手元だけ range), so it stays as handed over while the request is
      // open: take the request back, move the work, then hand it over again.
      if (!internal && existing !== null && project !== null && project !== existing.project) {
        const open = this.loadHandoff(itemId);
        if (open !== null && ["requested", "accepted", "unknown"].includes(String(open.state)))
          throw new BoardError("FORBIDDEN", "A request on this item is still open: take it back before moving the work to another project");
      }
      const current = existing ? existing.revision : 0;
      if (expected !== null && expected !== current)
        throw new BoardError("REVISION_CONFLICT", `expected_revision ${expected} does not match the current revision ${current}`);
      const isNew = existing === null;
      const need = (v: string | null, name: string) => {
        if (v === null) throw invalid(`${name} is required to create an item`);
        return v;
      };
      const item: Item = existing
        ? { ...existing }
        : {
            item_id: itemId, project: need(project, "project"), kind: need(kind, "kind"),
            title: need(title, "title"), source_ref: null, parent_id: null, state: need(state, "state"),
            waiting_reason: null, planned_start: null, planned_end: null,
            created_at: now, updated_at: now, updated_by: actor, revision: 0,
          };
      const oldState = existing ? existing.state : null;
      if (project !== null) item.project = project;
      if (kind !== null) item.kind = kind;
      if (title !== null) item.title = title;
      if (state !== null) item.state = state;
      item.source_ref = applyPatch(item.source_ref, sourceRef);
      item.parent_id = applyPatch(item.parent_id, parentId);
      item.planned_start = applyPatch(item.planned_start, plannedStart);
      item.planned_end = applyPatch(item.planned_end, plannedEnd);
      // Leaving "waiting" drops the reason unless the writer says otherwise.
      if (item.state !== "waiting" && waitingReason.kind === "absent") item.waiting_reason = null;
      else item.waiting_reason = applyPatch(item.waiting_reason, waitingReason);
      validateItem(item);
      this.checkTree(item, existing);
      if (existing && sameContent(existing, item)) return { ok: true, changed: false, item: existing };
      if (isNew && this.count("board_items") >= this.limits.items)
        throw new BoardError("BOARD_ITEM_LIMIT", `The board holds ${this.limits.items} items already; nothing was added`);
      item.revision = current + 1;
      item.updated_at = now;
      item.updated_by = actor;
      const values = [
        item.item_id, item.project, item.kind, item.title, item.source_ref, item.parent_id, item.state,
        item.waiting_reason, item.planned_start, item.planned_end,
      ];
      if (isNew) {
        this.sql.exec(
          `INSERT INTO board_items(${ITEM_COLUMNS.join(",")}) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          ...values, item.created_at, item.updated_at, item.updated_by, item.revision,
        );
      } else {
        this.sql.exec(
          `UPDATE board_items SET project=?,kind=?,title=?,source_ref=?,parent_id=?,state=?,waiting_reason=?,
           planned_start=?,planned_end=?,updated_at=?,updated_by=?,revision=? WHERE item_id=?`,
          ...values.slice(1), item.updated_at, item.updated_by, item.revision, item.item_id,
        );
      }
      if (oldState !== null && oldState !== item.state) {
        const text = item.waiting_reason !== null
          ? `${oldState} -> ${item.state} (${item.waiting_reason})`
          : `${oldState} -> ${item.state}`;
        this.insertEvent(item.item_id, now, actor, "state_change", text, null);
      }
      return { ok: true, changed: true, item };
    });
  }

  /** Appends one event to an existing item. `actor` comes from the writer's key. */
  addEvent(actor: string, input: unknown): Record<string, unknown> {
    const obj = asObject(input);
    onlyKeys(obj, ["item_id", "kind", "text", "ref", "request_id", "generation"]);
    const fence = this.parseFence(obj);
    const itemId = requiredStr(obj, "item_id");
    const kind = requiredStr(obj, "kind");
    const text = requiredStr(obj, "text");
    const reference = optionalStr(obj, "ref");
    if (!(WRITER_EVENT_KINDS as readonly string[]).includes(kind))
      throw invalid("kind must be session_start, session_end or note (state_change is recorded by the board)");
    if (!validLine(text, 2000, true)) throw invalid("text must be 1 to 2000 characters");
    if (reference !== null && !validHttpsUrl(reference)) throw invalid("ref must be an https URL of 500 characters at most");
    return this.tx(() => {
      const target = this.loadItem(itemId);
      if (target === null) throw new BoardError("NOT_FOUND", "No such item");
      if (this.statusOnlyFor(target.project)) throw new BoardError("FORBIDDEN", "Use the fenced status-only reporting tool");
      this.guardGenericWrite(actor, itemId, fence);
      const at = Date.now();
      const seq = this.insertEvent(itemId, at, actor, kind, text, reference, null, true);
      return { ok: true, event: { seq, item_id: itemId, at, actor, kind, text, ref: reference } };
    });
  }

  /**
   * The `board_close_item` tool (and the page's 畳む through ownerWrite): fold
   * an item shut by setting its state to done or stopped, optionally writing
   * a note just before the change so the record says why. An item whose
   * request is still open (requested, accepted or unknown) is refused: that
   * record belongs to the hand-off's own tools (board_take_back_handoff, or
   * the run's board_complete_handoff).
   */
  closeItem(actor: string, input: unknown): Record<string, unknown> {
    const obj = asObject(input);
    onlyKeys(obj, ["item_id", "outcome", "note", "expected_revision"]);
    const itemId = requiredStr(obj, "item_id");
    const outcome = optionalStr(obj, "outcome") ?? "stopped";
    if (outcome !== "done" && outcome !== "stopped") throw invalid("outcome must be done or stopped");
    const note = optionalStr(obj, "note");
    if (note !== null && !validLine(note, 2000, true)) throw invalid("note must be 1 to 2000 characters");
    let expected: number | null = null;
    if (has(obj, "expected_revision")) {
      if (!nonNegativeInteger(obj.expected_revision)) throw invalid("expected_revision must be a non-negative integer");
      expected = obj.expected_revision;
    }
    return this.tx(() => {
      const item = this.loadItem(itemId);
      if (item === null) throw new BoardError("NOT_FOUND", "No such item");
      const handoff = this.loadHandoff(itemId);
      if (handoff !== null && ["requested", "accepted", "unknown"].includes(String(handoff.state)))
        throw new BoardError("FORBIDDEN", "A request on this item is still open: take it back or let the run finish first");
      if (expected !== null && expected !== item.revision)
        throw new BoardError("REVISION_CONFLICT", `expected_revision ${expected} does not match the current revision ${item.revision}`);
      if (this.statusOnlyFor(item.project)?.has(actor) || (note !== null && this.statusOnlyFor(item.project)))
        throw new BoardError("FORBIDDEN", "Use the fenced status-only reporting tool");
      if (item.state === outcome) return { ok: true, changed: false, item };
      if (note !== null) this.insertEvent(itemId, Date.now(), actor, "note", note, null);
      // The note and the state change land together or not at all.
      const written = this.upsertItem(actor, { item_id: itemId, state: outcome });
      return { ok: true, changed: written.changed, item: written.item };
    });
  }

  /**
   * The `board_accept_handoff` tool: a writer takes the request the owner made
   * for `item_id`. The request id must be the one on the item, and only the
   * first writer gets it; the item then becomes in progress under that writer.
   */
  reservationProject(actor: string, item: unknown, request: unknown): string | null {
    if (typeof item !== "string" || typeof request !== "string") return null;
    const handoff = this.loadHandoff(item);
    if (!handoff || handoff.request_id !== request || handoff.state !== "requested" || handoff.to !== actor) return null;
    return this.loadItem(item)?.project ?? null;
  }

  acceptHandoff(actor: string, input: unknown, restricted = false, reservation?: unknown): Record<string, unknown> {
    const obj = asObject(input);
    onlyKeys(obj, ["item_id", "request_id", "versions", "report_mode"]);
    const itemId = requiredStr(obj, "item_id");
    const request = requiredStr(obj, "request_id");
    // What the taker runs with, e.g. "picker=1a2b3c4,rules=5d6e7f8" (#46 Q8): recorded, never acted on.
    const versionsText = optionalStr(obj, "versions");
    const versions = versionsText === null ? null : parseVersions(versionsText);
    if (versionsText !== null && versions === null)
      throw invalid("versions must be up to 8 name=commit pairs separated by commas (name ^[a-z][a-z0-9_-]{0,31}$, commit 7 to 40 hex)");
    const now = Date.now();
    let again = false;
    let reservationId: string | null = null;
    this.tx(() => {
      const target = this.loadItem(itemId);
      const handoff = this.loadHandoff(itemId);
      if (restricted && (target === null || handoff === null || handoff.request_id !== request || (handoff.to !== actor && handoff.accepted_by !== actor)))
        throw new BoardError("NOT_FOUND", "No such request");
      if (target === null) throw new BoardError("NOT_FOUND", "No such item");
      const registration = this.statusOnlyFor(target.project);
      if (registration ? (obj.report_mode !== "status_only" || versions !== null || !registration.has(actor) || handoff?.to !== actor) : has(obj, "report_mode"))
        throw new BoardError("FORBIDDEN", "The board and taker must agree on the registered reporting mode");
      // Idempotent retry: the same writer asking again for the request it
      // already took (its first answer may have been lost on the wire) gets
      // the same handoff back, not a conflict and never a second run.
      if (handoff !== null && handoff.state === "accepted" && handoff.request_id === request && handoff.accepted_by === actor) {
        if (restricted && (handoff.to !== actor || typeof handoff.lease_until !== "number" || handoff.lease_until <= now))
          throw new BoardError("HANDOFF_CONFLICT", "This request is no longer active for this writer");
        again = true;
        // A run taken before generations existed has none on record: give
        // it one now, and a lease, so from here on it is fenced and timed
        // like any other run. The retrying writer learns both from this
        // very answer, so nothing is stranded by the upgrade.
        if (handoff.generation === null) {
          this.sql.exec(
            "UPDATE board_items SET handoff_generation=?,handoff_heartbeat_at=?,handoff_lease_until=? WHERE item_id=?",
            nextGeneration(this.loadGeneration(itemId)), now, now + this.leaseMs, itemId,
          );
        }
        return;
      }
      if (handoff === null || handoff.state !== "requested" || handoff.request_id !== request)
        throw new BoardError("HANDOFF_CONFLICT", "This request is not open: it was taken, taken back, or the id is another one");
      this.refuseWhilePaused();
      if (this.projectIsLocal(target.project) && !isLocalTarget(actor))
        throw new BoardError("FORBIDDEN", `Project ${target.project} is 手元だけ: only the owner's PC (local-*) takes its work, not ${actor}`);
      // A request with a destination is only for that writer, so another one cannot pick it up by mistake.
      const to = handoff.to as string | null;
      if (this.capacityRequired && !isInteractiveTarget(actor)) {
        if (to !== actor || actor === "devin" || !hasCapacity(reservation, target.project, actor, request, now))
          throw new BoardError("FORBIDDEN", "A current reservation for this request and receiver is required");
        const id = (reservation as { reservationId: string }).reservationId;
        const claimed = this.sql.exec("INSERT INTO capacity_claims(reservation_id) VALUES(?) ON CONFLICT DO NOTHING RETURNING reservation_id", id).toArray();
        reservationId = id;
        if (!claimed.length) throw new BoardError("HANDOFF_CONFLICT", "The receiver reservation was already consumed");
      }
      if (restricted && to !== actor)
        throw new BoardError("NOT_FOUND", "No such request");
      if (to !== null && (UNTAKEN_TARGETS.has(to) || to !== actor))
        throw new BoardError("FORBIDDEN", UNTAKEN_TARGETS.has(to)
          ? `This request is on ${to}: nobody takes it until the owner routes it to someone`
          : `This request is for ${to}, not for ${actor}`);
      // A project registered status-only runs only as its registered taker,
      // taken explicitly: anybody else would report freely, and a request
      // without that destination waits to be routed rather than change hands.
      // COALESCE: a request made before generations existed has none yet;
      // the accept is where its run begins, so it gets the first one here.
      this.sql.exec(
        "UPDATE board_items SET handoff_state='accepted',handoff_actor=?,handoff_accepted_at=?,handoff_heartbeat_at=?,handoff_lease_until=?,handoff_generation=COALESCE(handoff_generation,?),handoff_versions=? WHERE item_id=?",
        actor, now, now, now + this.leaseMs, nextGeneration(this.loadGeneration(itemId)),
        versions === null ? null : Object.entries(versions).map(([k, v]) => `${k}=${v}`).join(","), itemId,
      );
      const withVersions = versions === null ? "" : ` (versions: ${Object.entries(versions).map(([k, v]) => `${k} ${v}`).join(", ")})`;
      this.insertEvent(itemId, now, actor, "note", `accepted ${request}${withVersions}`, null, "accepted");
      // The request is this writer's now; the state follows as an internal
      // write (the accept itself is the fenced operation; see upsertItem), in
      // the same transaction, so a refused state change undoes the accept too.
      if (target.state === "planned") this.upsertItem(actor, { item_id: itemId, state: "in_progress" }, true);
    });
    const receipt = this.capacityRequired && !isInteractiveTarget(actor) ? { capacity_required: true, capacity_reservation: reservationId } : {};
    if (again) {
      const handoff = this.loadHandoff(itemId);
      return { ok: true, changed: false, item: takerView(this.loadItem(itemId), handoff, restricted), handoff, ...receipt };
    }
    const handoff = this.loadHandoff(itemId);
    return { ok: true, changed: true, item: takerView(this.loadItem(itemId), handoff, restricted), handoff, ...receipt };
  }

  /** The fencing fields every run-scoped tool sends, checked by resume.ts. */
  private fenced(obj: Record<string, unknown>): { itemId: string; request: string; generation: number } {
    const itemId = requiredStr(obj, "item_id");
    const request = requiredStr(obj, "request_id");
    if (!has(obj, "generation") || !nonNegativeInteger(obj.generation) || (obj.generation as number) < 1)
      throw invalid("generation must be the positive integer the accept returned (handoff.generation)");
    return { itemId, request, generation: obj.generation as number };
  }
  private checkRun(itemId: string, actor: string, request: string, generation: number, requireLiveLease = false): HandoffView {
    const item = this.loadItem(itemId);
    const handoff = this.loadHandoff(itemId);
    const view = this.handoffView(itemId) ?? { state: null, request_id: null, accepted_by: null, generation: null, lease_until: null };
    if (requireLiveLease && (item === null || handoff === null || view.request_id !== request || view.accepted_by !== actor || handoff.to !== actor))
      throw new BoardError("NOT_FOUND", "No such active request");
    if (item === null) throw new BoardError("NOT_FOUND", "No such item");
    const verdict = checkFence(view, actor, request, generation);
    if (!verdict.ok) throw new BoardError(verdict.code, verdict.detail);
    const policy = this.statusOnlyFor(item.project);
    if (policy && (!policy.has(actor) || handoff?.to !== actor))
      throw new BoardError("FORBIDDEN", "The taker registration has changed");
    if (requireLiveLease && (view.lease_until === null || view.lease_until <= Date.now()))
      throw new BoardError("STALE_GENERATION", "This run's lease expired; stop and wait for the owner to recover it");
    return view;
  }

  /**
   * The `board_heartbeat_handoff` tool: the run that took a request says it
   * is still working, and its lease is extended. No event is written (a
   * heartbeat every few minutes would fill the board); the times are on the
   * handoff itself. A stale generation is refused, so a replaced run learns
   * here, at the latest, that it must stop writing.
   */
  heartbeatHandoff(actor: string, input: unknown, restricted = false): Record<string, unknown> {
    const obj = asObject(input);
    onlyKeys(obj, ["item_id", "request_id", "generation"]);
    const { itemId, request, generation } = this.fenced(obj);
    const now = Date.now();
    return this.tx(() => {
      this.checkRun(itemId, actor, request, generation, restricted);
      this.sql.exec("UPDATE board_items SET handoff_heartbeat_at=?,handoff_lease_until=? WHERE item_id=?", now, now + this.leaseMs, itemId);
      return { ok: true, changed: true, handoff: this.loadHandoff(itemId), ...this.stopSignal() };
    });
  }

  /**
   * The `board_progress_handoff` tool: an event written as the current run.
   * Same fields as board_add_event, plus the fence. This is the write a cloud
   * worker uses for progress and results, so a late write from an old run is
   * refused instead of landing on work somebody else has taken over.
   */
  progressHandoff(actor: string, input: unknown, restricted = false): Record<string, unknown> {
    const obj = asObject(input);
    onlyKeys(obj, ["item_id", "request_id", "generation", "kind", "text", "ref"]);
    const { itemId, request, generation } = this.fenced(obj);
    const kind = requiredStr(obj, "kind");
    const text = requiredStr(obj, "text");
    const reference = optionalStr(obj, "ref");
    if (!(WRITER_EVENT_KINDS as readonly string[]).includes(kind))
      throw invalid("kind must be session_start, session_end or note (state_change is recorded by the board)");
    if (!validLine(text, 2000, true)) throw invalid("text must be 1 to 2000 characters");
    if (reference !== null && !validHttpsUrl(reference)) throw invalid("ref must be an https URL of 500 characters at most");
    return this.tx(() => {
      this.checkRun(itemId, actor, request, generation, restricted);
      const statusOnly = this.statusOnlyFor(this.loadItem(itemId)?.project ?? null);
      if (statusOnly
        && (kind !== "note" || reference !== null || !(STATUS_ONLY_PROGRESS as readonly string[]).includes(text)))
        throw new BoardError("FORBIDDEN", "This work reports status only: a note of 状態：着手, 状態：作業中 or 状態：要確認, without a link");
      // This run's own events since its accept (the accept's milestone event).
      const since = num((this.sql.exec(
        "SELECT COALESCE(MAX(seq),0) AS s FROM board_events WHERE item_id=? AND milestone='accepted'", itemId,
      ).one() as Row).s);
      const written = num((this.sql.exec(
        "SELECT COUNT(*) AS n FROM board_events WHERE item_id=? AND seq>? AND actor=? AND kind<>'state_change'", itemId, since, actor,
      ).one() as Row).n);
      if (written >= RUN_EVENT_MAX)
        throw new BoardError("BOARD_EVENT_LIMIT", `This run has written ${RUN_EVENT_MAX} progress events already; finish it with board_complete_handoff`);
      const at = Date.now();
      const seq = this.insertEvent(itemId, at, actor, kind, text, reference, null, true);
      const phase = statusOnly ? text.slice("状態：".length) : kind === "note" && reference === null ? PHASE_NOTE.exec(text)?.[1] : null;
      if (phase) this.sql.exec("UPDATE board_items SET handoff_phase=?,handoff_phase_at=? WHERE item_id=? AND handoff_phase IS NOT ?", phase, at, itemId, phase);
      this.sql.exec("UPDATE board_items SET handoff_heartbeat_at=?,handoff_lease_until=? WHERE item_id=?", at, at + this.leaseMs, itemId);
      return { ok: true, event: { seq, item_id: itemId, at, actor, kind, text, ref: reference }, handoff: this.loadHandoff(itemId), ...this.stopSignal() };
    });
  }

  /**
   * The `board_complete_handoff` tool: the current run finishes the work.
   * The handoff stays on the item as `completed` (who ran it, which
   * generation, when) for the record; the work itself is done (or stopped,
   * when the run reports it could not finish). After completion the item can
   * be handed over again only as new work on the pile — it is no longer
   * planned, so in practice a person re-piles it first.
   */
  completeHandoff(actor: string, input: unknown, restricted = false): Record<string, unknown> {
    const obj = asObject(input);
    onlyKeys(obj, ["item_id", "request_id", "generation", "outcome", "text", "ref", "commit"]);
    const { itemId, request, generation } = this.fenced(obj);
    const outcome = requiredStr(obj, "outcome");
    if (outcome !== "done" && outcome !== "stopped") throw invalid("outcome must be done or stopped");
    const text = optionalStr(obj, "text");
    if (text !== null && !validLine(text, 2000, true)) throw invalid("text must be 1 to 2000 characters");
    // The result's link (a PR, a commit page) and commit: the card's 結果 (#46 段 2).
    const ref = optionalStr(obj, "ref");
    if (ref !== null && !validHttpsUrl(ref)) throw invalid("ref must be an https URL of 500 characters at most");
    const commit = optionalStr(obj, "commit");
    if (commit !== null && !COMMIT.test(commit)) throw invalid("commit must be 7 to 40 lowercase hex characters");
    const now = Date.now();
    this.tx(() => {
      this.checkRun(itemId, actor, request, generation, restricted);
      // The owner hears about work they handed over (the page, routines, CI failures), not work AIs asked each other for.
      const askedByOwner = this.loadHandoff(itemId)?.requested_by === "page:owner";
      if (this.statusOnlyFor(this.loadItem(itemId)?.project ?? null)
        && (ref !== null || commit !== null || text !== STATUS_ONLY_COMPLETION[outcome === "done" ? 0 : 1]))
        throw new BoardError("FORBIDDEN", "This work reports status only: 状態：完了 or 状態：要確認, without a link or a commit");
      this.sql.exec(
        "UPDATE board_items SET handoff_state='completed',handoff_lease_until=NULL,handoff_result_ref=?,handoff_result_commit=? WHERE item_id=?",
        ref, commit, itemId,
      );
      const base = text ?? `completed ${request} (${outcome})`;
      this.settleSenderReceipt(itemId, request, generation, actor, outcome, text, now);
      this.insertEvent(itemId, now, actor, "note", commit !== null && !base.includes(commit) ? truncateLine(`${base} (commit ${commit})`) : base, ref);
      // The item's state in the same transaction: the completion lands whole or not at all.
      const item = this.loadItem(itemId);
      if (item !== null && item.state !== outcome) this.upsertItem(actor, { item_id: itemId, state: outcome }, true);
      if (askedByOwner) this.onOwnerNotice?.(outcome, `${request}:${generation}`, itemId);
    });
    const item = this.loadItem(itemId);
    return { ok: true, changed: true, item: restricted && item ? withoutParent(item) : item, handoff: this.loadHandoff(itemId) };
  }

  private settleSenderReceipt(itemId: string, request: string, generation: number, recipient: string,
    outcome: string, text: string | null, now: number): void {
    this.sql.exec(
      `UPDATE board_items SET single_sender_receipt=json_set(single_sender_receipt,
         '$.completed_at', ?, '$.accepted_at', handoff_accepted_at, '$.outcome', ?, '$.result', ?)
       WHERE item_id=? AND json_extract(single_sender_receipt,'$.request_id')=?
         AND json_extract(single_sender_receipt,'$.generation')=?
         AND json_extract(single_sender_receipt,'$.to')=?`,
      now, outcome, text, itemId, request, generation, recipient,
    );
  }

  /** Marks an accepted run `unknown`. Shared by the tool and the page. */
  private markUnknown(actor: string, itemId: string, request: string, now: number): void {
    if (this.loadItem(itemId) === null) throw new BoardError("NOT_FOUND", "No such item");
    const view = this.handoffView(itemId) ?? { state: null, request_id: null, accepted_by: null, generation: null, lease_until: null };
    if (view.request_id !== request)
      throw new BoardError("HANDOFF_CONFLICT", "This request is not the current one");
    const verdict = canMarkUnknown(view, now);
    if (!verdict.ok) throw new BoardError(verdict.code, verdict.detail);
    this.sql.exec("UPDATE board_items SET handoff_state='unknown' WHERE item_id=?", itemId);
    this.insertEvent(itemId, now, actor, "note", `marked unknown ${request}: the run's lease expired and its outcome is unconfirmed; nothing restarts it automatically`, null);
  }

  /**
   * The `board_mark_handoff_unknown` tool: a writer (for the owner) records
   * that an accepted run's outcome is unknown — its lease expired and it has
   * not reported. Nothing is restarted or re-queued by this; the work waits
   * in `unknown` until a person releases it (stopped confirmed) or resumes
   * the same run (still working confirmed).
   */
  markUnknownForTool(actor: string, input: unknown): Record<string, unknown> {
    const obj = asObject(input);
    onlyKeys(obj, ["item_id", "request_id"]);
    const itemId = requiredStr(obj, "item_id");
    const request = requiredStr(obj, "request_id");
    return this.tx(() => {
      this.markUnknown(actor, itemId, request, Date.now());
      return { ok: true, changed: true, item: this.loadItem(itemId), handoff: this.loadHandoff(itemId) };
    });
  }

  /** Releases `unknown` work back to the pile. Shared by the tool and the page. */
  private releaseUnknown(actor: string, itemId: string, request: string, now: number): void {
    if (this.loadItem(itemId) === null) throw new BoardError("NOT_FOUND", "No such item");
    const view = this.handoffView(itemId) ?? { state: null, request_id: null, accepted_by: null, generation: null, lease_until: null };
    if (view.request_id !== request)
      throw new BoardError("HANDOFF_CONFLICT", "This request is not the current one");
    const verdict = canReleaseUnknown(view);
    if (!verdict.ok) throw new BoardError(verdict.code, verdict.detail);
    this.clearHandoff(itemId);
    this.insertEvent(itemId, now, actor, "note", `released ${request}: the old run was confirmed stopped, so the work is back on the pile`, null);
  }

  /** Resumes an `unknown` run as the same run. Shared by the tool and the page. */
  private resumeUnknown(actor: string, itemId: string, request: string, now: number, byOwner: boolean): void {
    if (this.loadItem(itemId) === null) throw new BoardError("NOT_FOUND", "No such item");
    const view = this.handoffView(itemId) ?? { state: null, request_id: null, accepted_by: null, generation: null, lease_until: null };
    if (view.request_id !== request)
      throw new BoardError("HANDOFF_CONFLICT", "This request is not the current one");
    const verdict = canResumeUnknown(view);
    if (!verdict.ok) throw new BoardError(verdict.code, verdict.detail);
    if (!byOwner && view.accepted_by !== actor)
      throw new BoardError("FORBIDDEN", `This run was taken by ${view.accepted_by ?? "another writer"}: only that writer, or the owner from the page, can resume it`);
    // A run taken before generations existed has none: resuming is where it
    // rejoins the fenced world, so it gets the next generation here and the
    // caller learns it from the answer. Its plain writes were the only ones
    // it could make until now; from here on it is fenced like any run.
    // The owner resuming from the page is not a report from the run: only the
    // lease is extended, and the last report stays as it was (lifecycle.ts
    // reads a report after the accept as "running").
    this.sql.exec(
      "UPDATE board_items SET handoff_state='accepted',handoff_heartbeat_at=CASE WHEN ? THEN handoff_heartbeat_at ELSE ? END,handoff_lease_until=?,handoff_generation=COALESCE(handoff_generation,?) WHERE item_id=?",
      byOwner ? 1 : 0, now, now + this.leaseMs, nextGeneration(this.loadGeneration(itemId)), itemId,
    );
    this.insertEvent(itemId, now, actor, "note", `resumed ${request}: the same run was confirmed still working`, null);
  }

  /**
   * The `board_release_handoff` tool, two safe ways back to the pile:
   *   - the run itself gives the work back (state accepted, fenced by its
   *     request and generation): it is the one actor that knows it stopped;
   *   - work in `unknown`, with `stopped_confirmed: true`: the caller states
   *     a person confirmed the old run has stopped and its outcome was
   *     checked. Without that confirmation the release is refused — an
   *     unconfirmed run is never re-queued by a bare call.
   */
  releaseHandoff(actor: string, input: unknown): Record<string, unknown> {
    const obj = asObject(input);
    onlyKeys(obj, ["item_id", "request_id", "generation", "stopped_confirmed"]);
    const itemId = requiredStr(obj, "item_id");
    const request = requiredStr(obj, "request_id");
    const now = Date.now();
    let backToPile = false;
    this.tx(() => {
      const view = this.handoffView(itemId);
      if (view === null) {
        if (this.loadItem(itemId) === null) throw new BoardError("NOT_FOUND", "No such item");
        throw new BoardError("HANDOFF_CONFLICT", "This work is not handed over");
      }
      if (view.state === "accepted") {
        const { generation } = this.fenced(obj);
        const verdict = checkFence(view, actor, request, generation);
        if (!verdict.ok) throw new BoardError(verdict.code, verdict.detail);
        this.clearHandoff(itemId);
        this.insertEvent(itemId, now, actor, "note", `released ${request} by the run itself: the work is back on the pile`, null);
        backToPile = true;
      } else if (view.state === "unknown") {
        if (obj.stopped_confirmed !== true)
          throw invalid("stopped_confirmed: true is required: a person must confirm the old run has stopped and its outcome was checked");
        this.releaseUnknown(actor, itemId, request, now);
        backToPile = true;
      } else {
        throw new BoardError("HANDOFF_CONFLICT", "Only a run in progress, or work marked unknown, can be released");
      }
      // Back on the pile in the same transaction as the release itself.
      if (backToPile) {
        const item = this.loadItem(itemId);
        if (item !== null && item.state === "in_progress") this.upsertItem(actor, { item_id: itemId, state: "planned" }, true);
      }
    });
    return { ok: true, changed: true, item: this.loadItem(itemId), handoff: this.loadHandoff(itemId) };
  }

  /** The `board_resume_handoff` tool: the run that went unknown is confirmed
   * still working (by itself, reappearing) and continues as the same run. */
  resumeHandoff(actor: string, input: unknown): Record<string, unknown> {
    const obj = asObject(input);
    onlyKeys(obj, ["item_id", "request_id"]);
    const itemId = requiredStr(obj, "item_id");
    const request = requiredStr(obj, "request_id");
    return this.tx(() => {
      this.resumeUnknown(actor, itemId, request, Date.now(), false);
      return { ok: true, changed: true, item: this.loadItem(itemId), handoff: this.loadHandoff(itemId) };
    });
  }

  /**
   * The `board_request_handoff` tool: a writer marks work on the pile as handed
   * over — the writer-side form of the page's "hand", so delegation does not
   * require the owner to open the board page. Returns the item with its new
   * handoff.request_id; whoever takes the work sends that id to
   * board_accept_handoff.
   */
  requestHandoff(actor: string, input: unknown, newId: (day: string | null, prefix?: string) => string,
    configured?: { project: string; created_at: number; expires_at: number }): Record<string, unknown> {
    const obj = asObject(input);
    onlyKeys(obj, ["item_id", "day", "to"]);
    const itemId = requiredStr(obj, "item_id");
    const day = optionalStr(obj, "day");
    const to = handoffTarget(obj);
    return this.tx(() => {
      const item = this.loadItem(itemId);
      if (item === null) throw new BoardError("NOT_FOUND", "No such item");
      if (configured && (item.project !== configured.project || item.created_at !== configured.created_at ||
          configured.expires_at <= Date.now() || this.loadGeneration(itemId) !== null || this.loadHandoff(itemId) !== null))
        throw new BoardError("FORBIDDEN", "Configured handoff is unavailable or already used");
      this.handOver(actor, item, day, to, newId);
      return { ok: true, changed: true, item, handoff: this.loadHandoff(itemId) };
    });
  }

  singleSenderHandoff(grant: ConfiguredHandoff & { revision: number }, send: boolean,
    newId: (day: string | null, prefix?: string) => string): Record<string, unknown> {
    return this.tx(() => {
      const item = this.loadItem(grant.item_id);
      if (!item || item.project !== grant.project || item.created_at !== grant.created_at)
        throw new BoardError("FORBIDDEN", "Approved card unavailable");
      const raw = this.sql.exec("SELECT single_sender_receipt FROM board_items WHERE item_id=?", item.item_id).one().single_sender_receipt;
      let receipt = typeof raw === "string" ? JSON.parse(raw) : null;
      if (send) {
        this.refuseWhilePaused();
        if (receipt || Date.now() >= grant.expires_at || item.revision !== grant.revision ||
            this.loadGeneration(item.item_id) !== null || this.loadHandoff(item.item_id) !== null)
          throw new BoardError("FORBIDDEN", "Approval expired, changed or already used");
        this.handOver(grant.actor, item, null, grant.to, newId);
        const h = this.loadHandoff(item.item_id)!;
        receipt = { actor: grant.actor, to: grant.to, revision: grant.revision, request_id: h.request_id,
          generation: h.generation, requested_at: h.requested_at };
        this.sql.exec("UPDATE board_items SET single_sender_receipt=? WHERE item_id=?", JSON.stringify(receipt), item.item_id);
      }
      if (!receipt) return { ok: true, stage: "not_sent", request_id: null };
      if (receipt.actor !== grant.actor || receipt.to !== grant.to || receipt.revision !== grant.revision)
        throw new BoardError("FORBIDDEN", "Receipt belongs to another approval");
      if (receipt.completed_at != null) return { ok: true, stage: "completed", ...receipt };
      const h = this.loadHandoff(item.item_id) as LifecycleInput["handoff"];
      if (!h || h.request_id !== receipt.request_id || h.generation !== receipt.generation || h.to !== grant.to)
        return { ok: true, ...receipt, stage: "unknown" };
      const lifecycle = deriveLifecycle({ item, handoff: h, dispatch: null, refs: [] }, Date.now());
      return { ok: true, ...receipt, stage: lifecycle.stage, accepted_at: h.accepted_at };
    });
  }

  /** Marks work on the pile as requested (shared by the tool and the page's "hand"). Runs inside a transaction. */
  private handOver(actor: string, item: Item, day: string | null, to: string | null, newId: (day: string | null, prefix?: string) => string, browser?: string): void {
    if (item.kind !== "task" || item.state !== "planned")
      throw new BoardError("FORBIDDEN", "Only work on the pile (kind task, state planned) can be handed over");
    const prior = this.loadHandoff(item.item_id);
    if (prior !== null && prior.state !== "completed") throw new BoardError("HANDOFF_CONFLICT", "This work is handed over already");
    this.checkScope(item.project, to);
    const request = newId(day, "REQ-");
    const now = Date.now();
    this.sql.exec(
      "UPDATE board_items SET handoff_state='requested',handoff_request=?,handoff_at=?,handoff_actor=NULL,handoff_accepted_at=NULL,handoff_to=?,handoff_by=?,handoff_to_by=?,handoff_title=?,handoff_generation=?,handoff_heartbeat_at=NULL,handoff_lease_until=NULL,handoff_versions=NULL,handoff_result_ref=NULL,handoff_result_commit=NULL,handoff_phase=NULL,handoff_phase_at=NULL,handoff_declined_at=NULL,handoff_verify_via=NULL,handoff_route_revision=COALESCE(handoff_route_revision,0)+1 WHERE item_id=?",
      request, now, to, actor, to === null ? null : actor, item.title, nextGeneration(this.loadGeneration(item.item_id)), item.item_id,
    );
    this.insertEvent(item.item_id, now, actor, "note", handedText(request, to) + (browser ? " [web/" + browser + "]" : ""), null, "requested");
  }

  /** Withdraws a request that nobody has taken yet, so the work is back on the pile. Runs inside a transaction. */
  private withdraw(actor: string, itemId: string, handoff: Record<string, unknown> | null, now: number): void {
    if (handoff === null || handoff.state !== "requested")
      throw new BoardError("HANDOFF_CONFLICT", "Only a request that nobody has taken yet can be taken back");
    this.clearHandoff(itemId);
    this.insertEvent(itemId, now, actor, "note", `taken back ${String(handoff.request_id)}`, null);
  }

  /** Changes the destination of an open request; false when it already had that one. Runs inside a transaction. */
  private reroute(actor: string, itemId: string, handoff: Record<string, unknown> | null, to: string | null, now: number, explicitChat = false): boolean {
    if (handoff === null || handoff.state !== "requested")
      throw new BoardError("HANDOFF_CONFLICT", "Only a request that nobody has taken yet can be routed");
    if (handoff.to === to) return false;
    if (MUSE_CHAT_ID.test(itemId) && !explicitChat)
      throw new BoardError("FORBIDDEN", "Change the MuseDev chat recipient explicitly from the original conversation");
    const item = this.loadItem(itemId);
    if (item !== null) this.checkScope(item.project, to);
    // Who chose is kept even when the choice is the board's: the dispatcher
    // then places the work as the owner's choice only when the owner chose.
    this.sql.exec("UPDATE board_items SET handoff_to=?,handoff_to_by=?,handoff_declined_at=NULL,handoff_verify_via=NULL,handoff_route_revision=COALESCE(handoff_route_revision,0)+1 WHERE item_id=?", to, actor, itemId);
    this.insertEvent(itemId, now, actor, "note", `routed ${String(handoff.request_id)} to ${to ?? "the board's choice"}`, null);
    return true;
  }

  /**
   * The `board_route_handoff` tool: a writer changes the destination of a
   * request that nobody has taken yet — the writer-side form of the page's
   * "route" (owner decision 2026-11-14: re-routing should not need the page).
   * Any writer may do it, including to itself; the event names who did.
   */
  routeForTool(actor: string, input: unknown): Record<string, unknown> {
    const obj = asObject(input);
    onlyKeys(obj, ["item_id", "to"]);
    const itemId = requiredStr(obj, "item_id");
    if (!has(obj, "to")) throw invalid("to is required (null lets the board choose)");
    const to = handoffTarget(obj);
    return this.tx(() => {
      const item = this.loadItem(itemId);
      if (item === null) throw new BoardError("NOT_FOUND", "No such item");
      const handoff = this.loadHandoff(itemId);
      const changed = this.reroute(actor, itemId, handoff, to, Date.now());
      return { ok: true, changed, item, handoff: this.loadHandoff(itemId) };
    });
  }

  /**
   * The `board_take_back_handoff` tool: a writer withdraws a request that
   * nobody has taken yet — the writer-side form of the page's "take back".
   * Any writer may do it; the event names who did.
   */
  takeBackForTool(actor: string, input: unknown): Record<string, unknown> {
    const obj = asObject(input);
    onlyKeys(obj, ["item_id", "request_id"]);
    const itemId = requiredStr(obj, "item_id");
    const request = optionalStr(obj, "request_id");
    return this.tx(() => {
      const item = this.loadItem(itemId);
      if (item === null) throw new BoardError("NOT_FOUND", "No such item");
      const handoff = this.loadHandoff(itemId);
      // With the request id, only that request is withdrawn (not a newer one on the same item).
      if (request !== null && handoff !== null && handoff.request_id !== request)
        throw new BoardError("HANDOFF_CONFLICT", "This request is not the open one: it was taken back or the id is another one");
      this.withdraw(actor, itemId, handoff, Date.now());
      return { ok: true, changed: true, item, handoff: this.loadHandoff(itemId) };
    });
  }

  reportIdentityWait(actor: string, input: unknown): Record<string, unknown> {
    const obj = asObject(input);
    onlyKeys(obj, ["item_id", "request_id", "route_revision", "reply_via"]);
    const id = requiredStr(obj, "item_id");
    const request = requiredStr(obj, "request_id");
    const via = requiredStr(obj, "reply_via");
    if (!nonNegativeInteger(obj.route_revision) || !["slack", "assignee_chat"].includes(via))
      throw invalid("A routing revision and a supported reply channel are required");
    this.sql.exec(
      "UPDATE board_items SET handoff_verify_via=? WHERE item_id=? AND handoff_request=? AND handoff_to=? AND COALESCE(handoff_route_revision,0)=? AND handoff_state='requested' AND handoff_declined_at IS NULL AND handoff_verify_via IS NOT ?",
      via, id, request, actor, obj.route_revision, via,
    );
    return { ok: true };
  }

  reportRequesterDeclined(actor: string, input: unknown): Record<string, unknown> {
    const obj = asObject(input);
    onlyKeys(obj, ["item_id", "request_id", "to_set_by"]);
    const id = requiredStr(obj, "item_id");
    const request = requiredStr(obj, "request_id");
    const routedBy = requiredStr(obj, "to_set_by");
    // One fixed receipt, scoped to the exact pending request and routing decision.
    // Stale reports and retries have no effect and disclose no item information.
    this.sql.exec(
      "UPDATE board_items SET handoff_verify_via=NULL,handoff_declined_at=? WHERE item_id=? AND handoff_request=? AND handoff_to=? AND handoff_to_by=? AND handoff_state='requested' AND handoff_declined_at IS NULL",
      Date.now(), id, request, actor, routedBy,
    );
    return { ok: true };
  }

  /**
   * The `board_request_status` tool: where one request really is, read off the
   * item's handoff, the dispatcher's newest row and the item's linked events
   * (lifecycle.ts). Read-only: it writes nothing and starts nothing, so asking
   * for progress can never run the work twice.
   */
  requestStatus(input: unknown): Record<string, unknown> {
    const obj = asObject(input);
    onlyKeys(obj, ["item_id"]);
    const itemId = requiredStr(obj, "item_id");
    const item = this.loadItem(itemId);
    if (item === null) throw new BoardError("NOT_FOUND", "No such item");
    const handoff = this.loadHandoff(itemId) as LifecycleInput["handoff"];
    let dispatch: LifecycleInput["dispatch"] = null;
    if (handoff !== null && handoff.request_id !== null) {
      const rows = this.sql.exec(
        "SELECT at,status,session_id FROM dispatch_log WHERE request_id=? ORDER BY seq DESC", handoff.request_id,
      ).toArray() as Row[];
      if (rows.length)
        dispatch = {
          status: rows[0].status === null ? "started" : str(rows[0].status), at: num(rows[0].at),
          session_id: strOrNull(rows[0].session_id ?? null), attempts: rows.length,
        };
    }
    const refs = (this.sql.exec(
      "SELECT at,actor,ref FROM board_events WHERE item_id=? AND ref IS NOT NULL ORDER BY seq DESC LIMIT 10", itemId,
    ).toArray() as Row[]).map((r) => ({ at: num(r.at), actor: str(r.actor), ref: str(r.ref) }));
    const now = Date.now();
    const lifecycle = deriveLifecycle(
      { item: { item_id: item.item_id, state: item.state, updated_at: item.updated_at, updated_by: item.updated_by }, handoff, dispatch, refs },
      now,
    );
    const actor = handoff?.to;
    const poll = handoff?.state === "requested" && actor && actor !== "devin" && !UNTAKEN_TARGETS.has(actor) && handoff.requester_declined_at == null && !handoff.identity_reply_via
      ? this.pollFor(actor, item.project, now) : null;
    return { ok: true, item_id: itemId, request_id: handoff?.request_id ?? null, lifecycle, poll };
  }

  private pollFor(actor: string, project: string, now: number) {
    const last = this.sql.exec(
      "SELECT MAX(at) AS last FROM writer_poll WHERE actor=? AND project IN ('',?)", actor, project,
    ).one().last;
    return this.projectPoll(actor, last, now);
  }

  private projectPoll(actor: string, last: unknown, now: number) {
    return pollView(actor, typeof last === "number" ? last : null, this.pollCadences.get(actor), now);
  }

  /**
   * The `board_my_work` tool (#46 段 2, the read the patrols need before more
   * of them are added, Q10): only what concerns the calling writer — work
   * handed to it that waits to be taken, its own runs (accepted or unknown),
   * and how many conversation turns wait for it — plus whether the owner
   * stopped everything. Uses the handoff_state index instead of reading
   * every item and its latest event as board_list does.
   */
  interactiveWork(actor: string, project: string): Record<string, unknown> {
    if (this.statusOnlyFor(project)) throw new BoardError("FORBIDDEN", "Project requires status-only reporting");
    this.checkScope(project, actor);
    const work = this.myWork(actor, { project }, true);
    const available = work.paused ? [] : this.sql.exec(
      "SELECT item_id,title,revision FROM board_items WHERE project=? AND kind='task' AND state='planned' AND handoff_state IS NULL ORDER BY created_at,item_id LIMIT 200", project,
    ).toArray();
    return { ...work, actor, project, available };
  }

  interactiveRun(tool: string, actor: string, project: string, args: Record<string, unknown>, attemptHash: string,
    newId: (day: string | null, prefix?: string) => string): Record<string, unknown> {
    const itemId = requiredStr(args, "item_id");
    return this.tx(() => {
      const item = this.loadItem(itemId);
      if (!item || item.project !== project || this.statusOnlyFor(project))
        throw new BoardError("NOT_FOUND", "No eligible card");
      this.checkScope(project, actor);
      const handoff = this.loadHandoff(itemId);
      const isClaim = tool === "board_claim_item" || tool === "board_accept_handoff";
      const saved = this.sql.exec("SELECT actor,request_id,attempt_hash FROM interactive_claims WHERE item_id=?", itemId).toArray()[0];
      const owns = !!saved && !!handoff && saved.actor === actor && saved.request_id === handoff.request_id && saved.attempt_hash === attemptHash;
      if (!isClaim) {
        if (!owns) throw new BoardError("FORBIDDEN", "This conversation does not own the run");
        switch (tool) {
          case "board_heartbeat_handoff": return this.heartbeatHandoff(actor, args, true);
          case "board_progress_handoff": return this.progressHandoff(actor, args, true);
          case "board_complete_handoff": return this.completeHandoff(actor, args, true);
          default: throw new BoardError("FORBIDDEN", "Unknown interactive operation");
        }
      }
      this.refuseWhilePaused();
      if (handoff && handoff.to !== actor)
        throw new BoardError("HANDOFF_CONFLICT", `Card is ${handoff.state}; destination: ${handoff.to ?? "awaiting routing"}`);
      if (handoff && (args.request_id !== undefined && args.request_id !== handoff.request_id))
        throw new BoardError("HANDOFF_CONFLICT", "Different request");
      if (handoff?.state === "accepted" || handoff?.state === "completed") {
        if (!owns) throw new BoardError("HANDOFF_CONFLICT", `Card is ${handoff.state} with ${actor} in another conversation`);
        if (handoff.state === "accepted") this.checkRun(itemId, actor, String(handoff.request_id), Number(handoff.generation), true);
        return { ok: true, changed: false, item: withoutParent(item), handoff };
      }
      if (item.kind !== "task" || item.state !== "planned" || (handoff && handoff.state !== "requested"))
        throw new BoardError("HANDOFF_CONFLICT", "Card is not available");
      if (handoff ? args.request_id !== handoff.request_id : args.request_id !== undefined || tool === "board_accept_handoff")
        throw new BoardError("HANDOFF_CONFLICT", "Read the current assignment first");
      if (!handoff) this.handOver(actor, item, null, actor, newId);
      const request = (handoff ?? this.loadHandoff(itemId))!.request_id;
      const result = this.acceptHandoff(actor, { ...args, request_id: request }, true);
      this.sql.exec("INSERT OR REPLACE INTO interactive_claims(item_id,request_id,actor,attempt_hash) VALUES(?,?,?,?)",
        itemId, String(request), actor, attemptHash);
      return result;
    });
  }

  myWork(actor: string, input: unknown, restricted = false): Record<string, unknown> {
    const obj = asObject(input);
    onlyKeys(obj, ["project"]);
    const project = optionalStr(obj, "project");
    const pause = this.pauseState();
    const rows = this.sql.exec(
      `SELECT ${ITEM_COLUMNS.join(",")},${HANDOFF_COLUMNS.join(",")} FROM board_items
       WHERE handoff_state IN ('requested','accepted','unknown')
         AND ((handoff_state='requested' AND handoff_to=?) OR (handoff_state<>'requested' AND handoff_actor=?))
         AND (? IS NULL OR handoff_to=?)
         AND (? IS NULL OR project=?)
       ORDER BY handoff_at, item_id LIMIT 200`,
      actor, actor, restricted ? actor : null, actor, project, project,
    ).toArray() as Row[];
    const sees = this.seesLocalProjects(actor);
    const items = rows.filter((r) => sees || !this.projectIsLocal(str(r.project))).map((r) => {
      const item = rowItem(r);
      return { ...(restricted ? withoutParent(item) : item), handoff: this.handoffOf(r) };
    });
    const turns = isChatTarget(actor) && !pause.paused
      ? num((this.sql.exec(
        "SELECT COUNT(*) AS n FROM chat_messages WHERE role='owner' AND status='waiting' AND to_target=?", actor,
      ).one() as Row).n)
      : 0;
    const result = restricted ? { ok: true, paused: pause.paused, items }
      : { ok: true, paused: pause.paused, items, chat_turns: turns, scopes: sees ? this.projectScopes() : {} };
    if (!pause.paused) {
      try {
        // No arbitrary project names in storage: a scoped read only records an existing project, or the
        // fixed NO_PROJECT_POLL (a PC that takes work without a project says so with it, #70).
        this.sql.exec(
          `INSERT INTO writer_poll(actor,project,at)
           SELECT ?,?,? WHERE ?='' OR ?=? OR EXISTS (SELECT 1 FROM board_items WHERE project=?)
           ON CONFLICT(actor,project) DO UPDATE SET at=MAX(writer_poll.at,excluded.at)`,
          actor, project ?? "", Date.now(), project ?? "", project ?? "", NO_PROJECT_POLL, project ?? "",
        );
      } catch { /* Don't lose a valid queue read if the observation can't be stored. */ }
    }
    return result;
  }

  /** The `board_list` tool: arguments `project` and `since_seq`. A writer off the owner's PC
   * does not get the cards and events of a 手元だけ project (seesLocalProjects). */
  listForTool(input: unknown, actor = "page:owner"): Record<string, unknown> {
    const obj = asObject(input);
    onlyKeys(obj, ["project", "since_seq"]);
    const project = optionalStr(obj, "project");
    let since = 0;
    if (has(obj, "since_seq")) {
      if (!nonNegativeInteger(obj.since_seq)) throw invalid("since_seq must be a non-negative integer");
      since = obj.since_seq;
    }
    const data = this.list(project, since, LIST_EVENT_LIMIT, false);
    if (this.seesLocalProjects(actor) || Object.keys(this.projectScopes()).length === 0) return data;
    const shown = (p: unknown) => !this.projectIsLocal(str(p as SqlStorageValue));
    return {
      ...data,
      items: (data.items as { project: string }[]).filter((i) => shown(i.project)),
      events: (data.events as { project: string }[]).filter((e) => shown(e.project)),
    };
  }

  /** The data of the page. `can_write` tells the page that this board takes
   * the owner's own writes (`ownerWrite`); the Rust board does not send it. */
  pageData(devinReady = false, since: string | null = null): Record<string, unknown> {
    const now = Date.now();
    const { epoch, version } = this.sql.exec("SELECT epoch,version FROM page_revision WHERE id=1").one();
    const revision = `${epoch}.${version}`;
    const route = this.routeOrder();
    // Live also on unchanged snapshots: a patrol and its expiry aren't item mutations.
    const polls = this.sql.exec(
      `SELECT DISTINCT i.handoff_to AS actor,i.project,g.at AS global_at,p.at AS project_at
       FROM board_items i
       LEFT JOIN writer_poll g ON g.actor=i.handoff_to AND g.project=''
       LEFT JOIN writer_poll p ON p.actor=i.handoff_to AND p.project=i.project
       WHERE i.handoff_state='requested' AND i.handoff_to IS NOT NULL
         AND i.handoff_to NOT IN ('owner','hold','devin') AND i.handoff_declined_at IS NULL AND i.handoff_verify_via IS NULL
       ORDER BY i.handoff_to,i.project`,
    ).toArray() as Row[];
    const poll_by_queue = Object.fromEntries(polls.map((r) => {
      const actor = str(r.actor);
      const readings = [r.global_at, r.project_at].filter((v): v is number => typeof v === "number");
      return [JSON.stringify([actor, str(r.project)]),
        this.projectPoll(actor, readings.length ? Math.max(...readings) : null, now)];
    }));
    // ci_owner: whose repositories 自動テストが落ちたら watches (null: the page does not offer it).
    // local_takes: what each writer on the owner's PC takes, for the chat page before a conversation exists (#70).
    const live = { revision, history_epoch: epoch, generated_at: now, can_write: true, poll_by_queue,
      route: this.routeView(route, devinReady, now), paused: this.pauseState(), scopes: route.scopes, ci_owner: this.ciOwner,
      local_takes: this.localTakes() };
    if (since === revision) return { ok: true, unchanged: true, ...live };
    const data = this.list(null, 0, PAGE_EVENT_LIMIT, true);
    // A run reports its result as a note and then closes the item, so the
    // item's last event is the state change and the result is just before
    // it. For such items the page also gets the newest event that is not a
    // state change (last_note), to show the result on the card. Writers'
    // board_list is unchanged.
    const pageItems = data.items as (Record<string, unknown> & { item_id: string; last_event: { kind: string } | null })[];
    const needingPreviousEvent = pageItems.filter(item => item.last_event?.kind === "state_change").map(item => item.item_id);
    const notes = new Map<string, Record<string, unknown>>();
    // Look backwards through the (item_id, seq) index only for cards that
    // display a previous event. One bound array also works on large boards.
    for (const r of this.sql.exec(
      `SELECT e.seq,e.item_id,e.at,e.actor,e.kind,e.text,e.ref
       FROM json_each(?) AS wanted
       JOIN board_events e ON e.seq=(
         SELECT seq FROM board_events WHERE item_id=wanted.value AND kind<>'state_change'
         ORDER BY seq DESC LIMIT 1
       )`, JSON.stringify(needingPreviousEvent),
    ).toArray() as Row[]) {
      notes.set(str(r.item_id), { seq: num(r.seq), at: num(r.at), actor: str(r.actor), kind: str(r.kind), text: str(r.text), ref: strOrNull(r.ref) });
    }
    const chats = this.chatSummary();
    const routines = new Map<string, Record<string, unknown>>();
    for (const r of this.sql.exec("SELECT r.*,i.state AS item_state FROM routines r JOIN board_items i ON i.item_id=r.item_id").toArray() as Row[])
      routines.set(str(r.item_id), routineOf(r, now));
    const items = pageItems.map((item) => {
      const note = notes.get(item.item_id);
      const withNote = note ? { ...item, last_note: note } : item;
      const chat = chats.get(item.item_id);
      const withChat = chat ? { ...withNote, chat } : withNote;
      const routine = routines.get(item.item_id);
      return routine ? { ...withChat, routine } : withChat;
    });
    return { ...data, items, ...live };
  }

  /** A bounded slice of the append-only history up to the page's observed
   * head. Never send free-form note text, actors or refs into the timeline. */
  activity(after: number, through: number): Record<string, unknown> {
    const { epoch } = this.sql.exec("SELECT epoch FROM page_revision WHERE id=1").one();
    const rows = this.sql.exec(
      `SELECT seq,item_id,at,kind,milestone,
        CASE WHEN kind='state_change' THEN substr(text,1,48) END AS transition
       FROM board_events WHERE seq>? AND seq<=? ORDER BY seq LIMIT 500`, after, through,
    ).toArray() as Row[];
    const events = rows.map(r => {
      const change = /^(planned|in_progress|waiting|done|stopped) -> (planned|in_progress|waiting|done|stopped)(?: |$)/.exec(String(r.transition));
      return { seq: r.seq, item_id: r.item_id, at: r.at, kind: r.milestone ?? r.kind,
        ...(change ? { from: change[1], to: change[2] } : {}) };
    });
    return { ok: true, history_epoch: epoch, events };
  }

  /**
   * What the signed-in owner may do from the page, and nothing else:
   *   {op:"add", project, title, parent_id?, day?}   put a piece of work on the
   *     pile (kind task, state planned; the board makes the id, `day` is the
   *     page's calendar day for that id);
   *   {op:"attach", item_id, parent_id, expected_revision}   put a piece of
   *     work under another item, or under nothing (parent_id null);
   *   {op:"move", item_id, direction:"up"|"down"}   change the order of the
   *     pile (planned work of one project under one parent). The order is the
   *     owner's: it does not touch an item's revision or `updated_by`.
   *   {op:"mark_unknown"|"release"|"resume", item_id, request_id}   the
   *     owner's recovery for a run whose outcome is unknown (see above).
   *   {op:"hand", item_id, day?, to?}   ask for a piece of work on the pile to
   *     be done: it gets a request id and waits for one writer to take it
   *     (`acceptHandoff`); `to` is its destination (HANDOFF_TARGETS, absent or
   *     null = the board chooses). {op:"route", item_id, to} changes the
   *     destination of a request that nobody has taken yet (a request on
   *     `hold` gets one this way). {op:"take_back", item_id} withdraws a
   *     request that nobody has taken yet.
   *   {op:"order", order:[...]}   the order "おまかせ" goes down: distinct
   *     destinations from route.ts ORDERABLE, first first. Left out = not used.
   *   {op:"continue", item_id, day?, to?}   hand over the continuation of a
   *     session that stopped (item_id is its `session/<number>` item): a new
   *     piece of work "<item_id> の続き" under it, handed over at once. One
   *     open continuation per session.
   * Titles, states and plans stay with the writers that own them.
   */
  ownerWrite(actor: string, input: unknown, newId: (day: string | null, prefix?: string) => string, browser = "unknown"): Record<string, unknown> {
    const obj = asObject(input);
    const op = requiredStr(obj, "op");
    if (op === "review_done") {
      onlyKeys(obj, ["op", "item_id", "request_id", "generation", "expected_revision", "evidence", "stopped_confirmed"]);
      const { itemId, request, generation } = this.fenced(obj);
      const evidence = requiredStr(obj, "evidence").trim();
      if (!validLine(evidence, 1500, true) || !evidence || obj.stopped_confirmed !== true || !nonNegativeInteger(obj.expected_revision))
        throw invalid("Review needs the observed revision, confirmation that the worker stopped, and a description of the checked evidence");
      return this.tx(() => {
        const item = this.loadItem(itemId);
        if (!item) throw new BoardError("NOT_FOUND", "No such item");
        const handoff = this.loadHandoff(itemId);
        if (item.kind !== "task" || this.statusOnlyFor(item.project)) throw new BoardError("FORBIDDEN", "This item does not support artifact review");
        if (!handoff || handoff.request_id !== request || handoff.generation !== generation)
          throw new BoardError("HANDOFF_CONFLICT", "The request or its generation has changed");
        if (item.state === "done" && handoff.state === "completed" && handoff.phase === "検収済み")
          return { ok: true, changed: false, item, handoff };
        if (item.revision !== obj.expected_revision) throw new BoardError("REVISION_CONFLICT", "The reviewed item has changed");
        const held = (item.state === "stopped" && handoff.state === "completed")
          || (item.state === "waiting" && (handoff.state === "accepted" || handoff.state === "unknown"));
        if (!held || handoff.phase !== "成果検収待ち")
          throw new BoardError("HANDOFF_CONFLICT", "The run has not reported an artifact awaiting review");
        const now = Date.now();
        this.sql.exec("UPDATE board_items SET handoff_state='completed',handoff_lease_until=NULL,handoff_phase='検収済み',handoff_phase_at=? WHERE item_id=?", now, itemId);
        if (handoff.state !== "completed") {
          this.settleSenderReceipt(itemId, request, generation, String(handoff.accepted_by), "done", evidence, now);
        }
        this.insertEvent(itemId, now, actor, "note", `成果検収（${request} / ${generation}）：${evidence}`, null);
        const changed = this.upsertItem(actor, { item_id: itemId, state: "done" }, true);
        return { ...changed, handoff: this.loadHandoff(itemId) };
      });
    }
    // The owner's recovery path from the page, for a run whose outcome is
    // unknown: {op:"mark_unknown", item_id, request_id} quarantines an
    // accepted run whose lease expired; then {op:"release", item_id,
    // request_id} (the owner confirming the old run has stopped) puts the
    // work back on the pile, or {op:"resume", item_id, request_id} (the
    // owner confirming it is still working) resumes the same run. Release
    // also returns the item to planned, as the writer-side release does.
    if (op === "mark_unknown" || op === "release" || op === "resume") {
      onlyKeys(obj, ["op", "item_id", "request_id"]);
      const itemId = requiredStr(obj, "item_id");
      const request = requiredStr(obj, "request_id");
      const now = Date.now();
      return this.tx(() => {
        const item = this.loadItem(itemId);
        if (item === null) throw new BoardError("NOT_FOUND", "No such item");
        if (op === "mark_unknown") this.markUnknown(actor, itemId, request, now);
        else if (op === "resume") this.resumeUnknown(actor, itemId, request, now, true);
        else {
          this.releaseUnknown(actor, itemId, request, now);
          // Back on the pile in the same transaction as the release itself.
          if (item.state === "in_progress") this.upsertItem(actor, { item_id: itemId, state: "planned" }, true);
        }
        return { ok: true, changed: true, item: this.loadItem(itemId), handoff: this.loadHandoff(itemId) };
      });
    }
    if (op === "hand" || op === "take_back" || op === "route") {
      onlyKeys(obj, op === "hand" ? ["op", "item_id", "day", "to"] : op === "route" ? ["op", "item_id", "to"] : ["op", "item_id"]);
      const itemId = requiredStr(obj, "item_id");
      const day = op === "hand" ? optionalStr(obj, "day") : null;
      if (op === "route" && !has(obj, "to")) throw invalid("to is required (null lets the board choose)");
      const to = op === "take_back" ? null : handoffTarget(obj);
      return this.tx(() => {
        const item = this.loadItem(itemId);
        if (item === null) throw new BoardError("NOT_FOUND", "No such item");
        const handoff = this.loadHandoff(itemId);
        const now = Date.now();
        // The owner's hand or route to the PC: a project not on its list is refused with the reason (2026-12-05).
        if (op !== "take_back" && !(op === "route" && handoff?.to === to)) this.checkLocalTakes(item.project, to);
        if (op === "hand") {
          this.handOver(actor, item, day, to, newId, browser);
        } else if (op === "route") {
          if (!this.reroute(actor, itemId, handoff, to, now)) return { ok: true, changed: false, item, handoff };
        } else {
          this.withdraw(actor, itemId, handoff, now);
        }
        return { ok: true, changed: true, item, handoff: this.loadHandoff(itemId) };
      });
    }
    if (op === "chat_start_muse") {
      if (actor !== "page:owner") throw new BoardError("FORBIDDEN", "Only the owner may start this chat");
      onlyKeys(obj, ["op", "submission_id", "project", "title", "day", "new_repository"]);
      const itemId = "chat-muse/" + requiredStr(obj, "submission_id");
      if (!MUSE_CHAT_ID.test(itemId)) throw invalid("submission_id must be a v4 UUID");
      const project = requiredStr(obj, "project");
      const title = requiredStr(obj, "title");
      const day = optionalStr(obj, "day");
      if (!validLine(title, 200, false)) throw invalid("title must be 1 to 200 characters on one line");
      return this.tx(() => {
        const existing = this.loadItem(itemId);
        if (existing !== null) {
          const h = this.loadHandoff(itemId);
          if ((existing.updated_by !== actor && h?.requested_by !== actor) ||
              existing.project !== project || (h?.title ?? existing.title) !== title)
            throw new BoardError("HANDOFF_CONFLICT", "This submission identifier was already used");
          // Never create a new handoff on retry, even if the prior one was taken back.
          return { ok: true, changed: false, item: existing, handoff: h };
        }
        const registered = [...this.statusOnlyMap.keys()].find(name => name.toLowerCase() === project.toLowerCase());
        this.requireChatAllowed(registered ?? project);
        const local = Object.keys(this.projectScopes()).find(name => name.toLowerCase() === project.toLowerCase());
        this.checkScope(local ?? project, MUSE_DEV);
        const known = num((this.sql.exec("SELECT COUNT(*) AS n FROM board_items WHERE project=?", project).one() as Row).n);
        if (known === 0 && project !== CHAT_PROJECT &&
            !(obj.new_repository === true && /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/.test(project)))
          throw new BoardError("NOT_FOUND", "No such project");
        const { item } = this.upsertItem(actor, { item_id: itemId, project, kind: "task", title, state: "planned", expected_revision: 0 });
        this.handOver(actor, item, day, MUSE_DEV, newId, browser);
        return { ok: true, changed: true, item, handoff: this.loadHandoff(itemId) };
      });
    }
    if (op === "chat_reroute_muse") {
      if (actor !== "page:owner") throw new BoardError("FORBIDDEN", "Only the owner may change this chat recipient");
      onlyKeys(obj, ["op", "item_id", "request_id", "to"]);
      const itemId = requiredStr(obj, "item_id");
      const request = requiredStr(obj, "request_id");
      const to = requiredStr(obj, "to");
      // The owner's PC is a conversation partner, not a replacement for MuseDev's request (as before 2026-12-06).
      if (!MUSE_CHAT_ID.test(itemId) || !isChatTarget(to) || isLocalTarget(to))
        throw invalid("Select a specific supported replacement for the MuseDev chat");
      return this.tx(() => {
        const item = this.loadItem(itemId);
        const h = this.loadHandoff(itemId);
        if (item === null || h?.state !== "requested" || h.request_id !== request || h.to !== MUSE_DEV)
          throw new BoardError("HANDOFF_CONFLICT", "The requested MuseDev chat has changed or has already been accepted");
        this.requireChatAllowed(item.project);
        this.reroute(actor, itemId, h, to, Date.now(), true);
        return { ok: true, changed: true, item, handoff: this.loadHandoff(itemId) };
      });
    }
    if (op === "local_list_add") {
      // {op:"local_list_add", repo, day}: the owner asks the PC to add a GitHub repository to its list
      // (board.json repos), 2026-12-05. A card in LOCAL_LIST_PROJECT handed to local-claude; the PC's
      // worker finds or clones the repository and adds it. "name" alone is the owner's own account.
      // A repository of another account (a company's) makes its project 手元だけ at once.
      if (actor !== "page:owner") throw new BoardError("FORBIDDEN", "Only the owner may add a repository to the PC's list");
      onlyKeys(obj, ["op", "repo", "day"]);
      const raw = requiredStr(obj, "repo").trim();
      const repo = raw.includes("/") ? raw : this.ciOwner ? `${this.ciOwner}/${raw}` : "";
      const m = GITHUB_REPO.exec(repo);
      if (!m || m[2] === "." || m[2] === ".." || m[2].endsWith(".git")) throw invalid("repo must be owner/name of a GitHub repository (or name of the owner's own)");
      const day = optionalStr(obj, "day");
      const title = LOCAL_LIST_TITLE + repo;
      return this.tx(() => {
        const open = this.sql.exec(
          "SELECT item_id FROM board_items WHERE project=? AND title=? AND handoff_state IN ('requested','accepted') LIMIT 1", LOCAL_LIST_PROJECT, title,
        ).toArray() as Row[];
        if (open.length) {
          const item = this.loadItem(str(open[0].item_id));
          return { ok: true, changed: false, item, handoff: item ? this.loadHandoff(item.item_id) : null };
        }
        const scopes: Record<string, string> = { ...this.projectScopes(), [LOCAL_LIST_PROJECT]: "local" };
        const company = this.ciOwner === null || m[1].toLowerCase() !== this.ciOwner.toLowerCase();
        if (company) scopes[m[2]] = "local";
        this.putSetting("project_scopes", scopes, actor);
        const made = this.upsertItem(actor, { item_id: newId(day), project: LOCAL_LIST_PROJECT, kind: "task", title, state: "planned", expected_revision: 0 });
        this.handOver(actor, made.item, day, "local-claude", newId, browser);
        return { ok: true, changed: true, item: made.item, handoff: this.loadHandoff(made.item.item_id), project: m[2], local_only: company };
      });
    }
    if (op === "chat_proposal") {
      // {op:"chat_proposal", item_id, seq, day}: the owner's tap on a worker's proposal (2026-12-05).
      // A card in the conversation's project, handed to the proposed worker as the owner hands work.
      if (actor !== "page:owner") throw new BoardError("FORBIDDEN", "Only the owner may send a proposed request");
      onlyKeys(obj, ["op", "item_id", "seq", "day"]);
      const itemId = requiredStr(obj, "item_id");
      if (!nonNegativeInteger(obj.seq)) throw invalid("seq must be the answer's number");
      const seq = obj.seq as number;
      const day = optionalStr(obj, "day");
      return this.tx(() => {
        const item = this.loadItem(itemId);
        if (item === null) throw new BoardError("NOT_FOUND", "No such item");
        const rows = this.sql.exec("SELECT role,proposal FROM chat_messages WHERE seq=? AND item_id=?", seq, itemId).toArray() as Row[];
        if (!rows.length || rows[0].role !== "agent" || !rows[0].proposal) throw new BoardError("NOT_FOUND", "No proposal on this answer");
        const proposal = JSON.parse(str(rows[0].proposal)) as Proposal;
        // Sent once: a second tap shows the card that was made.
        if (proposal.accepted_item) {
          const made = this.loadItem(proposal.accepted_item);
          return { ok: true, changed: false, item: made, handoff: made ? this.loadHandoff(made.item_id) : null };
        }
        this.checkLocalTakes(item.project, proposal.to);
        const made = this.upsertItem(actor, { item_id: newId(day), project: item.project, kind: "task", title: proposal.title, state: "planned", expected_revision: 0 });
        const now = Date.now();
        const from = `元の会話: ${this.chatOrigin ?? ""}/chat#${encodeURIComponent(itemId)}`;
        this.insertEvent(made.item.item_id, now, actor, "note", [proposal.body, from].filter(Boolean).join("\n\n"), null);
        this.handOver(actor, made.item, day, proposal.to, newId, browser);
        this.sql.exec("UPDATE chat_messages SET proposal=? WHERE seq=?", JSON.stringify({ ...proposal, accepted_item: made.item.item_id, accepted_at: now }), seq);
        return { ok: true, changed: true, item: made.item, handoff: this.loadHandoff(made.item.item_id) };
      });
    }
    if (op === "chat_project") {
      // {op:"chat_project", item_id, project, new_repository?}: move a conversation to another
      // project (repository) between turns; its next turn runs there (2026-12-05).
      if (actor !== "page:owner") throw new BoardError("FORBIDDEN", "Only the owner may move a conversation");
      onlyKeys(obj, ["op", "item_id", "project", "new_repository"]);
      const itemId = requiredStr(obj, "item_id");
      const project = requiredStr(obj, "project");
      const newRepository = obj.new_repository === true;
      if (has(obj, "new_repository") && (!newRepository || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/.test(project)))
        throw invalid("Invalid repository name");
      return this.tx(() => {
        const item = this.loadItem(itemId);
        if (item === null) throw new BoardError("NOT_FOUND", "No such item");
        if (item.kind !== "task" || MUSE_CHAT_ID.test(itemId)) throw new BoardError("FORBIDDEN", "This conversation's project cannot be changed here");
        const open = num((this.sql.exec(
          "SELECT COUNT(*) AS n FROM chat_messages WHERE item_id=? AND status IN ('waiting','taken')", itemId,
        ).one() as Row).n);
        if (open > 0) throw new BoardError("HANDOFF_CONFLICT", "The last message has not been answered yet");
        const known = num((this.sql.exec("SELECT COUNT(*) AS n FROM board_items WHERE project=?", project).one() as Row).n);
        if (known === 0 && project !== CHAT_PROJECT && !newRepository) throw new BoardError("NOT_FOUND", "No such project");
        const registered = [...this.statusOnlyMap.keys()].find(name => name.toLowerCase() === project.toLowerCase());
        this.requireChatAllowed(registered ?? project);
        // Into a 手元だけ project is fine (the PC talks it over from then on); out of one is not:
        // the conversation so far would go to the partners off the PC (2026-12-06).
        if (this.projectIsLocal(item.project) && !this.projectIsLocal(project))
          throw new BoardError("FORBIDDEN", `Project ${item.project} is 手元だけ: its conversation does not move to a project talked over outside the PC`);
        // Not internal: a request that is still open keeps the work where it was handed over.
        return this.upsertItem(actor, { item_id: itemId, project });
      });
    }
    if (op === "chat_send") return this.chatSend(actor, obj, browser);
    if (op === "pause") {
      // {op:"pause", paused:true|false}: 全部止める / 再開 (see pauseState).
      onlyKeys(obj, ["op", "paused"]);
      if (typeof obj.paused !== "boolean") throw invalid("paused must be true or false");
      const before = this.pauseState().paused;
      if (before === obj.paused) return { ok: true, changed: false, paused: this.pauseState() };
      this.putSetting("paused", obj.paused, actor);
      return { ok: true, changed: true, paused: this.pauseState() };
    }
    if (op === "scope") {
      // {op:"scope", project, scope:"local"|"any"}: 手元だけ / どこでもよい (see projectScopes).
      // Marking a project 手元だけ sends its open requests that point outside
      // the range back to the board's choice, which then stays within it.
      onlyKeys(obj, ["op", "project", "scope"]);
      const project = requiredStr(obj, "project");
      const scope = requiredStr(obj, "scope");
      if (scope !== "local" && scope !== "any") throw invalid("scope must be local or any");
      return this.tx(() => {
        const known = num((this.sql.exec("SELECT COUNT(*) AS n FROM board_items WHERE project=?", project).one() as Row).n);
        if (known === 0) throw new BoardError("NOT_FOUND", "No such project");
        const scopes: Record<string, string> = { ...this.projectScopes() };
        if ((scopes[project] === "local") === (scope === "local")) return { ok: true, changed: false, scopes };
        if (scope === "local") scopes[project] = "local";
        else delete scopes[project];
        this.putSetting("project_scopes", scopes, actor);
        let rerouted = 0;
        if (scope === "local") {
          const now = Date.now();
          for (const r of this.sql.exec(
            "SELECT item_id,handoff_request,handoff_to FROM board_items WHERE project=? AND handoff_state='requested' AND handoff_to IS NOT NULL", project,
          ).toArray() as Row[]) {
            const to = str(r.handoff_to);
            if (UNTAKEN_TARGETS.has(to) || isLocalTarget(to) || MUSE_CHAT_ID.test(str(r.item_id))) continue;
            this.sql.exec("UPDATE board_items SET handoff_to=NULL,handoff_to_by=NULL,handoff_declined_at=NULL,handoff_verify_via=NULL,handoff_route_revision=COALESCE(handoff_route_revision,0)+1 WHERE item_id=?", str(r.item_id));
            this.insertEvent(str(r.item_id), now, actor, "note",
              `routed ${String(r.handoff_request)} to the board's choice: project ${project} became 手元だけ, and ${to} is outside it`, null);
            rerouted += 1;
          }
        }
        return { ok: true, changed: true, scopes: this.projectScopes(), rerouted };
      });
    }
    if (op === "order") {
      onlyKeys(obj, ["op", "order"]);
      const order = parseOrder(obj.order);
      if (order === null) throw invalid(`order must list distinct destinations from ${ORDERABLE.join(", ")}`);
      this.sql.exec(
        `INSERT INTO board_settings(key,value,updated_at,updated_by) VALUES('route_order',?,?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at,updated_by=excluded.updated_by`,
        JSON.stringify(order), Date.now(), actor,
      );
      return { ok: true, changed: true, route: this.routeOrder() };
    }
    if (op === "continue") {
      // {op:"continue", item_id, day?, to?}: a session on the owner's PC
      // stopped; hand its continuation to an AI. The board puts a piece of
      // work titled "<session item> の続き" under the session's item and
      // hands it over at once, exactly as "add" then "hand" would. Takers
      // read the session item from the title (picker/src/takeover.mjs); the
      // session's own item stays the session's (its writer keeps writing it).
      onlyKeys(obj, ["op", "item_id", "day", "to"]);
      const itemId = requiredStr(obj, "item_id");
      const day = optionalStr(obj, "day");
      const to = handoffTarget(obj);
      // One transaction from the checks to the hand-off: a refused hand-off
      // (the 手元だけ range, the event limit) leaves no item behind.
      return this.tx(() => {
        const session = this.loadItem(itemId);
        if (session === null) throw new BoardError("NOT_FOUND", "No such item");
        if (session.kind !== "task" || !SESSION_ITEM.test(itemId))
          throw new BoardError("FORBIDDEN", "Only the item of a session (session/<number>) can be continued");
        const open = num((this.sql.exec(
          "SELECT COUNT(*) AS n FROM board_items WHERE parent_id=? AND handoff_state IN ('requested','accepted','unknown')", itemId,
        ).one() as Row).n);
        if (open > 0) throw new BoardError("HANDOFF_CONFLICT", "A continuation of this session is handed over already");
        const created = this.upsertItem(actor, {
          item_id: newId(day), project: session.project, kind: "task", title: `${itemId} の続き`, state: "planned",
          parent_id: itemId, expected_revision: 0,
        });
        const workId = (created.item as Item).item_id;
        const work = this.loadItem(workId);
        if (work === null) throw new BoardError("NOT_FOUND", "No such item");
        this.handOver(actor, work, day, to, newId, browser);
        return { ok: true, changed: true, item: this.loadItem(workId), handoff: this.loadHandoff(workId) };
      });
    }
    if (op === "add") {
      onlyKeys(obj, ["op", "project", "title", "parent_id", "day", "new_repository", "repeat", "on", "to"]);
      const project = requiredStr(obj, "project");
      const title = requiredStr(obj, "title");
      const parentId = optionalStr(obj, "parent_id");
      // 繰り返す (routine.ts): {repeat: {days, time}, to?} makes the card a
      // reservation; each due slot puts a run under it (runRoutines).
      // 自動テストが落ちたら: {on: "ci_failure", to?} instead puts a run under
      // it for each failure the VPS patrol reports (ciFailure).
      const repeat = has(obj, "repeat") ? parseRepeat(obj.repeat) : null;
      const onFailure = has(obj, "on");
      if (onFailure && obj.on !== "ci_failure") throw invalid("on must be ci_failure");
      if (onFailure && repeat !== null) throw invalid("A routine is made by a repeat or by an event, not both");
      const reserved = repeat !== null || onFailure;
      if (!reserved && has(obj, "to")) throw invalid("to goes with repeat or on; a single piece of work is handed over with hand");
      if (reserved && has(obj, "new_repository")) throw invalid("A routine is made in a project on the board");
      let repo: string | null = null;
      if (onFailure) {
        if (this.ciOwner === null) throw new BoardError("FORBIDDEN", "No GitHub owner is set for test failures (BOARD_CI_OWNER)");
        if (!GITHUB_REPO_NAME.test(project)) throw invalid("The project's name is not a GitHub repository name");
        repo = `${this.ciOwner}/${project}`;
      }
      // The owner's chat can start work in a repository not yet on the board.
      // Ordinary board additions still refer to an existing project.
      const newRepository = obj.new_repository === true;
      if (has(obj, "new_repository")) {
        if (!newRepository || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/.test(project)) throw invalid("Invalid repository name");
        // Repository names on GitHub are case-insensitive. Honor the board's
        // registered spelling when checking whether this chat may be created.
        const registered = [...this.statusOnlyMap.keys()].find(name => name.toLowerCase() === project.toLowerCase());
        this.requireChatAllowed(registered ?? project);
      }
      const known = num((this.sql.exec("SELECT COUNT(*) AS n FROM board_items WHERE project=?", project).one() as Row).n);
      if (known === 0 && project !== CHAT_PROJECT && !newRepository) throw new BoardError("NOT_FOUND", "No such project");
      // The page's own calendar day, for the id only (see newBacklogId).
      const day = optionalStr(obj, "day");
      const args: Record<string, unknown> = { item_id: newId(day), project, kind: "task", title, state: "planned", expected_revision: 0 };
      if (parentId !== null) args.parent_id = parentId;
      if (!reserved) return this.upsertItem(actor, args);
      const to = handoffTarget(obj);
      this.checkScope(project, to);
      // The card of a running routine is in progress; folding it (close) ends the routine.
      return this.tx(() => {
        const made = this.upsertItem(actor, { ...args, state: "in_progress" });
        const now = Date.now();
        this.sql.exec(
          "INSERT INTO routines(item_id,project,title,days,minute,target,paused,ended,active_since,last_slot,last_run,updated_at,event,repo) VALUES(?,?,?,?,?,?,0,0,?,NULL,NULL,?,?,?)",
          made.item.item_id, made.item.project, made.item.title, repeat?.days ?? 0, repeat?.minute ?? 0, to, now, now,
          onFailure ? "ci_failure" : null, repo,
        );
        const view = repeat === null ? null : repeatView(repeat);
        const when = view === null ? `on each failed test run of ${repo}` : `weekdays ${view.days.join(",")} at ${view.time} Japan time`;
        this.insertEvent(made.item.item_id, now, actor, "note",
          `routine: ${when}, handed ${to === null ? "to the board's choice" : `to ${to}`}`, null);
        return { ...made, routine: this.routineView(made.item.item_id, now) };
      });
    }
    if (op === "routine") {
      // {op:"routine", item_id, paused}: 止める / 再開する a 繰り返す仕事.
      // Resuming starts from the next slot: slots missed while stopped are not made.
      onlyKeys(obj, ["op", "item_id", "paused"]);
      const itemId = requiredStr(obj, "item_id");
      if (typeof obj.paused !== "boolean") throw invalid("paused must be true or false");
      const paused = obj.paused;
      return this.tx(() => {
        const rows = this.sql.exec("SELECT paused,ended,event FROM routines WHERE item_id=?", itemId).toArray() as Row[];
        const item = this.loadItem(itemId);
        if (!rows.length || item === null) throw new BoardError("NOT_FOUND", "No such routine");
        if (num(rows[0].ended) === 1 || item.state === "done" || item.state === "stopped")
          throw new BoardError("FORBIDDEN", "The routine's card was folded: the routine has ended");
        const now = Date.now();
        if ((num(rows[0].paused) === 1) === paused) return { ok: true, changed: false, routine: this.routineView(itemId, now) };
        if (paused) this.sql.exec("UPDATE routines SET paused=1,updated_at=? WHERE item_id=?", now, itemId);
        else this.sql.exec("UPDATE routines SET paused=0,active_since=?,updated_at=? WHERE item_id=?", now, now, itemId);
        const resumed = rows[0].event === "ci_failure" ? "routine resumed from the next failed test run" : "routine resumed from its next slot";
        this.insertEvent(itemId, now, actor, "note", paused ? "routine paused" : resumed, null);
        return { ok: true, changed: true, routine: this.routineView(itemId, now) };
      });
    }
    if (op === "attach") {
      onlyKeys(obj, ["op", "item_id", "parent_id", "expected_revision"]);
      const itemId = requiredStr(obj, "item_id");
      if (!has(obj, "parent_id")) throw invalid("parent_id is required (null takes the work out from under its parent)");
      if (!has(obj, "expected_revision")) throw invalid("expected_revision is required");
      const item = this.loadItem(itemId);
      if (item === null) throw new BoardError("NOT_FOUND", "No such item");
      if (item.kind !== "task") throw new BoardError("FORBIDDEN", "Only work (kind task) can be moved from the page");
      return this.upsertItem(actor, { item_id: itemId, parent_id: obj.parent_id, expected_revision: obj.expected_revision });
    }
    if (op === "move") {
      onlyKeys(obj, ["op", "item_id", "direction"]);
      const itemId = requiredStr(obj, "item_id");
      const direction = requiredStr(obj, "direction");
      if (direction !== "up" && direction !== "down") throw invalid("direction must be up or down");
      return this.tx(() => {
        const item = this.loadItem(itemId);
        if (item === null) throw new BoardError("NOT_FOUND", "No such item");
        if (item.kind !== "task" || item.state !== "planned")
          throw new BoardError("FORBIDDEN", "Only work on the pile (kind task, state planned) can be reordered");
        // The pile this work is in: planned work of the same project under the same parent.
        const pile = (this.sql.exec(
          `SELECT item_id FROM board_items WHERE project=? AND kind='task' AND state='planned' AND parent_id IS ?
           ORDER BY (pile_rank IS NULL),pile_rank,created_at,item_id`,
          item.project, item.parent_id,
        ).toArray() as Row[]).map((r) => str(r.item_id));
        const at = pile.indexOf(itemId);
        const to = direction === "up" ? at - 1 : at + 1;
        if (to < 0 || to >= pile.length) return { ok: true, changed: false, order: pile };
        [pile[at], pile[to]] = [pile[to], pile[at]];
        pile.forEach((id, index) => this.sql.exec("UPDATE board_items SET pile_rank=? WHERE item_id=?", index + 1, id));
        return { ok: true, changed: true, order: pile };
      });
    }
    if (op === "close") {
      // {op:"close", item_id, outcome?, expected_revision}: 畳む — fold a
      // piece of work (kind task) shut, stopped or done. The same write
      // board_close_item makes for writers; only the kind is narrower here.
      // An open request is refused inside closeItem.
      onlyKeys(obj, ["op", "item_id", "outcome", "expected_revision"]);
      const closeArgs: Record<string, unknown> = { item_id: requiredStr(obj, "item_id") };
      const outcome = optionalStr(obj, "outcome");
      if (outcome !== null) closeArgs.outcome = outcome;
      if (has(obj, "expected_revision")) closeArgs.expected_revision = obj.expected_revision;
      const target = this.loadItem(String(closeArgs.item_id));
      if (target !== null && target.kind !== "task")
        throw new BoardError("FORBIDDEN", "Only work (kind task) can be closed from the page");
      return this.closeItem(actor, closeArgs);
    }
    throw invalid("op must be add, attach, move, hand, continue, route, take_back, order, chat_send, chat_proposal, chat_project, local_list_add, pause, scope, routine, mark_unknown, release, resume or close");
  }

  /** One routine as the page shows it (see routineOf), or null. */
  private routineView(itemId: string, now: number): Record<string, unknown> | null {
    const rows = this.sql.exec(
      "SELECT r.*,i.state AS item_state FROM routines r JOIN board_items i ON i.item_id=r.item_id WHERE r.item_id=?", itemId,
    ).toArray() as Row[];
    return rows.length ? routineOf(rows[0], now) : null;
  }

  /**
   * The cron's pass over 繰り返す仕事: for each running routine whose latest
   * slot is due and not spent yet, make that one run — never a backlog of
   * missed slots. The run is a piece of work under the routine's card, handed
   * over at once as the owner's page does for "continue", because the owner
   * reserved it on the page: `actor` is the page's writer name, so takers that
   * only run the owner's requests take it. A due slot is skipped, with a note
   * on the card, while everything is stopped (全部止める) or while the
   * previous run is still open.
   */
  runRoutines(actor: string, newId: (day: string | null, prefix?: string) => string, now = Date.now()): Record<string, unknown> {
    const rows = this.sql.exec(
      `SELECT r.*,i.state AS item_state FROM routines r JOIN board_items i ON i.item_id=r.item_id
       WHERE r.event IS NULL AND r.paused=0 AND r.ended=0 AND i.state NOT IN ('done','stopped')`,
    ).toArray() as Row[];
    let made = 0;
    let skipped = 0;
    for (const r of rows) {
      const slot = dueSlot(r, { days: num(r.days), minute: num(r.minute) }, now);
      if (slot === null) continue;
      if (this.runRoutineSlot(actor, str(r.item_id), slot, now, newId)) made++;
      else skipped++;
    }
    return { ok: true, made, skipped };
  }

  /** Makes (true) or skips (false) one due slot of one routine. Either way the slot is spent. */
  private runRoutineSlot(actor: string, itemId: string, slot: number, now: number, newId: (day: string | null, prefix?: string) => string): boolean {
    const label = slotLabel(slot);
    const spend = (text: string, run: string | null) => {
      this.sql.exec("UPDATE routines SET last_slot=?,last_run=COALESCE(?,last_run),updated_at=? WHERE item_id=?", slot, run, now, itemId);
      this.insertEvent(itemId, now, actor, "note", text, null);
    };
    try {
      return this.tx(() => {
        // The owner's reservation, never the card's current words (see ROUTINE_SCHEMA).
        const r = this.sql.exec("SELECT project,title,target,last_run FROM routines WHERE item_id=?", itemId).one() as Row;
        if (this.pauseState().paused) {
          spend(`routine run ${label} not made: everything is stopped (全部止める)`, null);
          return false;
        }
        const previous = r.last_run === null ? null : this.loadHandoff(str(r.last_run));
        if (previous !== null && OPEN_HANDOFF.includes(String(previous.state))) {
          spend(`routine run ${label} not made: the previous run ${String(previous.request_id)} is still open`, null);
          return false;
        }
        const suffix = `（${label} の回）`;
        const title = [...str(r.title)].slice(0, 200 - [...suffix].length).join("") + suffix;
        const day = slotDay(slot);
        const run = this.upsertItem(actor, {
          item_id: newId(day), project: str(r.project), kind: "task", title, state: "planned", parent_id: itemId, expected_revision: 0,
        }).item;
        const to = strOrNull(r.target);
        this.handOver(actor, run, day, to, newId);
        spend(`routine run ${label}: ${run.item_id} ${handedText(String(this.loadHandoff(run.item_id)?.request_id), to)}`, run.item_id);
        return true;
      });
    } catch (e) {
      // Refused (the board is full, the project became 手元だけ for this
      // destination, ...): the slot is spent with the reason, so the next
      // tick does not try the same slot again.
      if (!(e instanceof BoardError)) throw e;
      this.tx(() => spend(`routine run ${label} not made: ${e.code}`, null));
      return false;
    }
  }

  /** The repositories the VPS patrol looks at for failed test runs: those of
   * the running 自動テストが落ちたら routines, lowercase, at most CI_REPOS_MAX. */
  ciRepos(): Record<string, unknown> {
    const rows = this.sql.exec(
      `SELECT DISTINCT lower(r.repo) AS repo FROM routines r JOIN board_items i ON i.item_id=r.item_id
       WHERE r.event='ci_failure' AND r.paused=0 AND r.ended=0 AND i.state NOT IN ('done','stopped') ORDER BY 1 LIMIT ?`,
      CI_REPOS_MAX,
    ).toArray() as Row[];
    return { ok: true, paused: this.pauseState().paused, repos: rows.map((r) => str(r.repo)) };
  }

  /**
   * 自動テストが落ちたら (plan_iris-routine-bot C3): the VPS patrol reports a
   * failed GitHub Actions run on the default branch of a repository from
   * ciRepos. Each running routine of that repository answers it once
   * (routine_events): a run under the routine's card, handed over as the
   * owner as runRoutines does — the owner reserved it on the page.
   *
   * The report carries only the run's identity: repository, run id, attempt,
   * the run's page and when it finished. The words handed over are the
   * owner's (the routine's title, see ROUTINE_SCHEMA) and the run's page,
   * which must be exactly the run's address on GitHub, so the reporter cannot
   * put words of its own into an owner's request.
   *
   * Not made, with a note on the routine's card: the previous run is still
   * open (one note per open run), or the board refused (full, 手元だけ for the
   * destination, ...). A failure from before the routine was made or resumed
   * is passed over. While everything is stopped (全部止める) nothing is
   * recorded, so the patrol reports the failure again after the owner resumes.
   */
  ciFailure(actor: string, input: unknown, newId: (day: string | null, prefix?: string) => string, now = Date.now()): Record<string, unknown> {
    const obj = asObject(input);
    onlyKeys(obj, ["op", "repo", "run_id", "attempt", "url", "at"]);
    const repo = requiredStr(obj, "repo");
    const parts = repo.split("/");
    if (parts.length !== 2 || !GITHUB_OWNER.test(parts[0]) || !GITHUB_REPO_NAME.test(parts[1])) throw invalid("repo must be owner/name on GitHub");
    const runId = obj.run_id;
    if (typeof runId !== "number" || !Number.isSafeInteger(runId) || runId <= 0) throw invalid("run_id must be a positive whole number");
    const attempt = obj.attempt;
    if (typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 1 || attempt > 100) throw invalid("attempt must be 1 to 100");
    const url = requiredStr(obj, "url");
    if (url !== `https://github.com/${repo}/actions/runs/${runId}`) throw invalid("url must be the run's page on GitHub");
    const at = obj.at;
    if (typeof at !== "number" || !Number.isSafeInteger(at) || at <= 0 || at > now + CI_SKEW_MS) throw invalid("at must be when the run finished");
    if (this.pauseState().paused) return { ok: true, paused: true, made: 0 };
    // An older failure is never answered, so no record needs to be kept longer.
    if (at < now - CI_WINDOW_MS) return { ok: true, paused: false, made: 0 };
    this.tx(() => this.sql.exec("DELETE FROM routine_events WHERE at<?", now - CI_WINDOW_MS));
    const routines = this.sql.exec(
      `SELECT r.item_id FROM routines r JOIN board_items i ON i.item_id=r.item_id
       WHERE r.event='ci_failure' AND lower(r.repo)=lower(?) AND r.paused=0 AND r.ended=0 AND i.state NOT IN ('done','stopped')
       ORDER BY r.item_id`,
      repo,
    ).toArray() as Row[];
    const failure = { key: `${runId}:${attempt}`, runId, url, at };
    let made = 0;
    for (const r of routines) if (this.ciFailureFor(actor, str(r.item_id), failure, now, newId) === "made") made++;
    return { ok: true, paused: false, made };
  }

  /** One routine's answer to one reported failure (see ciFailure): made, open, before, seen or refused. */
  private ciFailureFor(
    actor: string, itemId: string, failure: { key: string; runId: number; url: string; at: number }, now: number,
    newId: (day: string | null, prefix?: string) => string,
  ): string {
    const answer = (outcome: string, note: string | null, run: string | null = null) => {
      this.sql.exec("INSERT INTO routine_events(item_id,event_key,outcome,at) VALUES(?,?,?,?)", itemId, failure.key, outcome, now);
      this.sql.exec("UPDATE routines SET last_run=COALESCE(?,last_run),updated_at=? WHERE item_id=?", run, now, itemId);
      if (note !== null) this.insertEvent(itemId, now, actor, "note", note, null);
      return outcome;
    };
    try {
      return this.tx(() => {
        if (this.sql.exec("SELECT 1 FROM routine_events WHERE item_id=? AND event_key=?", itemId, failure.key).toArray().length) return "seen";
        // The owner's reservation, never the card's current words (see ROUTINE_SCHEMA).
        const r = this.sql.exec("SELECT project,title,target,last_run,active_since FROM routines WHERE item_id=?", itemId).one() as Row;
        if (failure.at < num(r.active_since)) return answer("before", null);
        const previous = r.last_run === null ? null : this.loadHandoff(str(r.last_run));
        if (previous !== null && OPEN_HANDOFF.includes(String(previous.state))) {
          // One note while the same run is open: later failures only add to the
          // record. Rows are compared in the order they were written (rowid), not by
          // time, so two answers in the same millisecond still count in order.
          const made = this.sql.exec("SELECT MAX(rowid) AS n FROM routine_events WHERE item_id=? AND outcome='made'", itemId).one() as Row;
          const noted = this.sql.exec(
            "SELECT 1 FROM routine_events WHERE item_id=? AND outcome='open' AND rowid>? LIMIT 1", itemId, made.n === null ? 0 : num(made.n),
          ).toArray().length > 0;
          return answer("open", noted ? null : `failed test run ${failure.url} not handed over: the previous run ${String(previous.request_id)} is still open`);
        }
        const suffix = `（自動テスト ${failure.runId} の失敗）`;
        const title = [...str(r.title)].slice(0, 200 - [...suffix].length).join("") + suffix;
        const day = slotDay(now);
        const run = this.upsertItem(actor, {
          item_id: newId(day), project: str(r.project), kind: "task", title, source_ref: failure.url,
          state: "planned", parent_id: itemId, expected_revision: 0,
        }).item;
        const to = strOrNull(r.target);
        this.handOver(actor, run, day, to, newId);
        return answer("made", `failed test run ${failure.url}: ${run.item_id} ${handedText(String(this.loadHandoff(run.item_id)?.request_id), to)}`, run.item_id);
      });
    } catch (e) {
      // Refused (the board is full, the project became 手元だけ for this
      // destination, ...): answered with the reason, so the failure is not tried again.
      if (!(e instanceof BoardError)) throw e;
      return this.tx(() => answer("refused", `failed test run ${failure.url} not handed over: ${e.code}`));
    }
  }

  /** All items of the project (or of every project), each with its latest
   * event, and the events after `sinceSeq`: oldest first, or the newest ones
   * first when `newestFirst` is set. */
  list(project: string | null, sinceSeq: number, eventLimit: number, newestFirst: boolean): Record<string, unknown> {
    const itemCols = ITEM_COLUMNS.map((c) => `i.${c} AS i_${c}`).join(",");
    const handoffCols = HANDOFF_COLUMNS.map((c) => `i.${c} AS i_${c}`).join(",");
    const itemRows = this.sql.exec(
      `SELECT ${itemCols},i.pile_rank AS i_pile_rank,${handoffCols},e.seq AS e_seq,e.at AS e_at,e.actor AS e_actor,e.kind AS e_kind,e.text AS e_text,e.ref AS e_ref
       FROM board_items i
       LEFT JOIN board_events e ON e.seq=(SELECT MAX(seq) FROM board_events WHERE item_id=i.item_id)
       WHERE (? IS NULL OR i.project=?) ORDER BY i.project,
         (CASE WHEN i.kind='task' AND i.state='planned' THEN i.pile_rank END) IS NULL,
         (CASE WHEN i.kind='task' AND i.state='planned' THEN i.pile_rank END),
         i.created_at,i.item_id`,
      project, project,
    ).toArray() as Row[];
    const items = itemRows.map((r) => ({
      ...rowItem(r, "i_"),
      rank: r.i_pile_rank === null ? null : num(r.i_pile_rank),
      handoff: this.handoffOf(r, "i_"),
      last_event: r.e_seq === null
        ? null
        : { seq: num(r.e_seq), at: num(r.e_at), actor: str(r.e_actor), kind: str(r.e_kind), text: str(r.e_text), ref: strOrNull(r.e_ref) },
    }));
    const order = newestFirst ? "DESC" : "ASC";
    const eventRows = this.sql.exec(
      `SELECT e.seq,e.item_id,i.project,e.at,e.actor,e.kind,e.text,e.ref FROM board_events e
       JOIN board_items i ON i.item_id=e.item_id
       WHERE e.seq>? AND (? IS NULL OR i.project=?) ORDER BY e.seq ${order} LIMIT ?`,
      sinceSeq, project, project, eventLimit + 1,
    ).toArray() as Row[];
    const truncated = eventRows.length > eventLimit;
    const events = eventRows.slice(0, eventLimit).map((r) => ({
      seq: num(r.seq), item_id: str(r.item_id), project: str(r.project), at: num(r.at),
      actor: str(r.actor), kind: str(r.kind), text: str(r.text), ref: strOrNull(r.ref),
    }));
    const next = events.reduce((m, e) => Math.max(m, e.seq), sinceSeq);
    return {
      ok: true, items, events, events_truncated: truncated, next_since_seq: next,
      counts: { items: this.count("board_items"), events: this.count("board_events") },
      limits: { items: this.limits.items, events: this.limits.events },
    };
  }

  /** Appends one event. A writer's free-form event (`freeForm`: board_add_event,
   * board_progress_handoff) stops short of the limit by EVENT_RESERVE_SHARE, so
   * the last events stay for the hand-offs, state changes and recovery that
   * keep the board working. */
  private insertEvent(itemId: string, at: number, actor: string, kind: string, text: string, ref: string | null, milestone: "requested" | "accepted" | null = null, freeForm = false): number {
    const have = this.count("board_events");
    if (have >= this.limits.events)
      throw new BoardError("BOARD_EVENT_LIMIT", `The board holds ${this.limits.events} events already; nothing was added`);
    if (freeForm && have >= this.limits.events - Math.ceil(this.limits.events * EVENT_RESERVE_SHARE))
      throw new BoardError("BOARD_EVENT_LIMIT", "The board is nearly full: its last events are kept for hand-offs and state changes; nothing was added");
    const row = this.sql.exec(
      "INSERT INTO board_events(item_id,at,actor,kind,text,ref,milestone) VALUES(?,?,?,?,?,?,?) RETURNING seq",
      itemId, at, actor, kind, text, ref, milestone,
    ).one() as Row;
    return num(row.seq);
  }

  /** The parent must exist in the same project, the chain above it must not
   * contain the item (no cycle), and the deepest item under it must stay within
   * MAX_DEPTH. A project change must not split an item from its children. */
  private checkTree(item: Item, old: Item | null): void {
    let ancestors = 0;
    if (item.parent_id !== null) {
      if (item.parent_id === item.item_id) throw new BoardError("CYCLE", "An item cannot be its own parent");
      const parent = this.loadItem(item.parent_id);
      if (parent === null) throw new BoardError("PARENT_NOT_FOUND", "The parent item does not exist");
      if (parent.project !== item.project) throw new BoardError("PROJECT_MISMATCH", "The parent must belong to the same project");
      let current: Item = parent;
      for (;;) {
        ancestors += 1;
        if (current.item_id === item.item_id) throw new BoardError("CYCLE", "The parent chain would contain the item itself");
        if (ancestors > 64) throw new BoardError("CYCLE", "The parent chain is not a tree");
        if (current.parent_id === null) break;
        const next = this.loadItem(current.parent_id);
        if (next === null) throw new BoardError("STORAGE", "Board parent link is broken");
        current = next;
      }
    }
    let height = 1;
    if (old !== null) {
      if (old.project !== item.project) {
        const split = num((this.sql.exec(
          "SELECT COUNT(*) AS n FROM board_items WHERE parent_id=? AND project<>?", item.item_id, item.project,
        ).one() as Row).n);
        if (split > 0) throw new BoardError("PROJECT_MISMATCH", "The item has children in another project");
      }
      let frontier = [item.item_id];
      while (ancestors + height <= MAX_DEPTH) {
        const next: string[] = [];
        for (const id of frontier) {
          for (const r of this.sql.exec("SELECT item_id FROM board_items WHERE parent_id=?", id).toArray() as Row[]) {
            next.push(str(r.item_id));
          }
        }
        if (next.length === 0) break;
        height += 1;
        frontier = next;
      }
    }
    if (ancestors + height > MAX_DEPTH)
      throw new BoardError("DEPTH", `Items may be nested ${MAX_DEPTH} levels deep at most`);
  }
}

/** Runs one store call and turns a board error into a plain result, so it can
 * cross the Durable Object boundary. Unexpected errors become STORAGE. */
export function guarded(fn: () => Record<string, unknown>): Record<string, unknown> {
  try {
    return fn();
  } catch (e) {
    if (e instanceof BoardError) return { ok: false, error: { code: e.code, detail: e.detail } };
    return { ok: false, error: { code: "STORAGE", detail: "Board storage error" } };
  }
}
