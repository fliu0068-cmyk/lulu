import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay, setImmediate as settle } from "node:timers/promises";
import { createFauxCore, fauxAssistantMessage } from "../../../apps/agentherd/packages/personal-service/node_modules/@earendil-works/pi-ai/dist/index.js";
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

async function pendingOpening(t, schedule, {backlog = false, managed = false} = {}) {
  const { owner } = account;
  let now = Date.parse("2026-12-27T02:00:00Z");
  const appointment = schedule === "reminder";
  const text = appointment ? "Please remind me to read notes" : "上次还没想好怎么练项目介绍。";
  const interpret = async ({input}) => input.text === text
    ? {op:"schedule",span:[0,text.length],body:[text.indexOf("read"),text.length],due:now+30_000}
    : {op:"unrelated"};
  let revoke;
  let options;
  if (managed) {
    const root = mkdtempSync(join(tmpdir(),"pending-delivery-"));
    t.after(() => rmSync(root,{recursive:true,force:true}));
    const file = join(root,"capabilities.json");
    writeFileSync(file,JSON.stringify({
      version:1, binding:profileBinding(account), zone:"UTC", enable:["reminders"],
    }),{mode:0o600});
    const fake = createFauxCore({});
    fake.setResponses([fauxAssistantMessage("new response")]);
    const model = {model:fake.getModel(),streamFn:fake.streamSimple};
    options = {model, capabilities:managedCapabilities(root,account,model,{appointment:interpret})};
    revoke = () => writeFileSync(file,"{}");
  } else {
    options = {
      conversation:async ({input})=>input.text===text ? "prior response" : "new response",
      reminders:appointment ? {owner,zone:"UTC",interpret} : undefined,
      proactive:appointment ? undefined : {
        zone:"Asia/Shanghai", available:()=>true,
        classify:async m=>m.text!==text ? [] : [{topic:"项目介绍",subject:"self",kind:"unfinished",matter:"interview",
          span:[0,m.text.length],due:m.at+60_000}],
        provider:{search:async()=>assert.fail("no search"),read:async()=>assert.fail("no read"),decide:async()=>"say"},
      },
    };
  }
  const service = new PersonalService({path:":memory:",now:()=>now,...options});
  service.inbox.bind(account,now-1);
  // Hold the first tick until the owner turn is complete and the next poll is in flight.
  const scheduler = service.reminders ?? service.proactive;
  const start = scheduler.start.bind(scheduler);
  let arm;
  scheduler.start = (...args) => {
    let stop;
    arm = () => { stop = start(...args); };
    return () => stop?.();
  };
  const polling = Promise.withResolvers();
  const nextPage = Promise.withResolvers();
  const afterPage = Promise.withResolvers();
  const submitted = Promise.withResolvers();
  const receipt = Promise.withResolvers();
  let reads = 0, available = !backlog, armed = false, id = 600;
  const sent = [];
  const listener = listenPersonal(service,account,auth,{
    async getUpdates({abortSignal}) {
      if (++reads === 1) return page("drained");
      if (reads === 2) return page("live",{...event(text),create_time_ms:now});
      if (reads === 3) {
        polling.resolve();
        return Promise.race([nextPage.promise,waiting(abortSignal)]);
      }
      if (reads === 4) return page("fresh");
      afterPage.resolve();
      return waiting(abortSignal);
    },
    async sendPersonalText({body}) {
      const message_id = String(++id);
      sent.push(body.msg.item_list[0].text_item.text);
      if (armed && sent.length === 1) {
        submitted.resolve();
        await receipt.promise;
      }
      return {ret:0,message_id};
    },
  }, {available:()=>available});
  t.after(async () => {
    receipt.resolve();
    try {
      if (managed && !service.capabilities.current()) await listener.stop().catch(()=>{});
      else await listener.stop();
    } finally {
      service.close();
    }
  });
  const timeout = delay(2000,null,{ref:false}).then(()=>{throw Error("test timed out");});
  await Promise.race([polling.promise,timeout]);
  await service.idle(owner);
  await service.proactive?.settled(owner);
  const prior = service.timeline.page(owner,0).messages.at(-1);
  assert.equal(service.delivery.parts(owner,prior.id)[0].state,backlog ? "ready" : "accepted");
  // A due appointment retires its own confirmation. Keep an independent reply
  // queued in the same open window to exercise the narrow wake in both profiles.
  const queued = backlog && appointment ? service.timeline.publish(owner,"other","unrelated reply") : prior;
  if (backlog) {
    await settle();
    assert.deepEqual(sent,[]);
    assert.equal(service.delivery.parts(owner,queued.id)[0].state,"ready");
  }
  const scopes = [];
  const flush = service.delivery.flush.bind(service.delivery);
  service.delivery.flush = (binding,route) => {
    scopes.push(route.openingId);
    return flush(binding,route);
  };
  const pickups = t.mock.method(service.pickups,"flush");
  now += appointment ? 30_000 : 11*60_000;
  // Keep the long poll continuous when the synthetic clock jumps to a continuation.
  service.receive({...account,previous:"live",next:"live",continuous:true,messages:[]});
  available = true;
  sent.length = 0;
  armed = true;
  arm();
  await Promise.race([submitted.promise,timeout]);
  const opening = service.timeline.page(owner,0).messages.at(-1);
  assert.equal(reads,3);
  assert.equal(opening.kind,"opening");
  assert.equal(service.delivery.parts(owner,opening.id)[0].state,"submitting");
  async function input(source) {
    if (source === "phone") {
      nextPage.resolve(page("new",{...event("Hi","43"),create_time_ms:now}));
      await Promise.race([afterPage.promise,timeout]);
    } else {
      const {token} = service.devices.pair(service.devices.invite(owner));
      service.devices.send(token,{requestId:"desktop",text:"Hi"});
    }
    await service.idle(owner);
    await settle();
    assert.equal(service.timeline.page(owner,0).messages.at(-1).text,"new response");
  }
  return {service,listener,opening,prior,queued,scopes,sent,pickups,input,revoke,reads:()=>reads,
    async release() { receipt.resolve(); await settle(); }};
}

