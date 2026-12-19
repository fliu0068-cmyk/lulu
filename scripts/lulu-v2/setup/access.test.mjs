import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,mkdir,writeFile,rm,symlink,realpath} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {probe} from "./access.mjs";
test("file checks are scoped and disclose no entries",async t=>{
  const home=await realpath(await mkdtemp(join(tmpdir(),"lulu-access-")));
  t.after(()=>rm(home,{recursive:true,force:true}));
  await mkdir(join(home,"Documents"));
  assert.equal(await probe("Documents",home),"ready");
  await writeFile(join(home,"Documents","private.txt"),"private");
  assert.equal(await probe("Documents",home),"ready");
  assert.equal(await probe("Desktop",home),"missing");
  await symlink(join(home,"Documents"),join(home,"Downloads"));
  assert.equal(await probe("Downloads",home),"unsupported");
  for(const key of ["../","Documents/private.txt","toString",null]) await assert.rejects(probe(key,home));
});

import {discover} from "../weixin/local-search.mjs";
import {readdir} from "node:fs/promises";
test("a 22-second consent dialog leaves the full budget for nested file discovery",async t=>{
  const home=await realpath(await mkdtemp(join(tmpdir(),"lulu-search-")));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const docs=join(home,"Documents");
  await mkdir(join(docs,"青湖"),{recursive:true});
  await writeFile(join(docs,"青湖","青湖散步计划-终稿.pdf"),"demo");
  let clock=0;
  const search=list=>discover(home,{terms:"青湖"},home,[docs],()=>true,{list,now:()=>clock});
  const rows=await search(async(dir,opts)=>{
    if(dir===docs) clock+=22000;
    return readdir(dir,opts);
  });
  assert.equal(rows[0].info.name,"青湖散步计划-终稿.pdf");
  const deny=async()=>{throw Object.assign(Error("denied"),{code:"EPERM"});};
  await assert.rejects(search(deny),{code:"EPERM"});
  await assert.rejects(search((dir,opts)=>dir===docs?readdir(dir,opts):deny()),{code:"INCOMPLETE_SEARCH"});
  await assert.rejects(search(async(dir,opts)=>{
    if(dir!==docs)clock+=8000;
    return readdir(dir,opts);
  }),{code:"INCOMPLETE_SEARCH"});
});

import {readFile} from "node:fs/promises";
import {runInNewContext} from "node:vm";
test("checks run sequentially on request, partial failure can be retried independently",async()=>{
  const html=await readFile(new URL("./access.html",import.meta.url),"utf8");
  const keys=[...html.matchAll(/data-key="(\w+)"/g)].map(m=>m[1]);
  assert.deepEqual(keys,["Documents","Desktop","Downloads","computer","web","ui"]);
  const rows=keys.map(key=>({dataset:{key},firstChild:{textContent:key},querySelector:()=>({})}));
  const controls={all:{},close:{},hint:{}};
  const calls=[];
  let active=0,peak=0;
  const window={access:async key=>{
    calls.push(key);
    peak=Math.max(peak,++active);
    await Promise.resolve();
    active--;
    if(key==="web"&&calls.length<7)throw Error("offline");
    return "ready";
  }};
  const document={getElementById:id=>controls[id],querySelectorAll:s=>s==="button"?[...rows,controls.all,controls.close]:rows};
  runInNewContext(await readFile(new URL("./access.js",import.meta.url),"utf8"),{window,document});
  assert.equal(calls.length,0);
  await controls.all.onclick();
  assert.equal(peak,1);
  assert.deepEqual(calls,keys);
  assert.match(controls.hint.textContent,/5 \/ 6/);
  assert.equal(controls.close.disabled,false);
  await rows[4].onclick();
  assert.deepEqual(calls,[...keys,"web"]);
  assert.match(controls.hint.textContent,/六项均可用/);
});
