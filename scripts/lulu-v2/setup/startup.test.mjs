import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync,mkdirSync,writeFileSync,statSync,readFileSync} from "node:fs";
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
  const saved = readFileSync(join(state.root,"startup.json"));
  assert.equal(state.read(["--lulu-setup"]), undefined);
  assert.deepEqual(readFileSync(join(state.root,"startup.json")), saved);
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

test("Dock health needs a current poll and retains the reason for a terminal stop", () => {
  const start = 100000;
  const label = (state, age = 0, session = "new") =>
    startupModule.weixinLabel({ state, at: start, session }, "new", start, start + age);
  assert.equal(label("online"), "微信已连接");
  assert.equal(label("online", 500, "old"), "微信连接中");
  assert.equal(label("online", 65001), "微信连接未确认");
  assert.equal(label("expired", 90000), "微信登录已失效，桌宠仍可使用");
  assert.equal(label("invalid-link", 90000), "微信档案不匹配，请重新设置");
  for (const state of ["expired", "invalid-link"]) {
    assert.equal(startupModule.canReconnect({state, session: "new"}, "new"), false);
    assert.equal(startupModule.canReconnect({state, session: "old"}, "new"), true);
  }
  assert.equal(startupModule.canReconnect({state: "offline", session: "new"}, "new"), true);
  assert.equal(label("stopped", 90000), "微信已停止");
  assert.equal(label("expired", 100, "old"), "微信连接中");
  assert.equal(label("online", -1), "微信连接未确认");
  assert.equal(label("offline"), "微信正在重连");
  assert.equal(label("send-error"), "微信发送未确认");
  assert.equal(startupModule.weixinLabel({ state: "online", session: "new" }, "new", start, start), "微信连接未确认");
});
