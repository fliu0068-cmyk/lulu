const { join } = require("node:path");
const assert = require("node:assert/strict");
const { app, BrowserWindow, ipcMain } = require("electron");

const out = process.argv[2];
const { PetWindow } = require(join(out, "pet-window.cjs"));
app.setPath("userData", join(out, "profile"));

// Leave the real window, preload and renderer in place. Only replace the host.
ipcMain.handle("host:connected", () => true);
let release;
let asked = 0;
ipcMain.handle("host:call", async (_e, method) => {
  if (method === "petSay") {
    asked++;
    if (asked === 3)
      await new Promise((resolve) => {
        release = resolve;
      });
    return {
      connected: true,
      pending: [],
      history: [],
      cards: [],
      privateReply: "合成标题 · 临时课表",
    };
  }
  if (method === "pet") return { connected: true, pending: [], history: [], cards: [] };
  if (method === "status") return {};
  if (method === "tasks") return { tasks: [] };
  throw new Error(`Unexpected host call: ${method}`);
});

app.whenReady().then(async () => {
  const pet = new PetWindow({
    preload: join(out, "preload.cjs"),
    rendererDir: out,
    openApp: () => {
      throw new Error("Expected the pet, not the main window");
    },
  });
  try {
    pet.set(true);
    const [win] = BrowserWindow.getAllWindows();
    const js = (script) => win.webContents.executeJavaScript(script);
    const until = async (description, condition) => {
      const end = Date.now() + 5000;
      while (!(await js(condition))) {
        if (Date.now() >= end) throw new Error(`Timed out waiting for ${description}`);
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    };
    const focused =
      'document.querySelector(".pet-tab.on")?.textContent === "对话" && document.activeElement.matches(".pet-input:enabled")';
    const closed = '!document.querySelector("[role=tablist]")';
    const pressTalk = () => pet.show("chat", true);
    let focusRequests = 0;
    const focus = win.focus.bind(win);
    win.focus = () => {
      focusRequests++;
      focus();
    };
    await until("the figure", 'document.querySelector(".pet-figure")');
    pet.show("cards");
    await until("the cards tab", 'document.querySelector(".pet-tab.on")?.textContent === "卡片"');
    pressTalk();
    await until("the focused input", focused);
    if (focusRequests !== 2) throw new Error("Switching to the conversation did not focus the pet");
    await js(`(() => {
      const input = document.querySelector(".pet-input");
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "unfinished message");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await until("the edited draft", '!document.querySelector(".pet-send").disabled');
    pressTalk();
    await until("the conversation to close on the second press", closed);
    if (focusRequests !== 2) throw new Error("Closing the conversation requested window focus");
    const figureVisible = win.isVisible() && (await js('!!document.querySelector(".pet-figure")'));
    pressTalk();
    await until("the reopened, focused input", focused);
    if (focusRequests !== 3) throw new Error("Reopening the conversation did not focus the pet");
    const draft = await js('document.querySelector(".pet-input").value');
    // The ordinary menu and notification route must still only open or focus the chat.
    await js('document.querySelector(".pet-input").blur()');
    pet.show("chat");
    await until("the input to refocus without closing", focused);
    const askPrivate = async () => {
      await js(`(() => {
        const input = document.querySelector(".pet-input");
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "列出豆包会话名");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      await until("the title query", '!document.querySelector(".pet-send").disabled');
      await js('document.querySelector(".pet-send").click()');
    };
    const cleared =
      '!document.body.innerText.includes("临时课表") && !document.body.innerText.includes("列出豆包会话名")';
    // CI may have no active desktop. Simulate the focus predicate only;
    // submissions, blur events, pending replies and DOM updates are real.
    await js(
      'void Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false })',
    );
    await askPrivate();
    await until(
      "the unfocused request to finish",
      '!document.querySelector(".pet-note") && !document.querySelector(".pet-input").value',
    );
    assert.equal(asked, 1);
    assert.equal(await js(cleared), true);
    await js(
      'void Object.defineProperty(document, "hasFocus", { configurable: true, value: () => true })',
    );
    await askPrivate();
    await until(
      "a temporary title",
      'document.querySelector(".pet-private p")?.innerText.includes("临时课表")',
    );
    assert.equal(await js('JSON.stringify(localStorage).includes("临时课表")'), false);
    await js('window.dispatchEvent(new Event("blur"))');
    await until("a cleared reply", cleared);
    await askPrivate();
    await until(
      "the pending private request",
      'document.body.innerText.includes("列出豆包会话名")',
    );
    await js('window.dispatchEvent(new Event("blur"))');
    assert.equal(asked, 3);
    assert.equal(typeof release, "function");
    release();
    await until("the late result to be discarded", cleared);
    await askPrivate();
    await until("the next direct answer", 'document.querySelector(".pet-private button")');
    await js('document.querySelector(".pet-private button").click()');
    await until("a dismissed answer", cleared);
    await askPrivate();
    await until("an answer before switching tabs", '!!document.querySelector(".pet-private")');
    pet.show("cards");
    await until("the cards view", 'document.querySelector(".pet-tab.on")?.textContent === "卡片"');
    pet.show("chat");
    await until("the conversation again", focused);
    assert.equal(await js(cleared), true);
    await js("delete document.hasFocus");
    console.log(`SEARCH_RESULT ${JSON.stringify({ figureVisible, draft })}`);
    app.exit(0);
  } catch (error) {
    console.error(error);
    app.exit(1);
  }
});
