import test from "node:test";
import assert from "node:assert/strict";
import {loginTarget,returnPath} from "../src/lib/auth/return-path.ts";
import {settings} from "../src/lib/mcp/oauth.ts";

for(const next of ["//outside.invalid","/\\outside.invalid","/\t/outside.invalid","/x/..//outside.invalid","https://outside.invalid"]) {
  test("reject unsafe login destination "+JSON.stringify(next),()=>assert.equal(returnPath(next),"/"));
}
test("OAuth continuation is narrow and disabled by default",()=>{
  const p=new URLSearchParams({client_id:"A",state:"x+y",access_token:"private",code:"private"});
  assert.equal(loginTarget("/integrations",p,false),"/integrations");
  assert.equal(loginTarget("/tasks",p,true),"/tasks");
  assert.equal(returnPath(loginTarget("/integrations",p,true)),"/integrations?client_id=A&state=x%2By");
  p.append("state","extra");
  assert.equal(loginTarget("/integrations",p,true),"/integrations");
});
test("broken connector configuration stays disabled",()=>{
  for (const [origin,redirect] of [["https://[","https://example.org/"],["https://example.org","%"]])
    assert.equal(settings({NEXUS_MCP_ENABLED:"1",NEXUS_MCP_ORIGIN:origin,NEXUS_MCP_CLAUDE_ID:"fixture",NEXUS_MCP_CLAUDE_REDIRECT:redirect}),null);
});
