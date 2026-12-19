import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { absent, type PiTransfer, transferKey } from "../src/pi-transfer.ts";
import { Store } from "../src/store.ts";
import { pendingTextKey, releaseKey } from "../src/weixin-text-state.ts";

const id = "fixture";
const key = transferKey(id);
const stamp = "2026-12-18T00:00:00.000Z";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "pi-crash-"));
  const path = join(dir, "shared.db");
  const db = Store.open(path);
  db.saveTask(
    {
      task: {
        id,
        title: "fixture",
        project: "fixture",
        agent: "Pi",
        stage: "done",
        startedAt: stamp,
        updatedAt: stamp,
        lastReport: "prior",
        automaticDecisions: [],
      },
      profileId: "pi",
      cwd: dir,
      failed: false,
      endedAt: stamp,
      agentSessionId: "pi-11111111-1111-4111-8111-111111111111",
    },
    "host",
  );
  onTestFinished(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { db, path };
}

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, "exit");
  child.kill("SIGKILL");
  await exit;
}

it.skipIf(process.platform === "win32")(
  "recovers once after a hard crash and private group exit, preserving an unknown submit",
  async () => {
    const { db, path } = fixture();
    const group = spawn(process.execPath, ["-e", "setTimeout(()=>{},15000)"], {
      detached: true,
      stdio: "ignore",
    });
    const source = new URL("../src/store.ts", import.meta.url).href;
    const host = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        `
    import { Store } from ${JSON.stringify(source)};
    const db = Store.open(process.argv[1]);
    const token = db.claimPiTransfer("fixture");
    db.piLaunch("fixture", token).onPiGroup(Number(process.argv[2]));
    process.stdout.write("ready");
    setTimeout(()=>{},15000);
  `,
        path,
        String(group.pid),
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    try {
      await Promise.race([
        once(host.stdout, "data"),
        once(host, "exit").then(() => {
          throw Error("test host exited early");
        }),
      ]);
      const record = db.getState<PiTransfer>(key);
      expect(record?.host).toBe(host.pid);
      expect(record?.group).toBe(group.pid);
      db.setState(pendingTextKey(id), "unresolved");
      db.recoverPiTransfers();
      expect(db.getState(key)).toEqual(record);
      await stop(host);
      db.recoverPiTransfers();
      expect(db.getState(key)).toEqual(record);
      expect(db.claimPiTransfer(id)).toBeUndefined();
      await stop(group);
      db.recoverPiTransfers();
      expect(db.getState(key)).toBeUndefined();
      expect(db.getState(pendingTextKey(id))).toBe("unresolved");
      expect(db.getState(releaseKey(id))).toEqual(expect.any(String));
      const next = db.claimPiTransfer(id);
      if (!record || !next) throw Error("missing claim");
      db.releasePiTransfer(id, record.token);
      db.recoverPiTransfers();
      expect(db.getState<PiTransfer>(key)?.token).toBe(next);
      expect(db.auditRows("pi.transfer.recovered")).toHaveLength(1);
    } finally {
      await stop(host);
      await stop(group);
    }
  },
);

it.skipIf(process.platform === "win32")(
  "blocks incomplete, foreign or ambiguous proof and retains newer shutdown tickets",
  () => {
    const { db } = fixture();
    const token = db.claimPiTransfer(id);
    if (!token) throw Error("missing claim");
    const record = db.getState<PiTransfer>(key);
    const dead = { ...record, host: 1234567, group: 1234568 };
    db.setState(releaseKey(id), "newer");
    const probe = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      expect(signal).toBe(0);
      throw Object.assign(Error("fixture"), { code: pid === -dead.group ? "EPERM" : "ESRCH" });
    });
    try {
      for (const candidate of [
        "legacy",
        { ...dead, group: "starting" },
        { ...dead, machine: "other" },
        { ...dead, group: 1 },
        { ...dead, session: "other" },
        { ...dead, host: -3 },
        dead,
      ]) {
        db.setState(key, candidate);
        db.recoverPiTransfers();
        expect(db.getState(key)).toEqual(candidate);
      }
      probe.mockImplementation(() => true);
      db.recoverPiTransfers();
      expect(db.getState(key)).toEqual(dead);
      probe.mockImplementation(() => {
        throw Object.assign(Error("fixture"), { code: "ESRCH" });
      });
      db.recoverPiTransfers();
      expect(db.getState(key)).toBeUndefined();
      expect(db.getState(releaseKey(id))).toBe("newer");
      expect(probe.mock.calls.every(([, signal]) => signal === 0)).toBe(true);
    } finally {
      probe.mockRestore();
    }
  },
);

