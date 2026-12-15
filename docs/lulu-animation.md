# 动态桌宠

> 历史/素材档案（旧版桌宠 v1–v3）。动作素材仍作为第二代桌宠的噜噜皮肤参考；第二代主计划见 [lulu-agentherd-migration.md](lulu-agentherd-migration.md)，档案权威顺序见 [lulu-archive.md](lulu-archive.md)。本页不再记录二代桌宠状态。

2026-12-15 · 旧版最后一版是 v3：23 个透明动画片段（共 628 帧），启动时选择一个待机造型，空闲时随机做活动。

![v3 片段总览](lulu-animation-states.png)

## 现在有哪些片段

| 状态/用途 | 数量 | 来源片段 |
| --- | ---: | --- |
| 待机 `resting` | 6 | 11938（红书包）、12081（女仆）、12033（窗边）、11940（托腮）、11829（熊猫睡衣）、24430（睡帽侧躺） |
| 忙碌 `working` | 4 | 11922（接电话）、24435（床上看手机）、11806（骑小电驴）、12032（原地摆动） |
| 等你确认 `waiting` | 2 | 24432、24463（都是托腮斜眼；等待框/提醒时用） |
| 完成/点击 `celebrate` | 3 | 24568（戒指）、11813（摇扇）、24627（墨镜） |
| 出错/停止 `error` | 2 | 12023（体重秤上哭）、12051（担心近景） |
| 打盹 `sleeping` | 1 | 24561（侧躺闭眼，取前 25 帧） |
| 空闲活动 `activities` | 5 | 阅读 24414、吃东西 11808、探头 24587、泡澡 24622、刚睡醒 12003 |

- 23 个片段全部是 192×192 透明 WebP、原始帧时长、循环 0；每个文件的实际帧数/时长见 `desktop/renderer/poses/manifest.json`。
- 素材来自第二批 `clean/` 的 282px 无字幕、无站方水印 GIF；详情页大图带 `aigei.com` 水印，未使用。逐条来源 URL 在 `manifest.json`。
- 逐段帧数：待机 131、忙碌 128、等待 58、完成 92、出错 44、打盹 25、活动 150，共 **628 帧**。
- 打盹只保留 24561；11829/24430 虽然原标签是 sleeping，但眼睛是睁开的，已改作待机变体。

## 行为

- 除待机外，进入一个状态时从该状态的列表里随机选一个变体，尽量不连续重复同一片段。
- 闪现类的 `celebrate`/`error` 按所选片段的 `hold`（一般为整段时长，1.7–3.4 s）停留；点击时在当前动作上轻轻弹起 420 ms，不换装，也不打断工作。
- `waiting` 在对话框等待期间一直保持；提醒到达的 `waiting` 闪现 6 s（manifest 中 waiting 的 hold 设为 6000；片段本身会循环）。
- 空闲活动：只在**对话收起**、状态为 resting、没有等待/闪现/忙碌/打盹时触发；进入该条件后每隔 **20–60 秒**随机选一个活动片段，播完回到 resting（保留同一待机造型）。展开对话、进入其他状态、开始 10 分钟无操作睡眠时活动停止。活动不重置 10 分钟睡眠计时。
- 10 分钟无点击/按键/开始对话后打盹；交互唤醒。
- 系统开启「减弱动态效果」时显示静态 `lulu.png`（内容为待机 11938 首帧），状态逻辑照常；不再播放 WebP。
- 点击开合对话、拖动不误触发、停止生成播 error、右键退出：均保持上一版行为。
- 状态刷新仍每 250 ms 检查一次；WebP 由浏览器自己循环，JS 不再逐帧计时。`data-mood` 保留，空闲活动时额外 `data-activity`。
- 测试钩子只在 `index.html?lulu-test=1` 时出现（`window.__luluPetTest`），用于确定性测试变体/活动；正常运行时不存在。

## 这次修掉的问题（用户反馈 + 自检）

