import {openState} from "../weixin/bridge.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync, rmSync, statSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trial } from "./profile.mjs";
import { previewName } from "../../../apps/agentherd/packages/herder/src/lulu-link.ts";

const user = { owner:"owner-test", bot:"bot-test", token:"fixture-only" };
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),"lulu-trial-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return {root,profile:trial(root)};
}
const config=JSON.stringify({models:{services:[{id:"deepseek",kind:"builtin",provider:"deepseek",models:["deepseek-flash"]}],roles:{herder:{serviceId:"deepseek",model:"deepseek-flash"}}}});
function prepare(home) {
  writeFileSync(join(home,"config.json"),config,{mode:0o600});
  writeFileSync(join(home,"secrets.json"),JSON.stringify({"model:deepseek":"fixture-only"}),{mode:0o600});
}
test("a failed model test leaves a clean retry and does not create a binding",t=>{
  const {profile}=fixture(t);
  assert.equal(profile.configured(),false);
  assert.equal(profile.paired(),null);
  assert.throws(()=>profile.prepareModel(home=>{prepare(home);throw Error("offline");}));
  assert.equal(profile.configured(),false);
  profile.prepareModel(prepare);
  assert.equal(profile.configured(),true);
  assert.throws(()=>profile.prepareModel(prepare));
  assert.equal(existsSync(profile.dir),false);
});
test("desktop only starts without Weixin or authorizing the desktop",t=>{
  const {profile,root}=fixture(t);
  assert.throws(()=>profile.activate(null));
  profile.prepareModel(prepare);
  assert.equal(profile.activate(null),join(root,"desktop"));
  assert.equal(existsSync(profile.dir),false);
});
test("a scan cannot replace a binding or link a changed account",t=>{
  const {profile,root}=fixture(t);
  profile.prepareModel(prepare);
  const binding=profile.bind(user,100);
  assert.equal(profile.paired(),binding);
  assert.throws(()=>profile.bind({...user,owner:"other"},200));
  assert.throws(()=>profile.activate("stale"));
  const link=join(profile.dir,"desktop.link");
  assert.equal(existsSync(link),false);
  const home=profile.activate(binding);
  assert.equal(home,join(root,previewName(user)));
  assert.equal(readFileSync(link,"utf8"),binding);
  assert.equal(statSync(join(home,"secrets.json")).mode & 0o777,0o600);
  writeFileSync(join(home,"config.json"),'{"custom":true}');
  profile.activate(binding);
  assert.equal(readFileSync(join(home,"config.json"),"utf8"),'{"custom":true}');
});
test("a linked folder cannot redirect the new trial profile",t=>{
  const {profile,root}=fixture(t);
  profile.prepareModel(prepare);
  const binding=profile.bind(user,100);
  symlinkSync(join(root,"desktop"),join(root,previewName(user)));
  assert.throws(()=>profile.activate(binding));
  assert.equal(existsSync(join(profile.dir,"desktop.link")),false);
});
test("a desktop-only secret or channel cannot propagate to Weixin",t=>{
  const {profile}=fixture(t);
  profile.prepareModel(prepare);
  const home=profile.activate(null);
  writeFileSync(join(home,"config.json"),'{"channel":"other"}');
  writeFileSync(join(home,"secrets.json"),'{"other":"private"}');
  const bound=profile.activate(profile.bind(user,100));
  assert.notEqual(home,bound);
  assert.equal(readFileSync(join(bound,"config.json"),"utf8"),config);
  assert.deepEqual(JSON.parse(readFileSync(join(bound,"secrets.json"))),{"model:deepseek":"fixture-only"});
  assert.equal(profile.getKey(),"fixture-only");
});
test("reuse waits for the old listener, leaves its links and secrets in place", t=>{
  const {root,profile}=fixture(t);
  profile.prepareModel(prepare);
  const token=profile.bind(user,100);
  profile.activate(token);
  const prior=join(profile.dir,"channel.sqlite");
  const next=trial(join(root,"next"),prior);
  next.prepareModel(prepare);
  const db=openState(profile.dir);
  try { assert.throws(()=>next.paired()); }
  finally {db.close();}
  const id=next.paired();
  assert.notEqual(id,token);
  assert.throws(()=>next.activate(token));
  assert.equal(next.activate(id),next.boundHome(id));
  assert.equal(existsSync(join(next.dir,"channel.sqlite")),false);
  assert.equal(readFileSync(join(profile.dir,"desktop.link"),"utf8"),token);
});
