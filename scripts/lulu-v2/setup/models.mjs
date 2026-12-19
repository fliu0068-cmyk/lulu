// Use exactly the same service catalog, protocol adapters and secret accounts as the desktop.
import { readConfig, writeConfig, secretFile } from "../../../apps/agentherd/packages/host/src/config.ts";
import { builtinProviders, resolveModel, requestStream, serviceKey } from "../../../apps/agentherd/packages/herder/src/models.ts";
import { chooseModel, emptyModelSettings, modelFor, putService } from "../../../apps/agentherd/packages/core/src/models.ts";
import { modelFetch } from "../../../apps/agentherd/packages/herder/src/model-fetch.ts";

export function catalog() {
  return builtinProviders().map(({provider,models})=>({provider,models:models.map(m=>m.id)}));
}
export function selection({provider,model,key,baseUrl}) {
  if (typeof model!=="string" || !/^[^\s,\p{C}]{1,180}$/u.test(model) ||
      typeof key!=="string" || !/^[!-~]{0,1024}$/.test(key)) throw Error("model");
  let service;
  if (["openai-completions","anthropic-messages"].includes(provider)) {
    const u=new URL(baseUrl);
    const local=["localhost","127.0.0.1","[::1]"].includes(u.hostname);
    if (u.username || u.password || u.search || u.hash ||
        !(u.protocol==="https:" || (local && u.protocol==="http:")) || (!key && !local)) throw Error("endpoint");
    u.pathname=u.pathname.replace(provider==="openai-completions" ? /\/chat\/completions\/?$/ : /\/v1\/messages\/?$/, "");
    service={kind:"openai-compatible",id:"lulu-custom",name:u.host,api:provider,baseUrl:u.href.replace(/\/+$/,""),models:[model]};
  } else {
    if (!catalog().some(p=>p.provider===provider) || key.length<8) throw Error("provider");
    service={kind:"builtin",id:provider,name:provider,provider,models:[model]};
  }
  let models=putService(emptyModelSettings(),service);
  for(const role of ["herder","pi"]) models=chooseModel(models,role,{serviceId:service.id,model});
  return {models,service,key,model};
}

export function current(home) {
  const settings=readConfig(home).models;
  const chosen=settings && modelFor(settings,"herder");
  if(!chosen) return;
  const {service,model}=chosen;
  const secrets=secretFile(home);
  const key=serviceKey(service,secrets,{});
  if(!key && service.kind==="builtin" && service.auth!=="subscription") return;
  return {service,model,secrets,key};
}

export async function verifySelection(value) {
  const picked=selection(value);
  const reply=await complete(picked,[{role:"user",content:"Reply with the word OK."}],[],AbortSignal.timeout(30000),128);
  if(!reply.message.content.trim()) throw Error("empty");
  return home=>{
    writeConfig(home,{models:picked.models});
    secretFile(home).set("model:"+picked.service.id,picked.key || "none");
  };
}

// Retain provider-specific reasoning signatures for a tool round, only in memory.
const originals=new WeakMap();
export function contextFor(messages,tools,resolved={}) {
  const names=new Map();
  const context={messages:[],systemPrompt:messages.filter(m=>m.role==="system").map(m=>m.content).join("\n")};
  if(tools?.length) context.tools=tools.map(t=>t.function);
  for(const m of messages) {
    const timestamp=Date.now();
    if(m.role==="system") continue;
    if(m.role==="user") context.messages.push({role:"user",content:m.content,timestamp});
    else if(m.role==="assistant") {
      const original=originals.get(m.tool_calls);
      if(!original && !m.tool_calls) {
        context.messages.push({role:"assistant",api:resolved.api,provider:resolved.provider,model:resolved.id,
          content:[{type:"text",text:m.content}],usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0},stopReason:"stop",timestamp});
        continue;
      }
      if(!original) throw Error("missing model turn");
      for(const call of m.tool_calls) names.set(call.id,call.function.name);
      context.messages.push(original);
    } else if(m.role==="tool") {
      const toolName=names.get(m.tool_call_id);
      if(!toolName) throw Error("unmatched tool");
      context.messages.push({role:"toolResult",toolName,toolCallId:m.tool_call_id,
        content:[{type:"text",text:m.content}],isError:false,timestamp});
    } else throw Error("unknown role");
  }
  return context;
}

export async function complete(picked,messages,tools,signal,maxTokens=2400) {
  if(!picked) throw Error("model not configured");
  const {service,model,key,secrets}=picked;
  const resolved=resolveModel(service,model);
  const stream=requestStream(secrets,()=>[service]);
  const reply=await (await stream(resolved,contextFor(messages,tools,resolved),{
    signal,maxTokens,apiKey:key || "none",
    fetch:(url,opts)=>modelFetch()(url,{...opts,redirect:"error"}),
  })).result();
  if(!["stop","toolUse"].includes(reply.stopReason)) throw Error("model response incomplete");
  const message={content:reply.content.filter(c=>c.type==="text").map(c=>c.text).join("")};
  const calls=reply.content.filter(c=>c.type==="toolCall").map(c=>({
    id:c.id,type:"function",function:{name:c.name,arguments:JSON.stringify(c.arguments)}
  }));
  if(calls.length) {
    if(!tools?.length || new Set(calls.map(c=>c.id)).size!==calls.length ||
       calls.some(c=>!c.id || !tools.some(t=>t.function.name===c.function.name))) throw Error("unexpected tool");
    message.tool_calls=calls;
    originals.set(calls,reply);
  }
  const u=reply.usage;
  return {message,usage:u && {prompt_tokens:u.input+u.cacheRead,prompt_cache_hit_tokens:u.cacheRead,completion_tokens:u.output}};
}

export async function configuredCompletion(messages,tools,signal,maxTokens) {
  return complete(current(process.env.LULU_MODEL_HOME),messages,tools,signal,maxTokens);
}
