import assert from "node:assert/strict";
import { unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFauxCore, fauxAssistantMessage }
  from "../../../apps/agentherd/packages/personal-service/node_modules/@earendil-works/pi-ai/dist/index.js";
import { PersonalService } from "../../../apps/agentherd/packages/personal-service/src/run.ts";
import { personalChannel, providerReceipt } from "./personal-channel.mjs";

const account = { owner:"owner", sender:"owner-phone", bot:"paired", generation:1 };
function message(text,id="11",at=100) {
  return {from_user_id:account.sender,to_user_id:account.bot,message_type:1,
    message_id:id,create_time_ms:at,item_list:[{type:1,text_item:{text}}]};
}
function setup(t) {
  const service=new PersonalService({path:":memory:",now:()=>100,conversation:async ({input})=>`回复：${input.text}`});
  service.inbox.bind(account,1);
  const sent=[];
  const transport={send:async ({body})=>{sent.push(body.msg);return {ret:0,message_id:"71"}}};
  const channel=personalChannel(service,account,transport);
  t.after(()=>{channel.close();service.close()});
  return {service,channel,sent,transport};
}
test("provider evidence is distinct from visibility and contradictory results",()=>{
  for (const [result,state] of [[{ret:0},"accepted"],[{message_id:"2"},"accepted"],[{ret:-14},"rejected"],
    [{ret:0,errcode:-2},"unknown"],[{ret:-2,message_id:"22"},"unknown"],[{ret:0,message_id:"bad"},"unknown"],
    [{ret:0,errcode:-14},"unknown"],[{ret:-2,errcode:-14},"unknown"],[{ret:-14,message_id:"31"},"unknown"],
    [null,"unknown"],[{},"unknown"],[{errmsg:"interrupted"},"unknown"]]) assert.equal(providerReceipt(result).state,state);
});
test("only a direct current owner supplies context; identical input replay gives one answer",async t=>{
  const {service,channel,sent,transport}=setup(t);
  assert.throws(()=>personalChannel(service,account,transport),/already attached/);
  const raw={...message("在哪？"),context_token:crypto.randomUUID()};
  const invalid=[{...raw,group_id:"g"},{...raw,room_id:"r"},{...raw,to_user_id:"other"},{...raw,from_user_id:"other"},{...raw,create_time_ms:0}];
  assert.deepEqual(channel.receive({previous:"",next:"1",continuous:true,messages:invalid}),[]);
  assert.equal(await channel.flush(),0);
  const batch={previous:"1",next:"2",continuous:true,messages:[raw]};
  assert.equal(channel.receive(batch).length,1);
  assert.equal(channel.receive(batch).length,0);
  await service.idle("owner");
  assert.equal(await channel.flush(),1);
  assert.equal(sent[0].to_user_id,account.sender);
  assert.equal(sent[0].item_list[0].text_item.text,"回复：在哪？");
  assert.equal(await channel.flush(),0);
  const history=service.timeline.page("owner",0).messages;
  assert.equal(history.length,2);
  assert.equal(JSON.stringify(history).includes(raw.context_token),false);
  const reply=message("展开说说","12");
  reply.item_list[0].ref_msg={svr_id:"71",message_item:{msg_id:"71"}};
  const [item]=channel.receive({previous:"2",next:"3",continuous:true,messages:[reply]});
  assert.equal(item.replyTo,history[1].id);
  await service.idle("owner");
});
test("a long negation, old pickup, attachment and weak ID never create a new operation", async t=>{
  const {service,channel,sent}=setup(t);
  const long="请发给他"+" ".repeat(3600)+"其实先别发。";
  const quoted=message("把原件发给我","13");
  quoted.item_list[0].ref_msg={svr_id:"9999"};
  const media={...message("","14"),item_list:[{type:4,file_item:{file_name:"发给他"}}]};
  channel.receive({previous:"",next:"1",continuous:true,messages:[message(long),quoted,media,message("发给他",null)]});
  assert.equal(service.timeline.page("owner",0).messages[0].text,long);
  assert.equal(service.inbox.pending("owner").length,4);
  assert.equal(service.actions.list("owner").length,0);
  assert.equal(await channel.flush(),0);
  assert.equal(sent.length,0);
});
test("conflicting copies of one phone event cannot extend the reply window", async t=>{
  const {service,channel} = setup(t);
  const first = {...message("hello","19",98),context_token:crypto.randomUUID()};
  channel.receive({previous:"",next:"one",continuous:true,messages:[
    {...first,create_time_ms:100},first,
  ]});
  await service.idle(account.owner);
  assert.equal(channel.canSend(),false);
  assert.equal(await channel.flush(),0);
  assert.equal(channel.replyWindow().lastInboundAt,null);
});
test("changing the binding retires the old listener, context and references", async t=>{
  const {service,channel,transport}=setup(t);
  const raw={...message("hello"),context_token:crypto.randomUUID()};
  channel.receive({previous:"",next:"1",continuous:true,messages:[raw]});
  await service.idle("owner");
  const newer={...account,generation:2};
  service.inbox.bind(newer,100);
  await assert.rejects(channel.flush(),/inactive binding/);
  const live=personalChannel(service,newer,transport);
  t.after(()=>live.close());
  assert.equal(live.restore(),false);
  assert.equal(await live.flush(),0);
});

