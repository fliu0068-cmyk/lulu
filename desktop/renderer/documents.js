"use strict";

// The main process owns the file picker, access consent and document lifetime.
// This control displays only the name and page count for the active conversation.
function bindDocuments({ api, onChange, onError, onDrop, canAttach }) {
  const attach = document.getElementById("attach");
  const detach = document.getElementById("detach");
  const chip = document.getElementById("attached");
  const hint = document.getElementById("drop-hint");
  const welcome = document.getElementById("welcome");
  const draft = document.getElementById("draft");
  const title = welcome.querySelector("h2");
  const caption = welcome.querySelector("p");
  const prompts = [...welcome.querySelectorAll("[data-draft]")];
  const normal = {
    title: title.textContent, caption: caption.textContent, placeholder: draft.placeholder,
    prompts: prompts.map(el => [el.textContent, el.dataset.draft]),
  };
  const documentMode = {
    title: "想了解文档里的什么？",
    caption: "这份文档仅在当前对话中可用，退出后移除。",
    placeholder: "问问这份文档…",
    prompts: [
      ["总结要点", "请用三句话概括这份文档的要点。"],
      ["考考我", "根据文档向我提问，一次只出一道题。"],
      ["查找内容", "帮我在这份文档里找找"],
    ],
  };
  function render(info) {
    chip.hidden = !info;
    chip.title = info ? info.name + "（仅当前对话，退出后移除）" : "";
    document.getElementById("filename").textContent = info?.name || "";
    document.getElementById("format").textContent = info ? info.name.split(".").pop().toUpperCase().slice(0, 3) : "";
    document.getElementById("pages").textContent = info?.pages ? info.pages + " 页" : "";
    attach.querySelector("span").textContent = info ? "更换文档" : "添加文档";
    const state = info ? documentMode : normal;
    title.textContent = state.title;
    caption.textContent = state.caption;
    draft.placeholder = state.placeholder;
    prompts.forEach((el, index) => {
      [el.textContent, el.dataset.draft] = state.prompts[index];
    });
  }

  async function change(method, file) {
    if (!canAttach()) return;
    onChange(true);
    try {
      const info = await api[method](file);
      // A dismissed picker must not implicitly detach the previous document.
      if (info || method === "removeDocument") {
        document.querySelectorAll(".source").forEach(node => node.remove());
        render(info);
      }
    } catch (error) { onError(error); }
    finally { onChange(false); }
  }
  attach.onclick = () => change("pickDocument");
  detach.onclick = () => change("removeDocument");

  function dropHint(enabled) {
    hint.hidden = !enabled;
    document.body.classList.toggle("drag-file", enabled);
  }
  window.addEventListener("dragover", event => {
    event.preventDefault();
    const valid = canAttach() && event.dataTransfer.types.includes("Files");
    event.dataTransfer.dropEffect = valid ? "copy" : "none";
    dropHint(valid);
  });
  window.addEventListener("dragleave", event => {
    if (!event.relatedTarget) dropHint(false);
  });
  window.addEventListener("drop", event => {
    event.preventDefault();
    dropHint(false);
    if (!canAttach() || !event.dataTransfer.files.length) return;
    onDrop();
    const files = event.dataTransfer.files;
    if (files.length !== 1 || !/\.(pdf|md|txt)$/i.test(files[0].name)) {
      onError(new Error("请拖入一份 PDF、Markdown 或 TXT 文档。"));
      return;
    }
    change("dropDocument", files[0]);
  });
  return {
    async refresh() {
      render(null);
      try { render(await api.documentInfo?.()); }
      catch (error) { onError(error); }
    },
  };
}
