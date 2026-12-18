// Node-only component handler checks. Mock React hooks, UI primitives and network. No Nexus or provider access.

import { createRequire } from "node:module";
const bundle = createRequire(import.meta.url).resolve("playwright").replace(/index\.js$/, "lib/transform/babelBundle.js");
const { babelTransform } = (await import(bundle)).default;
import fs from "node:fs";
import assert from "node:assert/strict";
const file = "src/components/integrations/assistant-access.tsx";
const transform = path => babelTransform(fs.readFileSync(path,"utf8"),path,false,[],[],"react").code;
const code = transform(file);

for(const [locale,action,label] of [["en","allow","Allow"],["ar","deny","رفض"],["en","revoke","Disconnect"]]){
 const location={search:"?client_id=demo&response_type=code&scope=tasks:read+tasks:draft+results:read"};
 const window={location};const buttons=[];
 const document={body:{append(){}},createElement(tag){
   const node={children:[],append(item){this.children.push(item)}};
   if(tag==="button") buttons.push(node);
   return node;
 }};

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
     new Function("require","exports","window",code)(name=>modules[name],exports,window);
     document.body.append(exports.AssistantAccess());
     window.switchWorkspace=()=>{ws.workspaceId="two";return exports.AssistantAccess()===null};

 assert.deepEqual(window.calls,[]);
 buttons.find(b=>b.children.includes(label)).onclick();
 assert.deepEqual(window.calls,[["/api/assistant-access",action,"one"]]);
 assert.equal(window.switchWorkspace(),true);
 console.log("PASS simulated consent",locale,action,"and stale workspace hidden");
}
