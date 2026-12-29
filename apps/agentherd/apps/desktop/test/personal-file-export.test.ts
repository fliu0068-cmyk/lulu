import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import {
  deviceHandler,
  interpretOriginals,
  PersonalService,
  personalClient,
} from "../../../packages/personal-service/src/run.ts";
import { createOriginalPickup } from "../src/personal/originals.ts";
import { PersonalOriginals } from "../src/renderer/src/personal-originals.tsx";
import { createPersonalStore } from "../src/renderer/src/personal-store.ts";

const owner = "owner";
const account = { owner, sender: "phone", bot: "bot", generation: 1 };
const origin = "https://personal.example";
test("a phone save reaches a real exclusive Mac file via the authenticated original bridge", async () => {
  const directory = await mkdtemp(join(tmpdir(), "personal-file-"));
  const s = new PersonalService({
    path: ":memory:",
    interpret: interpretOriginals,
    now: () => 100,
  });
  try {
    s.inbox.bind(account, 0);
    const { token } = s.devices.pair(s.devices.invite(owner));
    const desktop = personalClient(origin, token, deviceHandler(origin, s.devices));
    const text = "Phone draft\n收到后另存。\n";
    s.timeline.publish(owner, "draft", text);
    await s.delivery.flush(account, {
      available: () => true,
      send: async () => ({ state: "accepted", serverId: "6" }),
    });
    s.receive({
      ...account,
      previous: "",
      next: "1",
      continuous: true,
      messages: [
        { ...account, at: 100, id: "7", direct: true, text: "保存这版为《草稿.md》", quote: "6" },
      ],
    });
    await s.idle(owner);
    const path = join(directory, "chosen.md");
    const choose = vi.fn(async () => path);
    const pickup = createOriginalPickup(desktop, choose);
    await pickup.identity();
    const [row] = await pickup.originals();
    expect(row).toMatchObject({ title: "草稿.md", version: 1, savedAt: 100 });
    expect(await pickup.saveOriginal(row.artifactId, 1)).toBe("saved");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readFile(path)).toEqual(Buffer.from(text));
    expect(await pickup.saveOriginal(row.artifactId, 1)).toBe("exists");
    const other = join(directory, "other.md");
    await writeFile(other, "unchanged");
    const alias = join(directory, "link.md");
    await symlink(other, alias);
    choose.mockResolvedValueOnce(alias);
    expect(await pickup.saveOriginal(row.artifactId, 1)).toBe("exists");
    expect(await readFile(other, "utf8")).toBe("unchanged");
    expect((await readdir(directory)).sort()).toEqual(["chosen.md", "link.md", "other.md"]);
  } finally {
    s.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("partial uploads are visible as pending only and never become download candidates", async () => {
  const s = new PersonalService({ path: ":memory:" });
  try {
    const { token } = s.devices.pair(s.devices.invite(owner));
    const desktop = personalClient(origin, token, deviceHandler(origin, s.devices));
    const bytes = Buffer.from("bytes");
    const plan = {
      title: "Partial.pdf",
      kind: "attachment" as const,
      requestId: "staged",
      sourceMessage: "source",
      digest: createHash("sha256").update(bytes).digest("hex"),
      length: bytes.length,
    };
    s.artifacts.begin(owner, plan);
    s.artifacts.append(owner, plan.requestId, 0, bytes.subarray(0, 2));
    s.artifacts.begin("someone-else", { ...plan, title: "Other" });
    const choose = vi.fn(async () => undefined);
    const pickup = createOriginalPickup(desktop, choose);
    await pickup.identity();
    expect(await desktop.originals()).toEqual([]);
    const rows = await pickup.originals();
    expect(rows).toHaveLength(1);
    const session = createPersonalStore({ ...desktop, ...pickup });
    const markup = renderToStaticMarkup(
      createElement(PersonalOriginals, { session, originals: { rows } }),
    );
    expect(markup).toContain("待同步");
    expect(markup).toContain("筛选原件");
    expect(markup).not.toContain("另存为");
    expect(markup).not.toContain("第 0 版");
    expect(rows[0]).toMatchObject({ title: plan.title, pending: true, received: 2, length: 5 });
    expect(await pickup.saveOriginal(rows[0].artifactId, rows[0].version)).toBe("unavailable");
    expect(choose).not.toHaveBeenCalled();
    s.artifacts.append(owner, plan.requestId, 2, bytes.subarray(2));
    const done = s.artifacts.finish(owner, plan.requestId);
    expect(await pickup.originals()).toEqual([
      expect.objectContaining({ artifactId: done.artifactId, version: 1 }),
    ]);
  } finally {
    s.close();
  }
});

test.each(["revoke", "corrupt", "offline", "staging"] as const)(
  "an interruption at final publication leaves no destination (%s)",
  async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), "personal-late-"));
    const s = new PersonalService({ path: ":memory:" });
    try {
      const { token, deviceId } = s.devices.pair(s.devices.invite(owner));
      const desktop = personalClient(origin, token, deviceHandler(origin, s.devices));
      const draft = s.timeline.publish(owner, "draft", "Line");
      const { artifactId } = s.artifacts.save(owner, {
        requestId: "save",
        title: "Draft.md",
        kind: "document",
        bytes: Buffer.from("Line"),
        sourceMessage: draft.id,
      });
      let interrupted = false;
      const catalog = desktop.catalog;
      const pickup = createOriginalPickup(
        {
          ...desktop,
          catalog: async (verify) => {
            if ((await readdir(directory)).some((name) => name.endsWith(".part"))) {
              interrupted = true;
              if (mode === "revoke") s.devices.revoke(owner, deviceId);
              if (mode === "corrupt") s.store.db.exec("UPDATE pa_versions SET bytes=zeroblob(4)");
              if (mode === "staging") {
                const [name] = await readdir(directory);
                await writeFile(join(directory, name), "Oops");
              }
              if (mode === "offline") throw Error("offline");
            }
            return catalog(verify);
          },
        },
        async () => join(directory, "draft.md"),
      );
      await pickup.identity();
      await pickup.originals();
      const saving = pickup.saveOriginal(artifactId, 1);
      if (mode === "revoke") await expect(saving).rejects.toThrow("revoked");
      else expect(await saving).toBe("unavailable");
      expect(interrupted).toBe(true);
      expect(await readdir(directory)).toEqual([]);
    } finally {
      s.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
