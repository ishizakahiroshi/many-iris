import { needsThirdReview } from "./review-consensus";
import { invalid } from "./rules";
import type { Store } from "./store";

const PROJECT = "iris-improvements";
const CHOICES = ["未判断", "やる", "観測待ち", "凍結", "完了"];
const ID = /^[a-z0-9-]{1,80}$/;
// A bare #number has no repository context. Keep it as text.
function singleIssueRef(body: string): string | null {
  const refs = new Set<string>();
  const tokens = /(?:^|[\s([{<「（：])((?:https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/[1-9]\d*)(?:#issuecomment-\d+)?|[\w.-]+\/[\w.-]+#[1-9]\d*)(?=$|[\s)\]}>。、）」,;!]|\.(?:\s|$))/gi;
  for (const match of body.matchAll(tokens)) {
    refs.add(match[1].replace(/#issuecomment-\d+$/i, "").toLowerCase());
  }
  return refs.size === 1 ? [...refs][0] : null;
}
type Row = { id: string; title: string; body: string; source: string; rev: number; result_rev: number; result: string; choice: string; reason: string; changed: number; models: number; imported: number };
function line(value: unknown, max: number, optional = false): string {
  if (typeof value !== "string" || value.length > max || (!optional && !value.trim())) throw invalid("Invalid review text");
  return value.trim();
}
function natural(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) throw invalid("Invalid revision");
  return Number(value);
}
type Closure = {kind:"done"|"frozen"|"missing"; reason:string; evidence:string; targets:string[]};
function readClosure(value:unknown, source:string):Closure {
  if (!value || typeof value!=="object") throw invalid("Invalid closure");
  const {kind, reason, evidence, targets} = value as Record<string,unknown>;
  if (kind!=="done" && kind!=="frozen" && kind!=="missing") throw invalid("Invalid closure kind");
  if (typeof evidence!=="string" || !(evidence===source || (evidence.startsWith(source+"#") && /^#issuecomment-\d+$/.test(evidence.slice(source.length))))) throw invalid("Invalid closure source");
  const base = source.split("/").slice(0,5).join("/")+"/";
  if (!Array.isArray(targets) || targets.length>12 || !targets.every(t=>typeof t==="string" && t.startsWith(base) && /^(issues|pull)\/[1-9]\d*$/.test(t.slice(base.length)))) throw invalid("Invalid closure destination");
  return {kind,reason:line(reason,500),evidence,targets};
}
export class Improvements {
  constructor(private storage: DurableObjectStorage, private board: Store, private newId: (day: string | null, prefix?: string) => string) {}
  private cardsForRoot(root: string) {
    const prefix = "improve/"+root+"-r";
    return this.storage.sql.exec<{id:string,state:string|null,handoff_state:string|null,request_id:string|null,generation:number|null}>(
      "SELECT c.id,b.state,b.handoff_state,b.handoff_request AS request_id,b.handoff_generation AS generation FROM improvement_cards c LEFT JOIN board_items b ON b.item_id=c.id WHERE c.id >= ? AND c.id < ? ORDER BY c.id",
      prefix+"0",prefix+":").toArray().filter(row => /^[1-9]\d*$/.test(row.id.slice(prefix.length)));
  }
  init() {
    this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS improvement_inputs(id TEXT PRIMARY KEY,title TEXT NOT NULL,body TEXT NOT NULL,source TEXT NOT NULL,rev INTEGER NOT NULL,result_rev INTEGER NOT NULL DEFAULT 0,result TEXT NOT NULL DEFAULT '',choice TEXT NOT NULL DEFAULT '未判断',reason TEXT NOT NULL DEFAULT '',changed INTEGER NOT NULL,models INTEGER NOT NULL DEFAULT 0,imported INTEGER NOT NULL DEFAULT 0,entry TEXT NOT NULL DEFAULT '')`);
    this.storage.sql.exec("CREATE TABLE IF NOT EXISTS improvement_status(slot INTEGER PRIMARY KEY,payload TEXT NOT NULL)");
    this.storage.sql.exec("CREATE TABLE IF NOT EXISTS improvement_versions(id TEXT NOT NULL,rev INTEGER NOT NULL,title TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(id,rev))");
    this.storage.sql.exec("CREATE TABLE IF NOT EXISTS improvement_decisions(seq INTEGER PRIMARY KEY,id TEXT NOT NULL,rev INTEGER NOT NULL,choice TEXT NOT NULL,reason TEXT NOT NULL,at INTEGER NOT NULL)");
    this.storage.sql.exec("CREATE INDEX IF NOT EXISTS improvement_decisions_id ON improvement_decisions(id,seq)");
    this.storage.sql.exec("CREATE TABLE IF NOT EXISTS improvement_closures(id TEXT PRIMARY KEY,payload TEXT NOT NULL)");
    this.storage.sql.exec("CREATE TABLE IF NOT EXISTS improvement_auto(id TEXT PRIMARY KEY)");
    this.storage.sql.exec("CREATE TABLE IF NOT EXISTS improvement_deployments(seq INTEGER PRIMARY KEY,git TEXT NOT NULL,version TEXT NOT NULL,at INTEGER NOT NULL)");
    this.storage.sql.exec("CREATE TABLE IF NOT EXISTS improvement_nights(day TEXT PRIMARY KEY,detail TEXT NOT NULL,at INTEGER NOT NULL)");
    this.storage.sql.exec("CREATE TABLE IF NOT EXISTS improvement_sources(id TEXT PRIMARY KEY,stamp TEXT NOT NULL)");
    this.storage.sql.exec("CREATE TABLE IF NOT EXISTS improvement_pilot(slot INTEGER PRIMARY KEY,expires INTEGER NOT NULL,granted_by TEXT NOT NULL)");
    this.storage.sql.exec("CREATE TABLE IF NOT EXISTS improvement_pairs(day TEXT NOT NULL,actor TEXT NOT NULL,input TEXT NOT NULL,card TEXT NOT NULL,PRIMARY KEY(day,actor),UNIQUE(input,actor))");
    this.storage.sql.exec("CREATE TABLE IF NOT EXISTS improvement_cards(id TEXT PRIMARY KEY)");
    this.storage.sql.exec("CREATE TABLE IF NOT EXISTS improvement_threads(input TEXT PRIMARY KEY, root TEXT NOT NULL, received INTEGER NOT NULL, entry TEXT NOT NULL, original_source TEXT NOT NULL, original_title TEXT NOT NULL, original_body TEXT NOT NULL, cited TEXT)");
    this.storage.sql.exec("CREATE TABLE IF NOT EXISTS improvement_card_notes(input TEXT NOT NULL, rev INTEGER NOT NULL, card TEXT NOT NULL, PRIMARY KEY(input,rev))");
    this.storage.sql.exec("CREATE INDEX IF NOT EXISTS improvement_input_by_source ON improvement_inputs(source COLLATE NOCASE)");
    const migrated = this.storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='improvement_pending_refs'").toArray().length;
    this.storage.transactionSync(() => {
      this.storage.sql.exec("CREATE TABLE IF NOT EXISTS improvement_pending_refs(input TEXT PRIMARY KEY, ref TEXT NOT NULL)");
      if (!migrated) {
        const receipts = this.storage.sql.exec<{input:string,original_body:string}>("SELECT input,original_body FROM improvement_threads WHERE input=root AND cited IS NULL AND original_source='' AND entry<>'VPS · GitHub'").toArray();
        for (const receipt of receipts) {
          const ref = singleIssueRef(receipt.original_body);
          if (ref) this.storage.sql.exec("INSERT INTO improvement_pending_refs VALUES(?,?)",receipt.input,ref);
        }
      }
    });
  }
  private matchingInput(ref: string, exclude: string): {root:string, cited:string|null} | null {
    const short = /^([\w.-]+\/[\w.-]+)#([1-9]\d*)$/i.exec(ref);
    const issues = short ? "https://github.com/"+short[1]+"/issues/"+short[2] : ref;
    const pulls = short ? "https://github.com/"+short[1]+"/pull/"+short[2] : ref;
    const matches = this.storage.sql.exec<{id:string,root:string}>("SELECT i.id,COALESCE(t.root,i.id) AS root FROM improvement_inputs i LEFT JOIN improvement_threads t ON t.input=i.id WHERE i.source COLLATE NOCASE IN (?,?) AND i.id<>?",issues,pulls,exclude).toArray();
    const root = matches[0]?.root;
    if (!root || root === exclude || matches.some(row=>row.root!==root)) return null;
    // A linked child can cite a different Issue from its parent. Keep the
    // original source-bearing receipt for a citation when it can be identified.
    const cited = matches.length === 1 ? matches[0].id : matches.find(row=>row.id===root)?.id ?? null;
    return {root,cited};
  }
  private pairReports() {
    return this.storage.sql.exec<{actor:string,input:string,card:string,day:string}>("SELECT actor,input,card,day FROM improvement_pairs ORDER BY day DESC LIMIT 14").toArray().map(row=>{
          const view=this.board.chatView(row.card);
          const replies=(view.messages as {actor:string,role:string,text:string}[]).filter(m=>m.actor===row.actor && m.role!=="owner" && m.text);
          const reports=(view.notes as {actor:string,text:string}[]).filter(n=>n.actor===row.actor && /^\[(完了|要確認|失敗)\]/.test(n.text));
          const report=replies.at(-1)?.text || reports.at(-1)?.text || "";
          const substantive=/根拠|推奨|未確認|要対応|正常|観測待ち|凍結/.test(report);
          return {...row,state:(view.item as {state:string}).state,report:report.slice(0,1700),substantive};
        });
  }
  run(agent: boolean, payload: unknown): Record<string, unknown> {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw invalid('Expected review object');
    const args = payload as Record<string, unknown>;
    const sql = this.storage.sql;
    return this.storage.transactionSync(() => {
      const now = Date.now();
      if (!agent && args.op === "pilot") {
        if (typeof args.enabled!=="boolean") throw invalid("Expected pilot selection");
        const grant=sql.exec<{expires:number}>("SELECT expires FROM improvement_pilot WHERE slot=1").toArray()[0];
        const expires=args.enabled ? (grant && grant.expires>now ? grant.expires : now+2*86400000) : 0;
        sql.exec("INSERT OR REPLACE INTO improvement_pilot VALUES(1,?,?)",expires,"page:owner");
        return {ok:true,expires};
      }
      if (!agent && args.op === "list") {
        const status = sql.exec<{payload:string}>("SELECT payload FROM improvement_status WHERE slot=1").toArray()[0];
        const checked = sql.exec<{payload:string}>("SELECT payload FROM improvement_status WHERE slot=2").toArray()[0];
        const grant=sql.exec<{expires:number}>("SELECT expires FROM improvement_pilot WHERE slot=1").toArray()[0];
        const pairs=this.pairReports();
        const releases=sql.exec("SELECT git,version,at FROM improvement_deployments ORDER BY seq DESC LIMIT 7").toArray();
        return {ok:true, releases, pilotUntil:grant?.expires ?? 0, pairs, nights:sql.exec("SELECT day,detail FROM improvement_nights ORDER BY day DESC LIMIT 7").toArray(), items:sql.exec<{closure_json:string|null}>("SELECT i.*, c.payload AS closure_json FROM improvement_inputs i LEFT JOIN improvement_closures c ON c.id=i.id ORDER BY i.changed DESC,i.id").toArray().map(({closure_json,...item})=>({...item,closure:closure_json ? JSON.parse(closure_json) : null})), status:status ? JSON.parse(status.payload) : null, check:checked ? JSON.parse(checked.payload) : null};
      }
      // The morning count: when the VPS last read every Issue・PR to the end, and how many
      // handoff candidates there were then. A failed check keeps both and only adds when it failed,
      // so a half-done import never shows as a fresh number. The minute status (slot 1) is separate.
      if (agent && args.op === "checked") {
        if (args.outcome!=="ok" && args.outcome!=="failed") throw invalid("Invalid check outcome");
        const stored = sql.exec<{payload:string}>("SELECT payload FROM improvement_status WHERE slot=2").toArray()[0];
        const last = stored ? JSON.parse(stored.payload) as {at:number,count:number,failedAt:number} : {at:0,count:0,failedAt:0};
        let next = {...last, failedAt:now};
        if (args.outcome==="ok") {
          if (!this.board.pauseState().paused) {
            for (const row of sql.exec<{input:string,ref:string}>("SELECT input,ref FROM improvement_pending_refs").toArray()) {
              const cited = this.matchingInput(row.ref, row.input)?.cited;
              if (cited) {
                sql.exec("UPDATE improvement_threads SET cited=? WHERE input=? AND cited IS NULL",cited,row.input);
                sql.exec("DELETE FROM improvement_pending_refs WHERE input=?",row.input);
              }
            }
          }
          const actionable = sql.exec<{payload:string}>("SELECT c.payload FROM improvement_inputs i JOIN improvement_closures c ON c.id=i.id WHERE i.choice='やる'").toArray();
          next = {at:now, count:actionable.filter(row=>(JSON.parse(row.payload) as Closure).kind==="missing").length, failedAt:0};
        }
        sql.exec("INSERT OR REPLACE INTO improvement_status VALUES(2,?)",JSON.stringify(next));
        return {ok:true};
      }
      if (agent && args.op === "pending") {
        const models = natural(args.models ?? 0);
        if (models > 3) throw invalid("Unknown models");
        const grant=sql.exec<{expires:number}>("SELECT expires FROM improvement_pilot WHERE slot=1").toArray()[0];
        const candidates:string[]=[];
        if ((models & 2) && grant && grant.expires>now) {
          const since=new Date(now-2*86400000+9*3600000).toISOString().slice(0,10);
          const reports=this.pairReports().filter(p=>p.day>=since);
          for (const id of new Set(reports.map(p=>p.input))) {
            if (needsThirdReview(reports.filter(p=>p.input===id))) candidates.push(id);
          }
        }
        const eligible=candidates.length ? "id IN ("+candidates.map(()=>"?").join(",")+")" : "0";
        const query="WITH inbox AS (SELECT id,title,body,source,rev,result_rev,choice,changed,models,"+eligible+" AS public_trial FROM improvement_inputs) SELECT id,title,body,source,rev,models,public_trial FROM inbox WHERE (result_rev<rev OR ((? & 1)=1 AND (models & 1)=0) OR (public_trial AND (models & 2)=0)) AND choice NOT IN ('凍結','完了') AND id NOT IN (SELECT id FROM improvement_closures JOIN improvement_auto USING(id)) ORDER BY (result_rev<rev) DESC,changed,id LIMIT 8";
        return {ok:true,closureVersion:1,paused:this.board.pauseState().paused,items:sql.exec(query,...candidates,models).toArray()};
      }
      if (agent && args.op === "night") {
        const day = line(args.day,10), detail = line(args.detail,500);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw invalid("Invalid date");
        sql.exec("INSERT OR REPLACE INTO improvement_nights VALUES(?,?,?)",day,detail,now);
        return {ok:true};
      }
      if (agent && args.op === "status") {
        const phase = line(args.phase, 20);
        if (!["巡回済み","失敗","停止中","確認中"].includes(phase)) throw invalid("Invalid phase");
        if (args.release && typeof args.release==="object" && "git" in args.release && "version" in args.release) {
          const git=line(args.release.git,40), version=line(args.release.version,36);
          const last=sql.exec<{version:string}>("SELECT version FROM improvement_deployments ORDER BY seq DESC LIMIT 1").toArray()[0];
          if (last?.version!==version) sql.exec("INSERT INTO improvement_deployments(git,version,at) VALUES(?,?,?)",git,version,now);
        }
        sql.exec("INSERT OR REPLACE INTO improvement_status VALUES(1,?)",JSON.stringify({at:now,phase,detail:line(args.detail,500,true)}));
        return {ok:true};
      }
      const id = line(args.id,80);
      if (!ID.test(id)) throw invalid("Invalid id");
      const old = sql.exec<Row>("SELECT * FROM improvement_inputs WHERE id=?",id).toArray()[0];
      if (!agent && args.op === "history") {
        const receipt=sql.exec("SELECT root,received,entry,original_source,original_title,original_body,cited FROM improvement_threads WHERE input=?",id).toArray()[0] ?? null;
        // Only promoted work in this thread. A citation is never a handoff.
        const work = old ? this.cardsForRoot(String(receipt?.root ?? id)) : [];
        return {ok:true,receipt,work,versions:sql.exec("SELECT rev,title,body FROM improvement_versions WHERE id=? ORDER BY rev DESC LIMIT 10",id).toArray(),items:sql.exec("SELECT rev,choice,reason,at FROM improvement_decisions WHERE id=? ORDER BY seq DESC LIMIT 50",id).toArray()};
      }
      const discover = agent && args.op === "discover";
      if (args.op === "submit" || discover) {
        if (agent && this.board.pauseState().paused) throw invalid("Review paused");
        if ((agent && !discover) ? !/^git-[0-9a-f]{40}$/.test(id) : !/^memo-[0-9a-f-]{36}$/.test(id)) throw invalid("Invalid source id");
        const title=line(args.title,160), body=line(args.body,5000), source=line(args.source,500,true);
        if (source && !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues\/\d+|pull\/\d+|commit\/[0-9a-f]{40})$/.test(source)) throw invalid("Expected a GitHub source link");
        const unchanged = Boolean(old && old.title===title && old.body===body && old.source===source);
        // A link in prose is evidence. An explicit source field identifies the work.
        const relatedInput=args.related_input;
        const ref = !agent && !old && relatedInput === undefined && !source ? singleIssueRef(body) : null;
        const cited = ref ? this.matchingInput(ref,id)?.cited ?? null : null;
        let thread=id;
        if (!agent && !old && relatedInput === undefined && /\/(?:issues|pull)\/[1-9]\d*$/.test(source)) {
          thread=this.matchingInput(source,id)?.root ?? id;
        }
        if (relatedInput !== undefined) {
          if (agent) throw invalid("Only the owner can relate inputs");
          const related = line(relatedInput,80);
          if (related === id || !sql.exec("SELECT 1 FROM improvement_inputs WHERE id=?",related).toArray().length)
            throw invalid("Unknown related input");
          const root = sql.exec<{root:string}>("SELECT root FROM improvement_threads WHERE input=?",related).toArray()[0]?.root ?? related;
          if (old) {
            if (sql.exec<{root:string}>("SELECT root FROM improvement_threads WHERE input=?",id).toArray()[0]?.root !== root)
              throw invalid("Input already belongs to another thread");
          }
          thread=root;
        }
        const closure = discover && args.state==="closed" && args.closure!=null ? readClosure(args.closure,source) : null;
        if (discover) {
          if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(issues|pull)\/\d+$/.test(source)) throw invalid("Invalid GitHub item");
          if (old && old.source!==source) throw invalid("Conflicting source");
          const stamp = args.updatedAt;
          if (closure && typeof stamp!=="string") throw invalid("Closure requires source timestamp");
          if (stamp!==undefined && (typeof stamp!=="string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(stamp))) throw invalid("Invalid source timestamp");
          if (typeof stamp==="string") {
            const previous=sql.exec<{stamp:string}>("SELECT stamp FROM improvement_sources WHERE id=?",id).toArray()[0]?.stamp;
            if (previous && stamp<previous) return {ok:true,id,rev:old?.rev,closureChecked:true,superseded:true};
            sql.exec("INSERT OR REPLACE INTO improvement_sources VALUES(?,?)",id,stamp);
            if (args.state==="open") sql.exec("DELETE FROM improvement_closures WHERE id=?",id);
            if (closure) sql.exec("INSERT OR REPLACE INTO improvement_closures VALUES(?,?)",id,JSON.stringify(closure));
            if (old && !old.imported && previous!==stamp) {
              sql.exec("UPDATE improvement_inputs SET rev=rev+1,models=0,changed=? WHERE id=?",now,id);
              return {ok:true,id,rev:old.rev+1,closureChecked:!!closure};
            }
          }
          if (old && !old.imported) return {ok:true,id,rev:old.rev,closureChecked:!!closure};
        }
        if (old && unchanged && !discover) return {ok:true,id,rev:old.rev};
        // The patrol's nightly batch is named by its last commit, and the patrol resends a staged batch
        // until it is taken. A later attempt carries another date and CI list: the board keeps the copy it
        // has and answers that it was received, so the patrol moves on (a refusal held it from 2026-11-30).
        if (old && agent && !discover) return {ok:true,id,rev:old.rev,kept:true};
        if (old && !discover && (agent || old.rev!==natural(args.rev))) throw invalid("Input has changed");
        if (!old && sql.exec<{n:number}>("SELECT count(*) AS n FROM improvement_inputs").one().n >= 500) throw invalid("Inbox is full");
        if (old && !unchanged) sql.exec("INSERT OR IGNORE INTO improvement_versions VALUES(?,?,?,?)",id,old.rev,old.title,old.body);
        if (old && !unchanged) sql.exec("UPDATE improvement_inputs SET title=?,body=?,source=?,rev=rev+1,models=0,imported=?,changed=? WHERE id=?",title,body,source,Number(discover),now,id);
        else if (!old) sql.exec("INSERT INTO improvement_inputs(id,title,body,source,rev,changed,imported) VALUES(?,?,?,?,1,?,?)",id,title,body,source,now,Number(discover));
        const entry = agent ? "VPS · GitHub" : String(args.browserFamily ?? "その他")+" · "+(args.voice===true ? "音声入力" : "テキスト入力");
        if (!old) sql.exec("INSERT INTO improvement_threads VALUES(?,?,?,?,?,?,?,?)",id,thread,now,entry,source,title,body,cited);
        if (ref && !cited) sql.exec("INSERT INTO improvement_pending_refs VALUES(?,?)",id,ref);
        const deployed=typeof args.deployedGit==="string" && /^[0-9a-f]{40}$/.test(args.deployedGit) && !agent ? " · 本番 "+args.deployedGit.slice(0,8) : "";
        sql.exec("UPDATE improvement_inputs SET entry=? WHERE id=?",entry+deployed,id);
        const rev = (old?.rev ?? 0) + (unchanged ? 0 : 1);
        if (discover && (args.state==="closed" || args.state==="open")) {
          const automatic=sql.exec("SELECT id FROM improvement_auto WHERE id=?",id).toArray().length>0;
          const hasDecision=sql.exec("SELECT 1 FROM improvement_decisions WHERE id=? LIMIT 1",id).toArray().length>0;
          const choice = closure?.kind==="missing" ? "やる" : closure?.kind==="done" ? "完了" : args.state==="closed" ? "凍結" : "観測待ち";
          const reason = closure?.reason ?? (args.state==="closed" ? "GitHub の原本が閉じたため自動凍結。再オープンで観測を再開。" : "GitHub の原本で対応中。CI失敗または通常利用の不具合で見直す。");
          if ((automatic || !hasDecision) && (old?.choice!==choice || old?.reason!==reason || !unchanged)) {
            sql.exec("UPDATE improvement_inputs SET choice=?,reason=?,changed=? WHERE id=?",choice,reason,now,id);
            sql.exec("INSERT OR IGNORE INTO improvement_auto VALUES(?)",id);
            sql.exec("INSERT INTO improvement_decisions(id,rev,choice,reason,at) VALUES(?,?,?,?,?)",id,rev,choice,reason,now);
          }
        }
        return {ok:true,id,rev,closureChecked:!!closure};
      }
      if (!old || old.rev!==natural(args.rev)) throw invalid("Unknown or changed input");
      if (agent && args.op === "pair") {
        if (this.board.pauseState().paused || ["完了","凍結"].includes(old.choice)) return {ok:true,queued:false};
        const grant=sql.exec<{expires:number,granted_by:string}>("SELECT expires,granted_by FROM improvement_pilot WHERE slot=1").toArray()[0];
        if (!grant || grant.expires<=now) return {ok:true,queued:false};
        if (!/^git-[0-9a-f]{40}$/.test(id) || old.source!=="https://github.com/ishizakahiroshi/many-iris/commit/"+id.slice(4)) throw invalid("Expected Iris commit");
        const day=new Date(now+9*3600000).toISOString().slice(0,10);
        if (sql.exec("SELECT 1 FROM improvement_pairs WHERE day=? OR input=? LIMIT 1",day,id).toArray().length) return {ok:true,queued:false};
        if (args.signal!=="ci-failed" && args.signal!=="overlap") throw invalid("Expected change to review");
        const signal=args.signal==="ci-failed" ? "CI失敗" : "同じファイルに複数変更";
        const title="Iris公開版 "+id.slice(4)+"（"+signal+"）。通常操作の機能回帰を読み取りのみで評価して。完了メモに「推奨＝やる・観測待ち・凍結の1つ」「根拠」「未確認」を記載。コード実行、変更、外部投稿は不要。";
        for (const actor of ["vps-claude","vps-devin"]) {
          const card="improve/"+id+"-"+actor;
          this.board.upsertItem(grant.granted_by,{item_id:card,title,project:PROJECT,kind:"task",state:"planned",source_ref:old.source,expected_revision:0});
          this.board.requestHandoff(grant.granted_by,{item_id:card,to:actor},this.newId);
          sql.exec("INSERT INTO improvement_pairs VALUES(?,?,?,?)",day,actor,id,card);
        }
        return {ok:true,queued:true};
      }
      if (agent && args.op === "result") {
        if (sql.exec("SELECT id FROM improvement_closures JOIN improvement_auto USING(id) WHERE id=?",id).toArray().length) return {ok:true,changed:false};
        const models = natural(args.models ?? 0);
        if (models > 3 || (old.models & models) !== old.models) throw invalid("Missing previous review");
        if (old.result_rev===old.rev && old.models===models) return {ok:true,changed:false};
        if (this.board.pauseState().paused || ["完了","凍結"].includes(old.choice)) return {ok:true,changed:false};
        const result=line(args.text,3500);
        sql.exec("UPDATE improvement_inputs SET result=?,result_rev=rev,models=?,changed=? WHERE id=?",result,models,now,id);
        return {ok:true,changed:true};
      }
      if (!agent && args.op === "decide") {
        const choice=line(args.choice,8), reason=line(args.reason,500);
        if (old.choice!==args.previousChoice || old.reason!==args.previousReason) throw invalid("Decision changed");
        if (!CHOICES.includes(choice)) throw invalid("Invalid decision");
        sql.exec("DELETE FROM improvement_auto WHERE id=?",id);
        if (old.choice===choice && old.reason===reason) return {ok:true};
        sql.exec("INSERT INTO improvement_decisions(id,rev,choice,reason,at) VALUES(?,?,?,?,?)",id,old.rev,choice,reason,now);
        sql.exec("UPDATE improvement_inputs SET choice=?,reason=?,changed=? WHERE id=?",choice,reason,now,id);
        return {ok:true};
      }
      if (!agent && args.op === "card") {
        if (this.board.pauseState().paused) throw invalid("Board paused");
        if (old.choice!=="やる") throw invalid("Select actionable first");
        const stored = sql.exec<{payload:string}>("SELECT payload FROM improvement_closures WHERE id=?",id).toArray()[0];
        const closure:Closure|null = stored ? JSON.parse(stored.payload) : null;
        if (old.result_rev!==old.rev && !closure) throw invalid("Review is not ready");
        const evidence=closure ? [closure.reason,closure.evidence,...closure.targets].join("\n") : old.result;
        const root = sql.exec<{root:string}>("SELECT root FROM improvement_threads WHERE input=?",id).toArray()[0]?.root ?? id;
        const parent = root === id ? old : sql.exec<Row>("SELECT * FROM improvement_inputs WHERE id=?",root).one();
        if (parent.choice !== "やる") throw invalid("Related input is not actionable");
        // Look up cards from earlier versions too. A legacy ambiguity needs reconciliation.
        const existing = this.cardsForRoot(root);
        if (existing.length > 1 || (existing.length && !existing[0].state)) throw invalid("Review existing cards");
        const card = existing[0]?.id ?? "improve/"+root+"-r"+parent.rev;
        if (existing.length === 0) {
          if (root !== id && parent.result_rev !== parent.rev &&
              !sql.exec("SELECT 1 FROM improvement_closures WHERE id=?",root).toArray().length) throw invalid("Parent review is not ready");
          this.board.upsertItem("page:owner",{item_id:card,kind:"task",state:"planned",project:PROJECT,title:parent.title,...(parent.source ? {source_ref:parent.source}:{}),expected_revision:0});
          sql.exec("INSERT INTO improvement_cards VALUES(?)",card);
          if (root !== id) {
            this.board.addEvent("page:owner",{item_id:card,kind:"note",text:"受付 "+root+" v"+parent.rev+"\n"+parent.body.slice(0,1100)+"\n"+parent.reason.slice(0,500)});
            sql.exec("INSERT INTO improvement_card_notes VALUES(?,?,?)",root,parent.rev,card);
          }
        } else if (existing[0].handoff_state === "unknown") {
          return {ok:true,id:card,state:"unknown",changed:false};
        } else if (existing[0].state === "done" || existing[0].state === "stopped") {
          return {ok:true,id:card,state:existing[0].state,changed:false};
        }
        if (sql.exec("SELECT 1 FROM improvement_card_notes WHERE input=? AND rev=?",id,old.rev).toArray().length)
          return {ok:true,id:card,changed:false};
        // An original, pre-migration promotion already wrote its note.
        if (!(existing.length && card === "improve/"+id+"-r"+old.rev)) {
          this.board.addEvent("page:owner",{item_id:card,kind:"note",text:"受付 "+id+" v"+old.rev+"\n"+old.body.slice(0,530)+"\n\n"+evidence.slice(0,1150)+"\n\n判断："+old.choice+" "+old.reason.slice(0,130)});
        }
        sql.exec("INSERT INTO improvement_card_notes VALUES(?,?,?)",id,old.rev,card);
        return {ok:true,id:card,changed:true};
      }
      throw invalid("Unknown review operation");
    });
  }
}
