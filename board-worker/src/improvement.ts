import { invalid } from "./rules";
import type { Store } from "./store";

const PROJECT = "iris-improvements";
const CHOICES = ["未判断", "やる", "観測待ち", "凍結", "完了"];
const ID = /^[a-z0-9-]{1,80}$/;
type Row = { id: string; title: string; body: string; source: string; rev: number; result_rev: number; result: string; choice: string; reason: string; changed: number; models: number; imported: number };
function line(value: unknown, max: number, optional = false): string {
  if (typeof value !== "string" || value.length > max || (!optional && !value.trim())) throw invalid("Invalid review text");
  return value.trim();
}
function natural(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) throw invalid("Invalid revision");
  return Number(value);
}
export class Improvements {
  constructor(private storage: DurableObjectStorage, private board: Store) {}
  init() {
    this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS improvement_inputs(id TEXT PRIMARY KEY,title TEXT NOT NULL,body TEXT NOT NULL,source TEXT NOT NULL,rev INTEGER NOT NULL,result_rev INTEGER NOT NULL DEFAULT 0,result TEXT NOT NULL DEFAULT '',choice TEXT NOT NULL DEFAULT '未判断',reason TEXT NOT NULL DEFAULT '',changed INTEGER NOT NULL,models INTEGER NOT NULL DEFAULT 0,imported INTEGER NOT NULL DEFAULT 0,entry TEXT NOT NULL DEFAULT '')`);
    this.storage.sql.exec("CREATE TABLE IF NOT EXISTS improvement_status(slot INTEGER PRIMARY KEY,payload TEXT NOT NULL)");
    this.storage.sql.exec("CREATE TABLE IF NOT EXISTS improvement_decisions(seq INTEGER PRIMARY KEY,id TEXT NOT NULL,rev INTEGER NOT NULL,choice TEXT NOT NULL,reason TEXT NOT NULL,at INTEGER NOT NULL)");
    this.storage.sql.exec("CREATE INDEX IF NOT EXISTS improvement_decisions_id ON improvement_decisions(id,seq)");
    this.storage.sql.exec("CREATE TABLE IF NOT EXISTS improvement_auto(id TEXT PRIMARY KEY)");
    this.storage.sql.exec("CREATE TABLE IF NOT EXISTS improvement_nights(day TEXT PRIMARY KEY,detail TEXT NOT NULL,at INTEGER NOT NULL)");
    this.storage.sql.exec("CREATE TABLE IF NOT EXISTS improvement_cards(id TEXT PRIMARY KEY)");
  }
  run(agent: boolean, payload: unknown): Record<string, unknown> {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw invalid('Expected review object');
    const args = payload as Record<string, unknown>;
    const sql = this.storage.sql;
    return this.storage.transactionSync(() => {
      const now = Date.now();
      if (!agent && args.op === "list") {
        const status = sql.exec<{payload:string}>("SELECT payload FROM improvement_status WHERE slot=1").toArray()[0];
        return {ok:true, nights:sql.exec("SELECT day,detail FROM improvement_nights ORDER BY day DESC LIMIT 7").toArray(), items:sql.exec("SELECT * FROM improvement_inputs ORDER BY changed DESC,id").toArray(), status:status ? JSON.parse(status.payload) : null};
      }
      if (agent && args.op === "pending") {
        const models = natural(args.models ?? 0);
        if (models > 3) throw invalid("Unknown models");
        return {ok:true, paused:this.board.pauseState().paused, items:sql.exec("SELECT id,title,body,source,rev,models FROM improvement_inputs WHERE (result_rev < rev OR (models & ?) != ?) AND choice NOT IN ('凍結','完了') ORDER BY (result_rev < rev) DESC,changed,id LIMIT 8",models,models).toArray()};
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
        sql.exec("INSERT OR REPLACE INTO improvement_status VALUES(1,?)",JSON.stringify({at:now,phase,detail:line(args.detail,500,true)}));
        return {ok:true};
      }
      const id = line(args.id,80);
      if (!ID.test(id)) throw invalid("Invalid id");
      const old = sql.exec<Row>("SELECT * FROM improvement_inputs WHERE id=?",id).toArray()[0];
      if (!agent && args.op === "history") {
        return {ok:true,items:sql.exec("SELECT rev,choice,reason,at FROM improvement_decisions WHERE id=? ORDER BY seq DESC LIMIT 50",id).toArray()};
      }
      const discover = agent && args.op === "discover";
      if (args.op === "submit" || discover) {
        if (agent && this.board.pauseState().paused) throw invalid("Review paused");
        if ((agent && !discover) ? !/^git-[0-9a-f]{40}$/.test(id) : !/^memo-[0-9a-f-]{36}$/.test(id)) throw invalid("Invalid source id");
        const title=line(args.title,160), body=line(args.body,5000), source=line(args.source,500,true);
        if (source && !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues\/\d+|pull\/\d+|commit\/[0-9a-f]{40})$/.test(source)) throw invalid("Expected a GitHub source link");
        const unchanged = Boolean(old && old.title===title && old.body===body && old.source===source);
        if (discover) {
          if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(issues|pull)\/\d+$/.test(source)) throw invalid("Invalid GitHub item");
          if (old && old.source!==source) throw invalid("Conflicting source");
          if (old && !old.imported) return {ok:true,id,rev:old.rev};
        }
        if (old && unchanged && !discover) return {ok:true,id,rev:old.rev};
        if (old && !discover && (agent || old.rev!==natural(args.rev))) throw invalid("Input has changed");
        if (!old && sql.exec<{n:number}>("SELECT count(*) AS n FROM improvement_inputs").one().n >= 500) throw invalid("Inbox is full");
        if (old && !unchanged) sql.exec("UPDATE improvement_inputs SET title=?,body=?,source=?,rev=rev+1,models=0,imported=?,changed=? WHERE id=?",title,body,source,Number(discover),now,id);
        else if (!old) sql.exec("INSERT INTO improvement_inputs(id,title,body,source,rev,changed,imported) VALUES(?,?,?,?,1,?,?)",id,title,body,source,now,Number(discover));
        const entry = agent ? "VPS · GitHub" : String(args.browserFamily ?? "その他")+" · "+(args.voice===true ? "音声入力" : "テキスト入力");
        sql.exec("UPDATE improvement_inputs SET entry=? WHERE id=?",entry,id);
        const rev = (old?.rev ?? 0) + (unchanged ? 0 : 1);
        if (discover && (args.state==="closed" || args.state==="open")) {
          const automatic=sql.exec("SELECT id FROM improvement_auto WHERE id=?",id).toArray().length>0;
          const hasDecision=sql.exec("SELECT 1 FROM improvement_decisions WHERE id=? LIMIT 1",id).toArray().length>0;
          const choice=args.state==="closed" ? "凍結" : "観測待ち";
          if ((automatic || !hasDecision) && (old?.choice!==choice || !unchanged)) {
            const reason=args.state==="closed" ? "GitHub の原本が閉じたため自動凍結。再オープンで観測を再開。" : "GitHub の原本で対応中。CI失敗または通常利用の不具合で見直す。";
            sql.exec("UPDATE improvement_inputs SET choice=?,reason=?,changed=? WHERE id=?",choice,reason,now,id);
            sql.exec("INSERT OR IGNORE INTO improvement_auto VALUES(?)",id);
            sql.exec("INSERT INTO improvement_decisions(id,rev,choice,reason,at) VALUES(?,?,?,?,?)",id,rev,choice,reason,now);
          }
        }
        return {ok:true,id,rev};
      }
      if (!old || old.rev!==natural(args.rev)) throw invalid("Unknown or changed input");
      if (agent && args.op === "result") {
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
        if (old.choice!=="やる") throw invalid("Select actionable first");
        if (!old.result_rev || old.rev!==old.result_rev) throw invalid("Current review required");
        const card="improve/"+id+"-r"+old.rev;
        if (sql.exec("SELECT id FROM improvement_cards WHERE id=?",card).toArray().length) return {ok:true,id:card};
        const created=this.board.upsertItem("page:owner",{item_id:card,kind:"task",state:"planned",project:PROJECT,title:old.title,...(old.source ? {source_ref:old.source}:{}),expected_revision:0});
        this.board.addEvent("page:owner",{item_id:card,kind:"note",text:old.body.slice(0,550)+"\n\n"+old.result.slice(0,1250)+"\n\n判断："+old.choice+" "+old.reason.slice(0,130)});
        sql.exec("INSERT INTO improvement_cards VALUES(?)",card);
        return {ok:true,id:created.item.item_id};
      }
      throw invalid("Unknown review operation");
    });
  }
}
