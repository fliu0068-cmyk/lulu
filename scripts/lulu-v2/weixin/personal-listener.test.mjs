import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { managedCapabilities, profileBinding } from "../../../apps/agentherd/packages/personal-service/src/managed-capabilities.ts";
import { PersonalService } from "../../../apps/agentherd/packages/personal-service/src/run.ts";
import { listenPersonal, pollPage, validateLogin } from "./personal/listener.mjs";
import { checkPhone, phrase, response } from "./personal/phone-check.mjs";

const auth = { owner:"test-sender", bot:"test-bot", baseUrl:"https://ilinkai.weixin.qq.com", token:randomUUID() };
const account = { owner:"test", bot:auth.bot, sender:auth.owner, generation:1 };
const event = (text,id="42") => ({ from_user_id:auth.owner, to_user_id:auth.bot,
  message_type:1, message_id:id, create_time_ms:Date.now(), context_token:randomUUID(),
  item_list:[{type:1,text_item:{text}}] });
const page = (cursor, ...msgs) => ({ ret:0, msgs, get_updates_buf:cursor });
function waiting(signal) {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(Error("stopped"));
    else signal.addEventListener("abort", () => reject(Error("stopped")), { once:true });
  });
}
test("a one-shot phone check can submit only the exact reply to a new direct owner phrase", async () => {
  let sent = 0;
  const states = [];
  const result = await checkPhone(PersonalService,auth,{
    async getUpdates() {
      const ok = event(phrase);
      return page("one",event("你好","20"),{...ok,from_user_id:"other"},
        {...ok,group_id:"room"},{...ok,to_user_id:"other"},{...ok,create_time_ms:2},
        {...ok,item_list:[...ok.item_list,{type:2}]}, {...ok,context_token:""},ok,event(phrase,"43"));
    },
    async sendPersonalText({body}) {
      sent++;
      assert.equal(body.msg.to_user_id,auth.owner);
      assert.equal(body.msg.item_list[0].text_item.text,response);
      return {ret:0,message_id:"64"};
    },
  },AbortSignal.timeout(1500),name=>states.push(name));
  assert.deepEqual(states,["listening","received"]);
  assert.equal(sent,1);
  assert.deepEqual(result,{submitted:true,state:"accepted",providerId:true});
});
test("an unknown one-shot reply is never retried",async()=>{
  let calls=0;
  const result=await checkPhone(PersonalService,auth,{
    async getUpdates(){return page("a",event(phrase));},
    async sendPersonalText(){calls++;throw Error("lost acknowledgement");},
  },AbortSignal.timeout(1500));
  assert.equal(result.state,"unknown");
  assert.equal(calls,1);
});
test("invalid response, failed poll and cursor gap do not represent a drained backlog",()=>{
  for(const value of [null,{}, {ret:-14},{ret:0,msgs:{}},{ret:0,get_updates_buf:null},page("",event("bad")),page("a",event("bad"))])
    assert.throws(()=>pollPage(value,"a",true));
  assert.equal(pollPage(page("a",event("one")),"",true).more,true);
  assert.equal(pollPage(page("b"),"a",true).more,false);
  for(const baseUrl of ["http://ilinkai.weixin.qq.com","https://weixin.qq.com.example","https://x@ilinkai.weixin.qq.com"])
    assert.throws(()=>validateLogin({...auth,baseUrl}));
});
test("one poller drains recovery before replying, then receives a stop while the model is busy",async t=>{
  let active=0, peak=0, reads=0, replies=0, aborted=false;
  const pending=Promise.withResolvers();
  const ready=Promise.withResolvers();
  const done=Promise.withResolvers();
  const service=new PersonalService({path:":memory:",conversation:async({input,signal})=>{
    if (input.text==="wait") {
      pending.resolve();
      signal.addEventListener("abort",()=>{aborted=true;});
      return waiting(signal);
    }
    replies++;
    return "reply";
  }});
  service.inbox.bind(account,1);
  const sent=[];
  const api={
    async getUpdates({get_updates_buf:cursor,abortSignal}){
      active++; peak=Math.max(peak,active);
      try {
        reads++;
        if(reads===1) return page("a",event("one"));
        if(reads===2){
          assert.equal(cursor,"a");assert.equal(replies,0);assert.equal(sent.length,0);
          return page("b");
        }
        if(reads===3){await ready.promise;return page("c",event("wait","43"));}
        if(reads===4){await pending.promise;return page("d",event("停止","44"));}
        return await waiting(abortSignal);
      }finally{active--;}
    },
    async sendPersonalText({body}){
      sent.push(body.msg.item_list[0].text_item.text);
      if(sent.length===1) ready.resolve();
      if(sent.length===2) done.resolve();
      return {ret:0,message_id:String(100+sent.length)};
    },
  };
  const listener=listenPersonal(service,account,auth,api);
  t.after(async()=>{await listener.stop();service.close();});
  assert.throws(()=>listenPersonal(service,account,auth,api),/already attached/);
  await Promise.race([done.promise,delay(1800,null,{ref:false}).then(()=>{throw Error("test timed out");})]);
  assert.equal(peak,1);assert.equal(aborted,true);assert.equal(replies,1);
  assert.equal(sent[0],"reply");assert.match(sent[1],/停止/);
  await listener.stop();
  assert.equal(active,0);assert.equal(service.inbox.binding(account.owner).recovering,1);
});
test("a failed poll leaves recovery closed and detaches the original listener",async()=>{
  const service=new PersonalService({path:":memory:"});
  service.inbox.bind(account,1);
  try {
    const listener=listenPersonal(service,account,auth,{async getUpdates(){throw Error("private details");}});
    await assert.rejects(listener.done,/personal channel unavailable/);
    assert.equal(service.inbox.binding(account.owner).recovering,1);
    const next=listenPersonal(service,account,auth,{getUpdates:({abortSignal})=>waiting(abortSignal)});
    await next.stop();
  } finally {service.close();}
});

