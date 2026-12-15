# 动态桌宠

2026-12-15 · 本轮只做「动态效果」。并行任务、记录面板、偏好学习等不在本轮范围，见文末「未做与接续」。

![动态桌宠的状态与收起后的样子](lulu-animation-states.png)

## 状态与触发

动作帧来自 `desktop/renderer/poses.png`：1254×1254 透明 RGBA，4×4 共 16 帧。状态选择沿用 [AgentHerd](https://github.com/zszz3/AgentHerd) `pet-state.ts` 的优先级，见 [第三方声明](../desktop/THIRD_PARTY_NOTICES.txt)。

| 状态 | 画面 | 何时进入 |
| --- | --- | --- |
| 待机 `resting` | 4×4 图集第 0 行：站立、歪头、眨眼 | 默认状态；醒来后 |
| 忙碌 `working` | 第 1 行：握拳、迈步 | 发送消息后到回复结束（包括思考、工具调用、Codex 委派等待）；`petMotion.start()` 触发 |
| 等你确认 `waiting` | 第 0 行：歪头、眨眼 | 有系统对话框等待你操作；或提醒到达后的 6 秒闪现 |
| 完成 `celebrate` | 第 2 行：合手、张臂、跳起 | 正常回复完成；GitHub 推荐到达；点击桌宠（850 ms） |
| 出错 `error` | 第 3 行：打哈欠、撇嘴、歪头 | 回复失败；用户主动停止生成（按你的选择保留） |
| 打盹 `sleeping` | 第 3 行：打哈欠、闭眼 | 10 分钟没有点击、按键或开始对话；任何交互会叫醒 |

优先级：`pending（等待确认） > flash（完成/出错/提醒） > working > sleeping > resting`。  
其中提醒的 `waiting` 与完成/出错同为 `flash`；等待确认的 `pending` 优先级最高，所以对话框开着时不会被完成/出错盖掉。实现见 `desktop/renderer/poses.js` 的 `moodOf`。

### 逐帧时长

帧号是 4×4 图集的行优先序号（0–15）。这组节奏保留 Codex 生成时的设定：

| 状态 | 帧与时长（毫秒） |
| --- | --- |
| `resting` | 0:1700, 2:120, 3:1200, 1:580, 0:960, 2:130 |
| `working` | 4:160, 5:180, 6:160, 7:180 |
| `waiting` | 1:450, 0:560, 2:130, 1:650 |
| `celebrate` | 8:200, 9:140, 10:330, 11:230 |
| `error` | 12:260, 13:650, 1:550 |
| `sleeping` | 12:600, 13:480, 14:1800, 15:2200, 14:1700, 15:1600 |

## 交互

- 启动后只显示桌宠，对话默认收起（`main.cjs` 加载后发送 `fold` 并用 `showInactive` 显示窗口）。
- 点击桌宠：开合对话，并播放一次开心跳跃（`petMotion.greet()`，850 ms）。键盘/程序触发也算点击。
- 拖动桌宠：只移动位置。拖动结束浏览器仍会补发一次 `click`，这里通过 `drag.moved` 过滤，不会跳、也不会开合对话。
- 右键：显示「退出噜噜」菜单。
- 系统开启「减弱动态效果」：改显示静态 `lulu.png`，状态照常切换但不逐帧播放。
- 提醒/确认框出现时，窗口收起也会亮起未读圆点；这是原有行为。

## 接线位置

| 文件 | 本轮内容 |
| --- | --- |
| `desktop/renderer/poses.png` | 透明 4×4 动作图集 |
| `desktop/renderer/poses.js` | `moodOf`、六组帧序列、逐帧计时、`start/finish/greet`；预留了 `onTask/tasks` 钩子给以后的后台任务 |
| `desktop/renderer/index.html` | 在 `index.js` 前加载 `poses.js` |
| `desktop/renderer/index.js` | 创建 `petMotion`；提交/结束/出错时调用；`fold` 事件；点击时开合并招呼；拖动不招呼 |
| `desktop/renderer/style.css` | `#pet.animated` 用 `background-position` 裁 4×4 图集；`lulu.png` 作静态回退 |
| `desktop/preload.cjs` | 暴露 `onFold`、`onWaiting` 两个事件 |
| `desktop/main.cjs` | 启动收起；用 `waiting.cjs` 包住所有 `showMessageBox/showOpenDialog`，对话框打开期间发 `waiting` |
| `desktop/waiting.cjs` | 统计同时打开的对话框，只在第一个打开时发 `true`、最后一个关闭时发 `false`；异常/中止也会复位 |
| `desktop/tests/waiting.cjs` | 等待计数的 Node 测试：重叠、异常、同步抛错、返回值 |
| `desktop/tests/pet.cjs` | 动态桌宠的离线 Electron 测试 |
| `desktop/tests/pet-static.cjs` | 减弱动态效果下的静态回退测试 |
| `desktop/package.json` | `npm test` 依次运行上述测试和原有 `renderer.cjs` |
| `desktop/README.md` | 使用与验证说明 |
| `docs/lulu-animation.md` | 本文档 |

`waiting` 覆盖的原生对话框：外部工具确认、委派 Codex（选项目/确认委派/Codex 权限确认）、删除对话、添加或拖入文档的确认、选择笔记目录（允许/移除）、选择文件。错误提示框 `showErrorBox` 不触发等待。

## 验证

在本机（macOS，Electron 45.7.0，Node 24）实际运行：

```sh
cd desktop
npm test
npm run smoke
```

- `node tests/waiting.cjs`：通过（重叠、异常、同步抛错、返回值）。
- `electron tests/renderer.cjs`：原有界面交互测试通过。
- `electron tests/pet.cjs`：通过。覆盖启动收起、展开、拖动不招呼、点击跳跃、等待确认、忙碌、完成、停止出错、失败出错、打盹、提醒闪现、折叠未读。
- `electron --force-prefers-reduced-motion tests/pet-static.cjs`：通过。
- `electron . --smoke`：通过（`Desktop ready, collapsed and reopened`）。
- 后端 Lulu 测试 `tests/test_lulu_*.py`：86 项通过（本轮未改 Python；只作回归）。
- 上述 Electron 测试都用临时 `userData`，未调用 DeepSeek，也未读写真实噜噜数据库。

在 DSH 的文件沙箱里 Electron 需要额外参数；本轮实际用过的等价命令是：

```sh
cd desktop
env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron --no-sandbox --disable-gpu tests/pet.cjs
env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron --no-sandbox --disable-gpu --force-prefers-reduced-motion tests/pet-static.cjs
```

正常桌面环境不需要这些参数。

## 本轮确认过的选择

- 点击桌宠保留开心跳跃；不改对话开合。
- 用户主动停止生成仍播放出错动画（与失败相同）。
- 原生确认/选择框打开时切到 `waiting`。
- 只把动态效果相关文件做本地提交（不推送）；其他未完成改动留在工作树，不提交。

## 未做与接续

- 没有独立的「思考 / 倾听 / 说话 / 走路」帧。当前 4×4 图集只有以上 16 帧，`thinking` 与工具执行共用 `working`。以后补素材时，扩展 `poses.png` 与 `poses.js` 的 `clips` 即可，不需要改状态优先级。
- 没有桌面自主走动、任务圆点、背景任务进度。`poses.js` 里 `onTask/tasks` 是给以后接入后台任务队列的钩子，目前 preload 未暴露，不会生效。
- 提醒和「等你确认」共用 `waiting` 画面；看不到独立角标。对话框本身是模态的，置顶显示，优先级足够。
- 仓库里另有此前未接线的改动：`desktop/jobs.mjs`、`desktop/renderer/library.js`、`desktop/renderer/library.css`、`src/mini_harness/lulu/preferences.py`、`tests/test_lulu_preferences.py`，以及 `desktop/codex.mjs` 的会话恢复改动。它们属于 AgentHerd 并行任务/记录/偏好方向，**本轮没有改动、也没有提交**。
- 工作树里未提交的不是丢失：可从 `git status` 看到；本轮提交只包含上表文件和本文件。