test("owner pickup is bound to one version and one context across a replay", async t=>{
  const service=new PersonalService({path:":memory:",now:()=>100,interpret:async({input})=>({
    pending:"unrelated",pickup:{title:"Report",version:1,source:input.id,text:input.text}
  })});
  service.inbox.bind(account,1);
  const origin=service.timeline.publish("owner","draft","A new report");
  const plan={kind:"attachment",sourceMessage:origin.id,title:"Report"};
  const first=service.artifacts.save("owner",{...plan,requestId:"v1",bytes:Uint8Array.of(0,255,2)});
  service.artifacts.save("owner",{...plan,requestId:"v2",artifactId:first.artifactId,baseVersion:1,bytes:Uint8Array.of(1,2)});
  const outgoing=[], files=[];
  let receipt=200;
  const channel=personalChannel(service,account,{
    send:async({body})=>{
      if (body.msg.item_list[0].type===4) {
        files.push(body.msg);
        return {ret:0,message_id:"112"};
      }
      return {ret:0,message_id:String(++receipt)};
    },
    uploadOriginal:async item=>{outgoing.push(item);return {type:4,file_item:{file_name:"Report.bin"}}},
  });
  t.after(()=>{channel.close();service.close()});
  const raw={...message("把 Report 第 1 版发到我的微信"),context_token:crypto.randomUUID()};
  const batch={previous:"",next:"1",continuous:true,messages:[raw]};
  const [input]=channel.receive(batch);
  await service.idle("owner");
  await channel.flush();
  assert.equal(channel.receive(batch).length,0);
  await channel.flush();
  assert.equal(outgoing.length,1);
  assert.equal(outgoing[0].to,account.sender);
  assert.deepEqual(files.map(m=>m.context_token),[raw.context_token]);
  assert.deepEqual([...outgoing[0].original.bytes],[0,255,2]);
  const steps=service.actions.list("owner");
  assert.equal(steps.length,1);
  assert.equal(steps[0].source,input.id);
  assert.equal(steps[0].state,"accepted");
  assert.match(service.timeline.page("owner",0).messages.at(-1).text,/已受理.+打开/);
});

test("an explicit schedule delivers one owner opening and never drains unrelated work", async t => {
  let now = Date.parse("2026-12-27T02:00:00Z");
  const text = "上次还没想好怎么练项目介绍。";
  const service = new PersonalService({
    path:":memory:", now:()=>now, conversation:async()=>"等你有空我们再聊。",
    proactive:{
      zone:"Asia/Shanghai", available:()=>true,
      classify:async m=>[{topic:"项目介绍",subject:"self",kind:"unfinished",matter:"interview",
        span:[0,m.text.length],due:m.at+60_000}],
      provider:{search:async()=>assert.fail("no search"),read:async()=>assert.fail("no read"),decide:async()=>"say"},
    },
  });
  service.inbox.bind(account,now);
  const sent=[];
  let received;
  const ready=new Promise(resolve=>{received=resolve});
  const channel=personalChannel(service,account,{
    send:async ({body})=>{sent.push(body.msg);received();return {ret:0,message_id:"711"};},
  });
  t.after(()=>{channel.close();service.close()});
  const raw={...message(text,"12",now),context_token:crypto.randomUUID()};
  channel.receive({previous:"",next:"1",continuous:true,messages:[raw]});
  await service.idle(account.owner);
  await service.proactive.settled(account.owner);
  now+=11*60_000;
  const stop=channel.startOpenings();
  assert.throws(()=>channel.startOpenings(),/schedule/);
  let timeout;
  try {
    await Promise.race([ready, new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Error("no scheduled opening")),1500)})]);
  } finally {
    clearTimeout(timeout);
    stop();
  }
  assert.equal(sent.length,1);
  const history=service.timeline.page(account.owner,0).messages;
  assert.equal(history[2].kind,"opening");
  assert.equal(sent[0].item_list[0].text_item.text,history[2].text);
  assert.equal(service.delivery.parts(account.owner,history[1].id)[0].state,"ready");
  assert.equal(service.actions.list(account.owner).length,0);
  channel.startOpenings();
  service.inbox.bind({...account,generation:2},now);
  const current=personalChannel(service,{...account,generation:2},{});
  t.after(()=>current.close());
  const stopNew=current.startOpenings();
  stopNew();
});

function mixedCorrection() {
  const raw = message("先别发", "12");
  raw.item_list.push({ type: 2, image_item: {} });
  return raw;
}

