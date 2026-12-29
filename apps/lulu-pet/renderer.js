"use strict";

const byId = (id) => document.getElementById(id);
const api = window.lulu;
const panel = byId("panel");
const draft = byId("draft");
const list = byId("messages");
const labels = {
  connecting: "正在连接…", syncing: "正在同步…", online: "已连接主会话", offline: "连接中断，正在重连",
  stale: "同步失败，请刷新", unpaired: "请在主机核对配对状态",
};
const nodeLabels = {
  online: "仅限本次运行", connecting: "正在连接", offline: "节点离线",
  unavailable: "请重选目录", unpaired: "请先配对文件节点", unknown: "查询结果待核对",
};
const noMotion = matchMedia("(prefers-reduced-motion: reduce)");
const portrait = "../../desktop/renderer/lulu.png";
let state;
let submitting = false;
let previousRows = "";
let transient = "";

function pose() {
  if (!state) return;
  const file = noMotion.matches ? portrait : "../../desktop/renderer/poses/" + (
    state.pending || state.waiting ? "working-12032.webp" :
      state.status === "online" ? "resting-11940.webp" : "sleeping-24561.webp"
  );
  if (byId("pose").getAttribute("src") !== file) byId("pose").src = file;
}

function toggle() {
  const compact = !panel.hidden;
  panel.hidden = compact;
  byId("pet").setAttribute("aria-label", compact ? "打开对话" : "收起对话");
  byId("pet").setAttribute("aria-expanded", String(!compact));
  void api.compact(compact);
  if (compact) byId("pet").focus();
  else {
    byId("unread").hidden = true;
    list.scrollTop = list.scrollHeight;
    draft.focus();
  }
}

function drawRows() {
  const signature = JSON.stringify(state.rows);
  if (state.rows.length && signature === previousRows) return;
  const atEnd = !previousRows || list.scrollHeight - list.scrollTop - list.clientHeight < 48;
  if (panel.hidden && previousRows && state.rows.at(-1)?.role === "assistant" && signature !== previousRows) {
    byId("unread").hidden = false;
  }
  previousRows = signature;
  const fragment = document.createDocumentFragment();
  for (const { role, text } of state.rows) {
    const row = document.createElement("div");
    row.className = role === "assistant" ? "pet-reply" : role === "status" ? "pet-day" : "pet-me";
    row.setAttribute("aria-label", role === "assistant" ? "噜噜" : role === "status" ? "状态" : "我");
    row.textContent = text;
    fragment.append(row);
  }
  if (!state.rows.length) {
    const empty = document.createElement("div");
    const icon = document.createElement("img");
    icon.src = portrait;
    icon.alt = "";
    empty.className = "pet-empty";
    empty.append(icon, state.status === "online" ? "在这里和噜噜聊聊吧" : labels[state.status]);
    fragment.append(empty);
  }
  list.replaceChildren(fragment);
  if (atEnd) list.scrollTop = list.scrollHeight;
}

function render(next = state) {
  if (!next) return;
  state = next;
  byId("status").textContent = labels[state.status];
  byId("dot").classList.toggle("off", state.status !== "online");
  byId("grantText").textContent = state.hasGrant ? "撤销文件授权" : "选论文文件夹";
  byId("papersState").textContent = nodeLabels[state.nodeState] ?? "";
  byId("papers").disabled = state.selecting;
  byId("send").disabled = submitting || state.status !== "online" || state.pending || !draft.value.trim();
  byId("cancel").hidden = !state.canCancel;
  byId("refresh").disabled = !["online", "stale"].includes(state.status);
  const note = transient || state.note || (state.unresolved ? "有发送结果待核对，桌宠不会自动重发。" :
    state.pending || state.waiting ? "噜噜正在想…" : "");
  byId("note").textContent = note;
  byId("note").hidden = !note;
  drawRows();
  pose();
}

byId("pet").onclick = byId("hide").onclick = toggle;
byId("quit").onclick = () => api.quit();
byId("refresh").onclick = () => { transient = ""; void api.refresh(); };
byId("cancel").onclick = () => api.cancel();
byId("papers").onclick = () => state?.hasGrant ? api.revoke() : api.grant();
byId("pose").onerror = () => { byId("pose").onerror = null; byId("pose").src = portrait; };
noMotion.addEventListener("change", pose);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !event.isComposing && !panel.hidden) toggle();
});
draft.oninput = () => { transient = ""; render(); };
draft.onkeydown = event => {
  if (!event.isComposing && event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    if (!byId("send").disabled) byId("compose").requestSubmit();
  }
};
byId("compose").onsubmit = async event => {
  event.preventDefault();
  if (submitting || byId("send").disabled) return;
  const text = draft.value;
  submitting = true;
  render();
  try {
    const result = await api.send(text);
    if (result === "accepted" && draft.value === text) draft.value = "";
    if (result === "blocked") transient = "暂时不能发送，请检查连接与输入。";
  } catch {
    transient = "未取得本次回执，请先核对对话。";
  } finally {
    submitting = false;
    render();
  }
};
api.onState(render);
void api.read().then(first => { if (!state) render(first); });
