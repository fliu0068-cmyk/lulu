import { afterEach, describe, expect, it, vi } from "vitest";

const up = "resting-slow-look-up.webp";
const hands = "resting-hands-back.webp";

async function catalog(files: string[]) {
  vi.resetModules();
  vi.stubGlobal("__LULU_LOCAL_RESTS__", files);
  return import("../src/renderer/src/pet/lulu-clips");
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("Local resting poses", () => {
  it.each([
    { files: [up], names: ["慢慢仰头"], holds: [7100] },
    { files: [hands], names: ["背手发呆"], holds: [5200] },
    { files: [up, hands], names: ["慢慢仰头", "背手发呆"], holds: [7100, 5200] },
  ])(
    "keeps every old gallery item attached to its file with $files",
    async ({ files, names, holds }) => {
      const base = await catalog([]);
      const local = await catalog(files);
      const rows = local.gallery;
      expect(rows).toHaveLength(38 + files.length);
      expect(rows.filter((g) => g.fresh).map((g) => g.name)).toEqual(names);
      expect(rows.slice(0, files.length).map((g) => g.clip.hold)).toEqual(holds);
      expect(rows.slice(files.length)).toEqual(base.gallery.map((g) => ({ ...g, fresh: false })));
      expect(rows.filter((g) => g.group === "仅点播")).toHaveLength(4);
      expect(new Set(rows.map((g) => g.name)).size).toBe(rows.length);
      expect(new Set(rows.map((g) => g.clip.src)).size).toBe(rows.length);
      const rests = local.clips.filter((c) => c.mood === "resting");
      expect(rests).toHaveLength(4 + files.length);
      expect(local.clips.filter((c) => c.mood === "activities")).toHaveLength(17);
      for (const [i, file] of files.entries()) {
        const clip = rows[i].clip;
        expect(clip.src).toBe(`./assets/${file.replace(".webp", "-local.webp")}`);
        expect(rows[i].group).toBe("待机");
        const index = rests.indexOf(clip);
        expect(index).toBeGreaterThanOrEqual(0);
        const first = local.nextRest({}, (index + 0.5) / rests.length);
        expect(first.current).toBe(clip);
        const second = local.nextRest(first, 0);
        for (const random of [0, 0.5, 0.999]) {
          const next = local.nextRest(second, random);
          expect(next.current).not.toBe(clip);
          expect(next.current).not.toBe(second.current);
        }
      }
    },
  );

  it("leaves the default catalog intact and rejects unknown or duplicate preview IDs", async () => {
    const base = await catalog([]);
    expect(base.gallery).toHaveLength(38);
    expect(base.gallery.filter((g) => g.fresh)).toHaveLength(15);
    // Independent snapshot of the previous catalog, including its generated numbers.
    expect(base.gallery.map(({ clip, name, group }) => [clip.file, name, group].join("|"))).toEqual(
      [
        "resting-12024.webp|坐着等候|待机",
        "resting-11994.webp|抬头眨眼|待机",
        "activity-side.webp|皱眉侧看|疑惑",
        "activity-sway.webp|左右摇摆|日常",
        "activity-greet.webp|举手招呼|日常",
        "activity-jump.webp|张臂蹦跳|庆祝",
        "activity-step.webp|原地踏步|日常",
        "activity-rose.webp|墨镜送花|庆祝",
        "activity-shades.webp|墨镜吃零食|日常",
        "activity-guitar.webp|蓝发弹琴|日常",
        "activity-tilt.webp|紫发歪头|日常",
        "activity-spoon.webp|举勺挥手|日常",
        "activity-tongue.webp|吐舌头|日常",
        "activity-roll.webp|翻滚起身|仅点播",
        "activity-foam.webp|泡沫发呆|仅点播",
        "resting-11938.webp|挥手|日常",
        "resting-12081.webp|零食|日常",
        "resting-11829.webp|熊猫装|日常",
        "resting-24430.webp|睡帽|日常",
        "working-11922.webp|工作 1|工作",
        "working-24435.webp|工作 2|工作",
        "working-11806.webp|工作 3|工作",
        "working-12032.webp|工作 4|工作",
        "waiting-24432.webp|等审批 1|等审批",
        "waiting-24463.webp|等审批 2|等审批",
        "celebrate-24568.webp|庆祝 3|庆祝",
        "celebrate-11813.webp|庆祝 4|庆祝",
        "celebrate-24627.webp|庆祝 5|庆祝",
        "error-12023.webp|疑惑 2|疑惑",
        "error-12051.webp|疑惑 3|疑惑",
        "sleeping-24561.webp|休息 1|休息",
        "activity-read-24414.webp|看书|日常",
        "activity-eat-11808.webp|吃东西|仅点播",
        "activity-peek-24587.webp|探头|日常",
        "activity-bath-24622.webp|泡澡|仅点播",
        "activity-wake-12003.webp|睡醒|日常",
        "resting-11940.webp|待机 3|待机",
        "resting-12033.webp|待机 4|待机",
      ],
    );
    await expect(catalog(["resting-unknown.webp"])).rejects.toThrow(/preview/i);
    await expect(catalog([up, up])).rejects.toThrow(/preview/i);
  });
});