for (const scenario of ["mixed", "unsupported", "outsiders"]) {
  test(`a later owner correction must block a same-batch mail request (${scenario})`, async t => {
    const { owner } = account;
    const sent = [];
    let draft;
    const service = new PersonalService({
      path: ":memory:", now: () => 100,
      mail: {
        classify: async ({input}) => input.text === "帮我写一封进展邮件。" ? {
          op: "compose", source: input.id, text: input.text, draft: "Progress.",
        } : ({
          op: "send", source: input.id, text: input.text, recipient: { name: "王老师" },
          body: { kind: "message", id: draft.id, version: draft.version },
        }),
        contacts: () => [{owner,id:"1",name:"王老师",qualifier:"课程",verified:true,address:"test@example.invalid"}],
        account: () => ({owner,id:"fixture",verified:true,canSendBody:true}),
        send: async item => { sent.push(item); return { state: "accepted", receipt: "fixture-mail" }; },
      },
    });
    service.inbox.bind(account, 1);
    const compose = service.inbox.desktop(owner, "draft", "帮我写一封进展邮件。");
    assert.equal((await service.mail.handle(owner, compose.id)).state, "composed");
    draft = service.timeline.page(owner, 0).messages.at(-1);
    assert.equal(draft.text, "Progress.");
    assert.equal(sent.length, 0);
    const channel = personalChannel(service, account, {});
    t.after(() => { channel.close(); service.close(); });
    const mixed = mixedCorrection();
    const tail = scenario === "mixed" ? [mixed] :
      scenario === "unsupported" ? [{...mixed,item_list:[{type:99}]}] :
      [{...mixed,group_id:"g"},{...mixed,room_id:"r"},{...mixed,from_user_id:"other"},
        {...mixed,to_user_id:"other"},{...mixed,message_type:2},{...mixed,create_time_ms:0}];
    const batch = {previous:"",next:"1",continuous:true,messages:[message("就把这版作为正文发给王老师。"), ...tail]};
    const accepted = channel.receive(batch);
    await service.idle(owner);
    assert.equal(sent.length, scenario === "outsiders" ? 1 : 0);
    if (scenario === "outsiders") {
      assert.equal(sent[0].body, draft.text);
      assert.equal(sent[0].to, "test@example.invalid");
    }
    assert.equal(accepted.length, scenario === "outsiders" ? 1 : 2);
    assert.equal(channel.receive(batch).length, 0);
    assert.equal(service.inbox.cursor(owner), "1");
    if (scenario !== "outsiders") {
      assert.equal(service.actions.list(owner).length, 0);
      assert.equal(service.inbox.pending(owner).at(-1).status, "held");
      assert.equal(service.inbox.pending(owner).at(-1).actionable, 0);
      assert.ok(!accepted[1].text.includes("先别发"));
    }
  });
}

test("a mixed owner correction in restart backlog prevents an already prepared submission", async t => {
  const path = join(tmpdir(), crypto.randomUUID() + ".sqlite");
  const { owner } = account;
  const first = new PersonalService({path,now:()=>50});
  first.inbox.bind(account,1);
  const input = first.inbox.desktop(owner,"mail-request","把这版发给王老师。");
  first.inbox.resolve(owner,input.seq,"unrelated");
  const id = first.actions.prepare(owner,{
    source:input.id,step:"mail:body",target:"teacher",object:"report",version:1,mandate:"send",revision:1,
  });
  first.close();
  const service = new PersonalService({path,now:()=>1_000_000});
  const channel = personalChannel(service,account,{});
  t.after(() => { channel.close(); service.close(); unlinkSync(path); });
  const sent = [];
  channel.receive({previous:"",next:"1",continuous:true,messages:[mixedCorrection()]});
  await service.idle(owner);
  await service.actions.submit(owner,id,async item => { sent.push(item); return {state:"accepted"}; });
  assert.equal(sent.length,0);
  assert.equal(service.inbox.pending(owner)[0].status,"held");
  assert.equal(service.inbox.cursor(owner),"1");
  assert.equal(service.actions.get(owner,id).state,"ready");
});

test("the latest direct receipt wins a reversed page and survives an empty drain", async t=>{
  const {service,channel,sent,transport}=setup(t);
  let saved;
  transport.context={
    invalidate(){ saved=undefined; },
    load(){ return saved; },
    store(_scope,value){ saved=value; },
  };
  const latest={...message("last","21",99),context_token:crypto.randomUUID()};
  const first={...message("first","20",98),context_token:crypto.randomUUID()};
  channel.receive({previous:"",next:"one",continuous:true,messages:[latest,first]});
  assert.ok(saved?.token===latest.context_token);
  await service.idle("owner");
  channel.close();
  const resumed=personalChannel(service,account,transport);
  t.after(()=>resumed.close());
  assert.equal(resumed.restore(),true);
  resumed.receive({previous:"one",next:"two",continuous:true,messages:[]});
  assert.ok(await resumed.flush()>0);
  assert.ok(sent.every(item=>item.context_token===latest.context_token));
});

test("a failed replacement cannot reuse a prior token in memory or after restart", async t=>{
  const {service,channel,transport}=setup(t);
  let saved;
  transport.context={
    invalidate(){ saved=undefined; },
    load(){ return saved; },
    store(_scope,value){ saved=value; },
  };
  channel.receive({previous:"",next:"first",continuous:true,
    messages:[{...message("old","31",98),context_token:crypto.randomUUID()}]});
  transport.context.store=()=>{ throw Error("fixture fault"); };
  assert.throws(()=>channel.receive({previous:"first",next:"second",continuous:true,
    messages:[{...message("new","32",99),context_token:crypto.randomUUID()}]}),/fixture fault/);
  await service.idle("owner");
  assert.equal(await channel.flush(),0);
  channel.close();
  const resumed=personalChannel(service,account,transport);
  t.after(()=>resumed.close());
  assert.equal(resumed.restore(),false);
  assert.equal(await resumed.flush(),0);
});

