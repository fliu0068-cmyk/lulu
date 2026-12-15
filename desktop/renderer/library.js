"use strict";

// Shared shelf content. Progress events update only the job that changed, so a
// running job cannot take focus away from another job's follow-up editor.
function bindLibrary({ api, items, toast, refresh, showTask }) {
  const jobs = new Map();
  const drafts = new Map();
  const foldedDrafts = new Set();
  const unread = new Set();
  const states = {
    queued: "排队中", running: "进行中", done: "已回复", cancelled: "已取消",
    failed: "未完成", interrupted: "已中断",
  };

  function el(tag, style, text) {
    const node = document.createElement(tag);
    node.className = style;
    if (text != null) node.textContent = text;
    return node;
  }

  function button(label, style, action) {
    const node = el("button", style, label);
    node.type = "button";
    node.onclick = action;
    return node;
  }

  function confirmButton(label, action) {
    const node = button(label, "danger", () => {
      if (node.classList.contains("confirm")) {
        node.classList.remove("confirm");
        node.textContent = label;
        return action();
      }
      node.classList.add("confirm");
      node.textContent = "确认" + label;
      setTimeout(() => {
        node.classList.remove("confirm");
        node.textContent = label;
      }, 3500);
    });
    return node;
  }

  async function run(row, action) {
    if (row.inert) return;
    row.inert = true;
    row.setAttribute("aria-busy", "true");
    try {
      await action();
    } catch (error) {
      const reason = error?.message?.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
      toast(reason || "暂时没能完成，请重试。");
    } finally {
      row.inert = false;
      row.removeAttribute("aria-busy");
    }
  }

  function memoryRow(memory, proposed) {
    const row = el("div", "record preference");
    const details = el("div", "details");
    details.append(el("strong", "", memory.text));
    row.append(details);
    const decide = accept => run(row, async () => {
      if (proposed) await api.decidePreference(memory.id, accept);
      else await api.forget(memory.id);
      if (items.contains(row)) await refresh();
    });
    if (proposed) {
      if (memory.count > 1) details.append(el("small", "", "你提到过 " + memory.count + " 次"));
      row.append(button("忽略", "toggle", () => decide(false)),
                 button("记住", "keep", () => decide(true)));
    } else {
      row.append(confirmButton("忘记", () => decide(false)));
    }
    return row;
  }

  function renderMemories({ memories = [], candidates = [] }) {
    items.replaceChildren();
    if (candidates.length) {
      items.append(el("h3", "library-caption", "要帮你记住吗？"));
      for (const entry of candidates) items.append(memoryRow(entry, true));
      items.append(el("h3", "library-caption", "已记住"));
    }
    if (!memories.length) {
      items.append(el("p", "", "还没有记忆。你可以说「请记住，我喜欢简短的回答」。"));
    } else {
      for (const entry of memories) items.append(memoryRow(entry, false));
      items.append(el("div", "library-note", "忘记偏好会移除这条记忆，原对话仍保留。"));
    }
  }

  function editor(row, job) {
    const form = el("form", "job-editor");
    const input = el("textarea", "");
    input.rows = 2;
    input.maxLength = 2400;
    input.required = !job.sessionId || job.state === "done";
    input.setAttribute("aria-label", "下一步要求");
    input.placeholder = !job.sessionId ? "需要重新开始，请写明下一步要求" :
      input.required ? "还想让 Codex 做什么？" : "可补充要求，留空将先检查进度再继续";
    input.value = drafts.get(job.id) || "";
    const submit = el("button", "keep", input.required ? "发送" : "继续任务");
    input.oninput = () => {
      submit.disabled = input.required && !input.value.trim();
      if (input.value) drafts.set(job.id, input.value);
      else {
        drafts.delete(job.id);
        foldedDrafts.delete(job.id);
      }
    };
    input.oninput();
    // Keep Return available for a new line and never submit during IME composition.
    input.onkeydown = event => {
      if (event.isComposing || event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
      event.preventDefault();
      if (!submit.disabled) form.requestSubmit();
    };
    const actions = el("div", "job-actions");
    actions.append(el("span", "", "⌘ / Ctrl + 回车发送"), submit);
    form.append(input, actions);
    form.onsubmit = event => {
      event.preventDefault();
      if (submit.disabled) return;
      run(row, async () => {
        const sent = input.value;
        const updated = await api.resumeTask(job.id, sent.trim());
        if (updated?.id !== job.id) return;
        if (drafts.get(job.id) === sent) {
          drafts.delete(job.id);
          foldedDrafts.delete(job.id);
        }
        progress(updated);
      }).then(() => {
        if (row.isConnected && !form.hidden && document.activeElement === document.body)
          input.focus({ preventScroll: true });
      });
    };
    return form;
  }

  function updateStatus(row, job) {
    const badge = row.querySelector(".job-state");
    badge.className = "job-state " + job.state;
    badge.textContent = states[job.state] || "未知状态";
    const when = new Date(job.updatedAt);
    row.querySelector("time").textContent = Number.isFinite(when.getTime())
      ? when.toLocaleString("zh-CN", { month:"numeric", day:"numeric", hour:"2-digit", minute:"2-digit" }) : "";
    const status = row.querySelector(".job-status");
    status.textContent = job.result && job.state === "done" ? "" : job.status || "";
    status.title = status.textContent;
  }

  function jobRow(job) {
    const row = el("article", "job");
    row.dataset.id = job.id;
    const header = el("div", "job-head");
    const project = el("span", "job-project", job.cwd?.split(/[\\/]/).pop() || "Codex");
    project.title = job.cwd || "";
    const shortId = el("code", "job-id", job.id.slice(0, 8));
    shortId.title = "可在对话中用这个编号指明任务";
    header.append(el("span", "job-state"), project, shortId, el("time", ""));
    const current = job.autoResume ? job.task : job.prompt || job.task;
    const title = el("strong", "job-title", current);
    title.title = current;
    row.append(header, title);
    if (job.previous?.length) {
      const history = el("details", "job-result job-history");
      history.append(el("summary", "", "之前的对话"));
      for (const turn of job.previous) {
        history.append(el("strong", "job-title", turn.autoResume ? "核实进度后继续" : turn.prompt),
          el("div", "", turn.result || states[turn.state]));
      }
      row.append(history);
    }
    const footer = el("div", "job-foot");
    footer.append(el("span", "job-status"));
    if (job.result) {
      // ACP may return progress notes before the final answer. Show its ending first.
      const text = job.result.trim();
      if (text.length <= 100 && text.split("\n").length <= 3) {
        row.append(el("div", "job-reply job-text", text));
      } else {
        const result = el("details", "job-result job-reply");
        const summary = el("summary", "", "查看完整回复");
        const last = text.split(/\n+/).at(-1).trim();
        const preview = last.length > 85 ? last.slice(0, 85) + "…" : last;
        summary.append(el("span", "job-preview", preview));
        result.append(summary, el("div", "job-text", text));
        row.append(result);
      }
    }
    if (isActive(job)) {
      footer.append(confirmButton("取消", () => run(row, async () => {
        const updated = await api.cancelTask(job.id);
        if (updated?.id === job.id) progress(updated);
      })));
      row.append(footer);
    } else {
      const form = editor(row, job);
      const label = !job.sessionId ? "重新开始" : job.state === "done" ? "追问" : "继续";
      const toggle = button(label, "toggle", () => {
        showEditor(form.hidden);
        if (!form.hidden) {
          form.querySelector("textarea").focus({ preventScroll: true });
          form.scrollIntoView({ block: "nearest" });
        }
      });
      function showEditor(show) {
        form.hidden = !show;
        toggle.textContent = show ? "收起" : drafts.has(job.id) ? "继续编辑" : label;
        toggle.setAttribute("aria-expanded", String(show));
        if (show) foldedDrafts.delete(job.id);
        else if (drafts.has(job.id)) foldedDrafts.add(job.id);
      }
      showEditor(drafts.has(job.id) && !foldedDrafts.has(job.id));
      footer.append(toggle);
      row.append(footer, form);
    }
    updateStatus(row, job);
    return row;
  }

  function isActive(job) {
    return job.state === "running" || job.state === "queued";
  }

  function countTasks() {
    const tab = document.querySelector('[data-tab="tasks"]');
    const library = document.getElementById("library");
    const count = [...jobs.values()].filter(isActive).length;
    const pending = unread.size ? unread.size + " 条任务更新" : "";
    tab.textContent = count ? "任务 " + count : "任务";
    tab.title = [pending, count ? count + " 个任务正在执行或排队" : "Codex 任务"].filter(Boolean).join("，");
    library.title = [pending, "对话、记忆、任务和提醒 (⌘K)"].filter(Boolean).join("，");
    for (const button of [tab, library]) {
      button.classList.toggle("task-unread", !!unread.size);
      button.setAttribute("aria-label", [button.textContent.trim(), pending].filter(Boolean).join("，"));
    }
  }

  // A folded shelf or an off-screen task is not a read receipt. Watch only new
  // replies and terminal statuses; scroll/fold changes need no polling.
  const seen = new IntersectionObserver(entries => {
    let changed = false;
    for (const entry of entries) {
      if (!entry.isIntersecting || !entry.target.isConnected) continue;
      seen.unobserve(entry.target);
      const row = entry.target.closest(".job");
      if (row && unread.delete(row.dataset.id)) changed = true;
    }
    if (changed) countTasks();
  });
  function watchReply(row) {
    const reply = row.querySelector(".job-reply, .job-status");
    if (reply && unread.has(row.dataset.id)) seen.observe(reply);
  }

  // The model cannot create a link by printing an ID. Both conversation and
  // saved message must match a job that the desktop actually accepted.
  function link(row, conversation, seq) {
    if (!conversation || !seq) return;
    row.dataset.taskAnchor = conversation + "-" + seq;
    for (const job of jobs.values()) {
      if (job.conversation === conversation && job.question === seq) linkJob(row, job);
    }
  }

  function linkJob(row, job) {
    let target = [...row.querySelectorAll(".chat-job")].find(el => el.dataset.job === job.id);
    if (!target) {
      target = button("", "chat-job", () => showTask(job.id));
      target.dataset.job = job.id;
      row.append(target);
    }
    target.title = job.task;
    target.textContent = "Codex · " + (states[job.state] || "未知状态") + "  ›";
  }

  function syncLink(job) {
    if (!Number.isSafeInteger(job.conversation) || !Number.isSafeInteger(job.question)) return;
    const row = document.querySelector('[data-task-anchor="' + job.conversation + "-" + job.question + '"]');
    if (row) linkJob(row, job);
  }

  function progress(job) {
    const prior = jobs.get(job.id);
    if (prior?.updatedAt >= job.updatedAt) return;
    jobs.set(job.id, job);
    syncLink(job);
    const list = items.querySelector(".job-list");
    if (isActive(job)) unread.delete(job.id);
    else if (["done", "failed", "interrupted"].includes(job.state)) unread.add(job.id);
    countTasks();
    if (!list) return;
    const previous = [...list.children].find(row => row.dataset.id === job.id);
    if (previous) {
      if (prior && isActive(prior) && isActive(job)) {
        // Tool updates must not reset a pending cancel confirmation or collapse history.
        updateStatus(previous, job);
        return;
      }
      const next = jobRow(job);
      if (previous.querySelector(".job-history[open]")) {
        const history = next.querySelector(".job-history");
        if (history) history.open = true;
      }
      seen.unobserve(previous.querySelector(".job-reply, .job-status"));
      previous.replaceWith(next);
      watchReply(next);
    } else {
      list.querySelector("p")?.remove();
      // Do not move the send button while the owner is composing a follow-up.
      const editing = list.querySelector(".job-editor:focus-within");
      const row = jobRow(job);
      if (editing) list.append(row);
      else list.prepend(row);
      watchReply(row);
    }
  }

  function renderTasks(rows = []) {
    const list = el("div", "job-list");
    for (const job of rows) {
      const cached = jobs.get(job.id);
      if (!cached || cached.updatedAt < job.updatedAt) jobs.set(job.id, job);
    }
    // A task event can arrive between requesting and receiving the list.
    // Merge before sorting. Do not reshuffle while the user edits a follow-up.
    const priority = job => isActive(job) ? 0 : unread.has(job.id) ? 1 : 2;
    const ordered = [...jobs.values()].sort((a, b) =>
      priority(a) - priority(b) || b.updatedAt - a.updatedAt);
    for (const job of ordered) list.append(jobRow(job));
    if (!list.childElementCount) {
      list.append(el("p", "", "还没有任务。在对话里说「请 Codex 看看我的项目」，就能在这里查看进度。"));
    }
    items.replaceChildren(list);
    items.scrollTop = 0;
    seen.disconnect();
    for (const row of list.querySelectorAll(".job")) watchReply(row);
    countTasks();
  }

  countTasks();
  api.onTask?.(progress);
  api.tasks?.().then(rows => {
    for (const job of rows) {
      if (jobs.has(job.id)) continue;
      jobs.set(job.id, job);
      syncLink(job);
    }
    countTasks();
  }).catch(() => {});
  return {
    link,
    render(tab, data) {
      if (tab === "tasks") renderTasks(data);
      if (tab === "memories") renderMemories(data);
    },
  };
}
