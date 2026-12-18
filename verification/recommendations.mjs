import assert from "node:assert/strict";
import test from "node:test";
import { recommend, rankTemplates, coveredTemplates } from "../src/lib/recommendations.ts";
import { WORKFLOW_TEMPLATES as catalog } from "../src/lib/workflows/templates.ts";
import { chat } from "../src/i18n/messages/chat.ts";
const cases = { sales:["business_development","leads","lead_pipeline"], proposals:["documents","rfp","tender_response"], marketing:["writing","content","content_calendar"], reports:["analytics","kpi","weekly_kpi"], hiring:["recruiter","hiring","interview"], support:["customer_support_specialist","support","customer_reply"], projects:["project_manager","plan","delivery"], operations:["operations","plan","personal_plan"], research:["research","research","source_brief"], admin:["executive_assistant","meeting","meeting_notes"], finance:["financial_analyst","finance","invoice_check"] };
const neutral = recommend(null,null,[]);
test("empty or malformed profiles stay neutral",()=>{
 assert.deepEqual(neutral.prompts,["plan","summary","compare","draft"]);
 assert.deepEqual(recommend("sales",null,["business_development"]),neutral);
});
for (const [area,[agent,prompt,wf]] of Object.entries(cases)) test(area,()=>{
 const skills=catalog.find(t=>t.key===wf)?.steps.map(s=>s.skill).filter(Boolean)??[];
 const covered=coveredTemplates(catalog,skills);
 const actual=recommend([area,area],null,[agent],covered);
 assert.equal(actual.prompts[0],prompt);
 assert.equal(new Set(actual.prompts).size,4);
 assert.deepEqual(actual.templates,wf?[wf]:[]);
 assert.deepEqual(recommend([area],null,[],covered),neutral);
 for(const id of actual.prompts) for(const lang of ["en","ar"]) for(const field of ["title","text"])
   assert.ok(chat[lang]["chat.prompt."+id+"."+field]?.trim());
 for(const skill of skills) assert.ok(!coveredTemplates(catalog,skills.filter(k=>k!==skill)).includes(wf));
});
test("catalog preserved without mutation",()=>{
 const before=structuredClone(catalog);
 const sorted=rankTemplates(catalog,["lead_pipeline"]);
 assert.equal(sorted[0].key,"lead_pipeline");
 assert.deepEqual(new Set(sorted),new Set(before));
 assert.deepEqual(catalog,before);
});
test("explicit choices precede industry defaults",()=>{
 assert.deepEqual(recommend(["sales"],"agency",["writing","business_development"]).prompts.slice(0,2),["leads","content"]);
});
test("different workspace inputs remain independent",()=>{
 const a=recommend(["sales"],null,["business_development"]);
 assert.deepEqual(recommend([],null,["business_development"]),neutral);
 assert.deepEqual(recommend(["sales"],null,["business_development"]),a);
});
test("custom agents match by skill without a starter name",()=>{
 assert.equal(recommend(["sales"],null,["custom"],[],["lead_research"]).prompts[0],"leads");
});
test("workspace handler scopes both reads and returns only IDs",async()=>{
 const {registerHooks}=await import("node:module");
 const hooks=registerHooks({resolve(name,ctx,next){
   const modules={
    "@/lib/api":"data:text/javascript,export const workspaceRoute=fn=>fn",
    "@/lib/db":"data:text/javascript,"+encodeURIComponent(`
      function check(sql,params) {
        if (!sql.includes("workspace_id=$1") || params.length!==1) throw Error("scope");
        return params[0]==="A";
      }
      export const queryOne=(sql,p)=>check(sql,p)?{help:["sales"],industry:"other",secret:"private"}:null;
      export const query=(sql,p)=>check(sql,p)?[{slug:"custom",skills:["lead_research","crm_preparation","email_drafting"]}]:[];
    `),
    "@/lib/workflows/templates":new URL("../src/lib/workflows/templates.ts",import.meta.url).href,
    "@/lib/recommendations":new URL("../src/lib/recommendations.ts",import.meta.url).href,
   };
   return modules[name]?{url:modules[name],shortCircuit:true}:next(name,ctx);
 }});
 try {
   const {GET}=await import("../src/app/api/recommendations/route.ts");
   for(const workspaceId of ["A","B","A"]){
     const response=await GET({workspaceId});
     assert.equal(response.headers.get("cache-control"),"private, no-store");
     const data=await response.json();
     assert.deepEqual(Object.keys(data).sort(),["prompts","templates","workspaceId"]);
     assert.equal(data.workspaceId,workspaceId);
     assert.equal(data.prompts[0],workspaceId==="A"?"leads":"plan");
     assert.deepEqual(data.templates,workspaceId==="A"?["lead_pipeline"]:[]);
   }
 } finally {hooks.deregister()}
});
