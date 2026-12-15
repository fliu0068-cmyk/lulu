"use strict";

// Shared shelf content. Progress events update only the job that changed, so a
// running job cannot take focus away from another job's follow-up editor.
function bindLibrary({ api, items, toast, refresh }) {
  const jobs = new Map();
  const drafts = new Map();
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
      else drafts.delete(job.id);
    };
    input.oninput();
    form.append(input, submit);
    form.onsubmit = event => {
      event.preventDefault();
      if (submit.disabled) return;
      run(row, async () => {
        const updated = await api.resumeTask(job.id, input.value.trim());
        if (updated?.id !== job.id) return;
        drafts.delete(job.id);
        progress(updated);
      });
    };
    return form;
  }

  function jobRow(job) {
    const row = el("article", "job");
    row.dataset.id = job.id;
    const active = isActive(job);
    const header = el("div", "job-head");
    const project = el("span", "job-project", job.cwd?.split(/[\\/]/).pop() || "Codex");
    project.title = job.cwd || "";
    const when = new Date(job.updatedAt);
    const stamp = Number.isFinite(when.getTime())
      ? when.toLocaleString("zh-CN", { month:"numeric", day:"numeric", hour:"2-digit", minute:"2-digit" }) : "";
    header.append(el("span", "job-state " + job.state, states[job.state] || "未知状态"), project, el("time", "", stamp));
    const title = el("strong", "job-title", job.task);
    title.title = job.task;
    row.append(header, title);
    if (job.previous?.length) {
      const history = el("details", "job-result");
      history.append(el("summary", "", "之前的对话"));
      for (const turn of job.previous) {
        history.append(el("strong", "job-title", turn.prompt),
          el("div", "", turn.result || states[turn.state]));
      }
      row.append(history, el("strong", "job-title", job.prompt));
    }
    const footer = el("div", "job-foot");
    const status = el("span", "job-status", job.status);
    status.title = job.status || "";
    footer.append(status);
    if (job.result) {
      const result = el("details", "job-result");
      result.append(el("summary", "", "查看结果"), el("div", "", job.result));
      row.append(result);
    }
    if (active) {
      footer.append(confirmButton("取消", () => run(row, async () => {
        const updated = await api.cancelTask(job.id);
        if (updated?.id === job.id) progress(updated);
      })));
      row.append(footer);
    } else {
      const form = editor(row, job);
      form.hidden = true;
      const label = job.state === "done" ? "追问" : "继续";
      const toggle = button(label, "toggle", () => {
        form.hidden = !form.hidden;
        toggle.textContent = form.hidden ? label : "收起";
        toggle.setAttribute("aria-expanded", String(!form.hidden));
        if (!form.hidden) form.querySelector("textarea").focus();
      });
      toggle.setAttribute("aria-expanded", "false");
      footer.append(toggle);
      row.append(footer, form);
    }
    return row;
  }

  function isActive(job) {
    return job.state === "running" || job.state === "queued";
  }

  function countTasks() {
    const tab = document.querySelector('[data-tab="tasks"]');
    const count = [...jobs.values()].filter(isActive).length;
    if (tab) {
      tab.textContent = count ? "任务 " + count : "任务";
      tab.title = count ? count + " 个任务正在执行或排队" : "Codex 任务";
    }
  }

  function progress(job) {
    const prior = jobs.get(job.id);
    if (prior?.updatedAt > job.updatedAt) return;
    jobs.set(job.id, job);
    countTasks();
    const list = items.querySelector(".job-list");
    if (!list) return;
    const previous = [...list.children].find(row => row.dataset.id === job.id);
    if (previous) {
      const next = jobRow(job);
      const result = next.querySelector("details");
      if (result && previous.querySelector("details[open]")) result.open = true;
      previous.replaceWith(next);
    } else {
      list.querySelector("p")?.remove();
      list.prepend(jobRow(job));
    }
  }

  function renderTasks(rows = []) {
    const list = el("div", "job-list");
    for (const job of rows) {
      const cached = jobs.get(job.id);
      const newest = cached?.updatedAt > job.updatedAt ? cached : job;
      jobs.set(job.id, newest);
      list.append(jobRow(newest));
    }
    if (!list.childElementCount) {
      list.append(el("p", "", "还没有任务。在对话里说「请 Codex 看看我的项目」，就能在这里查看进度。"));
    }
    items.replaceChildren(list);
    countTasks();
  }

  api.onTask?.(progress);
  return {
    render(tab, data) {
      if (tab === "tasks") renderTasks(data);
      if (tab === "memories") renderMemories(data);
    },
  };
}
