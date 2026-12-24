"use strict";
const $ = id => document.getElementById(id);
const api = window.setup;
let step = 0, configured = false, paired = false, blocked = false, busy = false, phone = false, scanning = false;
let catalog=[], chosen="";
const names={deepseek:"DeepSeek",openai:"OpenAI",anthropic:"Anthropic · Claude",google:"Google · Gemini",
  "moonshotai-cn":"Kimi 中国","zai":"智谱 Z.ai",openrouter:"OpenRouter",
  "openai-completions":"自定义 / 本地 · OpenAI 兼容","anthropic-messages":"自定义 · Anthropic 兼容"};
function fillModels() {
  const provider=$("provider").value;
  const models=catalog.find(c=>c.provider===provider)?.models || [];
  $("models").replaceChildren(...models.map(id=>new Option(id,id)));
  $("model").value=provider==="deepseek" ? "deepseek-flash" : "";
  $("key").value="";
  $("baseUrl").hidden=!!models.length;
  $("baseUrl").value="";
  $("key").placeholder=models.length?"粘贴 API Key":"本机无鉴权服务可留空";
}
$("provider").onchange=fillModels;
$("baseUrl").oninput=()=>{ $("key").value=""; };
const note = text => { $("notice").textContent = text; };
const errors = {
  status: "本机档案可能正被使用。请退出其他噜噜窗口再重新打开。",
  model: "没有试通。请检查密钥、额度和网络，确认后再试。",
  blocked: "无法安全关联，请检查已有绑定或选择只用桌面。",
  qr: "二维码已失效或绑定未完成。请重新扫码，或先使用桌面。",
  start: "启动未完成。请检查本机档案和已有连接，稍后重试。",
  running:"桌宠已启动，请在菜单栏打开噜噜。",
  busy:"请等待上一步结束。"
};
function lock(active) {
  busy = active;
  for (const button of document.querySelectorAll("button")) button.disabled = active;
  for(const el of document.querySelectorAll("input,select")) el.disabled=active||configured;

}
async function request(action,value) {
  try {return await api.request(action,value);}
  catch {return {error:action};}
}
function show(n) {
  step = n;
  document.querySelectorAll("section").forEach((s,i)=>{s.hidden=i!==n;});
  document.querySelectorAll("nav span").forEach((s,i)=>{
    s.classList.toggle("done",i<n);
    if(i===n) s.setAttribute("aria-current","step");
    else s.removeAttribute("aria-current");
  });
  note("");
  if(n === 1) {
    $("test").textContent = configured ? "继续" : "测试并保存";
    $("choices").hidden=configured;
    $("key").value="";
    if(configured) $("modelInfo").textContent="已配置 "+chosen+"。可在桌宠设置中更换当前档案的模型。";
  }
  if(n===2) {
    $("code").querySelector("img")?.remove();
    $("codeLabel").textContent = blocked ? "已有连接" : paired ? "已保存绑定" : "个人微信";
    $("scan").hidden = !blocked && paired;
    $("scan").textContent=blocked?"使用已有绑定":"显示二维码";
    $("paired").hidden = blocked || !paired;
    $("pairTitle").textContent = blocked ? "保留原有微信连接" : paired ? "已绑定个人微信" : "用微信扫一扫";
    $("pairInfo").textContent = blocked ? "先退出原微信监听，再使用已有绑定。不会复制登录密钥或导入旧任务。也可以只用桌面。" :
      paired ? "启动后会检查微信连接。若微信登录已失效，复用档案无法续期。" :
      "打开二维码后，用手机微信扫描。如提示替换其他绑定，请取消。配对码仅在本机输入。";
  }
  if(n===3) {
    $("summary").textContent = chosen+(phone?" · 已选择微信档案，启动后检查连接":" · 仅使用桌面");
    $("permissions").hidden=!phone;
    $("example").textContent = phone ? "任务列表" : "帮我整理一下今天的工作计划。";
    $("followup").textContent = phone ? "在微信里发出这句话，就能查看任务进度。" : "也可以发一个 GitHub PR 链接，问问是否已经合并。";
    $("start").textContent = phone ? "关联并启动微信与桌宠" : "打开桌宠";
    $("scope").textContent = phone ? "首次收到微信消息后，桌面对话和任务通知也会发到本人微信。请引用审批消息，回复卡片上的完整选项。无法引用时发「待审批」。" :
      "将切换到独立桌面档案。原微信档案和任务会保留。";
  }
}
$("begin").onclick = async ()=>{
  if(busy) return;
  lock(true);note("正在检查本机档案…");
  const result=await request("status");
  lock(false);
  if(result.error) return note(errors.status);
  ({configured,paired,blocked}=result);
  chosen=result.model || "当前模型";
  catalog=result.catalog || [];
  const providers=[...new Set([...Object.keys(names),...catalog.map(c=>c.provider)])]
    .filter(id=>catalog.some(c=>c.provider===id)||id.endsWith("-completions")||id.endsWith("-messages"));
  $("provider").replaceChildren(...providers.map(id=>new Option(names[id]||id,id)));
  fillModels();
  show(1);
};
$("access").onclick=async()=>{
  const result=await request("access");
  if(result.error) note("未能打开权限检查，请重试。");
};
$("test").onclick = async ()=>{
  if(configured) return show(2);
  const key=$("key").value.trim();
  const provider=$("provider").value, model=$("model").value.trim(),baseUrl=$("baseUrl").value.trim();
  if(!$("baseUrl").hidden && !baseUrl) return note("请输入接口地址。");
  if(!model) return note("请选择或填写模型 ID。");
  if($("baseUrl").hidden && key.length<8) return note("请输入完整的 API Key。");
  lock(true);note("正在测试一次模型连接，请稍候…");
  $("key").value="";
  const result=await request("model",{provider,model,key,baseUrl});
  lock(false);
  if(!result.configured) return note(errors.model);
  chosen=model;configured=true;show(2);note("模型连接测试成功。");
};
$("key").onkeydown=e=>{if(e.key==="Enter"&&!busy) $("test").click();};
$("scan").onclick=async()=>{
  if(blocked) {
    lock(true);
    const r=await request("reuse");
    lock(false);
    if(!r.paired) return note("旧连接正在使用或绑定不可用。请退出原监听后再试，或只用桌面。");
    blocked=false;paired=true;show(2);return;
  }
  if(scanning) { $("scan").disabled=true;await request("cancel");return; }
  lock(true);scanning=true;$("scan").disabled=false;$("scan").textContent="取消扫码";note("正在获取二维码…");
  const result=await request("qr");
  scanning=false;lock(false);$("scan").textContent="重新获取二维码";
  paired=!!result.paired;
  show(2);
  if(!paired) note(errors[result.error] || errors.qr);
};
$("skip").onclick=()=>{phone=false;show(3);};
$("paired").onclick=()=>{phone=true;show(3);};
document.querySelectorAll(".back").forEach(b=>b.onclick=()=>show(step-1));
$("start").onclick=async()=>{
  lock(true); note("正在启动桌宠…");
  const result=await request("start",phone);
  if(!result.started){lock(false);return note(errors[result.error] || errors.start);}
  note("设置完成，正在打开噜噜…");
};
api.observe(({type,data})=>{
  if(type==="qr"&&scanning&&typeof data==="string"&&data.startsWith("data:image/png;base64,")) {
    const img=document.createElement("img"); img.alt="请用本人微信扫码"; img.src=data;
    $("code").querySelector("img")?.remove();
    $("code").append(img);note("等待微信确认…");
  }
});
show(0);