test("an old checkpoint and a replay after renewal cannot revive an obsolete receipt", async t=>{
  const {service,channel,transport}=setup(t);
  let saved;
  transport.context={
    invalidate(){ saved=undefined; },
    load(){ return saved; },
    store(_scope,value){ saved=value; },
  };
  const first={...message("first","81",97),context_token:crypto.randomUUID()};
  const next={...message("next","82",98),context_token:crypto.randomUUID()};
  channel.receive({previous:"",next:"first",continuous:true,messages:[first]});
  const stale=saved;
  channel.receive({previous:"first",next:"second",continuous:true,messages:[next]});
  await service.idle("owner");
  channel.close();
  saved=stale;
  const resumed=personalChannel(service,account,transport);
  t.after(()=>resumed.close());
  assert.equal(resumed.restore(),false);
  resumed.receive({previous:"second",next:"third",continuous:true,messages:[next]});
  assert.equal(resumed.canSend(),false);
  assert.equal(await resumed.flush(),0);
});

test("a reply window uses the original phone time, even after empty polls, restart and desktop sync",async t=>{
  const day = 24 * 60 * 60 * 1000;
  let clock = 100;
  const path = join(tmpdir(),crypto.randomUUID()+".sqlite");
  const {owner} = account;
  let saved;
  const sent = [];
  const transport = {
    context:{
      invalidate(){ saved=undefined; },
      load(){ return saved; },
      store(_scope,value){ saved=value; },
    },
    async send({body}) { sent.push(body.msg); return {ret:0}; },
  };
  const open = () => new PersonalService({path,now:()=>clock,conversation:async({input})=>"reply: "+input.text});
  let service = open();
  service.inbox.bind(account,1);
  let channel = personalChannel(service,account,transport);
  t.after(()=>{channel.close();service.close();unlinkSync(path);});
  const initial = {...message("hello","11",99),context_token:crypto.randomUUID()};
  channel.receive({previous:"",next:"one",continuous:true,messages:[initial]});
  await service.idle(owner);
  assert.equal(await channel.flush(),1);
  channel.close();
  service.close();
  clock = 99+day-1;
  service = open();
  channel = personalChannel(service,account,transport);
  assert.equal(channel.restore(),true);
  channel.receive({previous:"one",next:"two",continuous:true,messages:[]});
  assert.equal(channel.canSend(),true);
  assert.deepEqual(channel.replyWindow(),{state:"open",asOf:clock,lastInboundAt:99,expiresAt:99+day,
    accepted:1,uncertain:0});
  const {token} = service.devices.pair(service.devices.invite(owner));
  service.devices.send(token,{requestId:"desk",text:"from desktop"});
  await service.idle(owner);
  clock++;
  channel.receive({previous:"two",next:"three",continuous:true,messages:[]});
  assert.equal(channel.canSend(),false);
  assert.equal(channel.replyWindow().state,"elapsed");
  assert.equal(await channel.flush(),0);
  assert.equal(sent.length,1);
  assert.equal(service.inbox.binding(owner).blocked,0);
  // A backwards adjustment and a restart must not make that old receipt usable again.
  clock -= 90_000;
  channel.receive({previous:"three",next:"regressed",continuous:true,messages:[]});
  assert.equal(channel.canSend(),false);
  channel.close();
  service.close();
  service = open();
  channel = personalChannel(service,account,transport);
  assert.equal(channel.restore(),true);
  channel.receive({previous:"regressed",next:"drained",continuous:true,messages:[]});
  assert.equal(channel.replyWindow().state,"unknown");
  assert.equal(channel.canSend(),false);
  assert.equal(await channel.flush(),0);
  assert.equal(sent.length,1);
  const fresh = {...message("next","12",clock),context_token:crypto.randomUUID()};
  channel.receive({previous:"drained",next:"four",continuous:true,messages:[fresh]});
  await service.idle(owner);
  assert.equal(channel.canSend(),true);
  assert.equal(channel.replyWindow().accepted,0);
  assert.equal(channel.replyWindow().lastInboundAt,clock);
  assert.equal(await channel.flush(),1);
  assert.deepEqual(sent.map(m=>m.item_list[0].text_item.text),["reply: hello","reply: next"]);
  assert.ok(sent[1].context_token===fresh.context_token);
});

test("only the first eligible contact retires old copies while a window stays open",async t=>{
  const {owner} = account;
  const {service,channel,transport,sent} = setup(t);
  transport.send = async ({body})=>{ sent.push(body.msg); return {ret:0}; };
  const old = service.timeline.publish(owner,"old","旧回复");
  channel.receive({previous:"",next:"missing",continuous:true,messages:[message("没有回复凭据","40",97)]});
  await service.idle(owner);
  assert.equal(await channel.flush(),0);
  assert.equal(service.delivery.parts(owner,old.id)[0].state,"ready");

  const first = {...message("第一题","41",98),context_token:crypto.randomUUID()};
  channel.receive({previous:"missing",next:"first",continuous:true,messages:[first]});
  await service.idle(owner);
  assert.deepEqual(service.delivery.parts(owner,old.id).map(p=>[p.state,p.attempts]),[["cancelled",0]]);
  const queued = service.timeline.publish(owner,"current","另一个仍有效的回复");
  const newer = {...message("第二题","42",99),context_token:crypto.randomUUID()};
  channel.receive({previous:"first",next:"second",continuous:true,messages:[newer]});
  await service.idle(owner);
  assert.equal(await channel.flush(),3);
  assert.deepEqual(sent.map(m=>m.item_list[0].text_item.text),["回复：第一题",queued.text,"回复：第二题"]);
  assert.ok(sent.every(m=>m.to_user_id===account.sender && m.context_token===newer.context_token));
  assert.equal(await channel.flush(),0);
});

