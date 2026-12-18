import { exportWorkspace, NOT_EXPORTED } from "@/lib/data-lifecycle";
import { setCustomerAccountStatus } from "@/lib/platform/accounts";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";
import { makeUser } from "./helpers";
import { query, queryOne } from "@/lib/db";
import { createSession } from "@/lib/auth/session";
import { digest, opaque } from "@/lib/mcp/oauth";
import { POST as access } from "@/app/api/assistant-access/route";
import { POST as exchange } from "@/app/api/mcp-token/route";
import { serve } from "@/lib/mcp/connected";

vi.mock("next/headers", () => ({ cookies: async () => ({get:()=>undefined}) }));

it("binds consent to one workspace, rejects replay and duplicate work, and honors revocation", async () => {
  const origin = "https://nexus.invalid", redirect = "https://assistant.invalid/callback";
  const resource = origin + "/api/mcp";
  const {userId, workspaceId} = await makeUser();
  const other = await makeUser();
  const { token } = await createSession(userId);
  const verifier = opaque();
  const p = new URLSearchParams({client_id:"fixture",response_type:"code",state:"fixture",resource,redirect_uri:redirect,
    code_challenge_method:"S256",code_challenge:digest(verifier),scope:"tasks:read tasks:draft results:read"});
  const send = (action:string, workspace=workspaceId) => access(new NextRequest(origin+"/api/assistant-access",{
    method:"POST",headers:{origin,host:"nexus.invalid",authorization:"Bearer "+token,"x-nexus-workspace":workspaceId,"content-type":"application/json"},
    body:JSON.stringify({workspaceId:workspace,clientId:"fixture",request:p.toString(),action})
  }), { params: Promise.resolve({}) });
  const sql = readFileSync("db/proposals/assistant-consent.sql","utf8");
  const marker = await queryOne<{ok:boolean}>("SELECT current_database()='nexus_test' AND inet_server_addr()='127.0.0.1' AND kind='disposable' AS ok FROM nexus_provision.provenance WHERE database_name=current_database()");
  expect(marker?.ok).toBe(true);
  await query(sql);
  vi.stubEnv("NEXUS_MCP_ENABLED","1");vi.stubEnv("NEXUS_MCP_ORIGIN",origin);
  vi.stubEnv("NEXUS_MCP_CLAUDE_ID","fixture");vi.stubEnv("NEXUS_MCP_CLAUDE_REDIRECT",redirect);
  try {
    expect((await send("allow",other.workspaceId)).status).toBe(400);
    const response=await send("allow");
    expect(response.status).toBe(200);
    const code=new URL((await response.json()).redirect).searchParams.get("code")!;
    const redeem=async()=>{
      const body=new URLSearchParams({code,client_id:"fixture",grant_type:"authorization_code",redirect_uri:redirect,resource,code_verifier:verifier});
      return exchange(new Request(origin+"/api/mcp-token",{method:"POST",body,headers:{"content-length":String(body.toString().length)}}));
    };
    const auth=await redeem();expect(auth.status).toBe(200);
    const key=(await auth.json()).access_token;
    // A redeemed grant cannot hold a second credential or lose both credentials.
    for (const assignment of ["code_hash='invalid'", "token_hash=NULL"]) {
      await expect(query(`UPDATE assistant_grants SET ${assignment}
        WHERE workspace_id=$1 AND token_hash=$2`, [workspaceId, digest(key)]))
        .rejects.toMatchObject({ code: "23514" });
    }
    expect((await redeem()).status).toBe(400);
    const call=(name:string,args:object)=>serve(new Request(resource,{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+key},
      body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}})}));
    const args={requestId:randomUUID(),brief:"Review fixture"};
    const drafts=await Promise.all([call("nexus_create_draft",args),call("nexus_create_draft",args)]);
    const ids=await Promise.all(drafts.map(async r=>{expect(r.status).toBe(200);const x=await r.json();expect(x.result.isError).toBe(false);return JSON.parse(x.result.content[0].text).taskId}));
    expect(ids[0]).toBe(ids[1]);
    expect(await query("SELECT id,status FROM tasks WHERE workspace_id=$1",[workspaceId])).toEqual([{id:ids[0],status:"draft"}]);
    for (const table of ["assistant_grants", "assistant_drafts"]) expect(NOT_EXPORTED[table]).toBeTruthy();
    let exported = "";
    for await (const line of exportWorkspace(workspaceId, userId)) exported += line;
    expect(exported).toContain(args.brief);
    for (const secret of [args.requestId, digest(key), digest(verifier), key]) expect(exported).not.toContain(secret);
    const foreign=await queryOne<{id:string}>("INSERT INTO conversations(workspace_id,user_id) VALUES($1,$2) RETURNING id",[other.workspaceId,other.userId]);
    const task=await queryOne<{id:string}>("INSERT INTO tasks(workspace_id,conversation_id,title,objective,status,result) VALUES($1,$2,'foreign','fixture','completed','private') RETURNING id",[other.workspaceId,foreign!.id]);
    expect((await (await call("nexus_task_result",{taskId:task!.id})).json()).result.isError).toBe(true);
    await query("UPDATE tasks SET status='completed',result='fixture report' WHERE id=$1 AND workspace_id=$2",[ids[0],workspaceId]);
    expect(await (await call("nexus_task_result",{taskId:ids[0]})).text()).toContain("fixture report");
    await setCustomerAccountStatus({kind:"workspace",id:workspaceId,status:"suspended",reason:"test",actorUserId:randomUUID()});
    expect((await send("allow")).status).toBe(403);
    expect((await send("deny")).status).toBe(200);
    expect((await send("revoke")).status).toBe(200);
    expect((await call("nexus_recent_tasks",{})).status).toBe(401);
  } finally {vi.unstubAllEnvs()}
});
