import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Writable } from "node:stream";
import { createFauxCore, fauxAssistantMessage, getCurrentTools } from "@earendil-works/pi-ai";
import { expect, test, vi } from "vitest";
import { type HostChannel, managedHost } from "../src/host.ts";
import { redeemInvitation } from "../src/host-files.ts";
import { profileBinding } from "../src/managed-capabilities.ts";
import { PersonalService } from "../src/run.ts";

const account = { owner: "owner", sender: "phone", bot: "bot", generation: 1 };
const owner = account.owner;
const gap = { ...account, previous: "", next: "", messages: [], continuous: false };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function configure(root: string, capabilities = false) {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  if (!address || typeof address === "string") throw Error("address");
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  writeFileSync(
    join(root, "host.json"),
    JSON.stringify({
      mode: "deepseek-flash",
      port: address.port,
      maxRequests: 1,
      ...(capabilities ? { capabilities: 1 } : {}),
      maxOutputTokens: 128,
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    join(root, "test.cnf"),
    "[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=test\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\n",
  );
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-config",
      "test.cnf",
      "-keyout",
      "tls.key",
      "-out",
      "tls.crt",
    ],
    { cwd: root, stdio: "ignore", timeout: 5000 },
  );
  for (const name of ["tls.key", "tls.crt"]) chmodSync(join(root, name), 0o600);
}

async function launch(
  root: string,
  fixture: string,
  respond?: (out: string, input: Writable) => void,
) {
  const host = new URL("../src/host.ts", import.meta.url).href;
  const code = `
      import {hostCommand} from ${JSON.stringify(host)};
      globalThis.fetch = async () => { process.exit(81); };
      ${fixture}`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
    cwd: root,
    env: { HOME: root, TMPDIR: root },
    stdio: ["pipe", "pipe", "pipe", "pipe"],
  });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 8000);
  const done = once(child, "close");
  const key = randomBytes(24).toString("hex");
  const pipe = child.stdio[3];
  if (!pipe || !("end" in pipe)) throw Error("pipe");
  pipe.on("error", () => {});
  pipe.end(key);
  let output = "";
  let error = "";
  child.stderr.on("data", (chunk) => {
    error += chunk;
  });
  child.stdout.on("data", (chunk) => {
    output += chunk;
    respond?.(output, child.stdin);
  });
  const [status] = await done;
  clearTimeout(timeout);
  expect((output + error).includes(key)).toBe(false);
  expect((output + error).includes("private provider detail")).toBe(false);
  return { status, error, output };
}

