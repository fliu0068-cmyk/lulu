// Run the real gate in a disposable working directory. Only Pi's callbacks
// and the decision are fixtures. Keep filesystem races outside the parent.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const gate = new URL("../../../apps/agentherd/packages/pi-acp/extension/gate.ts", import.meta.url);
const before = "<h1>One</h1>\r\n<p>原样 &amp; 内容</p>";
for (const scenario of [
  "success", "wrong id", "changed input", "extra key", "late", "cancelled", "hard link",
  "symlink", "directory replaced", "identical replacement", "disk full", "readback failed",
]) {
  test("heading approval checks the current file and one call: " + scenario, (t) => {
    const root = mkdtempSync(join(tmpdir(), "checked-heading-"));
    t.after(() => rmSync(root, {recursive: true, force: true}));
    const cwd = join(root, "work");
    mkdirSync(cwd);
    writeFileSync(join(cwd, "hello.html"), before);
    writeFileSync(join(root, "outside"), before);
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import gate, { EDIT_HEADING, decodeQuestion } from ${JSON.stringify(gate.href)};
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { createHash } from "node:crypto";
      const scenario = ${JSON.stringify(scenario)};
      const before = ${JSON.stringify(before)};
      const path = "hello.html";
      const file = fs.lstatSync(path,{bigint:true});
      const meta = {name:path,digest:createHash("sha256").update(before).digest("hex"),
        start:0,end:before.indexOf("</h1>")+5,identity:[file.dev,file.ino,file.ctimeNs].join("/")};
      const hooks = new Map(), tools = new Map();
      const original = ["read","write","bash"];
      let active = [...original], aborted = false;
      gate({
        on(event, handler){hooks.set(event,handler)},
        getActiveTools(){return active},
        setActiveTools(list){active=list},
        registerTool(tool){tools.set(tool.name,tool); active.push(tool.name)},
      });
      hooks.get("session_start")();
      assert.deepEqual(active,original);
      const start = () => hooks.get("before_agent_start")({prompt:"[Lulu heading] "+JSON.stringify(meta)+"\\ntext"});
      start();
      assert.deepEqual(active,[EDIT_HEADING]);
      const heading = "<h1>二</h1>", input = {path,heading};
      let asked = 0;
      const ctx = {cwd:process.cwd(), hasUI:true, ui:{select:async (title) => {
        asked++;
        assert.equal(decodeQuestion(title).input.content,before.replace("<h1>One</h1>",heading));
        if (scenario === "late") {
          hooks.get("agent_end")();
          start();
        }
        return "allow";
      }}};
      const request = (toolName, args = input) =>
        hooks.get("tool_call")({toolName,toolCallId:"one",input:args}, ctx);
      for (const action of ["bash","write","edit","read","lulu_create_html","send","mcp"]) {
        assert.ok((await request(action)).block);
      }
      assert.ok((await request(EDIT_HEADING, {...input,path:"other.html"})).block);
      assert.equal(asked,0);
      const response = await request(EDIT_HEADING);
      assert.equal(asked,1);
      if (scenario === "late") assert.ok(response.block);
      else {
        assert.equal(response,undefined);
        assert.ok((await request(EDIT_HEADING)).block);
      }
      if (scenario === "hard link") fs.linkSync(path,"sibling");
      if (scenario === "symlink") {fs.unlinkSync(path);fs.symlinkSync("../outside",path)}
      if (scenario === "identical replacement") {fs.renameSync(path,"prior");fs.writeFileSync(path,before)}
      if (scenario === "directory replaced") {
        const dir = process.cwd(); fs.renameSync(dir,dir+"-moved");fs.mkdirSync(dir);
        fs.writeFileSync(dir+"/"+path,before);
      }
      if (scenario === "disk full") {
        fs.writeSync = () => {throw Error("fixture disk full")};
        syncBuiltinESMExports();
      }
      if (scenario === "readback failed") {
        let reads = 0;
        const read = fs.readSync;
        fs.readSync = (...args) => ++reads === 2 ? 0 : read(...args);
        syncBuiltinESMExports();
      }
      const execute = (args = input, id = "one", signal) =>
        tools.get(EDIT_HEADING).execute(id,args,signal,undefined,{abort(){aborted=true}});
      if (scenario === "success") await execute();
      else await assert.rejects(execute(
        scenario === "changed input" ? {...input,heading:"<h1>Other</h1>"} :
          scenario === "extra key" ? {...input,command:"pwd"} : input,
        scenario === "wrong id" ? "two" : "one",
        scenario === "cancelled" ? AbortSignal.abort() : undefined,
      ));
      await assert.rejects(execute(),/matching heading approval/);
      assert.equal(asked,1);
      if (["disk full","readback failed","hard link","symlink","directory replaced","identical replacement"].includes(scenario))
        assert.ok(aborted);
      hooks.get("agent_end")();
      assert.deepEqual(active,original);
    `], { cwd, env:{ AGENTHERD_PI_EXISTING_PAGE:"hello.html" }, encoding:"utf8", timeout:5000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(root,"outside"),"utf8"), before);
    const changed = scenario === "success" || scenario === "readback failed";
    assert.equal(readFileSync(join(cwd,"hello.html"),"utf8"),
      changed ? before.replace("<h1>One</h1>","<h1>二</h1>") : before);
    if (scenario === "directory replaced")
      assert.equal(readFileSync(join(cwd+"-moved","hello.html"),"utf8"),before);
  });
}
