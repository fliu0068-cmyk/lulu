// Run from the development tree with a local tarball and a throw-away project.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { PersonalService, type ProjectFrame } from "../../personal-service/src/run.ts";

const tar = process.argv[2];
if (!tar || process.argv.length !== 3 || !tar.endsWith(".tgz"))
  throw Error("Pass the trusted local project package");
const root = realpathSync(mkdtempSync(join(tmpdir(), "project-install-")));
const device = join(root, "device");
const profile = join(root, "personal.db");
const packageRoot = join(device, "node_modules", "@lulu", "project-device");
function npm(op: "install" | "uninstall", name: string) {
  execFileSync(
    "npm",
    [op, "--offline", "--ignore-scripts", "--no-fund", "--no-audit", "--prefix", device, name],
    {
      cwd: device,
      timeout: 30_000,
      stdio: "pipe",
      env: {
        PATH: process.env.PATH,
        HOME: root,
        npm_config_cache: join(root, "cache"),
        npm_config_userconfig: join(root, ".npmrc"),
      },
    },
  );
}
async function send(s: PersonalService, token: string, requestId: string, text: string) {
  s.devices.send(token, { requestId, text });
  await s.idle("owner");
  return s.devices.history(token, 0).messages.at(-1)?.text;
}
function plain() {
  return new PersonalService({ path: profile, conversation: async () => "normal chat" });
}
async function exercise(tar: string) {
  mkdirSync(device, { mode: 0o700 });
  writeFileSync(join(device, "package.json"), JSON.stringify({ private: true, type: "module" }));
  const before = plain();
  const { token } = before.devices.pair(before.devices.invite("owner"));
  try {
    assert.equal(await send(before, token, "question-1", "anything"), "normal chat");
    assert.match(
      (await send(before, token, "offline", "/project sample run preview")) ?? "",
      /未连接/u,
    );
  } finally {
    before.close();
  }
  const source = "export const add = (a,b) => a-b;\n";
  const hash = createHash("sha256").update(source).digest("hex");
  writeFileSync(join(device, "sample.ts"), source);
  writeFileSync(
    join(device, "worker.mjs"),
    `
    import { createInterface } from "node:readline";
    import { openProjectDevice, previewReplacement } from "@lulu/project-device";
    const job = previewReplacement(".", "sample.ts", "${hash}", "export const add = (a,b) => a-b;", "export const add = (a,b) => a+b;");
    const adapter = openProjectDevice({ journal:"jobs.sqlite", project:"sample", device:"desk",
      permitted: task=>task==="preview", online:()=>true, tasks:{preview:job} });
    try {
      for await (const line of createInterface({input:process.stdin})) {
        const out=await adapter.exchange(JSON.parse(line),new AbortController().signal);
        console.log(JSON.stringify(out));
      }
    } finally { adapter.close(); }
  `,
  );
  npm("install", resolve(tar));
  assert(existsSync(join(packageRoot, "device.mjs")));
  for (const guide of ["README.md", "README.zh-CN.md"]) {
    assert.deepEqual(
      readFileSync(join(packageRoot, guide)),
      readFileSync(join(import.meta.dirname, "..", guide)),
      `installed guide differs from source: ${guide}`,
    );
  }
  const child = spawn(
    process.execPath,
    ["--permission", `--allow-fs-read=${device}`, `--allow-fs-write=${device}`, "worker.mjs"],
    {
      env: {},
      cwd: device,
      stdio: ["pipe", "pipe", "inherit"],
      timeout: 20_000,
    },
  );
  const done = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const frames: string[] = [];
  async function exchange(frame: ProjectFrame, signal: AbortSignal) {
    signal.throwIfAborted();
    frames.push(frame.op);
    child.stdin.write(`${JSON.stringify(frame)}\n`);
    const line = await lines.next();
    if (line.done) throw Error("Device offline");
    return JSON.parse(line.value);
  }
  const service = new PersonalService({
    path: profile,
    project: { owner: "owner", project: "sample", device: "desk", exchange },
  });
  try {
    assert.match(
      (await send(service, token, "run-1", "/project sample run preview")) ?? "",
      /成果已保存/u,
    );
    await send(service, token, "run-1", "/project sample run preview");
    assert.deepEqual(frames, ["hello", "run"]);
    assert.equal(service.devices.list(token).length, 1);
    assert.equal(readFileSync(join(device, "sample.ts"), "utf8"), source);
  } finally {
    service.close();
    child.stdin.end();
    assert.equal((await done)[0], 0);
  }
  npm("uninstall", "@lulu/project-device");
  assert(!existsSync(packageRoot));
  const after = plain();
  try {
    assert.equal(await send(after, token, "question-2", "still there?"), "normal chat");
    const history = after.devices.history(token, 0).messages;
    const completed = history.find((m) => m.role === "assistant" && m.text.includes("成果已保存"));
    assert(completed?.replyTo);
    assert.equal(
      history.find((m) => m.id === completed.replyTo)?.text,
      "/project sample run preview",
    );
    const [receipt] = after.devices
      .catalog(token)
      .originals.filter((v) => v.sourceMessage === completed.replyTo);
    assert(receipt);
    const other = after.devices.pair(after.devices.invite("other"));
    assert.equal(after.devices.read(other.token, receipt.artifactId, receipt.version), undefined);
    const saved = after.devices.read(token, receipt.artifactId, receipt.version);
    assert(saved);
    const patch = Buffer.from(saved.bytes);
    assert(patch.toString().includes("+export const add = (a,b) => a+b;"));
    execFileSync("git", ["apply", "--check", "--unidiff-zero", "-"], {
      input: patch,
      cwd: device,
      env: { PATH: process.env.PATH, HOME: root },
    });
    console.log(
      JSON.stringify({
        offline: true,
        installed: true,
        frames,
        uninstalled: true,
        pairedReadback: true,
        retained: saved.digest,
        patchCheck: true,
      }),
    );
  } finally {
    after.close();
  }
}
try {
  await exercise(tar);
} finally {
  rmSync(root, { recursive: true, force: true });
}
