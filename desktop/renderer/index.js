"use strict";

const api = window.lulu;
const byId = id => document.getElementById(id);
const thread = byId("thread");
const statusLine = byId("status");
const draft = byId("draft");
const pet = byId("pet");
const menu = byId("menu");
const shelf = byId("shelf");
const items = byId("items");
const search = byId("search");
const older = byId("older");
const drafts = new Map();
let current = null;
let busy = false;
let loading = true;
let collapsed = false;
let tab = "sessions";
let shelfVersion = 0;
let toastTimer;
let stream = null;
let firstSeq;
let loadVersion = 0;
let follow = true;
let recovered = false;

const petMotion = bindPet(pet, api);
const docs = bindDocuments({
  api,
  canAttach: () => !loading && !busy,
  onError: error => toast(reason(error)),
  onDrop() {
    if (collapsed) fold(false);
    if (!shelf.hidden) closeShelf();
  },
  onChange(pending) {
    loading = pending;
    controls();
    if (follow) toEnd();
    if (!loading) {
      draft.focus();
      recoverIfNeeded();
    }
  },
});

function toast(text) {
  clearTimeout(toastTimer);
  const el = byId("toast");
  el.textContent = text;
  el.hidden = false;
  toastTimer = setTimeout(() => { el.hidden = true; }, 2300);
}

function resizeDraft() {
  draft.style.height = "auto";
  draft.style.height = Math.ceil(draft.scrollHeight + 1) + "px";
  draft.style.overflowY = draft.scrollHeight > 112 ? "auto" : "hidden";
  byId("send").disabled = busy || loading || !draft.value.trim();
}

function controls() {
  draft.disabled = loading;
  byId("library").disabled = byId("new").disabled = byId("folder").disabled = busy || loading;
  byId("attach").disabled = byId("detach").disabled = busy || loading;
  byId("send").hidden = busy;
  byId("stop").hidden = !busy;
  byId("stop").disabled = false;
  byId("stop").querySelector("span").textContent = "停止";
  resizeDraft();
}

function toEnd() {
  follow = true;
  byId("latest").hidden = true;
  thread.scrollTop = thread.scrollHeight;
}
thread.onscroll = () => {
  if (shelf.hidden && !collapsed) {
    const distance = thread.scrollHeight - thread.scrollTop - thread.clientHeight;
    follow = distance < 40;
    byId("latest").hidden = distance < 110;
  }
};

byId("latest").onclick = toEnd;

// Keep Markdown links and plain URLs inert unless they point to a supported GitHub page.
// The main process independently validates the actual target before opening a browser.
function withLinks(target, text) {
  const links = /\[([^\]\n]{1,250})\]\((https:\/\/github\.com\/[^\s)]+)\)|https:\/\/github\.com\/[^\s<>"'\])，。？！；：、】）》」]+/gi;
  const allowed = /^https:\/\/github\.com\/[a-z0-9-]+\/[a-z0-9._-]+(?:\/releases(?:\/latest|\/tag\/[a-z0-9._%+~-]+)?)?\/?$/i;
  let cursor = 0;
  for (const item of text.matchAll(links)) {
    const url = item[2] || item[0].replace(/[.,;:!?]+$/, "");
    if (url.length > 512 || !allowed.test(url) || url.split("/").some(part => part === "." || part === "..")) continue;
    const link = button(item[1] || url, "github", async () => {
      try {
        if (await api.openGitHub(url) === false) toast("这个链接暂不支持直接打开。");
      } catch { toast("无法打开这个 GitHub 链接。"); }
    });
    link.title = url;
    link.setAttribute("aria-label", "在浏览器打开 " + url);
    target.append(text.slice(cursor, item.index), link);
    cursor = item.index + (item[2] ? item[0].length : url.length);
  }
  target.append(text.slice(cursor));
}

