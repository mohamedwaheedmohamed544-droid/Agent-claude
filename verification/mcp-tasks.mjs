import { test } from "node:test";
import assert from "node:assert/strict";
import { taskTools } from "../src/lib/mcp/tasks.ts";
const id = "10000000-0000-4000-8000-000000000001";
const workspaceId = "20000000-0000-4000-8000-000000000002";
const grant = {workspaceId,userId:id,scopes:["tasks:read"],clientId:"demo",revoked:false,expiresAtMs:Date.now()+60000};
const recent = "nexus_recent_tasks", status = "nexus_task_status";
function setup(changes={}) {
 const calls=[];
 const api=taskTools({verifiedGrant:async()=>grant,member:async(u,w)=>u===id&&w===workspaceId,
 read:async(w,t)=>{calls.push([w,t]);return [{id,status:"running",title:"PRIVATE"}]},...changes});
 return {api,calls};
}
for(const patch of [{revoked:true},{scopes:[]},{expiresAtMs:0},{expiresAtMs:NaN},{workspaceId:"bad"},{clientId:""},{userId:""}]){
 test("reject "+JSON.stringify(patch),async()=>{
 const {api,calls}=setup({verifiedGrant:async()=>({...grant,...patch})});
 assert.deepEqual(await api.list(),{tools:[]});assert.equal((await api.call(recent)).isError,true);assert.equal(calls.length,0);
 });
}
test("revocation after discovery",async()=>{
 let allowed=true;
 const {api,calls}=setup({member:async()=>allowed});
 assert.equal((await api.list()).tools.length,2);allowed=false;
 assert.equal((await api.call(recent)).isError,true);assert.equal(calls.length,0);
});
test("no caller workspace, write tool or invalid IDs",async()=>{
 const {api,calls}=setup();
 for(const [name,args] of [[recent,{workspaceId}],[status,{taskId:id,workspaceId}],[status,{taskId:"bad"}],[status,[]],["run",{}]])
 assert.equal((await api.call(name,args)).isError,true);
 assert.equal(calls.length,0);
});
test("only status and ID returned",async()=>{
 const {api,calls}=setup();
 for(const result of [await api.call(recent),await api.call(status,{taskId:id})])
 assert.deepEqual(JSON.parse(result.content[0].text),[{id,status:"running"}]);
 assert.deepEqual(calls,[[workspaceId,undefined],[workspaceId,id]]);
});
test("missing, mismatched and failed reads indistinguishable",async()=>{
 const results=[];
 for(const read of [async()=>[],async()=>[{id:workspaceId,status:"running"}],async()=>{throw Error("PRIVATE")}])
 results.push(await setup({read}).api.call(status,{taskId:id}));
 assert.equal(results[0].isError,true);assert.equal(new Set(results.map(JSON.stringify)).size,1);
 assert.ok(!JSON.stringify(results).includes("PRIVATE"));
});
