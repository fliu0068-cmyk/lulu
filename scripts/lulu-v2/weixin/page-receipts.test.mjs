// Use the same SQLite file before and after a restart. Only ACP notifications,
// the clock and the pairing are fixtures. Read actual bytes from a scratch task.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { toolCallOf } from "../../../apps/agentherd/packages/pi-acp/src/map.ts";
import { Herd } from "../../../apps/agentherd/packages/core/src/herd.ts";
import { OwnerRequest } from "../../../apps/agentherd/packages/core/src/request-lifecycle.ts";
import { weixinPages } from "../../../apps/agentherd/packages/host/src/weixin-pages.ts";
import { binding } from "./fixtures/paired.mjs";

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "page-receipts-"));
  const now = Date.now(), at = new Date(now).toISOString();
  let current = true;
  const open = (scope) => new Herd({
    home, userHome: home, channel:{id:"weixin"}, binding,
    followUpScope: scope, bindingCurrent: () => current, mode:"observe", profiles:[],
  });
  let herd = open("pair-one");
  t.after(() => {
    herd.store.close();
    rmSync(home,{recursive:true,force:true});
  });
  function page(id = randomUUID(), name = "hello.html", html = "<h1>One</h1>") {
    const cwd = join(home, "tasks", id.slice(0,8));
    mkdirSync(cwd,{recursive:true});
    const file = join(cwd, name);
    const task = {
      id,title:"Page",project:"fixture",agent:"pi",stage:"done",lastReport:"done",
      startedAt:at, updatedAt:at, automaticDecisions:[],
    };
    const f = {task, cwd, profileId:"pi", profile:{id:"pi"}, workspace:{kind:"scratch",cwd},failed:false};
    herd.ctx.following.set(id,f);
    herd.store.saveTask(f);
    function approve({complete = true, call = randomUUID(), content = html, source = "human"} = {}) {
      const owner = new OwnerRequest(herd.ctx,"weixin");
      owner.reserve(herd.ctx);
      owner.bind(herd.ctx,f);
      f.request = owner;
      const title = "Write " + file;
      const item = {
        id:randomUUID(),kind:"permission",state:"decided",profileId:"pi",sessionId:id,
        cwd,title,body:file,risk:"medium",createdAt:at,
        toolCall:{...toolCallOf(call,"write",{path:name,content},cwd),paths:[file]},
      };
      herd.store.insertItem(item);
      herd.store.insertDecision({
        itemId:item.id,action:"allow",source,reason:"fixture",confidence:1,risk:"medium",precedents:[],
      },{ownerId:binding.ownerId,createdAt:at});
      assert.ok(owner.beginWrite(call,item));
      owner.allow(call);
      herd.store.addTranscript(id,"tool", title, {id:call,status:complete?"completed":"failed"});
      if (complete) {
        writeFileSync(file,content);
        owner.complete(call);
      } else {
        owner.failTool(call);
        owner.complete(call); // A late conflicting worker event must be ignored.
      }
      owner.close("finished");
      return item.id;
    }
    return {id, file, approve, task};
  }
  return {
    page, now, at, home,
    get store(){return herd.store},
    list:(id, time = now, owner = binding.ownerId) => weixinPages(herd,home,owner,time,id),
    disconnect:()=>{current=false},
    restart:(scope="pair-one")=>{herd.store.close();herd=open(scope)},
  };
}

test("a failed identical replacement cannot borrow a completed call or revive an old offer", (t) => {
  const f = fixture(t), page = f.page();
  const a = page.approve({call:"same-id"});
  const [offer] = f.list();
  assert.equal(offer.version,a);
  const b = page.approve({complete:false,call:"same-id"});
  assert.notEqual(a,b);
  assert.deepEqual(f.list(),[]);
  assert.throws(offer.read);
  f.restart();
  assert.deepEqual(f.list(),[]);
});

test("unrelated decisions and transcript clipping cannot erase a precise approval", (t) => {
  const f = fixture(t), page = f.page();
  const version = page.approve();
  const results = [];
  let old = 0;
  for (const count of [0,99,100,10000]) {
    for (;old<count;old++) f.store.insertDecision({
      itemId:"unrelated-"+old,action:"deny",source:"human",reason:"fixture",
      confidence:1,risk:"medium",precedents:[],
    },{ownerId:binding.ownerId,createdAt:f.at});
    const start = performance.now();
    const found = f.list();
    results.push([count,found[0]?.version === version,Math.round((performance.now()-start)*100)/100]);
  }
  t.diagnostic("unrelated, found, ms: " + JSON.stringify(results));
  assert.ok(results.every(([,found])=>found));
  for (let n=1;n<=2000;n++) {
    f.store.addTranscript(page.id,"prompt","later");
    if (n===1999 || n===2000) assert.equal(f.list()[0]?.version,version);
  }
  f.restart();
  assert.equal(f.list()[0]?.version,version);
});

