// Local HTTP fixture for the ordinary owner, review service and board-writer paths.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BoardClient } from "../src/board-client.mjs";

const root = fileURLToPath(new URL("../../board-worker/", import.meta.url));
const dependencies = createRequire(createRequire(join(root, "package.json")).resolve("wrangler"));
const { Miniflare, convertV4MiniflareOptions } = dependencies("miniflare");
const digest = value => createHash("sha256").update(value).digest("hex");
const encoded = value => Buffer.from(JSON.stringify(value)).toString("base64url");

export async function openImprovementFixture() {
  const project = "iris-improvements", initiator = "fixture-owner", target = "local-claude";
  const keys = Object.fromEntries([initiator, target].map(actor => [actor, randomBytes(32).toString("hex")]));
  const reviewKey = randomBytes(32).toString("hex");
  const team = "https://access.example.invalid", audience = randomBytes(32).toString("hex");
  const email = "owner@example.invalid", kid = "fixture";
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {modulusLength:2048});
  const jwk = {...publicKey.export({format:"jwk"}), kid, alg:"RS256", use:"sig"};
  const signed = encoded({alg:"RS256",kid}) + "." + encoded({iss:team,aud:[audience],email,
    exp:Math.floor(Date.now()/1000)+600, sub:"fixture-owner",type:"app"});
  const token = signed + "." + sign("RSA-SHA256", Buffer.from(signed), privateKey).toString("base64url");
  const bundle = await dependencies("esbuild").build({entryPoints:[join(root,"src/index.ts")],
    bundle:true,platform:"browser",format:"esm",target:"es2022",external:["cloudflare:*"],
    loader:{".html":"text"},write:false,logLevel:"silent"});
  const lease = createServer();
  await new Promise((ok,fail)=>lease.once("error",fail).listen(0,"127.0.0.1",ok));
  const port = lease.address().port, base = "http://127.0.0.1:"+port;
  await new Promise((ok,fail)=>lease.close(err=>err ? fail(err) : ok()));
  const board = new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0].text,
    host:"127.0.0.1",port,compatibilityDate:"2026-11-01",compatibilityFlags:["global_fetch_strictly_public"],
    durableObjects:{BOARD:{className:"BoardStore",useSQLite:true}},kvNamespaces:["OAUTH_KV","DISPATCH_CAPACITY"],
    r2Buckets:["ATTACHMENTS"],bindings:{BOARD_WRITERS:JSON.stringify({schema_version:1,writers:
      Object.entries(keys).map(([actor,key])=>({actor,enabled:true,token_sha256:digest(key)}))}),
      BOARD_PUBLIC_ORIGIN:base,ACCESS_TEAM_DOMAIN:team,ACCESS_AUD:audience,BOARD_OWNERS:email,IRIS_REVIEW_KEY_HASH:digest(reviewKey)},
    outboundService:req=>req.url===team+"/cdn-cgi/access/certs" && req.method==="GET"
      ? Response.json({keys:[jwk]}) : new Response("External network disabled",{status:503})}));
  try {
    await board.ready;
    const url = base + "/board/mcp";
    const owner = new BoardClient({url,key:keys[initiator]});
    const post = async (review, input) => {
      const headers = review ? {"x-iris-review":"1",authorization:"Bearer "+reviewKey}
        : {origin:base,"cf-access-jwt-assertion":token};
      const res = await fetch(review ? url : base+"/api/improvements", {method:"POST",
        headers:{"content-type":"application/json",...headers},body:JSON.stringify(input)});
      const data = await res.json();
      assert.ok(res.ok && data.ok, "improvement "+input.op+" failed: "+JSON.stringify(data));
      return data;
    };
    async function promote(title) {
      const inputs = ["First observation","Related observation"].map(body => ({op:"submit",
        id:"memo-"+randomUUID(),rev:0,title,body,source:"https://github.com/example/demo/issues/42"}));
      for (const input of inputs) await post(false,input);
      const history = id => post(false,{op:"history",id});
      for (const input of inputs) {
        const {receipt} = await history(input.id);
        assert.equal(receipt.root,inputs[0].id);
        assert.equal(receipt.original_body,input.body);
        await post(true,{op:"result",id:input.id,rev:1,text:"Reviewed the synthetic observation"});
        await post(false,{op:"decide",id:input.id,rev:1,previousChoice:"未判断",previousReason:"",
          choice:"やる",reason:"Review the fixed local fixture"});
      }
      const card = id => post(false,{op:"card",id,rev:1});
      const first = await card(inputs[0].id);
      assert.equal((await card(inputs[1].id)).id,first.id);
      const replay = async () => {
        for (const input of inputs) {
          assert.equal((await post(false,input)).rev,1);
          const retained = await card(input.id);
          assert.equal(retained.id,first.id);
          assert.equal(retained.changed,false);
        }
      };
      return {itemId:first.id,inputs:inputs.map(i=>i.id),history,replay};
    }
    return {board,url,project,initiator,target,keys,owner,promote,dispose:()=>board.dispose()};
  } catch(error) { await board.dispose(); throw error; }
}
