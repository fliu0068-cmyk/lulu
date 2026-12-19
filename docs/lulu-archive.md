# 噜噜档案总表

**开发与验收先读** [微信真实使用失败复盘与验收要求](lulu-weixin-acceptance.md)。先跑用户原话到取得成果的完整场景，分别标记真实和模拟环节。手机未实收不得写成全链路通过。


> 历史记录，保留当时的运行状态和计划。[当前入口与进度](README.md) · [路径兼容](paths.md)

档案索引 · 2026-12-16 16:45（Asia/Shanghai）对齐。主计划：[lulu-agentherd-migration.md](lulu-agentherd-migration.md)。

本页记录档案归属、权威顺序和合并规则，不重复进度。噜噜的文档由不同 agent 在不同时期写成；之后同一事实只维护一处。

## 2026-12-16 16:45 助手页与本机打包

[G4–G10 本机预览](lulu-g4-g10.md) 已运行。包含用量、简报、执行器、电脑快捷操作、陪伴和语音入口。开发版回退演练通过。

## 2026-12-16 16:34 记忆更新

[G1–G3 第一版](lulu-g1-g3.md) 已启用。原生复盘合成验证、桌宠画像、两端回答偏好和单项项目近况已测试。15:34 功能盘点保留为更新前快照。

## 权威顺序

1. **主干主计划（Codex 主笔）**：[lulu-agentherd-migration.md](lulu-agentherd-migration.md)。P0–P6、T1–T9、产品决策、验收门槛和主干进度以它为准；DSH 在第六轮补记微信支线摘要。
2. **微信阶段（Codex 主笔）**：[lulu-weixin.md](lulu-weixin.md)。微信四步顺序、绑定和测试断点以它为准；时间最新，微信相关新消息先合并到这里。
3. **历史/素材档案**：[lulu-architecture.md](lulu-architecture.md)、[lulu-animation.md](lulu-animation.md)。只保留迁移前实现与素材事实，不记录第二代当前状态。
4. **其他 AI（DSH）辅助档案**：保存在 DSH 工作区 `/Users/Admin/Documents/deepseek-harness/default-workspace/lulu-handoff/`，只作背景，不更新当前状态：
   - [AgentHerd-对齐规划.md](</Users/Admin/Documents/deepseek-harness/default-workspace/lulu-handoff/AgentHerd-对齐规划.md>)（13:50）：全产品对齐 Phase 0–5 规划，路线 A 已被采纳。
   - [接手评估.md](</Users/Admin/Documents/deepseek-harness/default-workspace/lulu-handoff/接手评估.md>)（10:50–11:00）：接手时快照。
   - [动态效果-交接.md](</Users/Admin/Documents/deepseek-harness/default-workspace/lulu-handoff/动态效果-交接.md>)、[动态效果-v2-交接.md](</Users/Admin/Documents/deepseek-harness/default-workspace/lulu-handoff/动态效果-v2-交接.md>)、[动态效果-v3-交接.md](</Users/Admin/Documents/deepseek-harness/default-workspace/lulu-handoff/动态效果-v3-交接.md>)（11:35–13:47）：桌宠动画交接。
   - [动图素材-第二批.md](</Users/Admin/Documents/deepseek-harness/default-workspace/lulu-handoff/动图素材-第二批.md>)：素材清单。

## 合并规则

- 冲突时先以 Codex 主计划和微信子计划为准；辅助档案的说法要先用代码、提交或实测核对，再决定是否回写。
- 新消息如果比现有记录晚，合并进对应主题中时间最晚的文档：微信写 `lulu-weixin.md`，整体阶段/验收写 `lulu-agentherd-migration.md`。不要只留在对话里。
- 更新时保留日期、提交号和旧记录；已完成项改写状态，未完成项只留一处，避免多处承诺。
- 历史文档加注“历史档案”，不再往里追加当前状态；辅助档案只作背景。
- 不把密钥、令牌、私聊内容或临时日志当作档案内容提交；测试证据写到临时路径时注明可复验命令。
- 文档标题下注明性质：主计划 / 当前阶段 / 历史档案 / 辅助档案。