test("a failed first poll leaves the real TLS device endpoint available until quit", async () => {
  const root = mkdtempSync(join(tmpdir(), "host-loss-"));
  try {
    await configure(root);
    let paired = false;
    let invited = false;
    let pairing: Promise<void> | undefined;
    const { output, error, status } = await launch(
      root,
      `
      const channel = {
        binding: { sender: "phone", bot: "bot", generation: 1 },
        onState(state) { console.log(JSON.stringify({ observed: state })); },
        attach() {
          const done = Promise.reject(Error("private provider detail"));
          return {done, stop: () => done};
        }
      };
      await hostCommand(["init", process.cwd()], channel);
      await hostCommand(["serve", process.cwd()], channel);`,
      (output, input) => {
        if (!invited && output.includes('"observed":"offline"')) {
          invited = true;
          input.write("invite mac\n");
        }
        if (!pairing && output.includes('"event":"invited"')) {
          pairing = redeemInvitation(join(root, "mac.invite.json"), join(root, "session.json"))
            .then(
              () => {
                paired = true;
              },
              () => {},
            )
            .finally(() => {
              input.write("quit\n");
            });
        }
      },
    );
    await pairing;
    expect(status, error).toBe(0);
    expect(paired).toBe(true);
    expect(output).toContain('"event":"ready"');
    expect(output).toContain('"observed":"recovering"');
    expect(output).not.toContain('"observed":"polling"');
    expect(output).toContain('"event":"stopped"');
    expect(error).toBe("");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);

test("only a fresh managed desktop request can answer across an unresolved phone page", async () => {
  const model = createFauxCore({});
  const tools: string[][] = [];
  model.setResponses([
    (context) => {
      tools.push(
        getCurrentTools(context.messages)
          .map((tool) => tool.name)
          .sort(),
      );
      return fauxAssistantMessage("只读回答");
    },
  ]);
  const s = new PersonalService({
    path: ":memory:",
    now: () => 100,
    managedReadOnly: true,
    model: { model: model.getModel(), streamFn: model.streamSimple },
  });
  try {
    s.inbox.bind(account, 1);
    const { token } = s.devices.pair(s.devices.invite(owner));
    const prior = s.inbox.desktop(owner, "old", "原先的请求");
    if (!prior) throw Error("missing input");
    s.inbox.resolve(owner, prior.seq, "unrelated");
    const proposal = {
      source: prior.id,
      step: "send",
      target: "contact",
      object: "draft",
      version: 1,
      mandate: "request",
      revision: 1,
    };
    const action = s.actions.prepare(owner, proposal);
    s.receive(gap);
    const [phone] = s.receive({
      ...gap,
      next: "one",
      continuous: true,
      more: true,
      messages: [
        { sender: "phone", bot: "bot", id: "1", direct: true, at: 100, text: "未核对的手机请求" },
      ],
    });
    const pending = s.inbox.pending(owner);
    expect(pending[0]).toMatchObject({ seq: phone.seq, status: "pending", actionable: 0 });
    await s.resume(owner);
    expect(model.state.callCount).toBe(0);
    const input = { requestId: "ask", text: "电脑上的问题" };
    const fresh = s.devices.send(token, input);
    await s.idle(owner);
    expect(s.devices.history(token, 0).messages.at(-1)).toMatchObject({
      text: "只读回答",
      replyTo: fresh?.id,
      role: "assistant",
    });
    expect(tools).toEqual([["lookup_artifacts", "lookup_history"]]);
    expect(s.inbox.pending(owner)).toEqual(pending);
    expect(s.inbox.binding(owner)).toMatchObject({ recovering: 1, cursor: "one" });
    expect(() => s.actions.prepare(owner, { ...proposal, source: fresh?.id ?? "" })).toThrow(
      "inactive",
    );
    const external = vi.fn(async () => ({ state: "accepted" as const }));
    await s.actions.submit(owner, action, external);
    expect(s.actions.get(owner, action).state).toBe("ready");
    expect(await s.delivery.flush(account, { available: () => true, send: external })).toBe(0);
    expect(external).not.toHaveBeenCalled();
    s.devices.send(token, input);
    await s.resume(owner);
    expect(model.state.callCount).toBe(1);
    s.devices.stop(token, "stop");
    await s.idle(owner);
    expect(s.actions.get(owner, action).state).toBe("cancelled");
    expect(s.devices.history(token, 0).messages.at(-1)?.kind).toBe("status");
    expect(model.state.callCount).toBe(1);
  } finally {
    s.close();
  }
});

test("recovery stays closed by default and a stored request cannot opt itself in", async () => {
  for (const managedReadOnly of [false, true]) {
    const model = createFauxCore({});
    const service = new PersonalService({
      path: ":memory:",
      managedReadOnly,
      model: { model: model.getModel(), streamFn: model.streamSimple },
    });
    try {
      service.inbox.bind(account);
      service.receive(gap);
      const { token } = service.devices.pair(service.devices.invite(owner));
      if (managedReadOnly) service.inbox.desktop(owner, "old", "已保存的问题");
      else service.devices.send(token, { requestId: "old", text: "已保存的问题" });
      service.schedule(owner);
      await service.idle(owner);
      await service.resume(owner);
      expect(model.state.callCount).toBe(0);
      expect(service.inbox.pending(owner)[0]?.status).toBe("pending");
      expect(service.devices.history(token, 0).messages).toHaveLength(1);
      if (managedReadOnly) {
        service.receive({ ...gap, continuous: true, next: "one" });
        await service.idle(owner);
        expect(model.state.callCount).toBe(0);
        expect(service.inbox.pending(owner)[0]).toMatchObject({ status: "held", actionable: 0 });
        expect(service.devices.history(token, 0).messages.at(-1)?.text).toContain("未自动重试");
      }
      expect(() => service.devices.send("revoked", { requestId: "new", text: "问题" })).toThrow(
        "revoked",
      );
    } finally {
      service.close();
    }
  }
  const model = createFauxCore({});
  expect(
    () =>
      new PersonalService({
        path: ":memory:",
        managedReadOnly: true,
        model: { model: model.getModel(), streamFn: model.streamSimple },
        interpret: async () => ({ pending: "unrelated" }),
      }),
  ).toThrow("read-only");
});

test("a recovery poll cannot replay or interrupt a running desktop request, but a device stop can", async () => {
  const model = createFauxCore({});
  const started = deferred();
  const release = deferred();
  model.setResponses([
    async () => {
      started.resolve();
      await release.promise;
      return fauxAssistantMessage("迟到的回答");
    },
  ]);
  const service = new PersonalService({
    path: ":memory:",
    managedReadOnly: true,
    model: { model: model.getModel(), streamFn: model.streamSimple },
  });
  try {
    service.inbox.bind(account);
    service.receive(gap);
    const { token } = service.devices.pair(service.devices.invite(owner));
    service.devices.send(token, { requestId: "question", text: "合成问题" });
    await started.promise;
    service.receive({ ...gap, continuous: true, next: "one" });
    expect(service.inbox.binding(owner)?.recovering).toBe(0);
    expect(service.inbox.pending(owner)[0]?.status).toBe("processing");
    service.devices.stop(token, "stop");
    await service.idle(owner);
    release.resolve();
    await service.resume(owner);
    expect(model.state.callCount).toBe(1);
    expect(service.inbox.pending(owner)).toHaveLength(0);
    expect(service.devices.history(token, 0).messages.map((m) => m.kind)).toEqual([
      "chat",
      "chat",
      "status",
    ]);
  } finally {
    release.resolve();
    service.close();
  }
});

test("only verified same-account renewal resumes a rejected binding, without replay", async () => {
  const root = mkdtempSync(join(tmpdir(), "host-renew-"));
  const file = join(root, "service.sqlite");
  const identity = { sender: account.sender, bot: account.bot, generation: account.generation };
  const owner = "local-deepseek-flash";
  const serve = (binding = identity, managedReadOnly = true, verifiedRenewal = true) =>
    launch(
      root,
      `
      await hostCommand(["serve",process.cwd()], {
        ...${JSON.stringify({ binding, managedReadOnly, verifiedRenewal })},
        attach(service,account) {
          const previous = service.inbox.cursor(account.owner);
          service.receive({...account,previous,next:previous,continuous:true,messages:[]});
          return {done:Promise.resolve(),stop:async()=>{}};
        }
      });
      if (!process.exitCode) process.emit("SIGTERM");`,
    );
  try {
    await configure(root);
    const init = await launch(
      root,
      `await hostCommand(["init",process.cwd()], {binding:${JSON.stringify(identity)}});`,
    );
    expect(init.status).toBe(0);
    const first = new PersonalService({ path: file });
    const { token } = first.devices.pair(first.devices.invite(owner));
    const input = first.inbox.desktop(owner, "original", "合成请求");
    if (!input) throw Error("missing input");
    first.inbox.resolve(owner, input.seq, "unrelated");
    const action = first.actions.prepare(owner, {
      source: input.id,
      step: "send",
      target: "contact",
      object: "draft",
      version: 1,
      mandate: "request",
      revision: 1,
    });
    const original = first.artifacts.save(owner, {
      sourceMessage: input.id,
      title: "test",
      requestId: "one",
      kind: "document",
      bytes: Buffer.from("test"),
    });
    const pending = first.inbox.desktop(owner, "interrupted", "中断的问题");
    if (!pending) throw Error("missing request");
    first.store.db.exec(
      "UPDATE personal_bindings SET cursor='page',blocked=1; UPDATE personal_delivery SET state='unknown', attempts=1 WHERE seq=1",
    );
    first.close();
    for (const other of [
      { ...identity, sender: "other" },
      { ...identity, bot: "other" },
      { ...identity, generation: 2 },
    ]) {
      expect(await serve(other)).toMatchObject({
        status: 1,
        error: expect.stringContaining('"reason":"database"'),
      });
    }
    expect((await serve(identity, false)).status).toBe(1);
    expect((await serve(identity, true, false)).status).toBe(1);
    const renewed = await serve();
    expect(renewed.status, renewed.error).toBe(0);
    expect(renewed.output).toMatch(/"recovering".*"polling".*"offline".*"stopped"/su);
    const db = new DatabaseSync(file);
    expect(
      db.prepare("SELECT recovering,blocked,cursor,generation FROM personal_bindings").get(),
    ).toMatchObject({
      recovering: 1,
      blocked: 0,
      cursor: "page",
      generation: 1,
    });
    expect(db.prepare("SELECT attempts FROM personal_model_usage").get()?.attempts).toBe(0);
    db.close();
    const next = new PersonalService({ path: file });
    try {
      expect(next.devices.identity(token).generation).toBe(1);
      expect(next.devices.read(token, original.artifactId, 1)?.bytes.length).toBe(4);
      expect(next.devices.history(token, 0).messages.at(-1)?.text).toContain("未自动重试");
      expect(next.actions.get(owner, action).state).toBe("cancelled");
      expect(next.delivery.parts(owner, input.id)[0]).toMatchObject({
        state: "unknown",
        attempts: 1,
      });
      expect(next.delivery.parts(owner, pending.id)[0]).toMatchObject({
        state: "cancelled",
        attempts: 0,
      });
      next.store.db.exec("UPDATE personal_bindings SET blocked=1");
    } finally {
      next.close();
    }
    expect((await serve(identity, true, false)).status).toBe(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);

test("a newer phone page holds a superseded desktop turn instead of paying for it again", async () => {
  const model = createFauxCore({});
  const first = deferred();
  const release = deferred();
  model.setResponses([
    async () => {
      first.resolve();
      await release.promise;
      return fauxAssistantMessage("不应出现");
    },
    fauxAssistantMessage("新回复"),
  ]);
  const s = new PersonalService({
    path: ":memory:",
    now: () => 100,
    managedReadOnly: true,
    model: { model: model.getModel(), streamFn: model.streamSimple },
  });
  try {
    s.inbox.bind(account, 1);
    s.receive(gap);
    const { token } = s.devices.pair(s.devices.invite(owner));
    const old = s.devices.send(token, { requestId: "first", text: "第一个问题" });
    await first.promise;
    s.receive({
      ...gap,
      next: "one",
      continuous: true,
      more: true,
      messages: [
        { sender: "phone", bot: "bot", id: "1", direct: true, at: 100, text: "手机上的新问题" },
      ],
    });
    await s.idle(owner);
    release.resolve();
    expect(s.inbox.pending(owner)[0]).toMatchObject({
      seq: old?.seq,
      status: "held",
      actionable: 0,
    });
    expect(s.devices.history(token, 0).messages.at(-1)).toMatchObject({
      kind: "status",
      replyTo: old?.id,
    });
    s.receive({ ...gap, previous: "one", next: "one", continuous: true });
    await s.idle(owner);
    expect(model.state.callCount).toBe(2);
    expect(s.devices.history(token, 0).messages.at(-1)?.text).toBe("新回复");
  } finally {
    release.resolve();
    s.close();
  }
});

test.each([
  { loss: "gap", outcome: "late success" },
  { loss: "suspend", outcome: "late failure" },
  { loss: "gap", outcome: "drain first" },
  { loss: "suspend", outcome: "drain first" },
])("a phone answer is never retried after $loss with $outcome", async ({ loss, outcome }) => {
  const model = createFauxCore({});
  const started = deferred();
  const release = deferred();
  model.setResponses([
    async () => {
      started.resolve();
      await release.promise;
      return outcome === "late failure"
        ? fauxAssistantMessage("", { stopReason: "error" })
        : fauxAssistantMessage("迟到的回答");
    },
    fauxAssistantMessage("重复的回答"),
  ]);
  const service = new PersonalService({
    path: ":memory:",
    now: () => 100,
    managedReadOnly: loss === "gap",
    model: { model: model.getModel(), streamFn: model.streamSimple },
  });
  try {
    service.inbox.bind(account, 1);
    const [phone] = service.receive({
      ...gap,
      next: "one",
      continuous: true,
      messages: [{ sender: "phone", bot: "bot", id: "1", direct: true, at: 100, text: "手机问题" }],
    });
    await started.promise;
    const page = { ...gap, previous: "one", next: "one" };
    if (loss === "gap") service.receive(page);
    else service.inbox.suspend(account);
    const drain = () => service.receive({ ...page, continuous: true });
    if (outcome === "drain first") drain();
    release.resolve();
    await service.idle(owner);
    if (outcome !== "drain first") drain();
    await service.idle(owner);
    await service.resume(owner);
    expect(model.state.callCount).toBe(1);
    expect(service.inbox.pending(owner)).toEqual([
      expect.objectContaining({ seq: phone.seq, status: "held", actionable: 0 }),
    ]);
    const history = service.timeline.page(owner, 0).messages;
    expect(history).toHaveLength(2);
    expect(history[1]).toMatchObject({
      kind: "status",
      replyTo: phone.id,
      text: expect.stringContaining("未自动重试"),
    });
  } finally {
    release.resolve();
    service.close();
  }
});

test("a rejected delivery reports offline before the next poll or listener exit", async () => {
  const root = mkdtempSync(join(tmpdir(), "host-rejected-"));
  try {
    await configure(root);
    const result = await launch(
      root,
      `
      let flush;
      const states = [];
      const channel = {
        binding:{sender:"phone",bot:"bot",generation:1},
        onState(state) { states.push(state); },
        attach(service,account) {
          service.receive({...account,previous:"",next:"one",continuous:true,messages:[]});
          service.timeline.publish(account.owner,"fixture","合成回复");
          flush = service.delivery.flush(account,{
            available:()=>true,
            send:async()=>({state:"rejected"}),
          });
          return {done:new Promise(()=>{}),stop:async()=>{}};
        }
      };
      await hostCommand(["init",process.cwd()],channel);
      await hostCommand(["serve",process.cwd()],channel);
      if (await flush !== 1) process.exit(82);
      console.log(JSON.stringify({states}));
      process.emit("SIGTERM");`,
    );
    expect(result.status, result.error).toBe(0);
    expect(result.output).toContain('"states":["recovering","polling","offline"]');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);

test("an operator can start, pause and reopen a metered reminder profile without replay", async () => {
  const root = mkdtempSync(join(tmpdir(), "selected-"));
  const local = { ...account, owner: "local-deepseek-flash" };
  const file = join(root, "capabilities.json");
  const policy = JSON.stringify({
    version: 1,
    binding: profileBinding(local),
    zone: "UTC",
    enable: ["reminders"],
  });
  const key = randomBytes(24).toString("hex");
  const text = "At noon remind me to read notes";
  let writer: PersonalService | undefined;
  let attached = 0;
  let calls = 0;
  const channel: HostChannel = {
    managedReadOnly: true,
    binding: { bot: local.bot, sender: local.sender, generation: 1 },
    adapters: {
      appointment: async ({ input }) => {
        calls++;
        return {
          op: "schedule",
          span: [0, input.text.length],
          body: [input.text.indexOf("read"), input.text.length],
          due: Date.now() + 300000,
        };
      },
    },
    attach(service, binding) {
      expect(attached).toBe(0);
      attached++;
      writer = service;
      const waiter = deferred();
      service.receive({
        ...binding,
        previous: service.inbox.cursor(local.owner) ?? "",
        next: "ok",
        messages: [],
        continuous: true,
      });
      return {
        done: waiter.promise,
        async stop() {
          attached--;
          waiter.resolve();
        },
      };
    },
  };
  let host: Awaited<ReturnType<typeof managedHost>>;
  try {
    await configure(root, true);
    writeFileSync(file, policy, { mode: 0o600 });
    await managedHost("init", root, key, channel);
    host = await managedHost("serve", root, key, channel);
    if (!host || !writer) throw Error("missing service");
    const live: PersonalService = writer;
    const session = live.devices.pair(live.devices.invite(local.owner));
    live.devices.send(session.token, { requestId: "one", text });
    await live.idle(local.owner);
    expect(live.reminders?.list()).toHaveLength(1);
    expect(calls).toBe(1);
    await expect(managedHost("serve", root, key, channel)).rejects.toThrow();
    expect(attached).toBe(1);
    await host.stop();
    expect(attached).toBe(0);
    writeFileSync(file, policy.replace("reminders", "shell"));
    await expect(managedHost("serve", root, key, channel)).rejects.toThrow();
    expect(attached).toBe(0);
    writeFileSync(file, policy);
    host = await managedHost("serve", root, key, channel);
    expect(writer).not.toBe(live);
    expect(writer.reminders?.list()).toHaveLength(1);
    writer.devices.stop(session.token, "stop-after-restart");
    expect(writer.reminders?.list()[0].reason).toBe("stopped");
    expect(calls).toBe(1);
    expect(host?.usage().attempts).toBe(0);
  } finally {
    await host?.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