it.skipIf(process.platform === "win32")(
  "retains a surviving private group if recording its PID fails",
  async () => {
    const { db } = fixture();
    const token = db.claimPiTransfer(id);
    if (!token) throw Error("missing claim");
    const launch = db.piLaunch(id, token);
    const group = spawn(process.execPath, ["-e", "setTimeout(()=>{},15000)"], {
      detached: true,
      stdio: "ignore",
    });
    try {
      if (!group.pid) throw Error("missing fixture PID");
      const pid = group.pid;
      vi.spyOn(db, "setState").mockImplementationOnce(() => {
        throw Error("disk busy");
      });
      expect(() => launch.onPiGroup(pid)).toThrow("disk busy");
      db.releasePiTransfer(id, token);
      db.recoverPiTransfers();
      expect(db.getState<PiTransfer>(key)?.group).toBe(pid);
      expect(db.claimPiTransfer(id)).toBeUndefined();
      await stop(group);
      db.recoverPiTransfers();
      expect(db.getState(key)).toBeUndefined();
      expect(db.getState(releaseKey(id))).toEqual(expect.any(String));
    } finally {
      await stop(group);
    }
  },
);

it.skipIf(process.platform === "win32")(
  "rolls back a late recovery with its action and shutdown marker",
  () => {
    const { db } = fixture();
    db.claimPiTransfer(id);
    const claim = { ...db.getState<PiTransfer>(key), host: 1234567, group: 1234568 };
    db.setState(key, claim);
    db.setState(pendingTextKey(id), "unknown");
    for (const taskId of [id, "unrelated"]) {
      db.actions.start({ taskId, kind: "app", title: "fixture action", at: stamp });
    }
    const probe = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(Error("fixture"), { code: "ESRCH" });
    });
    try {
      vi.spyOn(db, "audit").mockImplementationOnce(() => {
        throw Error("disk busy");
      });
      expect(() => db.recoverPiTransfers(id)).toThrow("disk busy");
      expect(db.getState(key)).toEqual(claim);
      expect(db.getState(releaseKey(id))).toBeUndefined();
      expect(db.actions.forTask(id)[0]?.state).toBe("started");
      db.recoverPiTransfers(id);
      expect(db.actions.forTask(id)[0]?.state).toBe("unsure");
      expect(db.actions.forTask("unrelated")[0]?.state).toBe("started");
      expect(db.getState(pendingTextKey(id))).toBe("unknown");
      expect(db.getState(key)).toBeUndefined();
      expect(db.getState(releaseKey(id))).toEqual(expect.any(String));
    } finally {
      probe.mockRestore();
    }
  },
);

it.skipIf(process.platform === "win32")(
  "a host killed before registration never starts Pi and leaves a recoverable gate",
  async () => {
    const { db, path } = fixture();
    const source = new URL("../src/store.ts", import.meta.url).href;
    const acp = new URL("../../acp-client/src/connection.ts", import.meta.url).href;
    const marker = path + ".executed";
    const host = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        `
    import { Store } from ${JSON.stringify(source)};
    import { startAgent } from ${JSON.stringify(acp)};
    const db = Store.open(process.argv[1]);
    const token = db.claimPiTransfer("fixture");
    const launch = db.piLaunch("fixture", token);
    const profile = {id:"pi", name:"fixture", env:{}, exporter:null, command:[process.execPath, "-e",
      'require("node:fs").writeFileSync(process.argv[1],"started")', process.argv[1] + ".executed"]};
    await startAgent(profile, { cwd: process.cwd(), ...launch, onPiGroup: async pid => {
      process.stdout.write(String(pid));
      await new Promise(resolve => setTimeout(resolve, 15000));
      launch.onPiGroup(pid);
    }});
  `,
        path,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    try {
      const group = await Promise.race([
        once(host.stdout, "data").then(([data]) => Number(data)),
        once(host, "exit").then(() => {
          throw Error("test host exited before launch");
        }),
      ]);
      expect(group).toBeGreaterThan(1);
      expect(db.getState<PiTransfer>(key)?.group).toBe("gated");
      expect(db.recoverPiTransfers()).toEqual([]);
      expect(absent(-group)).toBe(false);
      await stop(host);
      await vi.waitFor(() => expect(absent(-group)).toBe(true), { timeout: 3000 });
      expect(existsSync(marker)).toBe(false);
      expect(db.recoverPiTransfers()).toEqual([id]);
      expect(db.getState(releaseKey(id))).toEqual(expect.any(String));
      expect(db.recoverPiTransfers()).toEqual([]);
    } finally {
      await stop(host);
    }
  },
);

it.skipIf(process.platform === "win32")(
  "only a gate-aware client can leave a recoverable launch gap",
  () => {
    const { db } = fixture();
    const claim = db.claimPiTransfer(id);
    if (!claim) throw Error("missing claim");
    const launch = db.piLaunch(id, claim);
    expect(db.getState<PiTransfer>(key)?.group).toBe("starting");
    launch.onPiGate();
    expect(db.getState<PiTransfer>(key)?.group).toBe("gated");
    expect(() => launch.onPiGate()).toThrow("ownership changed");
  },
);
