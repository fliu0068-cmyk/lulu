# 动态桌宠

2026-12-15 · 第二轮动态效果：用新抓的噜噜 GIF 替换原来的 16 帧图集。并行任务、记录面板、偏好学习等不在本轮范围，见文末「未做与接续」。

![动态桌宠的六个状态片段](lulu-animation-states.png)

第一版用一张 4×4 图集（16 帧，每个状态 4 帧）切换待机/忙碌/等待/完成/出错/打盹，逻辑和测试见本文件末尾「第一版」；现在六个状态各自播放一段 22–42 帧的透明 WebP 动画，共 163 帧。状态机、触发来源和优先级保持不变。

## 六个状态

| 状态 | 片段来源 | 帧数 / 时长 | 画面 | 何时进入 |
| --- | --- | --- | --- | --- |
| 待机 `resting` | `shui_tun_lu_lu_11959` | 22 帧 / 2200 ms | 粉裙站立、歪头、眨眼 | 默认；醒来后 |
| 忙碌 `working` | `shui_tun_lu_lu_11922` | 22 帧 / 2200 ms | 接听老式电话 | 发送消息后到回复结束（含思考、工具调用、Codex 委派等待） |
| 等你确认 `waiting` | `shui_tun_lu_lu_24432` | 42 帧 / 2100 ms | 托腮斜眼（近景） | 系统对话框等待操作；或提醒到达后的 6 秒闪现 |
| 完成 `celebrate` | `shui_tun_lu_lu_11844` | 26 帧 / 2600 ms | 举沙锤欢呼 | 正常回复完成；GitHub 推荐；点击桌宠 |
| 出错 `error` | `shui_tun_lu_lu_12023` | 26 帧 / 2600 ms | 坐在体重秤上哭 | 回复失败；用户主动停止生成（按你的选择保留） |
| 打盹 `sleeping` | `shui_tun_lu_lu_24561`（取前 25 帧） | 25 帧 / 2500 ms | 侧躺闭眼 | 10 分钟没有点击、按键或开始对话；任何交互会叫醒 |