// Render only safe, local text. Never interpret HTML returned by a tool.
function richText(target, text) {
  const pattern = /```[^`\n]*\n([\s\S]*?)```|`([^`\n]+)`|\*\*([^\n]+?)\*\*/g;
  let start = 0;
  for (const match of text.matchAll(pattern)) {
    withLinks(target, text.slice(start, match.index));
    const el = document.createElement(match[1] != null ? "pre" : match[2] ? "code" : "strong");
    if (match[3]) withLinks(el, match[3]);
    else el.textContent = match[1] ?? match[2];
    target.append(el);
    start = match.index + match[0].length;
  }
  withLinks(target, text.slice(start));
}

function button(label, className, action) {
  const el = document.createElement("button");
  el.type = "button";
  el.textContent = label;
  el.className = className;
  el.onclick = action;
  return el;
}

function message(role, text, before = statusLine, seq, sources) {
  byId("welcome").hidden = true;
  const row = document.createElement("div");
  if (seq != null) row.dataset.seq = seq;
  if (role === "assistant" && text.startsWith("⏰ ")) role = "notice";
  row.className = "message " + role;
  if (role === "assistant") richText(row, text);
  else row.textContent = text;
  if (role === "assistant" || role === "user") {
    const copy = button("", "copy", async () => {
      try {
        await navigator.clipboard.writeText(text);
        toast("已复制");
      } catch { toast("复制失败，可以选中文字后手动复制。"); }
    });
    copy.setAttribute("aria-label", "复制消息");
    copy.title = "复制消息";
    row.append(copy);
  }
  if (role === "assistant" && sources?.length) {
    const source = document.createElement("details");
    source.className = "source";
    const label = document.createElement("summary");
    label.textContent = "查看原文 · 第 " + sources.map(hit => hit.page).join("、") + " 页";
    source.append(label);
    for (const hit of sources) {
      const excerpt = document.createElement("blockquote");
      excerpt.textContent = "第 " + hit.page + " 页\n" + hit.text;
      source.append(excerpt);
    }
    source.ontoggle = () => { if (source.open) source.scrollIntoView({block:"nearest"}); };
    row.append(source);
  }
  thread.insertBefore(row, before);
  if (role === "user" && seq) library.link(row, current, seq);
  return row;
}

function reason(error) {
  const text = (error?.message || "连接失败，请稍后再试。")
    .replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
  return /DEEPSEEK_API_KEY|API key/i.test(text)
    ? "请在项目的 .env 文件中检查 DEEPSEEK_API_KEY，重启噜噜后再试。" : text;
}
function showError(error) {
  message("error", reason(error));
  toEnd();
}

function showFolder(path) {
  const el = byId("folder");
  el.querySelector("span").textContent = path ? path.split(/[\\/]/).pop() || path : "选择笔记目录";
  el.title = path ? path + "（点击更换或移除授权）" : "选择允许噜噜读取的笔记目录";
}
byId("folder").onclick = async () => {
  try { showFolder(await api.pickFolder()); }
  catch (error) { toast(reason(error)); }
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

function clearStream() {
  stream?.remove();
  stream = null;
}

function delta(part) {
  if (!busy) return;
  if (part === "") {
    clearStream();
    statusLine.hidden = false;
    return;
  }
  statusLine.hidden = true;
  if (!stream) {
    stream = message("stream", "");
    stream.setAttribute("aria-hidden", "true");
    stream.append(document.createTextNode(""));
  }
  stream.firstChild.appendData(part);
  if (follow) toEnd();
}

byId("stop").onclick = async () => {
  if (!busy) return;
  const stop = byId("stop");
  stop.disabled = true;
  stop.querySelector("span").textContent = "正在停止";
  try { await api.stop(); }
  catch (error) {
    toast(reason(error));
    stop.disabled = false;
    stop.querySelector("span").textContent = "停止";
  }
};

byId("composer").onsubmit = async event => {
  event.preventDefault();
  const text = draft.value.trim();
  if (busy || loading || !shelf.hidden || !text) return;
  busy = true;
  petMotion.start();
  draft.value = "";
  controls();
  draft.focus();
  const questionRow = message("user", text);
  statusLine.hidden = false;
  statusLine.textContent = "正在想…";
  toEnd();
  try {
    const result = await api.send(text);
    petMotion.finish(!result.stopped);
    if (result.question) {
      questionRow.dataset.seq = result.question;
      library.link(questionRow, current, result.question);
    }
    if (!result.content?.trim()) throw new Error("没有收到回复，请重试。");
    message(result.stopped ? "notice" : "assistant", result.content, statusLine, null, result.sources);
  } catch (error) {
    if (busy) petMotion.finish(false);
    showError(error);
    if (!draft.value) draft.value = text;
  } finally {
    clearStream();
    busy = false;
    statusLine.hidden = true;
    controls();
    if (follow) toEnd();
    if (collapsed) document.body.classList.add("unread");
    recoverIfNeeded();
  }
};

// Session switching replaces the visible transcript; unsent drafts stay local to each conversation.
function page(entries, before = statusLine) {
  for (const entry of entries) {
    message(entry.role, entry.content, before, entry.seq, entry.sources);
  }
  firstSeq = entries[0]?.seq;
  older.hidden = !firstSeq || entries.length < 100;
}

older.onclick = async () => {
  const version = loadVersion;
  older.disabled = true;
  try {
    const previous = await api.history(firstSeq);
    if (version !== loadVersion) return;
    const anchor = thread.querySelector(".message");
    const y = anchor.offsetTop;
    page(previous, anchor);
    thread.scrollTop += anchor.offsetTop - y;
  } catch (error) { toast(reason(error)); }
  finally { older.disabled = false; }
};

function locate(seq) {
  if (!seq) return;
  const row = thread.querySelector('[data-seq="' + Number(seq) + '"]');
  if (row) {
    row.scrollIntoView({block:"center"});
    row.classList.add("match");
    setTimeout(() => row.classList.remove("match"), 3000);
  }
}

async function loadChat(fetchHistory, highlight, removeId) {
  if (busy) return;
  loading = true;
  const version = ++loadVersion;
  controls();
  shelf.inert = true;
  if (current != null) {
    if (draft.value) drafts.set(current, draft.value);
    else drafts.delete(current);
  }
  try {
    const history = await fetchHistory();
    if (!history) return;
    if (removeId != null) drafts.delete(removeId);
    const [sessions] = await Promise.all([api.sessions(), docs.refresh()]);
    const active = sessions.find(item => item.active);
    current = active?.id;
    draft.value = drafts.get(current) || "";
    closeShelf();
    thread.querySelectorAll(".message, .gap").forEach(el => el.remove());
    byId("welcome").hidden = history.length > 0;
    page(history);
    toEnd();
    if (highlight && highlight < firstSeq) {
      const hit = await api.history(highlight + 1);
      if (version !== loadVersion) return;
      const first = thread.querySelector(".message");
      const newest = firstSeq;
      const gap = button("中间还有消息，点击展开", "gap", async () => {
        gap.disabled = true;
        try {
          const between = (await api.history(Number(gap.dataset.before))).filter(x => x.seq > highlight);
          if (version !== loadVersion) return;
          const anchor = gap.nextSibling;
          for (const entry of between) message(entry.role, entry.content, anchor, entry.seq, entry.sources);
          if (between.length < 100) gap.remove();
          else gap.dataset.before = between[0].seq;
        } catch (error) { toast(reason(error)); }
        finally { gap.disabled = false; }
      });
      gap.dataset.before = newest;
      thread.insertBefore(gap, first);
      page(hit, gap);
    }
    locate(highlight);
  } catch (error) {
    if (shelf.hidden) showError(error);
    else toast(reason(error));
  } finally {
    loading = false;
    shelf.inert = false;
    controls();
    if (shelf.hidden && !collapsed) draft.focus();
    recoverIfNeeded();
  }
}

function closeShelf() {
  clearTimeout(searchTimer);
  shelfVersion++;
  shelf.hidden = true;
  byId("library").setAttribute("aria-expanded", "false");
  thread.hidden = byId("composer").hidden = false;
  if (follow) toEnd();
  if (!loading) draft.focus();
}

function openShelf(section = "sessions") {
  if (busy || loading || collapsed) return;
  shelf.hidden = false;
  byId("library").setAttribute("aria-expanded", "true");
  thread.hidden = byId("composer").hidden = true;
  clearTimeout(searchTimer);
  items.replaceChildren();
  tab = section;
  for (const el of shelf.querySelectorAll("[data-tab]")) {
    el.setAttribute("aria-pressed", String(el.dataset.tab === tab));
  }
  search.hidden = tab !== "sessions";
  if (!search.hidden) search.focus();
  return refreshShelf();
}

function summary(title, sub) {
  const titleEl = document.createElement("strong");
  titleEl.textContent = title;
  const detail = document.createElement("small");
  detail.textContent = sub || "";
  detail.hidden = !sub;
  return [titleEl, detail];
}

function sessionRow(item) {
  const row = document.createElement("div");
  row.className = "record";
  const go = button("", "details", () => loadChat(() => api.switchSession(item.id), item.seq));
  go.append(...summary(item.title || "新对话", item.excerpt));
  row.append(go);
  if (item.id === current) {
    const active = document.createElement("span");
    active.className = "active";
    active.textContent = "当前";
    row.append(active);
  }
  row.append(button("删除", "danger", () => loadChat(() => api.deleteSession(item.id), null, item.id)));
  return row;
}

function managementRow(item, memories) {
  const row = document.createElement("div");
  row.className = "record";
  const label = document.createElement("div");
  label.className = "details";
  label.append(...summary(item.text, memories ? "" : (item.paused ? "已暂停 · " : "") + (item.label || item.at)));
  row.append(label);
  async function update(action) {
    const version = shelfVersion;
    row.querySelectorAll("button").forEach(btn => { btn.disabled = true; });
    try {
      await api[action](item.id);
      if (shelfVersion === version) await refreshShelf();
    } catch (error) {
      toast(reason(error));
      row.querySelectorAll("button").forEach(btn => { btn.disabled = false; });
    }
  }
  if (!memories && item.repeat && item.repeat !== "none") {
    row.append(button(item.paused ? "恢复" : "暂停", "toggle", () =>
      update(item.paused ? "resumeReminder" : "pauseReminder")));
  }
  const action = memories ? "忘记" : "取消";
  const remove = button(action, "danger", () => {
    if (remove.classList.contains("confirm")) return update(memories ? "forget" : "cancelReminder");
    remove.textContent = "确认" + action;
    remove.classList.add("confirm");
    setTimeout(() => {
      remove.textContent = action;
      remove.classList.remove("confirm");
    }, 3500);
  });
  row.append(remove);
  return row;
}

async function showTask(id) {
  if (busy || loading) return toast("任务有新进展，稍后在记录中查看");
  await openShelf("tasks");
  if (shelf.hidden || tab !== "tasks") return;
  const row = [...items.querySelectorAll(".job")].find(el => el.dataset.id === id);
  if (!row) return;
  const result = row.querySelector("details.job-reply");
  if (result) result.open = true;
  row.scrollIntoView({block: "start"});
}
const library = bindLibrary({api, items, toast, refresh: refreshShelf, showTask});
async function refreshShelf() {
  const version = ++shelfVersion;
  const query = search.value.trim();
  try {
    if (tab === "tasks" || tab === "memories") {
      const data = tab === "tasks" ? await api.tasks() : await api.overview();
      if (version === shelfVersion) library.render(tab, data);
      return;
    }
    const rows = tab === "sessions"
      ? await (query ? api.search(query) : api.sessions())
      : (await api.overview())[tab];
    if (version !== shelfVersion) return;
    const empty = {sessions:query ? "没找到相关对话，换个关键词试试。" : "还没有对话。",
      memories:"还没有记忆。你可以说「请记住，我喜欢简短的回答」。",
      reminders:"还没有提醒。试试「每个工作日上午九点提醒我喝水」。"};
    items.replaceChildren();
    if (!rows.length) {
      const text = document.createElement("p");
      text.textContent = empty[tab];
      items.append(text);
    } else {
      for (const row of rows) items.append(tab === "sessions" ? sessionRow(row) : managementRow(row, tab === "memories"));
    }
  } catch (error) {
    if (version === shelfVersion) items.textContent = reason(error);
  }
}
let searchTimer;
search.oninput = event => {
  shelfVersion++;
  clearTimeout(searchTimer);
  if (!event.isComposing) searchTimer = setTimeout(refreshShelf, 170);
};
byId("library").onclick = () => {
  if (!shelf.hidden) return closeShelf();
  search.value = "";
  openShelf();
};
byId("back").onclick = closeShelf;
byId("new").onclick = () => loadChat(() => api.switchSession(null));
for (const el of shelf.querySelectorAll("[data-tab]")) {
  el.onclick = () => openShelf(el.dataset.tab);
}

function fold(value) {
  collapsed = value;
  menu.hidden = true;
  document.body.classList.toggle("collapsed", value);
  pet.setAttribute("aria-label", value ? "展开对话" : "收起对话");
  api.collapse(value);
  if (!value) {
    document.body.classList.remove("unread");
    if (shelf.hidden) draft.focus();
    else if (!search.hidden) search.focus();
  }
}
window.addEventListener("resize", () => {
  if (!collapsed && shelf.hidden) {
    resizeDraft();
    if (follow) toEnd();
  }
});

byId("minimize").onclick = () => fold(true);
document.onkeydown = event => {
  if (event.isComposing) return;
  if (event.key === "Escape") {
    event.preventDefault();
    if (!menu.hidden) menu.hidden = true;
    else if (!collapsed && !shelf.hidden) closeShelf();
    else if (!collapsed) fold(true);
  }
  if (!collapsed && !busy && !loading && (event.metaKey || event.ctrlKey)) {
    if (event.key.toLowerCase() === "k") {
      event.preventDefault();
      openShelf();
      search.select();
    }
    if (event.key.toLowerCase() === "n") {
      event.preventDefault();
      byId("new").click();
    }
  }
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
  // Dropping the pet after a drag still emits click; only a real click greets.
  if (!event.detail || !drag?.moved) {
    fold(!collapsed);
    petMotion.greet();
  }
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

function recoverIfNeeded() {
  // A restarted service can reconnect while a pending IPC call is still rejecting.
  if (busy || loading || !recovered) return;
  recovered = false;
  api.folder().then(showFolder).catch(error => toast(reason(error)));
  loadChat(() => api.history());
}

async function init() {
  api.onFold?.(() => fold(true));
  api.onRecovered?.(() => {
    recovered = true;
    recoverIfNeeded();
  });
  api.onStatus(text => {
    if (busy) statusLine.textContent = text;
  });
  api.onDelta?.(delta);
  api.onExpand?.(() => {
    closeShelf();
    fold(false);
    toEnd();
  });
  api.onShowTasks?.(showTask);
  api.onDigest?.(text => {
    message("assistant", text);
    if (collapsed) document.body.classList.add("unread");
    else if (shelf.hidden && follow) toEnd();
    else toast("收到 GitHub 推荐");
  });
  api.onReminder(text => {
    message("notice", text);
    if (collapsed) document.body.classList.add("unread");
    else if (shelf.hidden && follow) toEnd();
    else toast(text);
    if (!shelf.hidden && tab === "reminders") refreshShelf();
  });
  showFolder(null);
  api.folder().then(showFolder).catch(error => toast(reason(error)));
  await loadChat(() => api.history());
}
init().catch(showError);