test("one listener arms appointments only after its first drain and releases them on stop", async t => {
  const service = new PersonalService({
    path:":memory:",
    reminders:{owner:account.owner, zone:"UTC", async interpret({input}) {
      const body = input.text.indexOf("read notes");
      return {op:"schedule",span:[0,input.text.length],body:[body,input.text.length],due:Date.now()+80};
    }},
  });
  t.after(() => service.close());
  service.inbox.bind(account,Date.now()-1000);
  let reads=0, starts=0, stops=0;
  const original = service.reminders.start.bind(service.reminders);
  service.reminders.start = (...args) => {
    assert.equal(Boolean(service.inbox.binding(account.owner).recovering),false);
    starts++;
    const release = original(...args);
    return () => { stops++; release(); };
  };
  const sent=[];
  const api = {
    async getUpdates({abortSignal}) {
      reads++;
      if (reads===1) return page("baseline",{...event("backlog","40"),from_user_id:"another-owner"});
      if (reads===2) {
        assert.equal(starts,0);
        return page("drained");
      }
      if (reads===3) return page("live",event("Please remind me to read notes","42"));
      if (reads===4) return page("again");
      return waiting(abortSignal);
    },
    async sendPersonalText({body}) {
      sent.push(body.msg.item_list[0].text_item.text);
      return {ret:0,message_id:String(500+sent.length)};
    },
  };
  const listener = listenPersonal(service,account,auth,api);
  try {
    assert.throws(() => listenPersonal(service,account,auth,api),/already attached/u);
    for(let i=0;i<100 && !sent.includes("read notes");i++) await delay(10);
    assert.equal(starts,1);
    assert.equal(sent.filter(text=>text==="read notes").length,1);
  } finally {
    await listener.stop();
  }
  assert.ok(stops>=1);
  assert.ok(service.inbox.binding(account.owner).recovering);
});

test("a policy change during the delay prevents the next poll", async t => {
  const root = mkdtempSync(join(tmpdir(),"listener-policy-"));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const file = join(root,"capabilities.json");
  const zone = "UTC";
  writeFileSync(file,JSON.stringify({
    version:1, binding:profileBinding(account), zone, enable:["research","reminders"],
  }),{mode:0o600});
  const unexpected = () => { throw Error("unexpected provider call"); };
  const model = {model:{},streamFn:unexpected};
  const capabilities = managedCapabilities(root,account,model,{
    appointment:unexpected,
    interpret:unexpected,
    research:{zone,available:()=>true,provider:{search:unexpected,read:unexpected,decide:unexpected}},
  });
  const service = new PersonalService({path:":memory:",model,capabilities});
  t.after(() => service.close());
  service.inbox.bind(account,1);
  let reads = 0;
  const listener = listenPersonal(service,account,auth,{
    async getUpdates() {
      reads++;
      if (reads > 1) throw Error("unexpected poll");
      setImmediate(() => writeFileSync(file,"{}"));
      return page("drained");
    },
  });
  await assert.rejects(listener.done,/personal channel unavailable/);
  assert.equal(reads,1);
  assert.equal(capabilities.current(),false);
});
