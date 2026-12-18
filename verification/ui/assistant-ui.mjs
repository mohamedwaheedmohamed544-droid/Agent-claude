// Isolated Chromium component smoke. Mock React hooks, UI primitives and network. No Nexus or provider access.
import { chromium } from "playwright";
import { createRequire } from "node:module";
const bundle = createRequire(import.meta.url).resolve("playwright").replace(/index\.js$/, "lib/transform/babelBundle.js");
const { babelTransform } = (await import(bundle)).default;
import fs from "node:fs";
import assert from "node:assert/strict";
const file = "src/components/integrations/assistant-access.tsx";
const transform = path => babelTransform(fs.readFileSync(path,"utf8"),path,false,[],[],"react").code;
const code = transform(file);
(async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,args:["--disable-background-networking"]});
 try {
 for(const [locale,action,label] of [["en","allow","Allow"],["ar","deny","رفض"],["en","revoke","Disconnect"]]){
   const page=await browser.newPage({viewport:{width:375,height:740}});
   await page.route("**/*",r=>r.fulfill({contentType:"text/html",body:"<html><body></body></html>"}));
   await page.goto("https://nexus.invalid/integrations?client_id=demo&response_type=code&scope=tasks:read+tasks:draft+results:read");
   await page.evaluate(({code,locale})=>{
     const el=(tag,props)=>{
       const node=document.createElement(tag);
       if(props.onClick)node.onclick=props.onClick;
       for(const item of [props.children].flat(Infinity))if(item!=null&&item!==false)node.append(item);
       return node;
     };
     const ws={workspaceName:"Demo",workspaceId:"one"};
     window.calls=[];
     const modules={
       react:{useEffect:fn=>fn(),useState:v=>[v===""?location.search:v,()=>{}]},
       "react/jsx-runtime":{jsx:el,jsxs:el},"/jsx-runtime":{jsx:el,jsxs:el},
       "@/components/ui":{Button:"button",Card:"section"},
       "@/components/providers":{useApp:()=>({session:{currentWorkspace:ws},locale})},
       "@/lib/client/hooks":{useApi:()=>({reload:()=>{},data:{workspaceId:"one",resource:"https://nexus.invalid/api/mcp",clients:[{id:"demo",name:"Claude",connected:true}]}})},
       "@/lib/client/api":{api:async(path,{body})=>{window.calls.push([path,body.action,body.workspaceId]);return {}}}
     };
     const exports={};
     new Function("require","exports",code)(name=>modules[name],exports);
     document.body.append(exports.AssistantAccess());
     window.switchWorkspace=()=>{ws.workspaceId="two";return exports.AssistantAccess()===null};
   },{code,locale});
   assert.deepEqual(await page.evaluate(()=>window.calls),[]);
   await page.getByRole("button",{name:label,exact:true}).click({timeout:2500});
   assert.deepEqual(await page.evaluate(()=>window.calls),[["/api/assistant-access",action,"one"]]);
   assert.ok(await page.evaluate(()=>window.switchWorkspace()));
   console.log("PASS",locale,action,"and stale workspace hidden");
   await page.close();
 }
 }finally{await browser.close()}
})().catch(e=>{console.error(e.message);process.exitCode=1});
