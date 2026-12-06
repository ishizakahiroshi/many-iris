// Many Iris board on Cloudflare Workers.
//
//   GET  /board        read-only page (people, through Cloudflare Access)
//   GET  /chat         the conversations with the server's AI workers (through Cloudflare Access)
//   GET  /api/board    page data (people, through Cloudflare Access)
//   POST /board/mcp    MCP for writers: a writer key, or an OAuth access token
//                      for this resource, as a Bearer token (Access lets this path through)
//   GET/POST /authorize  OAuth consent page (a board owner, through Cloudflare Access)
//   /.well-known/oauth-*, /oauth/token, /oauth/register
//                      OAuth discovery, tokens and client registration (the library;
//                      Access lets these through)
//   GET  /healthz      "ok"
//
// Scripts and styles come from ./public (static assets, no secrets in them).
import { DurableObject } from "cloudflare:workers";
import { ExternalTokenError, OAuthProvider, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import boardHtml from "../web/board.html";
import pushManifest from "../web/notifications-manifest.json";
import pushHtml from "../web/notifications.html";
import { OwnerPush, conversationURL, ownerNoticeBody, vapidPublic } from "./push";
import chatHtml from "../web/chat.html";
import { accessService, accessUser, type AccessResult } from "./access";
import { ATTACHMENT_MAX_BYTES, ATTACHMENT_UNSENT_MS, IMAGE_MAX_BYTES, attachmentKey, cleanName, isImageType, parseText, sliceChars, sniffImage, toBase64 } from "./attachments";
import { DISPATCH_ACTOR, parseTrustedRequesters, runDispatcher, spawnDevinSession, type DispatchDeps } from "./dispatch.ts";
import { ConfirmationInbox } from "./confirmations";
import { Improvements } from "./improvement";
import improvementHtml from "../web/improvements.html";
import { authenticate } from "./keys";
import { handle, writesOwnCards, type ToolPolicy } from "./mcp";
import { interactiveConfig, interactivePrincipal } from "./interactive";
import { isInteractiveTarget, MUSE_MAIN, MUSE_SIBLINGS } from "./route";
import { SCOPE, authorize } from "./oauth";
import { parseStatusOnly } from "./status-only";
import { pollIntervals } from "./poll";
import { invalid, validActor, validItemId } from "./rules";
import { configuredHandoff, singleSenderGrant } from "./configured-handoff";
import { DEFAULT_LIMITS, GITHUB_OWNER, Store, guarded, type Limits } from "./store";
import { HANDOFF_LEASE_MS } from "./resume";

export interface Env {
  PUSH_VAPID_JWK?: string;
  PUSH_OWNER_EMAIL?: string;
  IRIS_REVIEW_KEY_HASH?: string;
  CF_VERSION_METADATA?: {id:string;tag:string;timestamp:string};
  BOARD_INTERACTIVE_CLAIM?: string;
  BOARD_CONFIGURED_HANDOFF?: string;
  BOARD_SINGLE_SENDER?: string;
  BOARD_SENDER_PATH?: string;
  BOARD_SENDER_AUD?: string;
  BOARD_SENDER_CLIENT?: string;
  BOARD: DurableObjectNamespace<BoardStore>;
  /** OAuth clients, grants and tokens (the library's storage). */
  OAUTH_KV: KVNamespace;
  /** Injected by the OAuth library into the handlers it calls. */
  OAUTH_PROVIDER: OAuthHelpers;
  /** Bodies of the conversations' text attachments (R2). Owner-only reads; the 30-day expiry is an R2 lifecycle rule. */
  ATTACHMENTS: R2Bucket;
  /** The public origin, e.g. https://iris.example.com: the OAuth issuer. */
  BOARD_PUBLIC_ORIGIN?: string;
  /** JSON: {"schema_version":1,"writers":[{"actor","token_sha256","enabled"}]} */
  BOARD_WRITERS?: string;
  /** Separate key list so adding a sibling never replaces the board's existing credentials. */
  BOARD_MUSE_SIBLINGS?: string;
  /** Independent registration for the personal connector. */
  BOARD_MUSE_MAIN?: string;
  /** "trusted" gives the personal connector the whole board (read, write, hand
   * over), like the owner's other conversational clients. Any other value, or
   * none, keeps it to its assigned work and its own cards. */
  BOARD_MUSE_MAIN_POLICY?: string;
  /** JSON: {"schema_version":1,"status_only":[{"project","actor"}]} — work in these
   * projects may only be taken by the registered actor as its named destination,
   * and its runs report the fixed status words (status-only.ts, #50). */
  BOARD_STATUS_ONLY?: string;
  /** Optional actor → interval in seconds for explicitly labeled estimates. */
  BOARD_POLL_INTERVALS?: string;
  /** The GitHub owner of the repositories "自動テストが落ちたら" routines watch:
   * a project's repository is <owner>/<project>. Unset or not an owner name: none can be made. */
  BOARD_CI_OWNER?: string;
  /** Cloudflare Access settings for the people who read the page (see access.ts). */
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  BOARD_OWNERS?: string;
  /** Test-only overrides of the item and event limits. */
  BOARD_LIMIT_ITEMS?: string;
  BOARD_LIMIT_EVENTS?: string;
  /** Test-only override of the handoff lease, in milliseconds. */
  BOARD_LEASE_MS?: string;
  /** Test-only override of how long an unsent attachment keeps its place, in milliseconds. */
  BOARD_UNSENT_ATTACHMENT_MS?: string;
  /** Devin API key for the scheduled dispatcher (wrangler secret put DEVIN_API_KEY). */
  DEVIN_API_KEY?: string;
  /** Override of the sessions endpoint (defaults to https://api.devin.ai/v1/sessions).
   * A service-user key targets the org-scoped v3 endpoint instead:
   *   https://api.devin.ai/v3/organizations/<org>/sessions */
  DEVIN_SESSIONS_URL?: string;
  /** Comma-separated writers who may start Devin: work they handed over and
   * sent to devin themselves starts a session too (the owner's order does
   * not send their work to devin). Unset, only the owner's own requests do
   * (dispatch.ts). */
  DISPATCH_TRUSTED_REQUESTERS?: string;
  /** Optional read-only receiver capacity snapshots. Missing/stale rows hold work. */
  DISPATCH_CAPACITY?: KVNamespace;
}

/** The addresses of the one person who receives push. PUSH_OWNER_EMAIL may
 * list several sign-in addresses of that person; each must be a board owner. */
function pushOwner(env: Env): Set<string> | null {
  const owners = (env.BOARD_OWNERS ?? "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
  const listed = env.PUSH_OWNER_EMAIL?.split(",").map(s => s.trim().toLowerCase()).filter(Boolean)
    ?? (owners.length === 1 ? owners : []);
  return listed.length && listed.every(email => owners.includes(email)) ? new Set(listed) : null;
}

const MCP_PATH = "/board/mcp";

// A conversation message may be 20,000 characters (store.ts CHAT_TEXT_MAX).
const MAX_BODY = 131072;

function limitsFrom(env: Env): Limits {
  const pick = (raw: string | undefined, fallback: number) => {
    const n = Number(raw);
    return raw !== undefined && Number.isSafeInteger(n) && n > 0 ? n : fallback;
  };
  return {
    items: pick(env.BOARD_LIMIT_ITEMS, DEFAULT_LIMITS.items),
    events: pick(env.BOARD_LIMIT_EVENTS, DEFAULT_LIMITS.events),
    leaseMs: pick(env.BOARD_LEASE_MS, HANDOFF_LEASE_MS),
    unsentAttachmentMs: pick(env.BOARD_UNSENT_ATTACHMENT_MS, ATTACHMENT_UNSENT_MS),
  };
}

export class BoardStore extends DurableObject<Env> {
  private store: Store;
  private inbox: ConfirmationInbox;
  private improvements: Improvements;
  private push: OwnerPush;
  private pushPending = false;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const policies = env.BOARD_STATUS_ONLY === undefined ? [] : parseStatusOnly(env.BOARD_STATUS_ONLY);
    if (!policies) throw new Error("Invalid BOARD_STATUS_ONLY configuration");
    const origin = publicOrigin(env.BOARD_PUBLIC_ORIGIN);
    this.push = new OwnerPush(ctx.storage, origin ?? "");
    const ciOwner = env.BOARD_CI_OWNER?.trim() ?? "";
    this.store = new Store(ctx.storage, limitsFrom(env), origin, policies, pollIntervals(env.BOARD_POLL_INTERVALS), (kind, key, item) => {
      const body = ownerNoticeBody(kind);
      if (body === null || !origin?.startsWith("https://") || !this.pushEnabled()) return;
      this.push.enqueue({ id: kind + ":" + key, body, url: conversationURL(origin, item) });
      this.pushPending = true;
    }, GITHUB_OWNER.test(ciOwner) ? ciOwner : null, Boolean(env.DISPATCH_CAPACITY));
    this.inbox = new ConfirmationInbox(ctx.storage);
    this.improvements = new Improvements(ctx.storage, this.store, newBacklogId);
    ctx.blockConcurrencyWhile(async () => {
      this.push.init();
      this.store.init();
      this.inbox.init();
      this.improvements.init();
    });
  }
  async run(tool: string, actor: string, args: Record<string, unknown>, policy: ToolPolicy = "trusted", source: string | null = null): Promise<Record<string, unknown>> {
    if (policy === "single-sender") {
      const grant = singleSenderGrant(this.env.BOARD_SINGLE_SENDER);
      if (!grant || grant.actor !== actor || grant.token_sha256 !== source || Object.keys(args).length ||
          (tool !== "board_request_configured_handoff" && tool !== "board_configured_handoff_status"))
        return { ok: false, error: { code: "FORBIDDEN", detail: "No matching single-card permission" } };
      const send = tool === "board_request_configured_handoff";
      const reply = guarded(() => this.store.singleSenderHandoff(grant, send, newBacklogId));
      if (send && reply.ok) this.pokeWatchers(grant.to);
      return reply;
    }
    if (policy === "interactive" || isInteractiveTarget(actor)) {
      const config = interactiveConfig(this.env.BOARD_INTERACTIVE_CLAIM);
      if (policy !== "interactive" || !config?.enabled.includes(actor))
        return { ok: false, error: { code: "FORBIDDEN", detail: "No interactive registration" } };
      if (tool === "board_my_work") return guarded(() => ({
        ...this.store.interactiveWork(actor, config.project), new_attempt_id: crypto.randomUUID(),
      }));
      const { attempt_id, ...input } = args;
      if (typeof attempt_id !== "string" || !/^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i.test(attempt_id))
        return { ok: false, error: { code: "INVALID", detail: "Expected a private random attempt id" } };
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(attempt_id));
      const hash = Array.from(new Uint8Array(digest), v => v.toString(16).padStart(2, "0")).join("");
      const result = guarded(() => this.store.interactiveRun(tool, actor, config.project, input, hash, newBacklogId));
      if (result.ok && result.changed !== false) this.pokeWatchers();
      return result;
    }
    if (tool === "iris_request_confirmation" || tool === "iris_confirmation_status" || tool === "iris_close_confirmation") {
      if (!source) return { ok: false, error: { code: "SOURCE_REQUIRED", detail: "Reconnect the client to register its confirmation identity" } };
      return guarded(() => this.inbox.forSource(tool, source, actor, args, this.store.pauseState().paused));
    }
    // Every call with a writer's key says that writer is running (the owner's
    // order passes over takers that stopped coming). A failure here must not
    // cost the call itself.
    if (actor !== DISPATCH_ACTOR) {
      try { this.store.noteSeen(actor, Date.now()); } catch { /* the call goes on */ }
    }
    if (tool === "board_chat_attachment") return this.readAttachmentTool(actor, args);
    // A 手元だけ project's cards are "no such item" to writers off the owner's PC (2026-12-05).
    // Conversations refuse them on their own; the board's dispatcher keeps seeing every card.
    if (actor !== DISPATCH_ACTOR && !tool.startsWith("board_chat_")) {
      const hidden = guarded(() => { this.store.hideLocalFrom(actor, tool, args); return { ok: true }; });
      if (hidden.ok === false) return hidden;
    }
    let reservation: unknown = null;
    if (tool === "board_accept_handoff" && this.env.DISPATCH_CAPACITY) {
      const project = this.store.reservationProject(actor, args.item_id, args.request_id);
      if (project !== null) {
        try {
          reservation = await this.env.DISPATCH_CAPACITY.get(JSON.stringify([project, actor, args.request_id]), "json");
        } catch { /* The transaction refuses new takes without the reserved grant. */ }
      }
    }
    const result = guarded(() => {
      switch (tool) {
        case "board_upsert_item":
          if (policy !== "restricted") return this.store.upsertItem(actor, args);
          if (!writesOwnCards(actor)) return { ok: false, error: { code: "FORBIDDEN", detail: "Operation unavailable" } };
          return this.store.upsertOwnCard(actor, args);
        case "board_add_event":
          return this.store.addEvent(actor, args);
        case "board_close_item":
          return this.store.closeItem(actor, args);
        case "board_list":
          return this.store.listForTool(args, actor);
        case "board_my_work":
          return this.store.myWork(actor, args, policy === "restricted");
        case "board_report_identity_wait":
          return this.store.reportIdentityWait(actor, args);
        case "board_report_requester_declined":
          return this.store.reportRequesterDeclined(actor, args);
        case "board_request_status":
          return this.store.requestStatus(args);
        case "board_request_handoff":
          return this.store.requestHandoff(actor, args, newBacklogId);
        case "board_request_configured_handoff": {
          const grant = configuredHandoff(this.env.BOARD_CONFIGURED_HANDOFF, actor);
          if (!grant || policy !== "trusted") return { ok: false, error: { code: "FORBIDDEN", detail: "No configured handoff" } };
          return this.store.requestHandoff(actor, { item_id: grant.item_id, to: grant.to }, newBacklogId, grant);
        }
        case "board_accept_handoff":
          return this.store.acceptHandoff(actor, args, policy === "restricted", reservation);
        case "board_route_handoff":
          return this.store.routeForTool(actor, args);
        case "board_take_back_handoff":
          return this.store.takeBackForTool(actor, args);
        case "board_heartbeat_handoff":
          return this.store.heartbeatHandoff(actor, args, policy === "restricted");
        case "board_progress_handoff":
          return this.store.progressHandoff(actor, args, policy === "restricted");
        case "board_complete_handoff":
          return this.store.completeHandoff(actor, args, policy === "restricted");
        case "board_mark_handoff_unknown":
          return this.store.markUnknownForTool(actor, args);
        case "board_release_handoff":
          return this.store.releaseHandoff(actor, args);
        case "board_resume_handoff":
          return this.store.resumeHandoff(actor, args);
        case "board_resolve_dispatch":
          return this.store.resolveDispatch(actor, args);
        case "board_chat_pending":
          return this.store.chatPending(actor, args);
        case "board_chat_take":
          return this.store.chatTake(actor, args, this.pushEnabled() && !this.push.paused() && this.push.deviceCount() > 0);
        case "board_chat_reply":
          return this.store.chatReply(actor, args);
        default:
          return { ok: false, error: { code: "FORBIDDEN", detail: "Operation unavailable" } };
      }
    });
    if (this.pushPending) {
      this.pushPending = false;
      this.ctx.waitUntil(this.drainPush());
    }
    // A call that created work (or one that did not) costs two indexed reads
    // when nobody is watching, so this runs after every tool answer.
    this.pokeWatchers();
    return result;
  }
  async page(since: string | null = null): Promise<Record<string, unknown>> {
    return guarded(() => this.store.pageData(Boolean(this.env.DEVIN_API_KEY), since));
  }
  private pushEnabled() {
    return !!vapidPublic(this.env.PUSH_VAPID_JWK) && !!pushOwner(this.env);
  }
  async drainPush() {
    if (this.pushEnabled()) await this.push.flush(this.env.PUSH_VAPID_JWK!);
  }
  private async schedulePush() {
    const next = this.push.nextDue();
    if (next === null) return;
    const due = Math.max(next, Date.now()+1000);
    const existing = await this.ctx.storage.getAlarm();
    if (existing === null || existing > due) await this.ctx.storage.setAlarm(due);
  }
  async alarm() {
    if (!this.pushEnabled()) return;
    await this.drainPush();
    await this.schedulePush();
  }
  async pushControl(args: Record<string, unknown>) {
    const result = guarded(() => {
      if (!this.pushEnabled()) return { ok: false, error: { code: "UNAVAILABLE", detail: "Notifications are not configured for one owner" } };
      const paused = this.push.paused();
      switch (args.op) {
        case "status": return { ok: true, paused, deviceCount: this.push.deviceCount(), publicKey: vapidPublic(this.env.PUSH_VAPID_JWK), registered: args.endpoint ? this.push.registered(args.endpoint) : false };
        case "register": this.push.register(args.subscription); break;
        case "remove": this.push.remove(args.endpoint); break;
        case "pause": this.push.pause(true); break;
        case "resume": this.push.pause(false); break;
        case "test": {
          if (paused || !this.push.registered(args.endpoint)) throw invalid("Enable notifications on this device first");
          if (typeof args.item !== "string" || !validItemId(args.item) || typeof args.id !== "string" || !/^[a-f0-9-]{36}$/.test(args.id)) throw invalid("Invalid test conversation or event");
          const chat = this.store.chatView(args.item);
          if ((chat.item as { kind: string }).kind !== "task") throw invalid("This item has no reply field");
          this.ctx.storage.transactionSync(() => this.push.enqueue({ id: "test:" + args.id, body: "Irisのテスト通知です。", url: conversationURL(this.env.BOARD_PUBLIC_ORIGIN!, args.item as string) }, Date.now()+60000));
          break;
        }
        default: throw invalid("Unknown notification action");
      }
      return { ok: true };
    });
    if (result.ok && args.op === "test") await this.schedulePush();
    return result;
  }
  async confirmations(): Promise<Record<string, unknown>> {
    return guarded(() => this.inbox.list());
  }
  async review(agent: boolean, args: unknown) {
    // The patrol's failed test runs (Store.ciFailure): work is made only under a routine the owner reserved.
    const op = args !== null && typeof args === "object" ? (args as Record<string, unknown>).op : undefined;
    if (agent && op === "ci_repos") return guarded(() => this.store.ciRepos());
    if (agent && op === "ci_failure") {
      const result = guarded(() => this.store.ciFailure(OWNER_ACTOR, args, newBacklogId));
      if (result.ok && Number(result.made) > 0) this.pokeWatchers();
      return result;
    }
    const result=guarded(() => this.improvements.run(agent,args));
    if (result.ok && result.queued===true) this.pokeWatchers();
    return result;
  }
  async approveConfirmation(args: unknown): Promise<Record<string, unknown>> {
    return guarded(() => this.inbox.approve(args, this.store.pauseState().paused));
  }
  async activity(after: number, through: number): Promise<Record<string, unknown>> {
    return guarded(() => this.store.activity(after, through));
  }
  /** One conversation for the page (see Store.chatView). */
  async chat(itemId: string): Promise<Record<string, unknown>> {
    return guarded(() => this.store.chatView(itemId));
  }
  /** The `board_chat_attachment` tool: a part of an attachment's text, by characters. The body is read from R2 here, never put in a transcript. */
  private async readAttachmentTool(actor: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    let checked: ReturnType<Store["attachmentForWorker"]>;
    try {
      checked = this.store.attachmentForWorker(actor, args);
    } catch (e) {
      return guarded(() => { throw e; });
    }
    const object = await this.env.ATTACHMENTS.get(attachmentKey(checked.meta.id));
    if (object === null) return { ok: false, error: { code: "NOT_FOUND", detail: "The attachment's text is gone (expired)" } };
    if (isImageType(checked.meta.mime)) {
      const bytes = new Uint8Array(await object.arrayBuffer());
      return {
        ok: true, attachment_id: checked.meta.id, name: checked.meta.name, mime: checked.meta.mime, bytes: bytes.length,
        image: { data: toBase64(bytes), mimeType: checked.meta.mime },
      };
    }
    const part = sliceChars(await object.text(), checked.offset, checked.limit);
    return {
      ok: true, attachment_id: checked.meta.id, name: checked.meta.name, offset: checked.offset,
      returned: [...part.text].length, total_chars: part.total, next_offset: part.next, text: part.text,
    };
  }
  /** Reserve an attachment's record (see Store.attachmentAdd). */
  async attachmentAdd(itemId: string, id: string, name: string, bytes: number, chars: number, head: string, mime: string | null = null): Promise<Record<string, unknown>> {
    return guarded(() => this.store.attachmentAdd(itemId, id, name, bytes, chars, head, mime));
  }
  async attachmentDrop(itemId: string, id: string): Promise<Record<string, unknown>> {
    return guarded(() => this.store.attachmentDrop(itemId, id));
  }
  async attachmentMeta(id: string): Promise<Record<string, unknown>> {
    return guarded(() => ({ ok: true, ...this.store.attachmentMeta(id) }));
  }
  /** A write by the signed-in owner from the page (see Store.ownerWrite). */
  async ownerWrite(args: unknown, browser: string): Promise<Record<string, unknown>> {
    const result = guarded(() => this.store.ownerWrite(OWNER_ACTOR, args, newBacklogId, browser));
    this.pokeWatchers();
    return result;
  }
  /** The cron's pass over 繰り返す仕事 (Store.runRoutines): runs that are due are made as the owner reserved them. */
  async runRoutines(): Promise<Record<string, unknown>> {
    const result = guarded(() => this.store.runRoutines(OWNER_ACTOR, newBacklogId));
    this.pokeWatchers();
    return result;
  }
  /** The dispatcher's reads and marks (see the scheduled handler). */
  async pendingHandoffs(): Promise<Record<string, unknown>> {
    return guarded(() => this.store.pendingHandoffs());
  }
  async dispatchState(request: string, since: number): Promise<Record<string, unknown>> {
    return guarded(() => this.store.dispatchState(request, since));
  }
  async claimDispatch(
    request: string, at: number,
    limits: { dedupeMs: number; maxPerRequest: number; daySince: number; maxPerDay: number },
    expect: { item_id: string; requested_by: string | null; to_set_by: string | null },
  ): Promise<Record<string, unknown>> {
    return guarded(() => this.store.claimDispatch(request, at, limits, expect));
  }
  async confirmDispatch(claimId: number, sessionId: string | null): Promise<Record<string, unknown>> {
    return guarded(() => this.store.confirmDispatch(claimId, sessionId));
  }
  async markDispatchUnknown(claimId: number): Promise<Record<string, unknown>> {
    return guarded(() => this.store.markDispatchUnknown(claimId));
  }
  async refuseDispatch(claimId: number): Promise<Record<string, unknown>> {
    return guarded(() => this.store.refuseDispatch(claimId));
  }
  async dispatchNote(itemId: string, text: string, ref: string | null): Promise<Record<string, unknown>> {
    return guarded(() => this.store.dispatchNote(DISPATCH_ACTOR, itemId, text, ref));
  }
  async routeOrder(): Promise<Record<string, unknown>> {
    return guarded(() => this.store.routeOrder());
  }
  async routeHandoff(actor: string, itemId: string, request: string, to: string, text: string, toSetBy: string): Promise<Record<string, unknown>> {
    const result = guarded(() => this.store.routeHandoff(actor, itemId, request, to, text, toSetBy));
    this.pokeWatchers();
    return result;
  }

  /* ---- WebSocket watch -------------------------------------------------
   * A picker holds one connection per writer and is woken when work that
   * concerns it appears; polling stays the fallback. Hibernation-safe: the
   * actor lives on the socket's attachment, not in memory. */

  private static MAX_WATCHERS = 32;

  private watchers(): { ws: WebSocket; actor: string; poked: boolean }[] {
    const out: { ws: WebSocket; actor: string; poked: boolean }[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      try {
        const att = ws.deserializeAttachment() as { actor?: unknown; poked?: unknown } | null;
        if (typeof att?.actor === "string") out.push({ ws, actor: att.actor, poked: att.poked === true });
      } catch { /* an attachment that is not ours; skip it */ }
    }
    return out;
  }

  /** Wake every watcher whose actor has work waiting right now — once per
   * pending stretch, not per mutation: while the work stays pending (the
   * picker is stopped, at its day cap, or just slow) a pass's own board
   * calls must not re-wake it. The flag clears when nothing is pending for
   * the actor, so the next request wakes it again. */
  private pokeWatchers(onlyActor?: string): void {
    const watchers = this.watchers();
    if (!watchers.length) return;
    const targets = new Set(this.store.watchTargets());
    const message = JSON.stringify({ type: "wake", at: Date.now() });
    for (const w of watchers) {
      if (onlyActor !== undefined && w.actor !== onlyActor) continue;
      const wants = targets.has(w.actor);
      if (wants === w.poked) continue;
      if (wants) {
        try { w.ws.send(message); }
        catch { try { w.ws.close(1011, "send failed"); } catch { /* already gone */ } continue; }
      }
      try { w.ws.serializeAttachment({ actor: w.actor, poked: wants }); } catch { /* dying socket */ }
    }
  }

  /** The Durable Object's fetch handles the watch upgrade only; everything
   * else goes through the RPC methods above. The caller (mcpHandler) has
   * already authenticated the writer and passes its name in x-watch-actor. */
  async fetch(request: Request): Promise<Response> {
    const actor = request.headers.get("x-watch-actor");
    if (!actor || (request.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") {
      return new Response("watch expects a websocket upgrade", { status: 400 });
    }
    if (this.ctx.getWebSockets().length >= BoardStore.MAX_WATCHERS) {
      return new Response("too many watchers", { status: 503 });
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment({ actor });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (message === "ping") { try { ws.send("pong"); } catch { /* closed */ } }
  }
  async webSocketClose(ws: WebSocket): Promise<void> { try { ws.close(); } catch { /* already gone */ } }
  async webSocketError(ws: WebSocket): Promise<void> { try { ws.close(); } catch { /* already gone */ } }
}

/** The name the owner's own writes carry on the board. The colon keeps it apart
 * from every writer key and OAuth client: their names match ^[a-z0-9-]{1,32}$
 * (rules.ts validActor), so none of them can be this one. */
// Keep only a coarse family on the request. Browser versions and the raw header are discarded.
function browserFamily(ua: string): string {
  if (/Edg(?:A|iOS)?\//i.test(ua)) return "Edge";
  if (/(?:Firefox|FxiOS)\//i.test(ua)) return "Firefox";
  if (/(?:Chrome|CriOS)\//i.test(ua)) return "Chrome";
  if (/Version\/.+Safari\//i.test(ua)) return "Safari";
  return "unknown";
}
const OWNER_ACTOR = "page:owner";

/**
 * `backlog/<YYYYMMDD>-<8 hex>`: made by the board, so the page never names an
 * item. The day is the owner's calendar day as the page reports it, taken only
 * when it is the board's own (UTC) day or the day before or after it, which is
 * as far as any time zone can be; otherwise the UTC day.
 */
function newBacklogId(pageDay: string | null, prefix = "backlog/"): string {
  const utcDay = (shift: number) => new Date(Date.now() + shift * 86400000).toISOString().slice(0, 10).replace(/-/g, "");
  const day = pageDay !== null && [utcDay(-1), utcDay(0), utcDay(1)].includes(pageDay) ? pageDay : utcDay(0);
  const random = [...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${prefix}${day}-${random}`;
}

/** HTTP status of a refused owner write. */
function ownerWriteStatus(code: unknown): number {
  switch (code) {
    case "NOT_FOUND":
    case "PARENT_NOT_FOUND":
      return 404;
    case "FORBIDDEN":
      return 403;
    case "CONFIRMATION_CONFLICT":
    case "REVISION_CONFLICT":
    case "HANDOFF_CONFLICT":
    case "STALE_GENERATION":
    case "FENCE_REQUIRED":
    case "BOARD_ITEM_LIMIT":
    case "BOARD_EVENT_LIMIT":
    case "PAUSED":
    case "NOT_TAKEN":
      return 409;
    case "UNAVAILABLE":
    case "STORAGE":
      return 503;
    default:
      return 400;
  }
}

const SECURITY_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "strict-transport-security": "max-age=31536000",
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
};
function respond(status: number, body: string | null, contentType: string, extra: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { "content-type": contentType, ...SECURITY_HEADERS, ...extra } });
}
const json = (status: number, value: unknown, extra: Record<string, string> = {}) =>
  respond(status, JSON.stringify(value), "application/json; charset=utf-8", extra);
const failure = (status: number, code: string, detail: string) => json(status, { ok: false, code, detail });
const html = (body: string) => respond(200, body, "text/html; charset=utf-8");
const escapeText = (text: string) => text.replace(/[&<>"']/g, c => "&#" + c.charCodeAt(0) + ";");

/** A browser request from another site is refused; tools that send no Origin are fine. */
function foreignOrigin(request: Request, url: URL): boolean {
  const origin = request.headers.get("origin");
  return origin !== null && origin !== url.origin;
}

async function readBody(request: Request): Promise<{ value: unknown } | Response> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY) return failure(413, "TOO_LARGE", "Request body is too large");
  const type = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return failure(415, "CONTENT_TYPE", "Send application/json");
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length > MAX_BODY) return failure(413, "TOO_LARGE", "Request body is too large");
  try {
    return { value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) };
  } catch {
    return failure(400, "INVALID_JSON", "Request body is not valid JSON");
  }
}

function accessFailure(result: Exclude<AccessResult, { ok: true }>): Response {
  switch (result.reason) {
    case "unavailable":
      return failure(503, "ACCESS_UNAVAILABLE", "Sign-in is not set up");
    case "missing":
      return failure(401, "AUTH", "Sign in through Cloudflare Access");
    default:
      return failure(403, "FORBIDDEN", "This account may not read the board");
  }
}

/** The HTTP answer for a refused call to the board. */
function refusal(result: Record<string, unknown>): Response {
  const error = (result.error ?? {}) as { code?: unknown; detail?: unknown };
  return failure(ownerWriteStatus(error.code), String(error.code ?? "STORAGE"), String(error.detail ?? "Board unavailable"));
}

function deployedRevision(env: Env) {
  const version=env.CF_VERSION_METADATA;
  if (!version || !/^[0-9a-f]{40}$/.test(version.tag) || !/^[0-9a-f-]{36}$/.test(version.id)) return null;
  return {git:version.tag,version:version.id};
}

function boardStub(env: Env) {
  return env.BOARD.get(env.BOARD.idFromName("board"));
}

/**
 * /board/mcp, reached only with a valid Bearer token for this resource: an OAuth
 * access token (props from the grant) or a writer key (props from
 * resolveExternalToken). The actor always comes from those props.
 */
const mcpHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const watchPath = url.pathname === MCP_PATH || url.pathname === `${MCP_PATH}/watch`;
    if (!watchPath) return failure(404, "NOT_FOUND", "Not found");
    if (foreignOrigin(request, url)) return failure(403, "ORIGIN", "Requests from other sites are refused");
    const props = (ctx as ExecutionContext & { props?: { actor?: unknown; policy?: unknown; writerKey?: boolean; confirmationSource?: unknown } }).props;
    const actor = props?.actor;
    if (typeof actor !== "string" || !validActor(actor)) return failure(401, "AUTH", "A valid key is required");
    const policy = props?.policy === "single-sender" ? "single-sender" : props?.policy === "interactive" ? "interactive" : props?.policy === "restricted" ? "restricted" : "trusted";
    if (isInteractiveTarget(actor) !== (policy === "interactive")) return failure(403, "AUTH", "Mismatched interactive registration");
    if (policy !== "trusted" && request.method === "GET" && (request.headers.get("upgrade") ?? "").toLowerCase() === "websocket")
      return failure(404, "NOT_FOUND", "Not found");

    // A picker watching for work: GET + Upgrade on the same protected path
    // (or /board/mcp/watch), so the same Bearer check and the same Access
    // bypass that let the tool calls through apply unchanged.
    if (request.method === "GET" && (request.headers.get("upgrade") ?? "").toLowerCase() === "websocket") {
      const headers = new Headers(request.headers);
      headers.set("x-watch-actor", actor);
      return boardStub(env).fetch(new Request(url.origin + url.pathname, { headers, method: "GET" }));
    }
    if (request.method !== "POST") return failure(405, "METHOD", "Use POST");
    const body = await readBody(request);
    if (body instanceof Response) return body;
    const stub = boardStub(env);
    const source = typeof props?.confirmationSource === "string" ? props.confirmationSource : null;
    const configured = policy === "trusted" && props?.writerKey !== true && !!configuredHandoff(env.BOARD_CONFIGURED_HANDOFF, actor);
    const result = await handle(body.value, (tool, args) => stub.run(tool, actor, args, policy, source), policy, configured, actor);
    if (result === null) return respond(202, null, "text/plain");
    return json(result.status, result.body);
  },
};

/** Everything that is not the protected resource or the library's own OAuth endpoints. */
const DEVIN_SESSIONS_URL = "https://api.devin.ai/v1/sessions";

/** What one dispatcher pass works with (the cron tick, and the pass right after the owner hands work over). */
function dispatcherDeps(env: Env): DispatchDeps {
  const devinKey = env.DEVIN_API_KEY;
  return {
    board: boardStub(env),
    startDevin: devinKey
      ? (prompt) => spawnDevinSession((url, init) => fetch(url, init), env.DEVIN_SESSIONS_URL ?? DEVIN_SESSIONS_URL, devinKey, prompt)
      : null,
    trustedRequesters: parseTrustedRequesters(env.DISPATCH_TRUSTED_REQUESTERS),
    readCapacity: env.DISPATCH_CAPACITY
      ? (project, target, request) => env.DISPATCH_CAPACITY!.get(JSON.stringify([project, target, request]), "json")
      : undefined,
  };
}

const siteHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    if (path === "/healthz" && method === "GET") return respond(200, "ok", "text/plain; charset=utf-8");
    if (path === "/notifications" || path === "/notifications/manifest" || path === "/api/notifications") {
      const who = await accessUser(request, env);
      if (!who.ok) return accessFailure(who);
      if (!pushOwner(env)?.has(who.email)) return failure(403, "FORBIDDEN", "Single owner required");
      if (method === "GET" && path !== "/api/notifications") {
        const params = new URLSearchParams();
        const item = url.searchParams.get("item"), trial = url.searchParams.get("trial");
        if (item && validItemId(item)) params.set("item",item);
        if (item && trial && /^[a-f0-9-]{36}$/.test(trial)) params.set("trial",trial);
        const query = params.size ? "?" + params.toString() : "";
        if (path === "/notifications/manifest")
          return respond(200, JSON.stringify({ ...pushManifest, start_url: "/notifications" + query }), "application/manifest+json");
        return html(pushHtml.replace('href="/notifications/manifest"', 'href="/notifications/manifest' + query.replaceAll("&","&amp;") + '"'));
      }
      if (path !== "/api/notifications" || method !== "POST") return failure(405, "METHOD", "Unsupported method");
      if (request.headers.get("origin") !== url.origin) return failure(403, "ORIGIN", "Expected same origin");
      const body = await readBody(request);
      if (body instanceof Response) return body;
      if (!body.value || typeof body.value !== "object" || Array.isArray(body.value)) return failure(400, "INVALID", "Expected an object");
      const result = await boardStub(env).pushControl(body.value as Record<string, unknown>);
      return result.ok ? json(200, result) : refusal(result);
    }
    if (path === "/improvements" || path === "/api/improvements") {
      const who = await accessUser(request, env);
      if (!who.ok) return accessFailure(who);
      if (path === "/improvements" && method === "GET") return html(improvementHtml);
      if (path === "/api/improvements" && method === "GET") return json(200,await boardStub(env).review(false,{op:"list"}));
      if (path !== "/api/improvements" || method !== "POST") return failure(405,"METHOD","Unsupported method");
      if (request.headers.get("origin") !== url.origin) return failure(403,"ORIGIN","Expected same origin");
      const body = await readBody(request);
      if (body instanceof Response) return body;
      const input = body.value;
      if (input && typeof input === "object" && "op" in input && input.op === "submit") {
        const ua = request.headers.get("user-agent") ?? "";
        const family = /Edg(?:e|iOS|A)?\//.test(ua) ? "Edge" : /(?:Chrome|CriOS)\//.test(ua) ? "Chrome" : /(?:Firefox|FxiOS)\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "その他";
        Object.assign(input, { browserFamily: family, deployedGit: deployedRevision(env)?.git ?? "" });
      }
      const result = await boardStub(env).review(false,input);
      return result.ok ? json(200,result) : refusal(result);
    }
    if (path === "/" && method === "GET") return respond(302, null, "text/plain", { location: "/board" });
    if (path === "/authorize") return authorize(request, env);

    if (path === "/board" && method === "GET") {
      const who = await accessUser(request, env);
      if (!who.ok) return accessFailure(who);
      return html(boardHtml.replace("__IRIS_UI_TOKEN__", "").replace("__IRIS_USER__", () => escapeText(who.email)));
    }

    // The conversations as a chat page (the same data as the board, through Access).
    if (path === "/chat" && method === "GET") {
      const who = await accessUser(request, env);
      if (!who.ok) return accessFailure(who);
      return html(chatHtml);
    }

    if (path === "/api/confirmations") {
      const who = await accessUser(request, env);
      if (!who.ok) return accessFailure(who);
      const stub = boardStub(env);
      if (method === "GET") {
        const result = await stub.confirmations();
        return result.ok ? json(200, result) : refusal(result);
      }
      if (method !== "POST") return failure(405, "METHOD", "Use GET or POST");
      if (request.headers.get("origin") !== url.origin) return failure(403, "ORIGIN", "Requests from other sites are refused");
      const body = await readBody(request);
      if (body instanceof Response) return body;
      const result = await stub.approveConfirmation(body.value);
      return result.ok ? json(200, result) : refusal(result);
    }
    if (path === "/api/board" && method === "GET") {
      const who = await accessUser(request, env);
      if (!who.ok) return accessFailure(who);
      const data = await boardStub(env).page(url.searchParams.get("since"));
      return data.ok === false ? failure(503, "STORAGE", "Board unavailable") : json(200, data);
    }

    if (path === "/api/board/activity" && method === "GET") {
      const who = await accessUser(request, env);
      if (!who.ok) return accessFailure(who);
      const cursor = (name: string) => {
        const raw = url.searchParams.get(name);
        return raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
      };
      const after = cursor("after"), through = cursor("through");
      if (!Number.isSafeInteger(after) || !Number.isSafeInteger(through) || after > through)
        return failure(400, "INVALID", "Expected an ordered pair of event sequence numbers");
      const data = await boardStub(env).activity(after, through);
      return data.ok === false ? failure(503, "STORAGE", "Board unavailable") : json(200, data);
    }

    if (path === "/api/board/chat" && method === "GET") {
      const who = await accessUser(request, env);
      if (!who.ok) return accessFailure(who);
      const itemId = url.searchParams.get("item_id") ?? "";
      if (!validItemId(itemId)) return failure(400, "INVALID", "item_id is required");
      const data = await boardStub(env).chat(itemId);
      if (data.ok === false) {
        const error = (data.error ?? {}) as { code?: unknown; detail?: unknown };
        return failure(ownerWriteStatus(error.code), String(error.code ?? "STORAGE"), String(error.detail ?? "Board unavailable"));
      }
      return json(200, data);
    }

    // Text attachments of a conversation: the owner uploads (a long paste or a
    // .txt/.md/.log), reads and takes back an unsent one. The body is kept in
    // R2; the board keeps the name, the sizes and the first lines.
    if (path === "/api/board/attachment") {
      const who = await accessUser(request, env);
      if (!who.ok) return accessFailure(who);
      if (method === "GET") {
        const id = url.searchParams.get("id") ?? "";
        const meta = await boardStub(env).attachmentMeta(id);
        if (meta.ok === false) return refusal(meta);
        const object = await env.ATTACHMENTS.get(attachmentKey(id));
        if (object === null) return failure(404, "NOT_FOUND", "The attachment's text is gone (expired)");
        // Shown as plain text or as the checked image type; the sandbox CSP keeps even a hostile file inert.
        const shownAs = isImageType(meta.mime) ? meta.mime : "text/plain; charset=utf-8";
        return new Response(object.body, { status: 200, headers: {
          "content-type": shownAs, ...SECURITY_HEADERS, "content-security-policy": "sandbox",
        } });
      }
      if (request.headers.get("origin") !== url.origin) return failure(403, "ORIGIN", "Requests from other sites are refused");
      const itemId = url.searchParams.get("item_id") ?? "";
      if (!validItemId(itemId)) return failure(400, "INVALID", "item_id is required");
      if (method === "DELETE") {
        const done = await boardStub(env).attachmentDrop(itemId, url.searchParams.get("id") ?? "");
        if (done.ok === false) return refusal(done);
        const id = url.searchParams.get("id") ?? "";
        try { await env.ATTACHMENTS.delete(attachmentKey(id)); } catch { /* the lifecycle rule removes it */ }
        return json(200, done);
      }
      if (method !== "POST") return failure(405, "METHOD", "POST, GET or DELETE");
      const declared = Number(request.headers.get("content-length") ?? "0");
      const type = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
      const id = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
      const name = cleanName(url.searchParams.get("name") ?? "");
      if (isImageType(type)) {
        // An image: its first bytes must say the same type it was sent as.
        if (declared > IMAGE_MAX_BYTES) return failure(413, "TOO_LARGE", "An image may be 5 MB");
        const bytes = new Uint8Array(await request.arrayBuffer());
        if (bytes.length > IMAGE_MAX_BYTES) return failure(413, "TOO_LARGE", "An image may be 5 MB");
        if (sniffImage(bytes) !== type) return failure(400, "INVALID", "The image is not the type it was sent as");
        const added = await boardStub(env).attachmentAdd(itemId, id, name, bytes.length, 0, "", type);
        if (added.ok === false) return refusal(added);
        try {
          await env.ATTACHMENTS.put(attachmentKey(id), bytes, { httpMetadata: { contentType: type } });
        } catch {
          await boardStub(env).attachmentDrop(itemId, id);
          return failure(503, "STORAGE", "The attachment could not be stored");
        }
        return json(200, added);
      }
      if (declared > ATTACHMENT_MAX_BYTES) return failure(413, "TOO_LARGE", "An attachment may be 1 MB");
      if (type !== "text/plain" && type !== "text/markdown") return failure(415, "CONTENT_TYPE", "Send text/plain or an image");
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.length > ATTACHMENT_MAX_BYTES) return failure(413, "TOO_LARGE", "An attachment may be 1 MB");
      const parsed = bytes.length > 0 ? parseText(bytes) : null;
      if (parsed === null) return failure(400, "INVALID", "An attachment is a non-empty UTF-8 text");
      const added = await boardStub(env).attachmentAdd(itemId, id, name, parsed.bytes, parsed.chars, parsed.head);
      if (added.ok === false) return refusal(added);
      try {
        await env.ATTACHMENTS.put(attachmentKey(id), bytes, { httpMetadata: { contentType: "text/plain; charset=utf-8" } });
      } catch {
        await boardStub(env).attachmentDrop(itemId, id);
        return failure(503, "STORAGE", "The attachment could not be stored");
      }
      return json(200, added);
    }

    // The owner's own writes from the page. Cloudflare Access proves who it is;
    // the Origin header must be this site's (a browser always sends it on a POST),
    // so another site cannot make the owner's browser write.
    if (path === "/api/board/item" && method === "POST") {
      const who = await accessUser(request, env);
      if (!who.ok) return accessFailure(who);
      if (request.headers.get("origin") !== url.origin) return failure(403, "ORIGIN", "Requests from other sites are refused");
      const body = await readBody(request);
      if (body instanceof Response) return body;
      const result = await boardStub(env).ownerWrite(body.value, browserFamily(request.headers.get("user-agent") ?? ""));
      if (result.ok === false) {
        const error = (result.error ?? {}) as { code?: unknown; detail?: unknown };
        return failure(ownerWriteStatus(error.code), String(error.code ?? "STORAGE"), String(error.detail ?? "Board unavailable"));
      }
      // Work handed over (or sent back to the board's choice) is looked at
      // right away instead of at the next cron tick: the same dispatcher
      // pass, after the answer is on its way. Its claims are atomic, so a
      // tick running at the same moment cannot start anything twice.
      const op = (body.value as { op?: unknown } | null)?.op;
      if (op === "hand" || op === "route" || op === "continue" || op === "order" || op === "pause" || op === "scope") ctx.waitUntil(runDispatcher(dispatcherDeps(env)));
      return json(200, result);
    }

    return failure(404, "NOT_FOUND", "Not found");
  },
};

/** The configured public origin, only in its canonical form (https, or http on a loopback host for tests). */
function publicOrigin(raw: string | undefined): string | null {
  const value = (raw ?? "").trim();
  try {
    const url = new URL(value);
    const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
    if (url.origin !== value || !(url.protocol === "https:" || (url.protocol === "http:" && loopback))) return null;
    return url.origin;
  } catch {
    return null;
  }
}

const providers = new Map<string, OAuthProvider<Env>>();

function providerFor(origin: string): OAuthProvider<Env> {
  const known = providers.get(origin);
  if (known) return known;
  const resource = `${origin}${MCP_PATH}`;
  const provider = new OAuthProvider<Env>({
    apiRoute: MCP_PATH,
    apiHandler: mcpHandler,
    defaultHandler: siteHandler,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    clientIdMetadataDocumentEnabled: true,
    scopesSupported: [SCOPE],
    requiredScopes: [SCOPE],
    resourceMetadata: {
      resource,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      resource_name: "Many Iris board",
    },
    // Writer keys (many-ai-cli, Muse) keep working: they are this board's own keys,
    // checked against the hashes in BOARD_WRITERS, never forwarded anywhere.
    resolveExternalToken: async ({ token, env }) => {
      if (token.startsWith("iris-sender-")) {
        throw new ExternalTokenError("invalid_token", { description: "The trial credential requires the service application", statusCode: 401 });
      }
      if (token.startsWith("iris-dialog-")) {
        const actor = await interactivePrincipal(env.BOARD_INTERACTIVE_CLAIM, token);
        if (!actor) throw new ExternalTokenError("invalid_token", { description: "Invalid interactive registration", statusCode: 401 });
        return { props: { actor, policy: "interactive", writerKey: true }, audience: resource };
      }
      let who = await authenticate(env.BOARD_WRITERS, token);
      if (!who.ok && who.reason === "unknown" && env.BOARD_MUSE_SIBLINGS) {
        const sibling = await authenticate(env.BOARD_MUSE_SIBLINGS, token);
        if (sibling.ok && sibling.policy === "restricted" && MUSE_SIBLINGS.some((actor) => actor === sibling.actor)) who = sibling;
        if (!sibling.ok && sibling.reason === "disabled") who = sibling;
      }
      if (!who.ok && who.reason === "unknown" && env.BOARD_MUSE_MAIN) {
        const personal = await authenticate(env.BOARD_MUSE_MAIN, token);
        // The key list always reads muse-main as restricted (keys.ts), so no
        // list can widen it. Only the board's own setting gives this one
        // connector the whole board; the taker-side gates (picker, dispatcher)
        // still decide whose requests start unattended work.
        if (personal.ok && personal.actor === MUSE_MAIN && personal.policy === "restricted")
          who = env.BOARD_MUSE_MAIN_POLICY === "trusted" ? { ...personal, policy: "trusted" } : personal;
        if (!personal.ok && personal.reason === "disabled") who = personal;
      }
      if (who.ok) return { props: { actor: who.actor, policy: who.policy, writerKey: true, confirmationSource: who.confirmationSource }, audience: resource };
      if (who.reason === "disabled") {
        throw new ExternalTokenError("invalid_token", { description: "This key is switched off", statusCode: 403 });
      }
      if (who.reason === "unavailable") {
        throw new ExternalTokenError("temporarily_unavailable", { description: "The key list is not set up", statusCode: 503 });
      }
      return null;
    },
  });
  providers.set(origin, provider);
  return provider;
}


export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const origin = publicOrigin(env.BOARD_PUBLIC_ORIGIN);
    if (origin === null) return failure(503, "CONFIG", "The board's public origin is not set up");
    const url = new URL(request.url);
    // A dedicated "/<name>-trial/<name>" path, so the setting cannot take over a board route.
    if (url.pathname === env.BOARD_SENDER_PATH && /^\/[a-z0-9-]+-trial\/[a-z0-9-]+$/.test(url.pathname)) {
      if (url.origin !== origin || foreignOrigin(request, url)) return failure(403, "ORIGIN", "Unexpected origin");
      if (request.method !== "POST") return failure(405, "METHOD", "Use POST");
      const grant = singleSenderGrant(env.BOARD_SINGLE_SENDER);
      const bearer = /^Bearer (iris-sender-[a-f0-9]{64})$/.exec(request.headers.get("authorization") ?? "");
      if (!grant || !bearer || !env.BOARD_SENDER_AUD || env.BOARD_SENDER_AUD === env.ACCESS_AUD ||
          !await accessService(request, env.ACCESS_TEAM_DOMAIN, env.BOARD_SENDER_AUD, env.BOARD_SENDER_CLIENT)) {
        return failure(401, "AUTH", "Trial service authentication required");
      }
      const registry = JSON.stringify({schema_version: 1, writers: [
        {actor: grant.actor, token_sha256: grant.token_sha256, enabled: true},
      ]});
      const who = await authenticate(registry, bearer[1]);
      if (!who.ok) return failure(401, "AUTH", "Invalid trial credential");
      const body = await readBody(request);
      if (body instanceof Response) return body;
      const stub = boardStub(env);
      const result = await handle(body.value, (tool, args) => stub.run(tool, who.actor, args, "single-sender", grant.token_sha256), "single-sender");
      return result === null ? respond(202, null, "text/plain") : json(result.status, result.body);
    }
    // The VPS consumes explicitly submitted improvement inputs and returns text.
    // It has no board writer key. The only work it can cause is what the owner
    // granted on the page: the 48-hour review trial (pair) and the failed test
    // runs of a repository under a routine the owner reserved (Store.ciFailure).
    if (new URL(request.url).pathname === MCP_PATH && request.headers.get("x-iris-review") === "1") {
      if (request.method !== "POST" || foreignOrigin(request,new URL(request.url))) return failure(403,"FORBIDDEN","Unsupported request");
      const auth = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get("authorization") ?? "");
      if (!auth || !env.IRIS_REVIEW_KEY_HASH) return failure(401,"AUTH","Reviewer credential required");
      const digest = await crypto.subtle.digest("SHA-256",new TextEncoder().encode(auth[1]));
      const hash = Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,"0")).join("");
      if (hash !== env.IRIS_REVIEW_KEY_HASH) return failure(401,"AUTH","Reviewer credential required");
      const body = await readBody(request);
      if (body instanceof Response) return body;
      const input=body.value;
      if (input && typeof input==="object" && "op" in input && input.op==="status") {
        Object.assign(input,{release:deployedRevision(env)});
      }
      const result = await boardStub(env).review(true,input);
      return result.ok ? json(200,result) : refusal(result);
    }
    return providerFor(origin).fetch(request, env, ctx);
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (env.PUSH_VAPID_JWK) ctx.waitUntil(boardStub(env).drainPush());
    // Due 繰り返す仕事 first, so a run handed to the board's choice is routed in
    // this same tick. A failed routine pass must not hold the dispatcher back.
    ctx.waitUntil(boardStub(env).runRoutines().catch(() => null).then(() => runDispatcher(dispatcherDeps(env))));
  },
} satisfies ExportedHandler<Env>;
