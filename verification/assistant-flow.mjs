import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { authorization, settings, redemption, digest, opaque } from "../src/lib/mcp/oauth.ts";
import { WORKFLOW_TEMPLATES, resolveTemplate } from "../src/lib/workflows/templates.ts";
const origin="https://nexus.invalid", redirect="https://assistant.invalid/callback";
const env={NEXUS_MCP_ENABLED:"1",NEXUS_MCP_ORIGIN:origin,NEXUS_MCP_CLAUDE_ID:"claude",NEXUS_MCP_CLAUDE_REDIRECT:redirect};
const cfg=settings(env);
const workspaceId="00000000-0000-4000-8000-000000000001",userId="00000000-0000-4000-8000-000000000002";
const verifier=opaque();
const auth=new URLSearchParams({client_id:"claude",redirect_uri:redirect,state:"state1",resource:cfg.resource,response_type:"code",
  code_challenge_method:"S256",code_challenge:digest(verifier),scope:"tasks:read tasks:draft results:read"});
test("disabled by default",()=>assert.equal(settings({}),null));
test("eleven bilingual templates and explicit review",()=>{
 assert.equal(new Set(WORKFLOW_TEMPLATES.map(t=>t.key)).size,11);
 for(const t of WORKFLOW_TEMPLATES){
   assert.ok(t.name.ar&&t.name.en&&t.description.ar&&t.description.en);
   assert.equal(t.steps.at(-1).kind,"review");
   const active={slug:"custom",lifecycle:"active",skills:t.steps.filter(s=>s.skill).map(s=>({key:s.skill}))};
   assert.deepEqual(resolveTemplate(t,[active]).unresolved,[]);
   assert.ok(resolveTemplate(t,[{...active,skills:[]}]).unresolved.length);
 }
});
for(const [key,value] of Object.entries({client_id:"unknown",redirect_uri:redirect+"/other",state:"",resource:"other",scope:"tasks:read super",code_challenge_method:"plain",code_challenge:"bad",response_type:"token"}))
 test("deny incorrect "+key,()=>{const p=new URLSearchParams(auth);p.set(key,value);assert.equal(authorization(p,cfg),null)});
test("duplicate scope rejected",()=>{const p=new URLSearchParams(auth);p.append("scope","tasks:read");assert.equal(authorization(p,cfg),null)});
test("redemption binds client, redirect, verifier, resource and code",()=>{
 const code=opaque();
 const p=new URLSearchParams({code,client_id:"claude",redirect_uri:redirect,resource:cfg.resource,grant_type:"authorization_code",code_verifier:verifier});
 assert.deepEqual(redemption(p,cfg),[digest(code),digest(verifier),"claude",redirect,cfg.resource]);
 p.delete("code_verifier");assert.equal(redemption(p,cfg),null);
});
test("mocked approval through token exchange, draft retry, report and disconnect",async()=>{
 Object.assign(process.env,env);
 const modules={
   "api":'export const workspaceRoute=f=>f;export const readJson=req=>req.json()',
   "errors":'export const badRequest=message=>Error(message)',
   "db":'export const query=globalThis.testDB, queryOne=query, transaction=f=>f({})',
   "auth/session":'export const getMembership=async()=>({role:"member"})',
   "platform/accounts":'export const assertAccountActive=async()=>{}',
   "security/rate-limit":'export const rateLimit=async()=>{}',
 };
 let grant, draft, created=0;
 globalThis.testDB=async(sql,args)=>{
   if(sql.includes("INSERT INTO assistant_grants")){grant=args;return []}
   if(sql.includes("UPDATE assistant_grants")){
     if(grant[7]!==args[0]||grant[6]!==args[1]||grant[8])return null;
     grant[8]=args[5];return {scope:grant[5]};
   }
   if(sql.includes("FROM assistant_grants WHERE token_hash"))return grant?.[8]===args[0]?{active:true,sub:userId,workspace_id:workspaceId,client_id:"claude",iss:origin,aud:cfg.resource,exp:Math.floor(Date.now()/1000)+100,scope:grant[5]}:null;
   if(sql.includes("expires_at<=now()"))return [];
   if(sql.includes("DELETE FROM assistant_grants")){grant=null;return []}
   if(sql.includes("pg_advisory"))return [];
   if(sql.includes("FROM assistant_drafts"))return draft;
   if(sql.includes("INSERT INTO conversations"))return {id:userId};
   if(sql.includes("INSERT INTO tasks")){assert.match(sql,/'draft'/);created++;return {id:userId}}
   if(sql.includes("INSERT INTO assistant_drafts")){draft={task_id:userId,objective:"test brief"};return []}
   if(sql.includes("left(coalesce")){assert.match(sql,/workspace_id=\$1/);return {output:"report"}}
   if(sql.includes("FROM generated_artifacts"))return [{id:userId}];
   throw Error("Unexpected SQL");
 };
 const hooks=registerHooks({resolve(s,c,next){
   const name=s.replace(/^(@\/lib\/|\.\.\/)/,"");
   if(Object.hasOwn(modules,name))return {shortCircuit:true,url:"data:text/javascript,"+encodeURIComponent(modules[name])};
   if(name==="mcp/oauth")return {shortCircuit:true,url:new URL("../src/lib/mcp/oauth.ts",import.meta.url).href};
   return next(s.startsWith("./")&&!s.endsWith(".ts")?s+".ts":s,c);
 }});
 try{
 const {POST:consent}=await import("../src/app/api/assistant-access/route.ts");
 const {POST:exchange}=await import("../src/app/api/mcp-token/route.ts");
 const {serve}=await import("../src/lib/mcp/connected.ts");
 const access=(action,role="member")=>consent({user:{id:userId},workspaceId,role,req:new Request(origin+"/api/assistant-access",{method:"POST",headers:{origin},body:JSON.stringify({workspaceId,action,request:String(auth),clientId:"claude"})})});
 await assert.rejects(access("allow","viewer"));
 const target=new URL((await (await access("allow")).json()).redirect);
 assert.equal(target.searchParams.get("state"),"state1");
 const redeem=async verifier=>{
 const body=new URLSearchParams({code:target.searchParams.get("code"),client_id:"claude",redirect_uri:redirect,resource:cfg.resource,grant_type:"authorization_code",code_verifier:verifier});
 return exchange(new Request(origin+"/api/mcp-token",{method:"POST",body,headers:{"content-length":String(body.toString().length)}}));
 };
 assert.equal((await redeem(opaque())).status,400);
 const token=(await (await redeem(verifier)).json()).access_token;
 assert.ok(token);assert.equal((await redeem(verifier)).status,400);
 const call=(name,args)=>serve(new Request(cfg.resource,{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+token},body:JSON.stringify({id:1,jsonrpc:"2.0",method:"tools/call",params:{name,arguments:args}})}));
 for(let i=0;i<2;i++)assert.equal((await (await call("nexus_create_draft",{brief:"test brief",requestId:userId})).json()).result.isError,false);
 assert.equal(created,1);
 const report=await (await call("nexus_task_result",{taskId:userId})).json();
 assert.match(report.result.content[0].text,/api\/artifacts/);
 await access("revoke");assert.equal((await call("nexus_recent_tasks",{})).status,401);
 }finally{hooks.deregister();delete globalThis.testDB}
});
