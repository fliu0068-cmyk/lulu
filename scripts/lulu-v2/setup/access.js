"use strict";
const rows=[...document.querySelectorAll("[data-key]")];
const hint=document.getElementById("hint");
const all=document.getElementById("all");
const labels={ready:"可用 ✓",denied:"待允许",missing:"目录不存在",unsupported:"不支持此路径",error:"请重试"};
async function check(items) {
  const buttons=document.querySelectorAll("button");
  buttons.forEach(b=>b.disabled=true);
  try {
    for(const row of items) {
      const label=row.querySelector("span");
      label.textContent="检查中…";
      hint.textContent="正在检查"+row.firstChild.textContent+"，请留意 macOS 提示。";
      const status=await window.access(row.dataset.key).catch(()=>"error");
      row.dataset.status=status;
      label.textContent=labels[status]||labels.error;
    }
    const count=rows.filter(r=>r.dataset.status==="ready").length;
    hint.textContent=count===rows.length?"六项均可用。请保持 Mac 唤醒、联网，操作界面还需解锁。":
      count+" / 6 项已验证。请在「系统设置 → 隐私与安全性」的「文件与文件夹」或「辅助功能」中允许所需项目，回来点对应行复查。";
    all.textContent="重新检查全部";
  } finally {buttons.forEach(b=>b.disabled=false);}
}
rows.forEach(row=>row.onclick=()=>check([row]));
all.onclick=()=>check(rows);
document.getElementById("close").onclick=()=>window.access("close");
