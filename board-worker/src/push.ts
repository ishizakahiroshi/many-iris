import { buildPushPayload } from "@block65/webcrypto-web-push";
import { invalid, validItemId } from "./rules.ts";

type Subscription = { endpoint: string; keys: { auth: string; p256dh: string } };
type Notice = { id: string; body: string; url: string };
const DAY = 86400000;

export function validatedEndpoint(value: unknown): string {
  if (typeof value !== "string" || value.length > 3072) throw invalid("Invalid push endpoint");
  let u: URL;
  try { u = new URL(value); } catch { throw invalid("Invalid push endpoint"); }
  const host = u.hostname;
  if (u.protocol !== "https:" || u.port || u.username || u.password || u.hash ||
      !(host === "fcm.googleapis.com" || host === "web.push.apple.com" || host.endsWith(".push.apple.com") ||
        host === "updates.push.services.mozilla.com" || host === "updates-autopush.services.mozilla.com") ||
      u.pathname === "/") throw invalid("Unsupported push service");
  return u.href;
}

export function conversationURL(origin: string, item: string) {
  if (!validItemId(item)) throw invalid("Invalid conversation ID");
  const url = new URL("/chat", origin);
  url.searchParams.set("item", item);
  return url.href;
}

// The words on the owner's device for each notice the board raises (Store's onOwnerNotice). Only fixed
// words: never a title, a question or an answer, which stay behind the board's sign-in.
const OWNER_NOTICES: Record<string, string> = {
  reply: "Irisの会話で返信を待っています。",
  context: "Irisの会話で返信を待っています。",
  answered: "Irisの会話に返事が届きました。",
  failed: "Irisの会話で返事を作れませんでした。",
  done: "Irisで任せた仕事が終わりました。",
  stopped: "Irisで任せた仕事が途中で止まりました。",
};
export function ownerNoticeBody(kind: string): string | null {
  return Object.hasOwn(OWNER_NOTICES, kind) ? OWNER_NOTICES[kind] : null;
}

export function vapidPublic(raw?: string): string | null {
  try {
    const key = JSON.parse(raw ?? "");
    if (key.kty !== "EC" || key.crv !== "P-256" || ![key.x,key.y,key.d].every(v => typeof v === "string" && /^[\w-]{43}$/.test(v))) return null;
    const coord = (s: string) => atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    return btoa("\x04" + coord(key.x) + coord(key.y)).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
  } catch { return null; }
}

