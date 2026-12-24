// Run after pnpm build. Real renderer and preload. Synthetic folder chooser,
// Host responses and change events. No real profile, account or file access.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow, ipcMain, nativeTheme } = require("electron");

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "lulu-project-settings-"));
app.setPath("userData", temp);
app.dock?.hide();
const root = "/Projects/Guide/产品手册";
const capture = process.env.LULU_PROJECT_CAPTURE;
const candidate = process.env.LULU_TEST_CANDIDATE;
const output = candidate
  ? path.join(fs.realpathSync(candidate), "Contents/Resources/app/out")
  : path.resolve(__dirname, "../out");
function asset(name) {
  const file = path.join(output, name);
  if (candidate) assert.equal(fs.realpathSync(file), file);
  return file;
}

async function run() {
  const w = new BrowserWindow({
    width: 980,
    height: 840,
    show: false,
    frame: false,
    webPreferences: {
      preload: asset("preload/index.cjs"),
      backgroundThrottling: false,
    },
  });
  const wc = w.webContents;
  const js = (code) => wc.executeJavaScript(code);
  const wait = async (code) => {
    const end = Date.now() + 8000;
    while (!(await js(code))) {
      if (Date.now() > end) throw Error("Renderer timeout: " + code);
      await delay(25);
    }
  };
  const click = async (label) => {
    const key = JSON.stringify(label);
    const button = `Array.from(document.querySelectorAll("button:not(:disabled)")).find(b => b.innerText.trim()===${key})`;
    await wait(`!!(${button})`);
    await js(`(${button}).click()`);
  };
  const has = (words) => wait(`document.body.innerText.includes(${JSON.stringify(words)})`);
  const shot = async (name) => {
    if (!capture) return;
    const box = await js(`(() => {
      const h = [...document.querySelectorAll("h2")].find(n=>n.textContent==="项目授权");
      const section = h.closest("section");
      section.scrollIntoView({block:"center"});
      const r=section.getBoundingClientRect();
      return {x: Math.round(r.x)-8, y: Math.round(r.y)-8,
        width: Math.round(r.width)+16, height: Math.round(r.height)+16};
    })()`);
    // A hidden window can still have the preceding frame in its backing store.
    wc.invalidate();
    await wc.capturePage();
    await delay(280);
    wc.invalidate();
    await delay(80);
    fs.writeFileSync(path.join(capture, name + ".png"), (await wc.capturePage(box)).toPNG());
  };

  let combined = false;
  let selected,
    entries = [],
    pending = [],
    offered = 0,
    accepted = 0;
  const changed = () => wc.send("host:event", { topic: "project-permissions", data: null });
  const pet = () => ({ connected: true, pending, cards: [], history: [] });
  const ordinary = {
    status: {
      home: "/Example/Profile",
      version: "test",
      mode: "observe",
      herder: { on: true },
      channel: { bound: true, connected: true, weixin: true },
      profiles: [],
      keepAwake: false,
    },
    tasks: { tasks: [], items: [] },
    models: { services: [], roles: {} },
    providers: [],
    setupState: {},
    agents: [],
  };
  ipcMain.handle("host:connected", () => true);
  ipcMain.handle("app:theme", () => "light");
  ipcMain.handle("app:shortcuts", () => ({}));
  ipcMain.handle("app:choose-project-directory", () => selected);
  ipcMain.handle("host:call", (_e, method, args) => {
    if (method in ordinary) return ordinary[method];
    if (method === "pet") return pet();
    if (method === "projectPermissions") return entries;
    if (method === "petSay") {
      const suffix = combined
        ? "并允许受限测试「guide.test.cjs」只读「format.cjs」、「labels.cjs」"
        : "";
      assert.deepEqual(args, ["授权项目「" + root + "」" + suffix]);
      offered++;
      pending = [
        {
          target: "grant:settings-test",
          title: "长期允许这个项目修改文案？",
          body: `仅限你本人每次单独发来的精确文案指令，含子目录。每次只改一个已有的普通 .md 或 .txt 文件中唯一匹配的一处，最多 1 MiB。不含归档、命令、联网或外发。\n本步：只保存项目许可，不修改任何文件。\n${root} · 长期允许精确修改文案 · 含子目录\n长期有效，重启后仍会核对项目和配对。发「查看项目授权」查看或撤销。`,
          options: [
            { action: "grant-project", label: "始终允许这个项目" },
            { action: "deny", label: "拒绝" },
          ],
        },
      ];
      if (combined) {
        pending[0].title = "长期允许项目文案修改和指定受限测试？";
        pending[0].body = [
          "只在本人明确要求并完成修改后运行「guide.test.cjs」。只读模块「format.cjs」、「labels.cjs」。",
          "测试能列出项目顶层名称，只读上述脚本和模块，可启动受限 Node 子进程。不联网，不读取文案。",
          root + " · 文案含子目录 · 测试限顶层",
          "本步只保存许可，不修改或运行。",
        ].join("\n");
      }
      return pet();
    }
    if (method === "petPress") {
      assert.deepEqual(args, ["grant:settings-test", "grant-project"]);
      accepted++;
      pending = [];
      entries = [
        {
          root,
          code: "a12b34cd",
          created: Date.UTC(2026, 11, 24),
          source: "desktop",
          active: true,
          ...(combined
            ? { test: ["guide.test.cjs", "format.cjs", "labels.cjs"], testActive: true }
            : {}),
        },
      ];
      changed();
      return { ...pet(), last: { text: "已授权项目" } };
    }
    if (method === "revokeProjectPermission") {
      assert.deepEqual(args, [entries[0].code]);
      entries = [];
      changed();
      return true;
    }
    throw Error("Unexpected method: " + method);
  });
  nativeTheme.themeSource = "light";
  await w.loadFile(asset("renderer/index.html"), { hash: "settings" });
  await has("尚未授权任何项目");
  await click("选择项目");
  assert.equal(offered, 0);
  selected = root;
  await click("选择项目");
  await has("始终允许这个项目");
  await has(root);
  assert.equal(offered, 1);
  assert.equal(accepted, 0);
  assert.equal(await js('document.body.innerText.includes("尚未授权任何项目")'), false);
  await shot("project-confirm");
  await click("始终允许这个项目");
  await has("生效中");
  await has("Mac 确认");
  assert.equal(accepted, 1);
  await shot("project-active");
  wc.send("host:connection", false);
  await has("暂时无法核实项目授权");
  assert.equal(await js('document.body.innerText.includes("生效中")'), false);
  wc.send("host:connection", true);
  await has("生效中");
  await click("撤销");
  await has("已撤销");
  assert.equal(entries.length, 0);
  entries = [
    {
      root: root + "/章节".repeat(46),
      code: "00bb11cc",
      created: Date.now(),
      source: "weixin",
      active: false,
    },
  ];
  changed();
  await has("微信确认");
  await has("暂不可用");
  w.setSize(780, 700);
  await delay(80);
  assert.ok(
    await js(
      "document.querySelector('bdi').clientWidth >= document.querySelector('bdi').scrollWidth",
    ),
  );
  await click("撤销");
  await has("尚未授权任何项目");
  assert.equal(entries.length, 0);
  combined = true;
  w.setSize(980, 840);
  await js("document.querySelector('[aria-label=\"同时允许一份受限测试\"]').click()");
  const type = async (label, value) => {
    const input = "document.querySelector(" + JSON.stringify('[aria-label="' + label + '"]') + ")";
    await wait("!!" + input);
    await js(
      "(() => { const box = " +
        input +
        "; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(box, " +
        JSON.stringify(value) +
        "); box.dispatchEvent(new Event('input', { bubbles: true })); })()",
    );
  };
  await type("测试入口", "../other.test.cjs");
  await click("选择项目");
  await has("请填写一个项目顶层");
  assert.equal(offered, 1);
  await type("测试入口", "guide.test.cjs");
  await type("只读模块", "format.cjs、labels.cjs");
  await shot("project-check-input");
  await click("选择项目");
  await has("长期允许项目文案修改和指定受限测试");
  assert.equal(accepted, 1);
  await shot("project-check-confirm");
  await click("始终允许这个项目");
  await has("受限测试已核对");
  await has("labels.cjs");
  assert.equal(accepted, 2);
  await shot("project-check-active");
  entries[0].testActive = false;
  changed();
  await has("受限测试须重新授权");
  await click("撤销");
  await has("尚未授权任何项目");
  assert.equal(entries.length, 0);
  console.log(
    "project settings: cancelled picker, explicit decision, refresh, long path, named check, changed input and both revocations passed",
  );
}

app
  .whenReady()
  .then(run)
  .then(
    () => app.exit(0),
    (error) => {
      console.error(error);
      app.exit(1);
    },
  );
app.on("quit", () => fs.rmSync(temp, { force: true, recursive: true }));
