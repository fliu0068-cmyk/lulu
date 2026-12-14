"use strict";

const api = window.lulu;
const byId = id => document.getElementById(id);
const thread = byId("thread");
const statusLine = byId("status");
const draft = byId("draft");
const pet = byId("pet");
const menu = byId("menu");
let busy = false;
let collapsed = false;

function resizeDraft() {
  draft.style.height = "auto";
  draft.style.height = draft.scrollHeight + "px";
  byId("send").disabled = busy || !draft.value.trim();
}

function toEnd() {
  thread.scrollTop = thread.scrollHeight;
}

// Preserve code and emphasis in replies without interpreting HTML or loading remote resources.
function richText(target, text) {
  const pattern = /```[^\n`]*\n([\s\S]*?)```|`([^`\n]+)`|\*\*([^\n]+?)\*\*/g;
  let start = 0;
  for (const match of text.matchAll(pattern)) {
    target.append(text.slice(start, match.index));
    const el = document.createElement(match[1] != null ? "pre" : match[2] ? "code" : "strong");
    el.textContent = match[1] ?? match[2] ?? match[3];
    target.append(el);
    start = match.index + match[0].length;
  }
  target.append(text.slice(start));
}

function message(role, text) {
  byId("welcome").hidden = true;
  const row = document.createElement("div");
  row.className = "message " + role;
  if (role === "assistant") richText(row, text);
  else row.textContent = text;
  thread.insertBefore(row, statusLine);
}

function showError(error) {
  const reason = (error?.message || "连接失败，请稍后再试。")
    .replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
  message("error", /DEEPSEEK_API_KEY|API key/i.test(reason)
    ? "请在项目的 .env 文件中检查 DEEPSEEK_API_KEY，重启噜噜后再试。"
    : reason);
  toEnd();
}

function showFolder(path) {
  const button = byId("folder");
  button.querySelector("span").textContent = path ? path.split(/[\\/]/).pop() || path : "选择笔记目录";
  button.title = path ? path + "（点击更换）" : "选择允许噜噜读取的笔记目录";
}

byId("folder").onclick = async () => {
  try {
    const path = await api.pickFolder();
    if (path) showFolder(path);
  } catch (error) { showError(error); }
  draft.focus();
};

byId("prompts").onclick = event => {
  const prefix = event.target.dataset.draft;
  if (prefix && !draft.value) draft.value = prefix;
  resizeDraft();
  draft.focus();
};

draft.oninput = resizeDraft;
draft.onkeydown = event => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  byId("composer").requestSubmit();
};

byId("composer").onsubmit = async event => {
  event.preventDefault();
  const text = draft.value.trim();
  if (busy || !text) return;
  busy = true;
  draft.value = "";
  resizeDraft();
  draft.focus();
  byId("folder").disabled = true;
  message("user", text);
  statusLine.hidden = false;
  statusLine.textContent = "正在想…";
  toEnd();
  try {
    const result = await api.send(text);
    if (!result.content?.trim()) throw new Error("没有收到回复，请重试。");
    message("assistant", result.content);
  } catch (error) {
    showError(error);
    if (!draft.value) draft.value = text;
  } finally {
    busy = false;
    statusLine.hidden = true;
    byId("folder").disabled = false;
    resizeDraft();
    toEnd();
    if (collapsed) document.body.classList.add("unread");
  }
};

function fold(value) {
  collapsed = value;
  document.body.classList.toggle("collapsed", value);
  pet.setAttribute("aria-label", value ? "展开对话" : "收起对话");
  api.collapse(value);
  if (!value) {
    document.body.classList.remove("unread");
    draft.focus();
  }
}
window.addEventListener("resize", () => {
  if (!collapsed) {
    resizeDraft();
    toEnd();
  }
});

byId("minimize").onclick = () => fold(true);
document.onkeydown = event => {
  if (event.key !== "Escape" || event.isComposing) return;
  if (!menu.hidden) menu.hidden = true;
  else if (!collapsed) fold(true);
};

let drag = null;
pet.onpointerdown = event => {
  if (event.button !== 0) return;
  drag = {x: event.screenX, y: event.screenY, moved: false};
  pet.setPointerCapture(event.pointerId);
};
pet.onpointermove = event => {
  if (!drag || !(event.buttons & 1)) return;
  const dx = event.screenX - drag.x;
  const dy = event.screenY - drag.y;
  if (!drag.moved && Math.hypot(dx, dy) < 4) return;
  drag = {x: event.screenX, y: event.screenY, moved: true};
  api.dragBy(dx, dy);
};
pet.onclick = event => {
  if (!event.detail || !drag?.moved) fold(!collapsed);
  drag = null;
};
pet.oncontextmenu = event => {
  event.preventDefault();
  menu.hidden = false;
  byId("quit").focus();
};
document.addEventListener("pointerdown", event => {
  if (!menu.contains(event.target)) menu.hidden = true;
});
window.addEventListener("blur", () => { menu.hidden = true; });
byId("quit").onclick = () => api.quit();

async function init() {
  api.onStatus(text => {
    if (busy) statusLine.textContent = text;
  });
  api.onReminder(text => {
    message("notice", text);
    if (collapsed) document.body.classList.add("unread");
    else toEnd();
  });
  showFolder(null);
  api.folder().then(showFolder).catch(showError);
  try {
    const history = await api.history();
    for (const entry of history) message(entry.role, entry.content);
    byId("welcome").hidden = Boolean(thread.querySelector(".message"));
    toEnd();
  } catch (error) { showError(error); }
  draft.disabled = false;
  draft.focus();
}
init().catch(showError);
