import assert from "node:assert/strict";
import { unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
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
  const outgoing=[];
  let receipt=200;
  const channel=personalChannel(service,account,{
    send:async()=>({ret:0,message_id:String(++receipt)}),
    sendOriginal:async item=>{outgoing.push(item);return {ret:0,message_id:"112"}},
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
  assert.equal(outgoing[0].context,raw.context_token);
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
        classify: async ({input}) => ({
          op: "send", source: input.id, text: input.text, recipient: { name: "王老师" },
          body: { kind: "message", id: draft.id, version: draft.version },
        }),
        contacts: () => [{owner,id:"1",name:"王老师",qualifier:"课程",verified:true,address:"test@example.invalid"}],
        account: () => ({owner,id:"fixture",verified:true,canSendBody:true}),
        send: async item => { sent.push(item); return { state: "accepted" }; },
      },
    });
    service.inbox.bind(account, 1);
    draft = service.timeline.publish(owner,"draft","Progress.");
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
