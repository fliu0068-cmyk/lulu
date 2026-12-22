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

import {readFile} from "node:fs/promises";
import {runInNewContext} from "node:vm";
test("checks run sequentially on request, partial failure can be retried independently",async()=>{
  const html=await readFile(new URL("./access.html",import.meta.url),"utf8");
  const keys=[...html.matchAll(/data-key="(\w+)"/g)].map(m=>m[1]);
  assert.deepEqual(keys,["Documents","Desktop","Downloads"]);
  const rows=keys.map(key=>({dataset:{key},firstChild:{textContent:key},querySelector:()=>({})}));
  const controls={all:{},close:{},hint:{}};
  const calls=[];
  let active=0,peak=0;
  const window={access:async key=>{
    calls.push(key);
    peak=Math.max(peak,++active);
    await Promise.resolve();
    active--;
    if(key==="Downloads"&&calls.length<4)throw Error("offline");
    return "ready";
  }};
  const document={getElementById:id=>controls[id],querySelectorAll:s=>s==="button"?[...rows,controls.all,controls.close]:rows};
  runInNewContext(await readFile(new URL("./access.js",import.meta.url),"utf8"),{window,document});
  assert.equal(calls.length,0);
  await controls.all.onclick();
  assert.equal(peak,1);
  assert.deepEqual(calls,keys);
  assert.match(controls.hint.textContent,/2 \/ 3/);
  assert.equal(controls.close.disabled,false);
  await rows[2].onclick();
  assert.deepEqual(calls,[...keys,"Downloads"]);
  assert.match(controls.hint.textContent,/三个目录均可用/);
});
