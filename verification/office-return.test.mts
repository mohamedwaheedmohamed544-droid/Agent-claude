import test from "node:test";
import assert from "node:assert/strict";
import { OfficeSim } from "../src/components/office/scene/simulation";
import { generateOfficePlan } from "../src/components/office/scene/plan";
import type { AgentProfile, AgentPresence } from "../src/lib/office/types";

for (const resumeWork of [false, true]) {
test(`return home before lounge after meeting${resumeWork ? " and follow-up work" : ""}`, t => {
  let now = 1700000000000;
  t.mock.method(Date, "now", () => now);
  const sim = new OfficeSim();
  sim.setPlan(generateOfficePlan({
    mode:"standard", floors:1, auto:true, characterScale:1, showLabels:true, ambientLounge:true,
    camera:{defaultView:"overview",autoRotate:false}, revision:"1",
    departments:[{key:"research",kind:"department",name:"Research",nameAr:"بحث",color:"#ffeeaa",floor:0,
      managerSlug:null,meetingRoomKey:null,workstations:[{id:"desk",index:0,agentSlug:"research"}]}],
    meetingRooms:[{key:"meeting_room",floor:0,seats:4,name:"Meeting",nameAr:"اجتماع"}],
    lounges:[{key:"lounge",floor:0}]
  }));
  sim.setProfiles([{slug:"research",deskZone:"research",appearance:{height:1.8},defaultAnimation:"typing"} as AgentProfile]);
  const since = new Date(now).toISOString();
  const presence = (status:string,zone:string) => sim.setPresence([{agent:"research",status,zone,since} as AgentPresence]);
  presence("meeting","meeting_room");
  const agent = sim.list[0];
  assert.equal(agent.goal?.zone,"meeting_room");
  if (resumeWork) {
    presence("working","research");
    sim.update(0.1);
  }
  presence("idle","research");
  now += 65000;
  for(let i=0;i<40;i++) {
    presence("idle","research");
    sim.update(1);
    assert.equal(String(agent.goal?.zone),"research");
    if(agent.arrived) break;
  }
  assert.ok(agent.arrived);
  now += 59000;
  presence("idle","research");
  sim.update(0.1);
  assert.equal(String(agent.goal?.zone),"research");
  now += 2000;
  sim.update(0.1);
  assert.equal(String(agent.goal?.zone),"lounge");
});
}
