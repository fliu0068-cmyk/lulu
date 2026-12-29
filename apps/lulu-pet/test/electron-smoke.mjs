import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { app } from "electron";
import { chatScopes, deviceStorage, openProfile } from "../profile.mjs";
import { testGateway } from "./fixture.mjs";

// Load the real window, preload and renderer without a real pairing or an
// interactive dialog. Nothing in this script is reachable from the renderer.
async function run() {
  app.dock?.hide();
  const deadline = setTimeout(() => {
    console.error("Electron fixture timed out.");
    app.exit(1);
  }, 18_000);
  const host = await testGateway();
  let code = 1;
  try {
    if (!process.env.LULU_PET_HOME?.includes("/lulu-pet-electron-")) throw Error("Use the test launcher.");
    process.env.LULU_GATEWAY_URL = host.url;
    const profile = openProfile(process.env, true);
    process.env.LULU_PET_SESSION = profile.sessionKey;
    deviceStorage(profile, "operator").storeDeviceAuthToken({
      deviceId: profile.operator.deviceId, role: "operator", scopes: chatScopes, token: "synthetic-only",
    });
    const created = Promise.withResolvers();
    app.once("browser-window-created", (_event, window) => {
      window.show = () => {};
      created.resolve(window);
    });
    await import("../main.mjs");
    const win = await created.promise;
    const view = win.webContents;
    const evaluate = source => view.executeJavaScript(source);
    async function waitFor(source) {
      const start = Date.now();
      while (!(await evaluate(source))) {
        if (Date.now() > start + 5500) throw Error("Condition not met: " + source);
        await delay(50);
      }
    }
    await waitFor('document.querySelector("#status")?.textContent === "已连接主会话"');
    await waitFor('document.images.length >= 2 && [...document.images].every(img => img.naturalWidth > 0)');
    const state = await evaluate('window.lulu.read()');
    assert.equal(state.rows.length, 2);
    assert.equal(state.hasGrant, false);
    assert.equal(state.nodeState, "disabled");
    assert.ok(!JSON.stringify(state).includes("synthetic-only"));
    assert.ok(!JSON.stringify(state).includes(profile.operator.deviceId));
    assert.equal(await evaluate('typeof process + "," + typeof require'), "undefined,undefined");
    assert.deepEqual(await evaluate('Object.keys(window.lulu).sort()'),
      ["cancel", "compact", "grant", "onState", "quit", "read", "refresh", "revoke", "send"]);
    assert.equal(await evaluate('document.querySelector("#messages").firstElementChild.textContent'), "微信里的北极星");
    await evaluate(`{
      const d = document.querySelector("#draft");
      d.value = "还记得我说了什么？";
      d.dispatchEvent(new Event("input"));
      d.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true }));
    }`);
    assert.equal(host.calls.filter(c => c.method === "chat.send").length, 0);
    await evaluate('document.querySelector("#draft").dispatchEvent(new KeyboardEvent("keydown", {key: "Enter"}))');
    await waitFor('document.querySelector("#messages").children.length === 4 && !document.querySelector("#draft").value');
    assert.equal(host.calls.filter(c => c.method === "chat.send").length, 1);
    await evaluate('document.querySelector("#papers").click()');
    await waitFor('document.querySelector("#papersState").textContent === "请先配对文件节点"');
    await evaluate('document.querySelector("#hide").click()');
    await waitFor('document.querySelector("#panel").hidden && innerWidth === 132');
    host.messages.push({ role: "assistant", content: "你的专题有更新。" });
    host.disconnect();
    await waitFor('document.querySelector("#messages").children.length === 5 && !document.querySelector("#unread").hidden');
    await evaluate('document.querySelector("#pet").click()');
    await waitFor('!document.querySelector("#panel").hidden && innerWidth > 300');
    assert.equal(await evaluate('document.querySelector("#messages").lastElementChild.textContent'), "你的专题有更新。");
    assert.equal(await evaluate('document.querySelector("#unread").hidden'), true);
    assert.equal(host.calls.filter(c => c.method === "chat.send").length, 1);
    assert.equal(await evaluate('document.body.scrollWidth <= innerWidth && document.body.scrollHeight <= innerHeight'), true);
    console.log("Electron smoke passed: sandbox, assets, history, IME, send, unpaired node, compact view and reconnect.");
    code = 0;
  } catch (error) {
    console.error(error);
  } finally {
    clearTimeout(deadline);
    await host.close();
    app.exit(code);
  }
}
void run().catch(() => app.exit(1));
