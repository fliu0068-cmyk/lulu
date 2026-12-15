// The figures that come with the app. Each is an atlas of 192×208 cells laid out as in sprite.ts,
// cut from community Codex pet sprite sheets: two from llm-pet (ADR 0070), thirteen from
// awesome-codex-pet (Clawd plus twelve anime figures, ADR 0092), and two from Petdex. None of them
// is under AgentHerd's MIT license; where each comes from is below and in figures/NOTICE.md.

import type { PetFigure } from "@agentherd/host/api";
import luluPortrait from "../../../../../../../../desktop/renderer/lulu.png";
import bocchiAtlas from "./figures/bocchi.webp";
import chiikawaAtlas from "./figures/chiikawa.webp";
import claudeAtlas from "./figures/claude.webp";
import clawdAtlas from "./figures/clawd.webp";
import deepseekAtlas from "./figures/deepseek.webp";
import emiliaAtlas from "./figures/emilia.webp";
import frierenAtlas from "./figures/frieren.webp";
import hachiwareAtlas from "./figures/hachiware.webp";
import kitaAtlas from "./figures/kita.webp";
import mikotoAtlas from "./figures/mikoto.webp";
import mikuAtlas from "./figures/miku.webp";
import mutsumiAtlas from "./figures/mutsumi.webp";
import nijikaAtlas from "./figures/nijika.webp";
import rezeAtlas from "./figures/reze.webp";
import ryoAtlas from "./figures/ryo.webp";
import sakikoAtlas from "./figures/sakiko.webp";
import tomoriAtlas from "./figures/tomori.webp";

export interface Figure {
  name: string;
  /** The work the character comes from; none for figures of a model. */
  work?: string;
  atlas: string;
  /**
   * Face center (in 192×208 cell pixels) and zoom multiplier for circular crops (chat avatar and
   * folded dot). Needed for shorter figures that sit low in the cell.
   */
  head?: { centerY: number; zoom: number };
  /** Who made the sprite sheet, and how ("绘制", "用 AI 生成", …), as its source says. */
  author: string;
  made: string;
  /** The project it comes from, and the page of this figure there. */
  project: string;
  link: string;
  /** The terms the author gave, in short. */
  terms: string;
}

const LLM_PET = "https://github.com/savanna0425/llm-pet/tree/main/pets/";
const AWESOME = "https://github.com/legeling/awesome-codex-pet/tree/main/pets/";
const PETDEX = "https://petdex.dev/pets/";

const llmPet = (name: string, atlas: string, folder: string): Figure => ({
  name,
  atlas,
  author: "ZipZipPipe",
  made: "绘制",
  project: "llm-pet",
  link: LLM_PET + folder,
  terms: "署名，仅限非商用",
});

const awesome = (
  name: string,
  work: string,
  atlas: string,
  author: string,
  folder: string,
  terms = "CC BY-NC 4.0，署名，仅限非商用",
  made = "用 AI 生成",
  head?: Figure["head"],
): Figure => ({
  name,
  work,
  atlas,
  ...(head === undefined ? {} : { head }),
  author,
  made,
  project: "awesome-codex-pet",
  link: AWESOME + folder,
  terms,
});

const petdex = (
  name: string,
  work: string,
  atlas: string,
  author: string,
  slug: string,
  terms = "署名，仅限非商用",
  made = "制作的同人像素图",
  head?: Figure["head"],
): Figure => ({
  name,
  work,
  atlas,
  ...(head === undefined ? {} : { head }),
  author,
  made,
  project: "Petdex",
  link: PETDEX + slug,
  terms,
});