test("a late business rejection cannot freeze a newer owner reply window",async t=>{
  const {service,channel,transport} = setup(t);
  const result = Promise.withResolvers();
  const started = Promise.withResolvers();
  const outgoing = [];
  transport.send = async ({body})=>{
    outgoing.push(body.msg.context_token);
    started.resolve();
    return outgoing.length === 1 ? result.promise : {ret:0};
  };
  const first = {...message("hello","11",98),context_token:crypto.randomUUID()};
  const second = {...message("again","12",99),context_token:crypto.randomUUID()};
  channel.receive({previous:"",next:"one",continuous:true,messages:[first]});
  await service.idle(account.owner);
  const inFlight = channel.flush();
  await started.promise;
  channel.receive({previous:"one",next:"two",continuous:true,messages:[second]});
  await service.idle(account.owner);
  result.resolve({ret:-2});
  await inFlight;
  assert.equal(channel.canSend(),true);
  assert.equal(channel.replyWindow().uncertain,0);
  assert.equal(await channel.flush(),1);
  assert.deepEqual(outgoing,[first.context_token,second.context_token]);
});

test("a refused reply stays limited through restart and replay, until a new owner message",async t=>{
  const {owner} = account;
  const path = join(tmpdir(),crypto.randomUUID()+".sqlite");
  let now = 100;
  const open = () => new PersonalService({path,now:()=>now,conversation:async()=>"reply"});
  let service = open(), saved, submitted = 0;
  service.inbox.bind(account,1);
  const transport = {
    context:{
      invalidate(){ saved=undefined; },
      load(){ return saved; },
      store(_scope,value){ saved=value; },
    },
    async send(){ return ++submitted===1 ? {ret:-2,errmsg:"sensitive provider detail"} : {ret:0}; },
  };
  let channel = personalChannel(service,account,transport);
  t.after(()=>{channel.close();service.close();unlinkSync(path);});
  const first = {...message("hello","20",99),context_token:crypto.randomUUID()};
  channel.receive({previous:"",next:"one",continuous:true,messages:[first]});
  await service.idle(owner);
  assert.equal(await channel.flush(),1);
  assert.equal(channel.replyWindow().state,"limited");
  assert.equal(JSON.stringify(channel.replyWindow()).includes(first.context_token),false);
  assert.equal(JSON.stringify(channel.replyWindow()).includes("sensitive provider detail"),false);
  channel.close();
  service.close();
  service = open();
  channel = personalChannel(service,account,transport);
  channel.restore();
  channel.receive({previous:"one",next:"two",continuous:true,messages:[]});
  assert.equal(channel.replyWindow().state,"limited");
  channel.receive({previous:"two",next:"three",continuous:true,messages:[first]});
  assert.equal(channel.canSend(),false);
  assert.equal(await channel.flush(),0);
  now = 200;
  const fresh = {...message("again","21",99),context_token:crypto.randomUUID()};
  channel.receive({previous:"three",next:"four",continuous:true,messages:[fresh]});
  await service.idle(owner);
  assert.equal(channel.canSend(),true);
  assert.equal(await channel.flush(),1);
  assert.equal(submitted,2);
  assert.equal(channel.replyWindow().accepted,1);
  const last = service.store.db.prepare(
    "SELECT lastCode,outcomeAt FROM personal_reply_window WHERE owner=?",
  ).get(owner);
  assert.deepEqual({...last},{lastCode:-2,outcomeAt:100});
  assert.doesNotMatch(JSON.stringify(channel.replyWindow()),/lastCode|outcomeAt|sensitive provider detail/);
});