## 对接参考（不是计划）

- 微信主管与共享记忆边界：[ADR 0119](../apps/agentherd/docs/adr/0119-weixin-turn.md)

- 渠道接口与 owner 绑定：[apps/agentherd/docs/spec/05-channels.md](../apps/agentherd/docs/spec/05-channels.md)
- Host 本地 API（`herd.sock`、`petSay`、`petPress`、`stopTask`）：[apps/agentherd/docs/spec/02-architecture.md](../apps/agentherd/docs/spec/02-architecture.md)
- 微信插件能力：[scripts/lulu-v2/weixin/node_modules/@tencent-weixin/openclaw-weixin/README.zh_CN.md](../scripts/lulu-v2/weixin/node_modules/@tencent-weixin/openclaw-weixin/README.zh_CN.md)
- 桌宠动画行为与素材：[lulu-animation.md](lulu-animation.md)（历史/素材）
- 旧版维护工作台计划 `docs/41-planning-and-scheduling.md` 属于另一条产品线，不是噜噜计划。

## 最近时间线

- 2026-12-16 15:37 · [AgentHerd 与噜噜能力盘点](lulu-capabilities.md)。76 项能力，原 111 个 Host 方法名保留，另增 6 个。当前预览画像、长期记忆、共享笔记、信箱来源均为 0，目标库未见。主管用量页可复用，微信回合和实际执行费用待对齐。本次仅盘点，未改变运行配置。

- 2026-12-16 15:09 · 动画 F5 与图鉴首版 `eb90f00` 已加载到在线预览。点击桌宠 → 动作图鉴 → 新增 15 / 全部 38。翻滚、泡沫、旧版泡澡和吃东西仅点播。支持安静、标准、活泼及闲置小动作独立开关。微信监听未重启，重载后主机与共享查询正常。
- 构建、类型、第三批 15 段文件与帧数核对通过。修复图鉴隐藏聊天列表后反复测量导致的白屏。真实窗口确认新增与总数，点播蓝发弹琴看到图鉴和桌宠同步显示。批量逐一点击未完成，未跑隔离测试。后续继续日常行为变化、互动与任务状态联动。

### 当前运行 · 2026-12-16 14:56

本人授权直接使用。预览桌宠与微信监听已从 C2 同步更新至 `462e058`，正式启动入口保留。复核仅一个监听、微信轮询连通、本地绑定和共享查询正常，原任务 1 个已完成、无待审批。重启清空临时上下文与旧确认码。未主动发微信。此前 C2 在线记录均为历史。

- 动画第四步。按 192px 画布的 188px 底线对齐，5 段微调，泡澡与吃东西首尾跳位超过 24px，暂不自动选取。25 段保留，自动小动作 7 段。构建、类型与在线状态检查通过。按本人要求没有另跑隔离测试，实际视觉效果未人工确认。退出异常仍待定位。

- 2026-12-16 14:52 · 动画第三步 `effae5c`。二代开发版共 25 段。第三批选用 01 坐着等候、02 抬头眨眼，其余 13 段留作候选。4 个待机片段延长睁眼首帧，每轮 5.4–6.6 秒，后续帧时长、全帧像素与原图逐帧比对一致。挥手、熊猫装、睡帽、零食改为偶发动作。素材仅限本地预览，未核实分发许可。未改旧版，未重启在线 C2。
- 桌宠 77 项测试、类型和构建通过。仓库根 `node scripts/lulu-v2/desktop-test.mjs --motion` 实测 12033 → 熊猫装 → 11994 → 探头 → 11940，50 帧过渡采样，两层对齐。退出码 0 但仍见 mutex lock failed。下一步检查偶发动作与待机姿势之间的体型、脚底位置变化。单段仍按固定节奏循环。