// The board and its outbox share one SQLite transaction. Only the network
// delivery happens after commit. A retry snapshots neither new nor removed devices.
export class OwnerPush {
  constructor(private storage: DurableObjectStorage, private origin: string) {}
  private get sql() { return this.storage.sql; }
  init() {
    this.sql.exec("CREATE TABLE IF NOT EXISTS push_devices(endpoint TEXT PRIMARY KEY, subscription TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS push_events(id TEXT PRIMARY KEY, body TEXT NOT NULL, url TEXT NOT NULL, created INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS push_delivery(id TEXT NOT NULL REFERENCES push_events(id) ON DELETE CASCADE, endpoint TEXT NOT NULL REFERENCES push_devices(endpoint) ON DELETE CASCADE, next_at INTEGER NOT NULL, PRIMARY KEY(id,endpoint))");
    this.sql.exec("CREATE INDEX IF NOT EXISTS push_due ON push_delivery(next_at)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS push_settings(id INTEGER PRIMARY KEY, paused INTEGER NOT NULL)");
  }
  deviceCount() { return Number(this.sql.exec("SELECT count(*) AS n FROM push_devices").one().n); }
  paused() { return this.sql.exec("SELECT paused FROM push_settings WHERE id=1").toArray()[0]?.paused === 1; }
  pause(value: boolean) {
    this.storage.transactionSync(() => {
      this.sql.exec("INSERT OR REPLACE INTO push_settings VALUES(1,?)", Number(value));
      if (value) this.sql.exec("DELETE FROM push_delivery");
    });
  }
  register(input: unknown) {
    const s = input as Subscription;
    const endpoint = validatedEndpoint(s?.endpoint);
    if (!s.keys || typeof s.keys.auth !== "string" || !/^[\w-]{22}$/.test(s.keys.auth) ||
        typeof s.keys.p256dh !== "string" || !/^B[\w-]{86}$/.test(s.keys.p256dh)) throw invalid("Invalid subscription keys");
    if (!this.registered(endpoint) && this.deviceCount() >= 2)
      throw invalid("Remove an existing device before registering a third");
    const subscription = JSON.stringify({ endpoint, keys: { auth: s.keys.auth, p256dh: s.keys.p256dh } });
    this.sql.exec("INSERT INTO push_devices VALUES(?,?) ON CONFLICT(endpoint) DO UPDATE SET subscription=excluded.subscription", endpoint, subscription);
  }
  remove(endpoint: unknown) { this.sql.exec("DELETE FROM push_devices WHERE endpoint=?", validatedEndpoint(endpoint)); }
  registered(endpoint: unknown) { return !!this.sql.exec("SELECT 1 FROM push_devices WHERE endpoint=?", validatedEndpoint(endpoint)).toArray().length; }
  enqueue(event: Notice, earliest = 0) {
    const url = new URL(event.url);
    const item = url.searchParams.get("item");
    if (!item || event.url !== conversationURL(this.origin, item) || url.protocol !== "https:" ||
        !/^[\w:-]{1,100}$/.test(event.id) || !event.body.trim() || event.body.length > 160 || /[\r\n]/.test(event.body)) throw invalid("Invalid notification");
    if (this.paused() || !this.sql.exec("SELECT 1 FROM push_devices LIMIT 1").toArray().length) return;
    if (this.sql.exec("INSERT OR IGNORE INTO push_events VALUES(?,?,?,?)", event.id, event.body, event.url, Date.now()).rowsWritten) {
      this.sql.exec("INSERT INTO push_delivery SELECT ?,endpoint,? FROM push_devices", event.id, earliest);
    }
  }
  nextDue() {
    const next = this.sql.exec("SELECT MIN(next_at) AS at FROM push_delivery").one().at;
    return typeof next === "number" ? next : null;
  }
  private active?: Promise<void>;
  flush(key: string, send: typeof fetch = fetch) {
    if (!this.active) this.active = this.deliver(key, send).finally(() => { this.active = undefined; });
    return this.active;
  }
  private async deliver(key: string, send: typeof fetch) {
    this.sql.exec("DELETE FROM push_events WHERE created < ?", Date.now() - 7 * DAY);
    // Keep each invocation within the Workers subrequest budget. Cron also
    // recovers a committed write if the isolate died before its immediate drain.
    for (let n = 0; n < 24; n++) {
      const row = this.sql.exec("SELECT e.id,e.body,e.url,d.endpoint,s.subscription FROM push_delivery d JOIN push_events e USING(id) JOIN push_devices s USING(endpoint) WHERE d.next_at<=? ORDER BY d.next_at,e.created LIMIT 1", Date.now()).toArray()[0];
      if (!row) break;
      this.sql.exec("UPDATE push_delivery SET next_at=? WHERE id=? AND endpoint=?", Date.now()+60000, row.id, row.endpoint);
      try {
        const subscription = JSON.parse(String(row.subscription));
        const payload = await buildPushPayload({
          data: { id: String(row.id), body: String(row.body), url: String(row.url) },
          options: { ttl: 3600, urgency: "high" }
        }, { ...subscription, expirationTime: null }, {
          subject: this.origin, privateKey: JSON.parse(key).d, publicKey: vapidPublic(key)!
        });
        if (!this.sql.exec("SELECT 1 FROM push_delivery WHERE id=? AND endpoint=?", row.id, row.endpoint).toArray().length) continue;
        const res = await send(subscription.endpoint, { ...payload, redirect: "error", signal: AbortSignal.timeout(10000) });
        if (String(row.id).startsWith("test:")) console.info("Iris test notification", { event:row.id, providerStatus:res.status });
        if (res.status === 410 || res.status === 404) {
          this.sql.exec("DELETE FROM push_devices WHERE endpoint=? AND subscription=?", row.endpoint, row.subscription);
        } else if (res.ok) {
          this.sql.exec("DELETE FROM push_delivery WHERE id=? AND endpoint=?", row.id, row.endpoint);
        }
      } catch { /* Retry this subscription on the next sweep. Never log capability URLs. */ }
    }
  }
}
