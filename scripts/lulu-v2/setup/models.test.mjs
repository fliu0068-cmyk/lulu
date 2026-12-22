import test from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {mkdtempSync,rmSync,realpathSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {selection,current,verifySelection,complete,catalog} from "./models.mjs";
import {trial} from "./profile.mjs";
const fixture=t=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),"lulu-model-")));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  return home;
};
test("builtins route to their own service, custom URLs require HTTPS or loopback",()=>{
  for(const provider of ["openai","deepseek","google","anthropic","openrouter"]) {
    const model=catalog().find(c=>c.provider===provider).models[0];
    const {models}=selection({provider,model,key:"fixture-only"});
    assert.deepEqual(models.roles.herder,{serviceId:provider,model});
    assert.deepEqual(models.roles.herder,models.roles.pi);
  }
  const value={provider:"openai-completions",model:"a/b",key:"fixture-only"};
  for(const baseUrl of ["http://example.com","https://name@example.com","https://example.org/?key=bad","file:///tmp"])
    assert.throws(()=>selection({...value,baseUrl}));
  assert.throws(()=>selection({...value,provider:"unknown"}));
  assert.equal(selection({...value,baseUrl:"https://example.org/v1/chat/completions"}).service.baseUrl,"https://example.org/v1");
});
test("custom endpoint receives setup test and Weixin tool calls using the selected model",async t=>{
  const root=fixture(t), requests=[];
  const server=createServer(async(req,res)=>{
    let text="";for await(const c of req) text+=c;
    const body=JSON.parse(text);
    requests.push({path:req.url,body,auth:req.headers.authorization});
    res.writeHead(200,{"content-type":"text/event-stream"});
    const delta=body.tools?.length ? {role:"assistant",tool_calls:[{index:0,id:"call1",type:"function",function:{name:"find_files",arguments:'{"scope":"documents"}'}}]} : {role:"assistant",content:"OK"};
    for(const choice of [{index:0,delta,finish_reason:null},{index:0,delta:{},finish_reason:body.tools?.length?"tool_calls":"stop"}])
      res.write("data: "+JSON.stringify({id:"res",model:body.model,object:"chat.completion.chunk",choices:[choice]})+"\n\n");
    res.end("data: [DONE]\n\n");
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>server.close());
  const baseUrl="http://127.0.0.1:"+server.address().port+"/v1";
  const p=trial(root);
  p.prepareModel(await verifySelection({provider:"openai-completions",model:"local-demo",key:"fixture-only",baseUrl}));
  const picked=current(p.activate(p.bind({bot:"test",owner:"owner",token:"fixture"},100)));
  const messages=[{role:"user",content:"找昨天的论文汇报 PPT"}];
  const {message}=await complete(picked,messages,[{function:{name:"find_files",description:"Search",parameters:{type:"object",properties:{scope:{type:"string"}}}}}],AbortSignal.timeout(5000));
  assert.equal(message.tool_calls[0].function.name,"find_files");
  messages.push({role:"assistant",...message},{role:"tool",tool_call_id:"call1",content:"论文汇报.pptx"});
  await complete(picked,messages,[],AbortSignal.timeout(5000));
  assert.equal(requests.length,3);
  for(const r of requests) {
    assert.equal(r.path,"/v1/chat/completions");
    assert.equal(r.body.model,"local-demo");
    assert.equal(r.auth,"Bearer fixture-only");
  }
  assert.equal(requests.at(-1).body.messages.at(-1).role,"tool");
});