- 2026-12-16 14:47 · 动画第二步。隔离实测原先两轮后又回到 12081。`1f84680` 改为避开最近两个待机姿势。`22e939a` 修复叠图变暗，Electron 白色样块过渡中点由 191 恢复到 255。首轮检测到整个屏幕图框变化 1px，改为同时核对两层屏幕位置与自身布局。重新构建后 `node scripts/lulu-v2/desktop-test.mjs --motion` 通过，11940 → 醒来 → 11829 → 泡澡 → 12081，50 帧过渡采样，两层对齐，布局 111×111。桌宠测试 75 通过，类型和构建通过。退出仍报 mutex lock failed，未重启在线预览。
- 下一步看单段内部循环和素材主体位置，图层对齐不保证身体轮廓一致。第三批仍未接入，先选少量日常片段对照。

- 2026-12-16 14:19 · 动画第一步 `265fb8d` 已构建。二代桌宠闲置小动作正常结束后，从其余待机片段中选一个；中断时沿用原姿势。未加计时器，未装入第三批。桌宠单测 74 通过，类型、格式和构建通过。未重启在线预览，未实看过渡。下一步在隔离预览观察连续两轮，先看重复与跳位，再决定是否补片。单段内部仍循环。

- 2026-12-16 14:18 · 本地分支 `feat/lulu-agentherd`，开发基线 `a73b1e5`。[T9、D、E 验收](lulu-t9-de.md)已归档。P5 仍有缺口，P6 未切换。微信明确拒绝修复见 `732d59f`。在线预览仍为 C2，复核一个监听实例、一个已完成任务、无待审批。未重启，后续修复和计划功能尚未加载。
- 动画沿用 GIF 抠图，不做模型。爱给网“噜噜”检索 44 页，60 条新增候选中选出 15 个透明 WebP，共 314 帧、29.8 秒。[第三批清单](lulu-assets/batch-03.json)含来源、文件名与时长。原 23 段在用，15 段仅供选片，尚未核实分发授权。原始交付位于本次 Codex 工作区 outputs 的 Lulu-03.zip 和 Lulu-03.html。
- 中断后先检查 `git status -sb` 与最新提交，保留两份规划文件的原有修改和 .idea。先查二代桌宠 `LuluFigure.tsx` 和 `lulu-clips.ts`，小步解决待机长时间重复。保持旧启动器和在线微信不变。

- 2026-12-16 12:57 · 交接基线为 `2e7fa88` 和 `a2b52db`。接手先读[主计划顶部](lulu-agentherd-migration.md)，再读[微信运行断点](lulu-weixin.md)。

- 2026-12-16 11:14：统一主管预览本地构建完成，按用户要求暂停，未重启旧进程。恢复位置见[主计划](lulu-agentherd-migration.md)及[微信断点](lulu-weixin.md)。此前 `20a10c5` 能力盘点、`26eea77` 真人写入验收、`018928e` 自然语言过渡版。

- 20:23 `6d15e2a`：保存微信验证证据与最小方案；主计划链接微信阶段文档。
- 20:25 `3d09d0f`：隔离本人单聊监听器落地。
- 20:35 DSH 复验：绑定在线轮询通过（游标推进 96 字节）、3 项离线测试通过、DeepSeek 最小探针 HTTP 200；真实“你好→我在”仍待本人发消息。已回写 `lulu-weixin.md` 与主计划第六轮。
- 20:37 `a54b5d7`：档案对齐；新增本页、更新微信状态、主计划第六轮，并标注历史与辅助档案。
- 20:40 `31b5913`：本分支 README 增加“第二代迁移（进行中）”和已确认保留范围。
- 20:40 `d9e9935` / [PR #13](https://github.com/fliu0068-cmyk/lulu/pull/13)：仅 README 的主页 PR，base `feat/lulu-personal-agent`；未包含功能代码或动图素材。功能分支 `feat/lulu-agentherd` 仍未推送。