export const FIGURES: Record<PetFigure, Figure> = {
  lulu: {
    name: "噜噜",
    work: "水豚噜噜",
    atlas: luluPortrait,
    head: { centerY: 64, zoom: 0.7 },
    author: "水豚噜噜",
    made: "动态图",
    project: "爱给网",
    link: "https://www.aigei.com/item/shui_tun_lu_lu_11938.html",
    terms: "仅供本机预览，公开分发前须确认授权",
  },
  deepseek: llmPet("大肥鱼", deepseekAtlas, "deepseek-chibi"),
  claude: llmPet("Claude 娘", claudeAtlas, "claude-chibi"),
  clawd: awesome(
    "Clawd",
    "Claude Code",
    clawdAtlas,
    "godxxy1229",
    "clawd--godxxy1229",
    "仅限非商用",
    "手工矢量重绘",
    { centerY: 138, zoom: 0.62 },
  ),
  frieren: awesome(
    "芙莉莲",
    "葬送的芙莉莲",
    frierenAtlas,
    "legeling",
    "frieren--lingxiaotian",
    "CC BY-NC 4.0，署名，仅限非商用",
    "制作的同人图",
  ),
  bocchi: awesome(
    "波奇",
    "孤独摇滚！",
    bocchiAtlas,
    "legeling",
    "bocchi--lingxiaotian",
    "CC BY-NC 4.0，署名，仅限非商用",
    "制作的同人图",
  ),
  nijika: awesome(
    "伊地知虹夏",
    "孤独摇滚！",
    nijikaAtlas,
    "Amiaね",
    "nijika--amia",
    "署名 Amiaね，可非商用使用和转载",
    "制作的同人图",
  ),
  kita: awesome(
    "喜多郁代",
    "孤独摇滚！",
    kitaAtlas,
    "legeling",
    "kita-ikuyo--legeling",
    "仅限非商用",
  ),
  ryo: awesome(
    "山田凉",
    "孤独摇滚！",
    ryoAtlas,
    "zhou-jianwen",
    "ryo-yamada--zhou-jianwen",
    "仅限非商用",
    "制作的同人图",
  ),
  emilia: awesome(
    "爱蜜莉雅",
    "Re:从零开始的异世界生活",
    emiliaAtlas,
    "zhou-jianwen",
    "emilia--zhou-jianwen",
    "署名 zhou-jianwen，仅限非商用使用和转载",
  ),
  reze: awesome("蕾塞", "电锯人", rezeAtlas, "legeling", "reze--legeling", "仅限非商用"),
  mikoto: awesome(
    "御坂美琴",
    "某科学的超电磁炮",
    mikotoAtlas,
    "legeling",
    "mikoto--lingxiaotian",
    "CC BY-NC 4.0，署名，仅限非商用",
    "制作的同人图",
  ),
  miku: awesome(
    "初音未来",
    "虚拟歌手",
    mikuAtlas,
    "legeling",
    "miku--lingxiaotian",
    "CC BY-NC 4.0，署名，仅限非商用",
    "制作的同人图",
  ),
  chiikawa: awesome(
    "吉伊",
    "Chiikawa",
    chiikawaAtlas,
    "godxxy1229",
    "chiikawa--godxxy1229",
    "仅限非商用",
    "手工矢量重绘",
    { centerY: 112, zoom: 0.8 },
  ),
  hachiware: awesome(
    "小八",
    "Chiikawa",
    hachiwareAtlas,
    "godxxy1229",
    "hachiware--godxxy1229",
    "仅限非商用",
    "手工矢量重绘",
    { centerY: 118, zoom: 0.8 },
  ),
  tomori: petdex("高松灯", "MyGO!!!!!", tomoriAtlas, "桜 八.", "tomori"),
  sakiko: awesome(
    "丰川祥子",
    "Ave Mujica",
    sakikoAtlas,
    "法隆",
    "togawa-sakiko--enclairfarron",
    "仅限非商用",
  ),
  mutsumi: petdex("若叶睦", "Ave Mujica", mutsumiAtlas, "跡 雫.", "mutsumi"),
};

/** Falls back to the default figure if an older host sends a removed or unknown id. */
export function figureOf(figure: PetFigure | string | undefined): Figure {
  return (figure !== undefined ? FIGURES[figure as PetFigure] : undefined) ?? FIGURES.lulu;
}

/** One line on where a figure comes from, shown under the choice. */
export function creditOf(figure: PetFigure): string {
  const f = figureOf(figure);
  const who = f.work === undefined ? f.name : `${f.name}（${f.work}）`;
  const rights = f.work === undefined ? "" : "；角色版权归原作";
  return `${who}：${f.author} ${f.made}，来自 ${f.project}，${f.terms}${rights}`;
}
