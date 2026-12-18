import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
const hook = registerHooks({resolve(s,c,next){
  return next(s === "./tasks" ? "./tasks.ts" : s,c);
}});
const {resourceServer}=await import("../src/lib/mcp/http.ts");
const {taskTools}=await import("../src/lib/mcp/tasks.ts");
hook.deregister();
const origin="https://nexus.invalid",issuer="https://auth.invalid",url=origin+"/api/mcp";
const user="00000000-0000-4000-8000-000000000001",ws="00000000-0000-4000-8000-000000000002";
const token={active:true,sub:user,workspace_id:ws,client_id:"fixture",iss:issuer,aud:url,exp:Math.floor(Date.now()/1000)+300,scope:"tasks:read"};
const rpc=(method,params={})=>({id:1,jsonrpc:"2.0",method,params});
const recent=rpc("tools/call",{name:"nexus_recent_tasks"});
function fixture(patch={}){
 const claims={...token,...patch};
 let reads=0;
 const handle=resourceServer({origin,issuer,clients:["fixture"],
   introspect:async value=>{ if(value!=="fixture")throw Error("private");return claims; },
   tools:verifiedGrant=>taskTools({verifiedGrant,member:async(u,w)=>u===user&&w===ws,
     read:async w=>{reads++;assert.equal(w,ws);return [{id:user,status:"draft",summary:"private"}]}})
 });
 const post=(obj=recent,headers={})=>handle(new Request(url,{method:"POST",
   headers:{"content-type":"application/json",authorization:"Bearer fixture",...headers},
   body:typeof obj==="string"?obj:JSON.stringify(obj)}));
 return {handle,post,claims,reads:()=>reads};
}
for(const [key,value] of Object.entries({active:false,sub:"bad",workspace_id:null,client_id:"other",iss:"wrong",aud:"wrong",exp:1,nbf:9999999999,scope:"tasks:read_all"})){
 test("reject "+key,async()=>{
 const f=fixture({[key]:value});const response=await f.post();
 assert.equal(response.status,key==="scope"?403:401);assert.equal(f.reads(),0);
 });
}
test("discover resource and challenge",async()=>{
 const f=fixture();const response=await f.post(recent,{authorization:""});
 assert.equal(response.status,401);
 const endpoint=response.headers.get("www-authenticate").match(/resource_metadata="([^"]+)"/)[1];
 const metadata=await (await f.handle(new Request(endpoint))).json();
 assert.equal(metadata.resource,url);assert.deepEqual(metadata.authorization_servers,[issuer]);
});
test("initialize, notification, discovery, status, revocation",async()=>{
 const f=fixture();
 const init=await (await f.post(rpc("initialize",{protocolVersion:"2025-06-18",capabilities:{},clientInfo:{name:"fixture",version:"1"}}))).json();
 assert.equal(init.result.protocolVersion,"2025-06-18");
 assert.equal((await f.post({method:"notifications/initialized",jsonrpc:"2.0"})).status,202);
 assert.equal((await (await f.post(rpc("tools/list"))).json()).result.tools.length,2);
 const res=await f.post(rpc("tools/call",{name:"nexus_task_status",arguments:{taskId:user}}));
 assert.equal(res.headers.get("cache-control"),"private, no-store");
 assert.deepEqual(JSON.parse((await res.json()).result.content[0].text),[{id:user,status:"draft"}]);
 f.claims.active=false;
 assert.equal((await f.post()).status,401);assert.equal(f.reads(),1);
});
test("workspace mismatch and extra arguments",async()=>{
 const f=fixture({workspace_id:user});assert.equal((await (await f.post()).json()).result.isError,true);
 f.claims.workspace_id=ws;
 const r=await f.post(rpc("tools/call",{name:"nexus_recent_tasks",arguments:{workspaceId:user}}));
 assert.equal((await r.json()).result.isError,true);assert.equal(f.reads(),0);
});
for(const [name,body,headers,code] of [
 ["origin",recent,{origin:"https://other.invalid"},403],["oversize","a".repeat(16385),{},413],
 ["invalid JSON","{",{},400],["batch",[recent],{},400],["no ID",{method:"tools/call",jsonrpc:"2.0"},{},400],
 ["outage",recent,{authorization:"Bearer outage"},503],["type",recent,{"content-type":"text/plain"},415],
 ["version",recent,{"mcp-protocol-version":"unknown"},400]])test(name,async()=>{
 const f=fixture();const r=await f.post(body,headers);assert.equal(r.status,code);assert.equal(f.reads(),0);assert.equal((await r.text()).includes("private"),false);
});
test("unexpected task data rejected",async()=>{
 const api=taskTools({verifiedGrant:async()=>({userId:user,workspaceId:ws,clientId:"fixture",scopes:["tasks:read"],expiresAtMs:Date.now()+30000,revoked:false}),member:async()=>true,read:async()=>[{id:user,status:"private"}]});
 assert.equal((await api.call("nexus_recent_tasks")).isError,true);
});
const {introspector}=await import("../src/lib/mcp/introspection.ts");
test("introspection is server authenticated and never follows redirects",async()=>{
 const verify=introspector(issuer,issuer+"/inspect","client","dummy",async (url,opts)=>{
   assert.equal(url.href,issuer+"/inspect");assert.equal(opts.redirect,"error");
   assert.equal(opts.cache,"no-store");assert.equal(opts.credentials,"omit");
   assert.equal(opts.body.get("token"),"synthetic");assert.ok(opts.headers.Authorization.startsWith("Basic "));
   return Response.json(token);
 });
 assert.deepEqual(await verify("synthetic",AbortSignal.timeout(500)),token);
});
test("refuse untrusted endpoints and missing secrets",()=>{
 for(const endpoint of ["http://auth.invalid","https://other.invalid",issuer+"/?x=y",issuer+"/#frag"])
   assert.throws(()=>introspector(issuer,endpoint,"a","b"));
 assert.throws(()=>introspector(issuer,issuer,"a",""));
});
test("provider errors and non-JSON fail closed",async()=>{
 for(const response of [new Response("text"),Response.json(token,{status:500})]){
 const verify=introspector(issuer,issuer,"a","b",async()=>response);
 await assert.rejects(verify("synthetic",AbortSignal.timeout(500)));
 }
});