test("the current pairing, exact day boundary and active task state apply at consumption", (t) => {
  const f=fixture(t), page=f.page();
  page.approve();
  const [offer] = f.list();
  assert.equal(f.list(page.id, f.now+86400000-1).length,1);
  assert.equal(f.list(page.id, f.now+86400000).length,0);
  assert.equal(f.list(page.id, f.now-1).length,0);
  assert.equal(f.list(page.id, f.now,"somebody-else").length,0);
  page.task.stage="working";
  assert.throws(offer.read);
  page.task.stage="done";
  assert.equal(offer.read().toString(),"<h1>One</h1>");
  f.restart("pair-two");
  assert.deepEqual(f.list(),[]);
  f.restart();
  const [live] = f.list();
  f.disconnect();
  assert.throws(live.read);
  assert.deepEqual(f.list(),[]);
});

test("a display page never limits which exact versions can be found", (t) => {
  const f=fixture(t);
  const ordered = Array.from({length:8},()=>{const p=f.page();return [p.id,p.approve()]});
  assert.deepEqual(f.list().map(p=>[p.taskId,p.version]),[...ordered].reverse());
  assert.equal(f.list(ordered[0][0])[0].version,ordered[0][1]);
  f.restart();
  assert.deepEqual(f.list().map(p=>[p.taskId,p.version]),[...ordered].reverse());
});

test("five offers per page keep a stable snapshot through reordering and additions", async (t) => {
  const { WeixinChannel } = await import("./native-channel.mjs");
  const { openState } = await import("./bridge.mjs");
  const { parseBatchAnswer } = await import("../../../apps/agentherd/packages/core/src/inbox.ts");
  const { pairedFixture } = await import("./fixtures/paired.mjs");
  const phone=pairedFixture(t,{WeixinChannel,openState,parseBatchAnswer});
  await phone.init();
  const f=fixture(t);
  for (let n=0;n<12;n++) {
    const p=f.page();
    p.task.title="Result-"+n;
    p.approve();
  }
  let reverse=false;
  phone.channel.pages = id => reverse ? f.list(id).reverse() : f.list(id);
  const names = () => phone.sent.at(-1).text.match(/Result-\d+/g);
  await phone.say("取文件");
  assert.deepEqual(names(),["Result-11","Result-10","Result-9","Result-8","Result-7"]);
  assert.match(phone.sent.at(-1).text,/下一页/);
  const extra=f.page();
  extra.task.title="Result-12";
  extra.approve();
  reverse=true;
  await phone.say("取件下一页");
  assert.deepEqual(names(),["Result-6","Result-5","Result-4","Result-3","Result-2"]);
  await phone.say("取件下一页");
  assert.deepEqual(names(),["Result-1","Result-0"]);
  assert.doesNotMatch(phone.sent.at(-1).text,/下一页/);
  await phone.say("取件下一页");
  assert.equal(names(),null);
  await phone.say("取文件");
  phone.later(300000);
  await phone.say("取件下一页");
  assert.equal(names(),null);
  assert.deepEqual(phone.received,[]);
});

test("a second file keeps its own receipt, and an older completion cannot take back the name", (t) => {
  const f = fixture(t);
  const a = f.page();
  const first = a.approve();
  const b = f.page(a.id, "more.html", "<h1>Two</h1>");
  const second = b.approve();
  assert.deepEqual(f.list().map(p=>p.version),[second,first]);
  assert.equal(f.store.pageBase(a.id).ambiguous,true);
  const prior = f.store.getState("lulu.write:"+a.id+"/hello.html");
  a.approve({complete:false});
  assert.equal(f.store.recordPage(a.id,prior),false);
  assert.deepEqual(f.list().map(p=>p.version),[second]);
  f.restart();
  assert.deepEqual(f.list().map(p=>p.version),[second]);
});

test("the exact size limit, missing proof, conflicting decisions and automatic writes fail closed", (t) => {
  const f = fixture(t);
  const p = f.page();
  p.approve({content:"x".repeat(1048576)});
  const [one] = f.list();
  assert.equal(one.read().length,1048576);
  writeFileSync(p.file, "y".repeat(1048576));
  assert.throws(one.read);
  p.approve({content:"x".repeat(1048577)});
  assert.equal(f.list().length,0);
  const id=p.approve();
  f.store.insertDecision({itemId:id,action:"deny",source:"human",reason:"conflict",
    confidence:1,risk:"medium",precedents:[]},{ownerId:binding.ownerId,createdAt:f.at});
  assert.deepEqual(f.list(),[]);
  p.approve({source:"rule"});
  assert.deepEqual(f.list(),[]);
  p.approve();
  assert.equal(f.list().length,1);
  f.store.deleteState("lulu.write:"+p.id+"/hello.html");
  assert.deepEqual(f.list(),[]);
  f.restart();
  assert.deepEqual(f.list(),[]);
});
