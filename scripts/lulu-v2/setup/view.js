"use strict";
const $ = id => document.getElementById(id);
const api = window.setup;
let step = 0, configured = false, paired = false, blocked = false, busy = false, phone = false, scanning = false, running = false;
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
  $("key").placeholder=models.length?"粘贴密钥，仅保存在本机":"本机无鉴权服务可留空";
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
  for(const b of document.querySelectorAll("[data-helper]")) b.disabled=false;
}
async function request(action,value) {
  try {return await api.request(action,value);}
  catch {return {error:action};}
}
function show(n) {
  step = n;
  document.querySelectorAll("section").forEach((s,i)=>{s.hidden=i!==n;});
  document.querySelectorAll("nav span").forEach((s,i)=>{
    if(i===n) s.setAttribute("aria-current","step");
    else s.removeAttribute("aria-current");
  });
  note("");
  if(n === 1) {
    $("test").textContent = configured ? "继续 →" : "测试并保存";
    $("choices").hidden=configured;
    $("key").value="";
    if(configured) $("modelInfo").textContent="已配置 "+chosen+"。可在桌宠设置中更换当前档案的模型。";
  }
  if(n===2) {
    $("code").textContent = blocked ? "已有连接" : paired ? "已保存绑定" : "个人微信";
    $("scan").hidden = !blocked && paired;
    $("scan").textContent=blocked?"使用已有绑定":"显示二维码";
    $("paired").hidden = blocked || !paired;
    $("pairTitle").textContent = blocked ? "保留原有微信连接" : paired ? "已在本机档案中绑定" : "准备好手机了吗？";
    $("pairInfo").textContent = blocked ? "先退出原微信监听，再使用已有绑定。不会复制登录密钥或导入旧任务。也可以只用桌面。" :
      paired ? "尚未启动监听。下一步可确认关联这份本机档案，或选择只用桌面。" :
      "打开微信「扫一扫」。如提示替换其他绑定，请取消。配对码仅在本机输入。";
  }
  if(n===3) {
    $("summary").textContent = chosen+(phone?" · 个人微信已绑定，等待启动":" · 仅使用桌面");
    $("permissions").hidden=!phone;
    $("start").textContent = phone ? "关联并启动微信与桌宠" : "打开桌宠";
    $("scope").textContent = phone ? "将启用本人微信收发与任务提交。请保持此窗口打开，退出向导将停止本次监听。" :
      "无需微信。桌宠启动后，点击噜噜开始对话。";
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
for(const b of document.querySelectorAll("[data-helper]")) b.onclick=async()=>{
  b.disabled=true;
  const result=await request("permission",b.dataset.helper);
  b.disabled=false;
  note(result.trusted?"已获辅助功能权限。":result.error==="permission"||result.unavailable?"组件未响应，请稍后再试。":"请在系统设置的辅助功能中允许对应组件，再点此处复查。");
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
  running=true;
  $("start").textContent="已请求启动";
  note(phone?"正在等待微信连通，请稍候…":"请点击桌宠开始对话，可关闭本向导。");
};
api.observe(({type,data})=>{
  if(type==="qr"&&scanning&&typeof data==="string"&&data.startsWith("data:image/png;base64,")) {
    const img=document.createElement("img"); img.alt="请用本人微信扫码"; img.src=data;
    $("code").replaceChildren(img);note("等待微信确认…");
  }
  if(type==="online") note("微信轮询已连通。请在手机上发一句话确认收发。");
  if(type==="offline"&&running) note("微信连接已停止。请退出噜噜并重新打开。");
  if(type==="ended"){running=false;lock(false);show(3);note("桌宠已退出，可重新打开。");}
});
show(0);