for (const split of ["one page", "two pages", "restart"]) {
  for (const decision of ["停止", "改成香蕉", "再说详细些"]) {
    test(`ordered owner input: ${decision} wins a reversed backlog (${split})`, async t => {
      const path = split === "restart" ? join(tmpdir(), crypto.randomUUID() + ".sqlite") : ":memory:";
      const calls = [];
      const open = () => new PersonalService({path, now:()=>100, conversation:async ({input})=>{
        calls.push(input.text);
        return "合成回答";
      }});
      let service = open();
      service.inbox.bind(account, 1);
      let channel = personalChannel(service, account, {});
      t.after(() => { channel.close(); service.close(); if (path !== ":memory:") unlinkSync(path); });
      // Include an exact numeric tie-break above the safe integer range, across a length boundary.
      const recent = message(decision, "10000000000000000000", 99);
      const old = message("请介绍苹果", "9999999999999999999", decision === "再说详细些" ? 98 : 99);
      const first = channel.receive({previous:"",next:"first",continuous:true,
        messages: split === "one page" ? [recent,old] : [recent], more:true});
      const frozen = service.timeline.page(account.owner, 0).messages;
      if (split === "one page") assert.deepEqual(first.map(m=>m.text),["请介绍苹果",decision]);
      if (split === "restart") {
        channel.close();
        service.close();
        service = open();
        channel = personalChannel(service, account, {});
      }
      const last = {previous:"first", next:"last", continuous:true, messages:split==="one page" ? [] : [old]};
      channel.receive(last);
      await service.idle(account.owner);
      assert.deepEqual(calls, decision === "停止" ? [] : [decision]);
      assert.deepEqual(channel.receive(last), []);
      assert.equal(service.inbox.cursor(account.owner), "last");
      assert.deepEqual(service.timeline.page(account.owner,0).messages.slice(0,frozen.length), frozen);
      const fresh = message("继续聊", "10000000000000000001", 100);
      channel.receive({previous:"last",next:"next",continuous:true,messages:[recent,old,fresh]});
      await service.idle(account.owner);
      assert.deepEqual(calls, decision === "停止" ? ["继续聊"] : [decision,"继续聊"]);
    });
  }
}

test("a weak correction at the same time blocks an otherwise valid turn in either order", async t => {
  for (const reverse of [false,true]) {
    const {service,channel} = setup(t);
    const messages = [message("原问题"),message("改口了",null)];
    channel.receive({previous:"",next:"one",continuous:true,messages:reverse ? messages.reverse() : messages});
    await service.idle(account.owner);
    assert.ok(!service.timeline.page(account.owner,0).messages.some(m=>m.text.startsWith("回复：")));
    assert.ok(service.inbox.pending(account.owner).some(row=>row.status==="held" && !row.actionable));
  }
});

for (const partial of [false,true]) {
  test(`stop cancels unclaimed phone text and preserves later sync (partial=${partial})`, async t => {
    const {owner} = account;
    const service = new PersonalService({path:":memory:", now:()=>100, conversation:async()=> "后续回答"});
    service.inbox.bind(account,1);
    const sent = [];
    const withReceipt = raw => ({...raw,context_token:crypto.randomUUID()});
    function stop() {
      channel.receive({previous:partial?"first":"",next:"stopped",continuous:true,
        messages:[withReceipt(message("停止","31",99))]});
    }
    const channel = personalChannel(service,account,{send:async ({body})=>{
      sent.push(body.msg.item_list[0].text_item.text);
      if (partial && sent.length===1) stop();
      return {ret:0,message_id:String(180+sent.length)};
    }});
    t.after(()=>{channel.close();service.close();});
    if (partial) {
      const [prior] = channel.receive({previous:"",next:"first",continuous:true,
        messages:[withReceipt(message("你好","30",98))]});
      service.inbox.resolve(owner,prior.seq,"unrelated");
    } else {
      const prior = service.inbox.desktop(owner,"earlier","旧电脑提问");
      service.inbox.resolve(owner,prior.seq,"unrelated");
    }
    const reply = service.timeline.publish(owner,"earlier-answer","旧".repeat(partial?6000:1));
    if (!partial) stop();
    await service.idle(owner);
    await channel.flush();
    const parts = service.delivery.parts(owner,reply.id);
    assert.deepEqual(parts.map(p=>p.state),partial?["accepted","cancelled","cancelled","cancelled"]:["cancelled"]);
    if (partial) assert.equal(parts[0].serverId,"181");
    assert.equal(sent.length,partial?2:1);
    assert.match(sent.at(-1),/已停止/);
    channel.receive({previous:"stopped",next:"later",continuous:true,
      messages:[withReceipt(message("下一题","32",100))]});
    await service.idle(owner);
    assert.equal(await channel.flush(),1);
    assert.equal(sent.at(-1),"后续回答");
    assert.equal(await channel.flush(),0);
  });
}

test("a late receipt cannot interrupt or repeat a newer submitted turn", async t => {
  const {owner} = account;
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const calls = [];
  const service = new PersonalService({path:":memory:",now:()=>100,conversation:async({input,signal})=>{
    calls.push(input.text);
    started.resolve(signal);
    return finish.promise;
  }});
  service.inbox.bind(account,1);
  const channel = personalChannel(service,account,{});
  t.after(()=>{channel.close();service.close();});
  channel.receive({previous:"",next:"one",continuous:true,messages:[message("新指令","21",99)]});
  const signal = await started.promise;
  channel.receive({previous:"one",next:"two",continuous:true,messages:[message("旧指令","20",98)]});
  finish.resolve("最新回复");
  await service.idle(owner);
  assert.equal(signal.aborted,false);
  assert.deepEqual(calls,["新指令"]);
  assert.equal(service.timeline.page(owner,0).messages.at(-1).text,"最新回复");
});

test("a direct weak-ID stop can narrow work but supplies no send credential", async t => {
  const {service,channel,sent} = setup(t);
  const old = service.timeline.publish(account.owner,"old","旧回答");
  channel.receive({previous:"",next:"next",continuous:true,
    messages:[message("停止",null),message("问题","11")]});
  await service.idle(account.owner);
  assert.equal(service.delivery.parts(account.owner,old.id)[0].state,"cancelled");
  assert.equal(service.inbox.pending(account.owner).length,0);
  assert.equal(await channel.flush(),0);
  assert.deepEqual(sent,[]);
});