for (const schedule of ["reminder", "continuation"]) {
  test(`a ${schedule} wake does not drain older replies through the listener`, async t => {
    const h = await pendingOpening(t,schedule,{backlog:true});
    const {service,opening,prior,queued,sent,scopes,pickups} = h;
    const {owner} = account;
    if (schedule === "reminder") {
      assert.equal(prior.kind,"status");
      assert.match(prior.text,/已安排/u);
      assert.equal(prior.replyTo,opening.replyTo);
      assert.equal(opening.text,"read notes");
      assert.deepEqual(service.delivery.parts(owner,prior.id).map(p=>[p.state,p.attempts]),[["cancelled",0]]);
    }
    // A different owner's change during the wait does not authorize a general delivery.
    service.timeline.publish("another","other","elsewhere");
    await h.release();
    assert.deepEqual(sent,[opening.text]);
    assert.deepEqual(scopes,[opening.id]);
    assert.equal(pickups.mock.callCount(),0);
    assert.equal(service.delivery.parts(owner,opening.id)[0].state,"accepted");
    assert.equal(service.delivery.parts(owner,queued.id)[0].state,"ready");
    await h.input("desktop");
    assert.equal(h.reads(),3);
    assert.equal(service.delivery.parts(owner,queued.id)[0].state,"accepted");
    assert.deepEqual(sent,[opening.text,queued.text,"你在电脑上说「Hi」","new response"]);
    if (schedule === "reminder")
      assert.deepEqual(service.delivery.parts(owner,prior.id).map(p=>[p.state,p.attempts]),[["cancelled",0]]);
  });

  for (const source of ["desktop","phone"]) {
    test(`${source} during a pending ${schedule} is delivered within the same poll`, async t => {
      const h = await pendingOpening(t,schedule);
      await h.input(source);
      assert.deepEqual(h.sent,[h.opening.text]);
      const reads = h.reads();
      await h.release();
      assert.equal(h.reads(),reads);
      const messages = source === "desktop" ? ["你在电脑上说「Hi」","new response"] : ["new response"];
      assert.deepEqual(h.sent,[h.opening.text,...messages]);
      assert.deepEqual(h.scopes,[h.opening.id,undefined]);
      assert.equal(h.pickups.mock.callCount(),1);
      const last = h.service.timeline.page(account.owner,0).messages.at(-1);
      assert.equal(h.service.delivery.parts(account.owner,last.id)[0].state,"accepted");
    });
  }
}

for (const barrier of ["stop","revocation","receive gap"]) {
  test(`a ${barrier} clears the queued wake behind a pending reminder`, async t => {
    const h = await pendingOpening(t,"reminder",{managed:barrier==="revocation"});
    await h.input("desktop");
    let stopping;
    if (barrier === "stop") stopping = h.listener.stop();
    if (barrier === "revocation") h.revoke();
    if (barrier === "receive gap") h.service.inbox.suspend(account);
    await h.release();
    await stopping;
    if (barrier === "revocation") {
      assert.equal(h.listener.canSend(),false);
      await assert.rejects(Promise.race([h.listener.done,delay(500,null,{ref:false})]),/channel unavailable/u);
    }
    assert.deepEqual(h.sent,[h.opening.text]);
    assert.deepEqual(h.scopes,[h.opening.id]);
    assert.equal(h.pickups.mock.callCount(),0);
    assert.equal(h.listener.canSend(),false);
    const last = h.service.timeline.page(account.owner,0).messages.at(-1);
    assert.equal(h.service.delivery.parts(account.owner,last.id)[0].state,"ready");
  });
}
