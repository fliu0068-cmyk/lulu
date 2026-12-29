import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { managedCapabilities, profileBinding } from "../../../apps/agentherd/packages/personal-service/src/managed-capabilities.ts";
import { PersonalService } from "../../../apps/agentherd/packages/personal-service/src/run.ts";
import { managedChannel } from "./personal/managed-channel.mjs";

const account = { owner:"owner", sender:"phone", bot:"paired", generation:1 };
const auth = { owner:account.sender, bot:account.bot, baseUrl:"https://ilinkai.weixin.qq.com", token:randomUUID() };
const page = (cursor, ...msgs) => ({ ret:0, msgs, get_updates_buf:cursor });
const question = { from_user_id:account.sender, to_user_id:account.bot, message_type:1,
  message_id:"42", create_time_ms:100, context_token:randomUUID(),
  item_list:[{type:1,text_item:{text:"question"}}] };
const lost = new TypeError("fetch failed", {cause:{code:"ECONNRESET"}});

async function fixture(t, responses, sendResult, selection) {
  // Exercise the wrapper, the real SDK and SQLite. Only time and HTTP are synthetic.
  t.mock.timers.enable({apis:["setTimeout"]});
  syncBuiltinESMExports();
  const tick = async ms => { t.mock.timers.tick(ms); await settle(); };
  const stats = { active:0, peak:0, polls:[], answers:0, sends:0, spent:0, states:[] };
  const vault = {
    state:{auth,expired:false},
    canSubmit:() => stats.spent < 6,
    claim() { stats.spent++; },
    update(patch) { Object.assign(this.state,patch); },
  };
  t.mock.method(globalThis,"fetch",async (url,{signal,body})=>{
    if (url.endsWith("/sendmessage")) {
      stats.sends++;
      if (typeof sendResult === "function") return Response.json(await sendResult(JSON.parse(body).msg));
      if (sendResult) return Response.json(await sendResult);
      throw lost; // No confirmation. Recovery must never repeat this submission.
    }
    assert.ok(url.endsWith("/getupdates"));
    stats.polls.push(JSON.parse(body).get_updates_buf);
    stats.active++; stats.peak=Math.max(stats.peak,stats.active);
    try {
      if (!responses.length) return await new Promise((_,reject)=>{
        signal.addEventListener("abort",()=>reject(signal.reason),{once:true});
      });
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next instanceof Response ? next : Response.json(next);
    } finally { stats.active--; }
  });
  const conversation = async () => { stats.answers++; return "reply"; };
  const service = new PersonalService({path:":memory:",now:()=>100,...(selection ?? {conversation})});
  service.inbox.bind(account,1);
  const binding = () => service.inbox.binding(account.owner);
  const channel = managedChannel(vault,false,state=>stats.states.push(state));
  // Match the host's deduplicated binding observer.
  let last;
  const unsubscribe = service.store.subscribe(()=>{
    const state = binding().blocked ? "offline" : binding().recovering ? "recovering" : "polling";
    if (last !== state) {
      last = state;
      channel.onState(state);
    }
  });
  const listener = channel.attach(service,account);
  t.after(async()=>{
    await listener.stop();
    unsubscribe();
    service.close();
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
  await settle();
  return {tick,stats,binding,channel,listener,service,vault};
}

test("a managed poll survives two outages and drains before a single uncertain reply",async t=>{
  const {stats,tick,binding,channel,listener} = await fixture(t,[
    lost,new Response(null,{status:503}),new Response(null,{status:429}),
    new DOMException("timeout","AbortError"),lost,page("a",question),page("b"),
    lost,lost,lost,lost,page("c",question),page("d"),
  ]);
  async function retry(pause) {
    const reads = stats.polls.length;
    assert.equal(binding().recovering,1);
    assert.equal(channel.canSend(),false);
    assert.equal(stats.states.at(-1),"offline");
    await tick(pause-1);
    assert.equal(stats.polls.length,reads);
    await tick(1);
    assert.equal(stats.polls.length,reads+1);
  }
  for (const ms of [500,2000,8000,30000,30000]) await retry(ms);
  assert.equal(stats.states.at(-1),"recovering");
  assert.equal(stats.answers,0);
  assert.equal(stats.sends,0);
  await tick(25);
  assert.equal(stats.states.at(-1),"polling");
  assert.equal(channel.canSend(),true);
  assert.equal(stats.sends,1);
  assert.equal(channel.replyWindow().uncertain,1);
  await tick(25);
  for (const ms of [500,2000,8000,30000]) await retry(ms);
  assert.equal(binding().recovering,1);
  await tick(25);
  assert.equal(stats.states.at(-1),"polling");
  await tick(25);
  assert.deepEqual(stats.polls,["","","","","","","a","b","b","b","b","b","c","d"]);
  assert.equal(stats.peak,1);
  assert.equal(stats.active,1);
  assert.equal(stats.answers,1);
  assert.equal(stats.sends,1);
  assert.equal(stats.spent,1);
  await listener.stop();
  assert.equal(stats.active,0);
  await tick(60000);
  assert.equal(stats.polls.length,14);
});

test("an explicit stop cancels backoff and leaves no scheduled poll",async t=>{
  const {listener,stats,tick,binding,channel,service} = await fixture(t,[lost,page("a")]);
  assert.throws(()=>channel.attach(service,account),/already attached/);
  await listener.stop();
  await tick(120000);
  assert.equal(stats.polls.length,1);
  assert.equal(binding().recovering,1);
  assert.equal(stats.states.at(-1),"offline");
});

for (const [reason,response,state="offline"] of [
  ["expired credential",{errcode:-14},"expired"],
  ["account rejection",{ret:-5}],
  ["HTTP authorization failure",new Response(null,{status:401})],
  ["invalid JSON",new Response("{")],
  ["malformed page",{ret:0,msgs:{}}],
  ["missing cursor",{ret:0,msgs:[]}],
  ["erased cursor",page("")],
  ["stalled cursor",page("a",question)],
]) test(`a managed poll stops on ${reason}`,async t=>{
  const {stats,tick,binding,channel,vault} = await fixture(t,[page("a"),response,page("b")]);
  await tick(25);
  await tick(120000);
  assert.deepEqual(stats.polls,["","a"]);
  assert.equal(stats.states.at(-1),state);
  assert.equal(vault.state.expired,state==="expired");
  assert.equal(binding().cursor,"a");
  assert.equal(binding().recovering,1);
  assert.equal(channel.canSend(),false);
  assert.equal(stats.sends,0);
});

test("a failed page commit cannot be retried as an outage",async t=>{
  const {stats,tick,binding,service} = await fixture(t,[page("a"),page("b",question)]);
  service.store.db.exec(`CREATE TRIGGER fail_page BEFORE UPDATE OF cursor ON personal_bindings
    BEGIN SELECT RAISE(ABORT,'storage'); END`);
  await tick(25);
  await tick(120000);
  assert.equal(stats.polls.length,2);
  assert.equal(binding().cursor,"a");
  assert.equal(binding().recovering,1);
  assert.equal(stats.answers,0);
  assert.equal(stats.states.at(-1),"offline");
});

test("a failed reservation stops a managed listener without sending",async t=>{
  const {stats,tick,vault,binding} = await fixture(t,[page("a",question),page("b")]);
  vault.claim = () => { vault.failed=true; throw Error("storage"); };
  await tick(25);
  await tick(120000);
  assert.equal(stats.polls.length,2);
  assert.equal(stats.sends,0);
  assert.equal(binding().recovering,1);
  assert.equal(stats.states.at(-1),"offline");
});

test("a rejected send during receive backoff preserves the same poller until fresh owner input",async t=>{
  const result = Promise.withResolvers();
  const fresh = {...question,message_id:"43",context_token:randomUUID()};
  const contexts = [];
  const {stats,tick,binding,vault,channel} = await fixture(t,[
    page("a",question),page("b"),lost,page("c",question),page("d"),page("e",fresh),
  ],message=>{
    contexts.push(message.context_token);
    return contexts.length === 1 ? result.promise : {ret:0};
  });
  await tick(25);
  assert.equal(stats.sends,1);
  await tick(25);
  assert.equal(stats.states.at(-1),"offline");
  result.resolve({ret:-2});
  await settle();
  assert.equal(binding().blocked,0);
  assert.equal(vault.state.expired,false);
  assert.equal(channel.canSend(),false);
  await tick(500);
  await tick(25);
  assert.equal(stats.states.at(-1),"polling");
  assert.equal(channel.canSend(),false);
  assert.equal(channel.replyWindow().state,"limited");
  assert.equal(stats.sends,1);
  await tick(25);
  assert.equal(channel.canSend(),true);
  assert.deepEqual(stats.polls,["","a","b","b","c","d"]);
  assert.equal(stats.peak,1);
  assert.equal(stats.spent,2);
  assert.equal(stats.answers,2);
  assert.deepEqual(contexts,[question.context_token,fresh.context_token]);
});

test("conflicting send evidence remains unknown and never stops a healthy poll",async t=>{
  const {stats,tick,vault,channel,binding} = await fixture(t,[
    page("a",question),page("b"),page("c"),
  ],{ret:0,errcode:-14});
  await tick(25);
  await tick(25);
  assert.equal(vault.state.expired,false);
  assert.equal(binding().blocked,0);
  assert.equal(stats.states.at(-1),"polling");
  assert.equal(channel.replyWindow().uncertain,1);
  assert.equal(channel.canSend(),true);
  assert.equal(stats.sends,1);
  assert.deepEqual(stats.polls,["","a","b"]);
});

test("a confirmed credential failure on send stops the current poller and requires renewal",async t=>{
  const {stats,tick,vault,channel} = await fixture(t,[
    page("a",question),page("b"),page("must-not-read"),
  ],{ret:-14});
  await tick(25);
  await tick(120000);
  assert.equal(vault.state.expired,true);
  assert.equal(stats.states.at(-1),"expired");
  assert.equal(channel.canSend(),false);
  assert.deepEqual(stats.polls,["","a"]);
  assert.equal(stats.sends,1);
});

test("an interrupted backlog resets the delay without releasing delivery",async t=>{
  const {stats,tick,binding} = await fixture(t,[lost,lost,page("a",question),lost,page("b")]);
  await tick(500);
  await tick(2000);
  assert.equal(binding().cursor,"a");
  await tick(25);
  assert.equal(stats.states.at(-1),"offline");
  assert.equal(binding().recovering,1);
  assert.equal(stats.answers,0);
  await tick(499);
  assert.equal(stats.polls.length,4);
  await tick(1);
  assert.deepEqual(stats.polls,["","","","a","a"]);
  assert.equal(stats.states.at(-1),"polling");
  assert.equal(stats.answers,1);
  assert.equal(stats.sends,1);
});

test("revoking a managed selection during backoff prevents the next SDK read", async t => {
  const root = mkdtempSync(join(tmpdir(),"managed-retry-"));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const file = join(root,"capabilities.json");
  writeFileSync(file,JSON.stringify({
    version:1, binding:profileBinding(account), zone:"UTC", enable:["reminders"],
  }),{mode:0o600});
  const model = {model:{},streamFn:()=>assert.fail("no model request")};
  const capabilities = managedCapabilities(root,account,model);
  const {stats,tick,binding,channel} = await fixture(t,[lost,page("late")],undefined,{model,capabilities});
  assert.equal(binding().recovering,1);
  assert.deepEqual(stats.polls,[""]);
  await tick(499);
  writeFileSync(file,"{}");
  await tick(1);
  await tick(120000);
  assert.deepEqual(stats.polls,[""]);
  assert.equal(capabilities.current(),false);
  assert.equal(binding().recovering,1);
  assert.equal(binding().cursor,"");
  assert.equal(channel.canSend(),false);
  assert.equal(stats.states.at(-1),"offline");
});