const gap = {previous:"", next:"", continuous:false, messages:[]};
const desktopAt = 1_800_500;
const paused = "已收到更新的消息，上个回答已暂停，未自动重试。";
for (const [mode, phoneAt, winner, expected] of [
  ["stop", 600_000, "desktop", []],
  ["answered", 600_000, "desktop", []],
  ["running", 600_000, "desktop", ["合成回复一"]],
  ["stop", 2_400_000, "weixin", ["合成回复一"]],
  ["running", desktopAt - 1, "desktop", ["合成回复一"]],
  ["running", desktopAt, "weixin", [paused,"合成回复二"]],
  ["running", desktopAt + 1, "weixin", [paused,"合成回复二"]],
  ["running", 600_000, "stop", ["已停止尚未提交的操作。"]],
]) {
  test(`managed order: desktop ${mode}, phone at ${phoneAt}, keep ${winner}`, async t => {
    let now = 1000;
    const {owner} = account;
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    const model = createFauxCore({});
    model.setResponses([async () => {
      started.resolve();
      if (mode === "running") await release.promise;
      return fauxAssistantMessage("合成回复一");
    }, fauxAssistantMessage("合成回复二")]);
    const service = new PersonalService({path:":memory:", now:()=>now, managedReadOnly:true,
      model:{model:model.getModel(), streamFn:model.streamSimple}});
    service.inbox.bind(account, 1);
    const sent = [];
    const channel = personalChannel(service, account, {send:async ({body})=>{
      sent.push(body.msg);
      return {ret:0, message_id:String(200+sent.length)};
    }});
    t.after(()=>{release.resolve(); channel.close(); service.close();});
    channel.receive(gap);
    const {token} = service.devices.pair(service.devices.invite(owner));
    now = desktopAt;
    if (mode === "stop") service.devices.stop(token,"stop");
    else service.devices.send(token,{requestId:"desk",text:"不用管旧题，只回答新题。"});
    if (mode === "running") await started.promise;
    else await service.idle(owner);
    const before = service.devices.history(token,0).messages;
    const desktop = before[0];
    assert.equal(desktop.at, desktopAt);
    const calls = mode === "stop" ? 0 : 1;
    assert.equal(model.state.callCount,calls);
    now = 3_600_000;
    const raw = {...message(winner === "stop" ? "停止" : "微信问题","123",phoneAt),
      context_token:crypto.randomUUID()};
    const page = {...gap, continuous:true, next:"one", more:true, messages:[raw]};
    const [phone] = channel.receive(page);
    assert.equal(phone.at,phoneAt);
    assert.equal(phone.seq,before.length+1);
    // The first eligible phone event retires old copies even before the empty drain.
    for (const row of before)
      assert.deepEqual(service.delivery.parts(owner,row.id).map(p=>[p.state,p.attempts]),[["cancelled",0]]);
    assert.deepEqual(channel.receive(page),[]);
    assert.equal(channel.canSend(),false);
    assert.equal(await channel.flush(),0);
    release.resolve();
    await service.idle(owner);
    assert.equal(model.state.callCount,calls);
    channel.receive({...gap,continuous:true,previous:"one",next:"end"});
    await service.idle(owner);
    assert.equal(model.state.callCount,calls+Number(winner === "weixin"));
    const rows = service.devices.history(token,0).messages;
    assert.deepEqual(rows.slice(0,before.length),before);
    assert.deepEqual(rows.filter(m=>m.source==="weixin").map(m=>[m.id,m.at,m.text]),
      [[phone.id,phoneAt,phone.text]]);
    assert.equal(service.inbox.cursor(owner),"end");
    assert.equal(service.inbox.receivedCheckpoint(owner,1),phone.seq);
    assert.equal(service.store.head(owner).latest,winner === "desktop" ? desktop.seq : phone.seq);
    const replies = rows.filter(m=>m.role==="assistant" && m.kind==="chat").map(m=>m.replyTo);
    assert.deepEqual(replies,winner==="weixin" ? [phone.id] :
      winner==="stop" || mode==="stop" ? [] : [desktop.id]);
    if (winner==="desktop") {
      assert.equal(rows.filter(m=>m.kind==="status").length,Number(mode==="stop"));
      assert.equal(service.inbox.pending(owner).length,0);
    }
    if (winner==="stop") assert.equal(service.store.head(owner).stopped,phone.seq);
    assert.equal(service.actions.list(owner).length,0);
    const current = rows.slice(before.length+1);
    assert.deepEqual(current.map(m=>m.text),expected);
    assert.equal(channel.canSend(),true);
    assert.equal(await channel.flush(),expected.length);
    assert.equal(await channel.flush(),0);
    assert.deepEqual(sent.map(m=>m.item_list[0].text_item.text),expected);
    for (const row of current)
      assert.deepEqual(service.delivery.parts(owner,row.id).map(p=>[p.state,p.attempts]),[["accepted",1]]);
    assert.ok(sent.every(m=>m.to_user_id===account.sender && m.context_token===raw.context_token));
  });
}