优先级沿用 [AgentHerd](https://github.com/zszz3/AgentHerd) `pet-state.ts`：`pending（等待确认） > flash（完成/出错/提醒） > working > sleeping > resting`。实现见 `desktop/renderer/poses.js` 的 `moodOf`。

- `celebrate` 和 `error` 的闪现默认 2600 ms，正好播放完整片段；点击桌宠也播完整 `celebrate`（保留原来的“开心跳一下”）。
- `waiting` 由对话框期间一直保持；提醒到达时闪现 6000 ms。
- 片段自带原 GIF 的每帧时长（多为 50–100 ms；`waiting` 是 50 ms/帧，最顺滑）。
- 近景（`waiting`）和全身体态混用，切换时尺寸会变；这是按你“允许混换装/随意开始”的选择保留的。

## 素材与制作

- 素材来源：爱给网「水豚噜噜」GIF 列表，走 `~/Downloads/噜噜动图候选-第二批/clean/` 里的 282px 无水印预览；详情页 560–630px 大图带 `aigei.com` 水印，未用。来源页：
  - [11959](https://www.aigei.com/item/shui_tun_lu_lu_11959.html)
  - [11922](https://www.aigei.com/item/shui_tun_lu_lu_11922.html)
  - [24432](https://www.aigei.com/item/shui_tun_lu_lu_24432.html)
  - [11844](https://www.aigei.com/item/shui_tun_lu_lu_11844.html)
  - [12023](https://www.aigei.com/item/shui_tun_lu_lu_12023.html)
  - [24561](https://www.aigei.com/item/shui_tun_lu_lu_24561.html)
- 抠图：macOS Vision `VNGenerateForegroundInstanceMaskRequest`（`lulu-animation/matte_batch.swift`），逐帧生成前景蒙版，输出透明 PNG。
- 归一化：每段取所有帧透明像素的并集 bbox，缩放进 192×192 画布（留 4px 边距），水平居中、底部对齐；保留原始帧序与每帧时长。
- 输出：每状态一个透明动画 WebP（`desktop/renderer/poses/<state>.webp`，quality 88 / alpha 95 / 循环）；`desktop/renderer/poses/manifest.json` 记录来源、帧范围、帧数、时长、缩放；构建脚本在 `~/Documents/deepseek-harness/default-workspace/lulu-animation/`。
- 选片时避开了带大面积背景道具的片段：`11849`（床/枕残留）、`11806`（小电驴）、`24582`（灶台）、`12038`（床/枕残留）、`12085`（枕头）、`11816`（太长）等留着备用。`11922` 里的电话、`12023` 里的体重秤、`11844` 里的沙锤是动作的一部分，保留。
- 旧的 4×4 图集 `poses.png` 已从工作树移除（可在提交 `90c6fc1` 查看）；`lulu.png` 换成待机片段的首帧，用作加载/减弱动态效果时的静态形象。
- 这些 GIF 是用户提供的个人项目素材；如果要公开分发，请自行确认原站授权。

## 交互与实现

- 启动后只显示桌宠，对话默认收起（`main.cjs` 加载后发送 `fold` 并用 `showInactive` 显示窗口）。
- 点击桌宠：开合对话并播放完整 `celebrate`；拖动只移动，不触发跳跃（通过 `drag.moved` 过滤）。
- 右键：退出菜单。
- 系统「减弱动态效果」：`lulu.png` 静态形象，状态逻辑照常运行。
- 原生对话框等待：`desktop/waiting.cjs` 统计同时打开的对话框，发 `waiting` 给 `poses.js`；打开期间显示 `waiting`，关闭后恢复。
- 状态刷新：`poses.js` 每 250 ms 评估一次状态（闪现到期、10 分钟睡眠、任务状态），状态切换时换 `<img src>`；WebP 自身循环，JS 不再计算逐帧。`data-mood` 保留，`data-frame` 已移除。
- 旧的 `poses.js` 帧计时与 `#pet.animated` CSS 已删除。

## 接线位置

| 文件 | 内容 |
| --- | --- |
| `desktop/renderer/poses/*.webp` | 6 个透明状态动画 + `manifest.json` |
| `desktop/renderer/poses.js` | `moodOf`、预加载、换图、闪现/等待/睡眠计时、`start/finish/greet` |
| `desktop/renderer/lulu.png` | 静态回退（待机片段首帧） |
| `desktop/renderer/style.css` | 移除 `.animated` 图集规则；保留桌宠尺寸 |
| `desktop/renderer/index.js` | 不变：`petMotion.start/finish/greet`、点击/拖动过滤、`fold` |
| `desktop/preload.cjs`、`main.cjs`、`waiting.cjs` | 等待确认事件与对话框计数（本轮未改） |
| `desktop/tests/pet.cjs` | 逐个状态断言 `img.src` 指向对应 WebP，且自然尺寸 192；覆盖启动收起、拖动、点击、等待、忙碌、完成、停止/失败出错、打盹、提醒、未读 |
| `desktop/tests/pet-static.cjs` | 减弱动态效果时 `img.src` 始终是 `lulu.png` |
| `desktop/tests/renderer.cjs`、`waiting.cjs` | 原有界面与等待计数测试 |
| `desktop/README.md`、`docs/lulu-architecture.md` | 同步说明 |

## 验证

```sh
cd desktop
npm test
npm run smoke
```

本机实际运行结果：

- `node tests/waiting.cjs`：通过。
- `electron tests/renderer.cjs`：通过。
- `electron tests/pet.cjs`：通过（6 个状态、点击/拖动、停止/失败、打盹/提醒、未读）。
- `electron --force-prefers-reduced-motion tests/pet-static.cjs`：通过。
- `electron . --smoke`：通过。
- 后端 Lulu 测试 `tests/test_lulu_*.py`：86 项通过（未改 Python）。
- WebP 动画检查：`webpmux -info` 确认帧数、每帧时长与循环；Electron 中直接加载六个 WebP，间隔 450 ms 截两次图，像素哈希不同，说明在播；`states-sheet.png` 检查了抠图和归一化。
- 以上 Electron 测试都用临时 `userData`，未调用 DeepSeek，未读写真实噜噜数据库。

在 DSH 的文件沙箱里 Electron 需要额外参数；本轮实际用过的等价命令：

```sh
cd desktop
env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron --no-sandbox --disable-gpu tests/pet.cjs
env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron --no-sandbox --disable-gpu --force-prefers-reduced-motion tests/pet-static.cjs
```

正常桌面环境不需要这些参数。

## 第一版（2026-12-15，已由上面的片段替换）

- 一张 4×4 透明图集 `poses.png`（16 帧）+ `poses.js` 逐帧计时，每个状态 4 帧；`<img>` 用 `background-position` 裁切。
- 当时已验证 6 种状态、点击跳跃、停止出错、提醒、减弱动态效果和等待确认的接线；测试与状态图在提交 `90c6fc1`。现在这套图集与逐帧代码已被移除，git 历史仍可查。

## 未做与接续

- 只有 6 个片段，每个状态一个；还没有“待机随机轮换”“完成随机轮换”等多片段变化。素材里还有 36 张精选 + 39 张备用，可继续挑。
- 没有独立「思考 / 倾听 / 语音说话 / 走路」状态，也没有桌面自主走动；状态优先级和触发来源仍与第一版一致。
- `working` 片段里的电话、`error` 的体重秤、`celebrate` 的沙锤是原 GIF 的动作道具；如不想要这些道具，需要换片段或手工修蒙版。
- 本轮没有改 `desktop/jobs.mjs`、`desktop/renderer/library.*`、`src/mini_harness/lulu/preferences.py`、`desktop/codex.mjs` 等 AgentHerd 对齐方向的未完成改动；它们仍在工作树里未提交。
- 素材批次、抽帧、OCR、选取与构建记录：`~/Downloads/噜噜动图候选-第二批/`、`~/Documents/deepseek-harness/default-workspace/lulu-gifs/`、`~/Documents/deepseek-harness/default-workspace/lulu-animation/`；交接说明见 `lulu-handoff/`。