- **裙子缺失**：上一版待机用的 11959 在部分帧被抠图工具把粉色裙子当作粉色背景删掉（例如第 7 帧）。已弃用 11959；待机改为 11938，全 32 帧逐帧检查过。
- 11849（床上微笑）虽然 52 帧很可爱，但 Vision 残留枕头/毯子，rembg 也留下橙色块，弃用；11844 沙锤欢呼在补洞后仍有椅子/木块残留，弃用，完成状态改用 24568。
- 12038、23530 等有枕头/家具鬼影；24425、24356、20165 带滑梯/水花/大卡皮巴拉；23495 被垃圾桶遮挡；均不进最终片单。
- 打盹 24561 的第 25–27 帧带枕头，已裁掉，只取 0–24 帧；第 5、10 帧用 Vision 与 rembg 交集去掉枕边。
- 完整逐帧联系表和否决样本：`~/Documents/deepseek-harness/default-workspace/lulu-animation/v3/{core,calm,emote}/sheets/`、`v3/reports/{core,calm,emote}.md`。

## 生产链路

1. 源：`~/Downloads/噜噜动图候选-第二批/clean/<code>.gif`（282px 干净预览）；先逐帧抽成 PNG 并记录每帧时长。
2. 抠图：macOS Vision `VNGenerateForegroundInstanceMaskRequest` 为主；个别片段的枕头/背景残边用 rembg u2net 交集/修补，或对小的封闭洞取同帧源图像素补回（眼睛/嘴部深色洞、瞳孔高光）。不凭空填背景色。
3. 归一化：全帧透明 bbox 并集 → 192×192、4px 边距、水平居中底部对齐；保留原始帧序与逐帧时长。
4. 打包：每个片段一个透明 WebP；按状态/活动命名 `<state>-<code>.webp`、`activity-<label>-<code>.webp`；`poses/animations.js` 是运行时清单，`poses/manifest.json` 是来源/帧数/时长的档案。
5. `resting-11938-static.png` 设为新的 `desktop/renderer/lulu.png` 静态回退。

## 验证

```sh
cd desktop
npm test
npm run smoke
```

本机实测（2026-12-15）：

- `node tests/waiting.cjs`：通过。
- `electron tests/renderer.cjs`：通过。
- `electron tests/pet.cjs`：通过（六状态 + 换变体 + 空闲活动 + 点击/拖动 + 停止/失败 + 打盹 + 提醒 + 未读；空闲活动用测试钩子确定性覆盖，默认 20–60 s 的区间也有断言）。
- `electron --force-prefers-reduced-motion tests/pet-static.cjs`：通过。
- `electron . --smoke`：通过。
- Python Lulu 回归：86 项通过（Python 未改）。
- 资产：`webpmux -info` 校验 23 个 WebP 的 192×192、帧数、逐帧时长、循环；全帧联系表 + 抽帧 QA；`~/.../lulu-animation/v3/reports/{core,calm,emote}.md` 记录了每个片段的取舍。
- 测试都用临时 `userData`，未调用 DeepSeek，未读写真实噜噜数据库。

在 DSH 沙箱里 Electron 需追加 `--no-sandbox --disable-gpu` 和 `env -u ELECTRON_RUN_AS_NODE`；正常桌面环境不需要。

## 历史

- v1（提交 `90c6fc1`）：一张 4×4 图集（16 帧），每个状态 4 帧，`background-position` 逐帧；同时接上等待确认和拖动过滤。
- v2（提交 `28ccc97`）：六个状态各换成一段 22–42 帧的透明 WebP，共 163 帧；本轮发现待机 11959 裙子掉件后替换。
- v3（当前）：23 个片段、628 帧；状态变体随机、空闲活动、20–60 s；静态回退更新；旧单状态文件删除。

## 未做与接续

- 还没有**自主走动/跨屏幕移动**：当前空闲活动都在原位做。要实现可用 11920/24412 等走路片段 + 窗口位移动画，需要额外主进程位置/边界逻辑。
- 还没有独立“思考/倾听/语音说话”状态；等待目前用托腮斜眼近景。
- 部分片段带动作道具（电话、戒指、体重秤、便当、浴盆、小电驴）和换装；这是“允许混换装”的结果，若要统一基础造型可再筛。
- 新片段的来源仍是爱给网预览图，个人项目使用；公开分发前请确认授权。
- 切换前先等新片段加载，进入新状态用 140 ms 交叠，回到待机用 195 ms。片段内部仍按原图循环，动作差异较大的地方仍可能有跳变。

素材批次与构建：`~/Downloads/噜噜动图候选-第二批/`、`~/Documents/deepseek-harness/default-workspace/lulu-gifs/`、`~/Documents/deepseek-harness/default-workspace/lulu-animation/`；交接说明在 `~/Documents/deepseek-harness/default-workspace/lulu-handoff/`。