test("managed order: a late stop and restart cannot revive a split backlog", async t => {
  const {owner} = account;
  const path = join(tmpdir(),crypto.randomUUID()+".sqlite");
  const model = createFauxCore({});
  model.setResponses([fauxAssistantMessage("只答新题")]);
  // Start with the existing store layout, no in-memory state or new ordering metadata.
  let service = new PersonalService({path,now:()=>100});
  service.inbox.bind(account,1);
  let channel = personalChannel(service,account,{});
  t.after(()=>{channel.close(); service.close(); unlinkSync(path);});
  const {token} = service.devices.pair(service.devices.invite(owner));
  service.devices.stop(token,"desktop-stop");
  await service.idle(owner);
  const [stop] = channel.receive({...gap,continuous:true,next:"one",more:true,
    messages:[message("停止","91",95)]});
  const prefix = service.devices.history(token,0).messages;
  assert.equal(service.store.head(owner).stopped,stop.seq);
  channel.close();
  service.close();
  service = new PersonalService({path,now:()=>110,managedReadOnly:true,
    model:{model:model.getModel(),streamFn:model.streamSimple}});
  channel = personalChannel(service,account,{});
  const old = [message("旧问题二","93",99),message("旧问题一","92",98)];
  const page = {previous:"one",next:"two",continuous:true,more:true,messages:old};
  const added = channel.receive(page);
  assert.deepEqual(added.map(m=>m.at),[98,99]);
  channel.receive({...gap,continuous:true,previous:"two",next:"drained"});
  await service.idle(owner);
  assert.equal(model.state.callCount,0);
  assert.equal(service.store.head(owner).latest,stop.seq);
  assert.deepEqual(service.devices.history(token,0).messages.slice(0,prefix.length),prefix);
  assert.deepEqual(service.inbox.pending(owner),[]);
  const [fresh] = channel.receive({previous:"drained",next:"live",continuous:true,
    messages:[...old,message("新问题","94",101)]});
  await service.idle(owner);
  assert.equal(model.state.callCount,1);
  const tail = service.devices.history(token,0).messages.slice(prefix.length);
  assert.deepEqual(tail.slice(0,-1).map(m=>m.id),[...added.map(m=>m.id),fresh.id]);
  assert.equal(tail.at(-1).role,"assistant");
  assert.equal(tail.at(-1).replyTo,fresh.id);
  assert.equal(service.inbox.receivedCheckpoint(owner,1),fresh.seq);
  assert.equal(service.inbox.cursor(owner),"live");
});

for (const scope of ["other owner","new binding","unmanaged"]) {
  test(`managed order: a desktop stop does not mask a question for ${scope}`, async t => {
    const model = createFauxCore({});
    model.setResponses([fauxAssistantMessage("合成回答")]);
    const service = new PersonalService({path:":memory:",now:()=>100,managedReadOnly:scope!=="unmanaged",
      model:{model:model.getModel(),streamFn:model.streamSimple}});
    service.inbox.bind(account,1);
    const {token} = service.devices.pair(service.devices.invite(account.owner));
    service.devices.stop(token,"desk");
    await service.idle(account.owner);
    const current = scope==="other owner" ? {...account,owner:"another",bot:"different",sender:"second"} :
      scope==="new binding" ? {...account,generation:2} : account;
    service.inbox.bind(current,1);
    const channel = personalChannel(service,current,{});
    t.after(()=>{channel.close(); service.close();});
    const [input] = channel.receive({...gap,continuous:true,next:"one",messages:[
      {...message("问题","11",99),from_user_id:current.sender,to_user_id:current.bot}]});
    await service.idle(current.owner);
    assert.equal(model.state.callCount,1);
    assert.equal(service.timeline.page(current.owner,0).messages.at(-1).replyTo,input.id);
  });
}

test("managed order: an unresolved old phone tie stays held behind a newer desktop input", async t => {
  const {owner} = account;
  const model = createFauxCore({});
  model.setResponses([fauxAssistantMessage("回答电脑上的问题")]);
  const service = new PersonalService({path:":memory:",now:()=>100,managedReadOnly:true,
    model:{model:model.getModel(),streamFn:model.streamSimple}});
  service.inbox.bind(account,1);
  const channel = personalChannel(service,account,{});
  t.after(()=>{channel.close(); service.close();});
  channel.receive({...gap,continuous:true,next:"one",more:true,messages:[message("停止","10",95)]});
  // Simulate a profile written before numeric provider positions were persisted.
  service.store.db.exec("DROP TABLE personal_receive_order");
  const {token} = service.devices.pair(service.devices.invite(owner));
  const desktop = service.devices.send(token,{requestId:"new",text:"现在回答这个问题。"});
  const [old] = channel.receive({previous:"one",next:"two",continuous:true,
    messages:[message("更早的问题","11",95)]});
  await service.idle(owner);
  assert.equal(service.store.head(owner).latest,desktop.seq);
  assert.equal(model.state.callCount,1);
  assert.equal(service.devices.history(token,0).messages.at(-1).replyTo,desktop.id);
  assert.deepEqual(service.inbox.pending(owner).map(r=>[r.seq,r.status,r.reason,r.actionable]),
    [[old.seq,"held","uncertain order",0]]);
});
