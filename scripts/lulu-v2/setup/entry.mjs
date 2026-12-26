import { app, Menu } from "electron";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import access from "./access.cjs";
import startupModule from "./startup.cjs";

process.umask(0o077);
const state = startupModule.startup(homedir());
const selected = state.read(process.argv);
const { root, prior, filesHome } = state;
const runtime = join(process.resourcesPath, "trial");
app.setPath("userData", join(root, "welcome"));
if (!app.requestSingleInstanceLock()) app.quit();
else if (!selected) {
  await import("./main.cjs");
} else {
  const session = randomUUID(),
    started = Date.now();
  process.env.HOME = root;
  process.env.AGENTHERD_HOME = selected.home;
  process.env.PATH = runtime + ":/usr/bin:/bin:/usr/sbin:/sbin";
  delete process.env.LULU_NATIVE_WEIXIN;
  if (selected.binding)
    process.env.LULU_NATIVE_WEIXIN = JSON.stringify({
      session,
      home: selected.home,
      binding: selected.binding,
      prior: selected.reuse ? prior : null,
    });
  // Host owns the only iLink connection and dispatches through PetFeed.
  await import("../out/main/index.js");
  let previous, timer, quitting = false;
  const snapshot = join(root, "wechat-status.json");
  function saveLabel(label, retiring = false) {
    const temp = snapshot + "." + randomUUID();
    try {
      if (retiring && JSON.parse(readFileSync(snapshot, "utf8")).pid !== process.pid)
        return;
      writeFileSync(temp, JSON.stringify({ label, at: Date.now(), pid: process.pid }), {
        mode: 0o600, flag: "wx",
      });
      renameSync(temp, snapshot);
    } catch {
      // A diagnostic snapshot must never prevent the Host from stopping.
      try { rmSync(temp, { force: true }); } catch {}
    }
  }
  function restart(setup) {
    process.env.HOME = filesHome;
    delete process.env.AGENTHERD_HOME;
    delete process.env.LULU_NATIVE_WEIXIN;
    app.relaunch({ args: setup ? ["--lulu-setup"] : [] });
    app.quit();
  }
  function readHeartbeat() {
    try {
      return JSON.parse(readFileSync(join(root, "native-weixin.json"), "utf8"));
    } catch {
      return undefined;
    }
  }
  function refresh() {
    if (quitting) return;
    const heartbeat = selected.binding ? readHeartbeat() : undefined;
    const label = selected.binding
      ? startupModule.weixinLabel(heartbeat, session, started, Date.now())
      : "仅使用桌面";
    if (previous === label) return;
    previous = label;
    saveLabel(label);
    app.dock?.setMenu(
      Menu.buildFromTemplate([
        { label, enabled: false },
        { label: "检查 Mac 权限…", click: () => access.openAccess(state) },
        ...(selected.binding &&
        label !== "微信已连接" &&
        startupModule.canReconnect(heartbeat, session)
          ? [{ label: "重启噜噜并重连微信", click: () => restart(false) }]
          : []),
        { label: "重新设置噜噜…", click: () => restart(true) },
      ]),
    );
  }
  app.on("before-quit", () => {
    quitting = true;
    clearInterval(timer);
  });
  // before-quit can be prevented while the Host shuts down. Only will-quit
  // sees the last poller state. An earlier online poll cannot prove exit.
  app.on("will-quit", () => {
    if (!selected.binding) return;
    const last = readHeartbeat();
    const terminal = last?.session === session &&
      ["stopped", "expired", "invalid-link"].includes(last.state);
    saveLabel(terminal
      ? startupModule.weixinLabel(last, session, started, Date.now())
      : "微信连接未确认", true);
  });
  app.whenReady().then(() => {
    if (quitting) return;
    refresh();
    if (selected.binding) timer = setInterval(refresh, 2500);
  });
}
