"use strict";
const $ = id => document.getElementById(id);
const api = window.setup;
let step = 0, configured = false, paired = false, blocked = false, busy = false, phone = false, scanning = false, running = false;
const note = text => { $("notice").textContent = text; };
const errors = {
  status: "试用档案可能正被使用。请退出其他试用版再重新打开。",
  model: "没有试通。请检查密钥、额度和网络，确认后再试。",
  blocked: "无法安全关联，请检查已有绑定或选择只用桌面。",
  qr: "二维码已失效或绑定未完成。请重新扫码，或先使用桌面。",
  start: "启动未完成。请检查试用档案和已有连接，稍后重试。",
  running:"试用桌宠已启动，请在菜单栏打开噜噜。",
  busy:"请等待上一步结束。"
};
function lock(active) {
  busy = active;
  for (const button of document.querySelectorAll("button")) button.disabled = active;
  $("key").disabled = active || configured;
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
    $("key").disabled = configured;
    $("key").value = "";
    if(configured) {
      $("key").placeholder = "已保存 · DeepSeek Flash";
      $("modelInfo").textContent = "已在试用档案中配置模型。本次不会重复发送测试请求。";
    }
  }
  if(n===2) {
    $("code").textContent = blocked ? "暂不可用" : paired ? "已保存绑定" : "个人微信";
    $("scan").hidden = blocked || paired;
    $("paired").hidden = blocked || !paired;
    $("pairTitle").textContent = blocked ? "保留原有微信连接" : paired ? "已在试用档案中绑定" : "准备好手机了吗？";
    $("pairInfo").textContent = blocked ? "检测到其他版本的微信数据。为避免重复收信，本次仅使用桌面，不会修改原绑定。" :
      paired ? "尚未启动监听。下一步可确认关联这份试用档案，或选择只用桌面。" :
      "打开微信「扫一扫」。如提示替换其他绑定，请取消。配对码仅在本机输入。";
  }
  if(n===3) {
    $("summary").textContent = phone ? "DeepSeek Flash　·　个人微信已绑定，等待启动" : "DeepSeek Flash　·　仅使用桌面";
    $("start").textContent = phone ? "关联并启动微信与桌宠" : "打开桌宠";
    $("scope").textContent = phone ? "将启用本人微信收发与任务提交。请保持此窗口打开，退出试用向导将停止本次监听。" :
      "无需微信。桌宠启动后，点击噜噜开始对话。";
  }
}
$("begin").onclick = async ()=>{
  if(busy) return;
  lock(true);note("正在检查本机试用档案…");
  const result=await request("status");
  lock(false);
  if(result.error) return note(errors.status);
  ({configured,paired,blocked}=result);
  show(1);
};
$("help").onclick = ()=>request("help");
$("test").onclick = async ()=>{
  if(configured) return show(2);
  const key=$("key").value.trim();
  if(!/^[!-~]{8,512}$/.test(key)) return note("请输入完整的 DeepSeek API Key。");
  lock(true);note("正在测试一次模型连接，请稍候…");
  $("key").value="";
  const result=await request("model",key);
  lock(false);
  if(!result.configured) return note(errors.model);
  configured=true;show(2);note("模型连接测试成功。");
};
$("key").onkeydown=e=>{if(e.key==="Enter"&&!busy) $("test").click();};
$("scan").onclick=async()=>{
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
  if(type==="offline"&&running) note("微信连接已停止。请退出试用版并重新打开。");
  if(type==="ended"){running=false;lock(false);show(3);note("桌宠已退出，可重新打开。");}
});
show(0);
