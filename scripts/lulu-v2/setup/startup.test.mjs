import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync,mkdirSync,writeFileSync,statSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import startupModule from "./startup.cjs";
import {namedSearch} from "../weixin-supervisor/named-search.mjs";
test("remember only validated local profiles, require setup on binding source changes",t=>{
  const base=mkdtempSync(join(tmpdir(),"lulu-start-"));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const state=startupModule.startup(base);
  assert.equal(state.read(),undefined);
  const home=join(state.root,".lulu-wx-"+"a".repeat(24));
  mkdirSync(home,{mode:0o700});writeFileSync(join(home,"config.json"),"{}");
  assert.throws(()=>state.save(home,null,false));
  assert.throws(()=>state.save(join(base,"desktop"),null,false));
  state.save(home,"f".repeat(64),false);
  assert.equal(statSync(join(state.root,"startup.json")).mode&0o777,0o600);
  assert.equal(state.read().home,home);
  mkdirSync(join(state.prior,".."),{recursive:true});writeFileSync(state.prior,"");
  assert.equal(state.read(),undefined);
  state.save(home,"f".repeat(64),true);
  assert.equal(state.read().reuse,true);
  state.clear();assert.equal(state.read(),undefined);
});
test("metadata-only search excludes ambiguous scopes, commands, negatives and sensitive targets",()=>{
  for(const x of ["在文稿里找一下密码","帮我找一下青湖计划","在桌面找../秘密","不要在下载找简历","在文稿里找一下青湖计划然后发给我","在文稿找一下青湖的内容","在文稿里找一下青湖，删除它","能不能在桌面找周报","在文稿里找一下证件照","在下载里找一下所有文件"])
    assert.equal(namedSearch(x),undefined,x);
  assert.deepEqual(namedSearch("帮我在文稿里找一下青湖散步计划的终稿pdf").required,["青湖散步计划","终稿"]);
});
