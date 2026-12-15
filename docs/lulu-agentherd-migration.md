# 噜噜第二代实施交接计划

2026-12-15 · 方案三 · 迁移中。先读本节和末尾进度表，再按需查 P0–P6 的原始设计。下文未来式是验收要求，不代表已实现。

## 新对话从这里接手

微信阶段见 [最小方案和当前断点](lulu-weixin.md)，先查该页再接续。档案权威顺序和合并规则见 [档案总表](lulu-archive.md)。

> 请在本机 `~/Downloads/求职与项目/mini-harness` 的现有工作区继续，当前分支 `feat/lulu-agentherd`。先看 `git status -sb`、`git diff --stat`、`git ls-files --others --exclude-standard`，核对本节后从下方最新进展继续。不要从远端重新克隆、再次导入上游、清理未跟踪文件、切换到旧分支或直接重置。默认单 agent，按模块读代码和短日志，避免重复消耗长对话上下文。继续实施并按阶段本地提交，先通过验收，再切换正式入口。

### 最新进展（2026-12-15 第六轮 · 微信支线）

保存绑定和独立微信文字对话已提交，手机端 AI 回复待验。当前状态和复验方法统一见 [微信阶段方案](lulu-weixin.md)。

### 第五轮记录（2026-12-15）

分支 feat/lulu-agentherd，本地代码 d349e11，未推送。下一条复验命令为 `cd apps/agentherd && LULU_VECTOR_E2E=1 pnpm exec vitest run packages/host/test/embedder.test.ts`。正式 home 未创建，隔离测试宿主正常退出。启动器和个人数据未变。

- Node 直连 Hugging Face 和 hf-mirror 超时，curl 走环境代理可取得配置。魔搭直连可用，不能单凭超时判定网关故障。已优先从魔搭取同一 Xenova 模型，核对原始权重 SHA-256 与三个 JSON 的 Git blob，四文件按 SHA-256 校验后落盘。保留两条后备路径。Electron 测试目录首次加载 4593 ms，重启 72 ms。
- 检查通过，默认全量 2356 通过、8 跳过，另开真实向量测试 2 通过。隔离数据库、三条手工笔记及示例问句、真实 MemoryWorker 和 turnMemory，重开库后禁用 fetch，关键词无命中，示例向量命中正确记录。该用例不验证自动提取、纠正、遗忘，T5 仍需完整验收。系统通知仍待查。
- 讨论方向（尚未实施）：用可暂停的长期目标记录进度和下一步，信箱复用定时调度，个人偏好控制打扰频率和语气。优先验证电脑桌宠和手机同时使用时审批只生效一次，再扩展到企业微信或钉钉。

### 第四轮记录（2026-12-15）

分支 feat/lulu-agentherd，代码 0165c0b，交接提交见 git log -1。保留上游界面布局，使用噜噜头像、菜单、窗口标题、卡片、主助手自我介绍和 macOS 打包名称。关于页保留上游署名。内部协议、既有历史和旧入口未改。macOS 安装包尚未构建验收。

- 桌面构建、pnpm check、177 文件 2355 测试通过，7 跳过。真实桌宠中问名字返回「噜噜」，聊天头、窗口标题、重启续做问题和旧审批失效均检查通过。两次付费联调各 10 次请求。临时目录已隔离，未启动正式 home，未推送。
- 复现 Electron 子进程丢失空 Git 配置值，已修复。桌面测试加入空值回归，文档创建和两次重启通过，继承终端环境直接启动也能建立 docs/.git。下一步从仓库根运行 `node scripts/lulu-v2/desktop-test.mjs`。系统通知 UNErrorDomain 1、向量下载失败仍在，后续核查安装包和通知权限，测试有缓存时的语义检索。其余验收沿用第三轮记录。

### 第三轮记录（2026-12-15）

分支 `feat/lulu-agentherd`，代码最新提交 c8feb13，文档提交见 git log -1。前两轮提交 f085751、82cab28、5859c49、e0fb56f 已保留。未推送，未跟踪的 .idea/ 保留。旧入口未切换，~/.lulu-v2 未创建。隔离测试目录已清理，复查无测试 Electron 残留。下一步先在 macOS 图形会话从仓库根运行 `node scripts/lulu-v2/desktop-test.mjs`，核查系统通知和打包环境，再补 P5 缺口。

- Electron 44.7.0 在本轮可用的图形环境正常启动。上轮 _RegisterApplication SIGABRT 未复现，未修改启动安全设置。独立 lulu-window.cjs 和三个曾失败的窗口测试均通过。仍偶见 sandbox_extension_issue_file 警告。测试进程取消大小写 HTTP_PROXY、HTTPS_PROXY、ALL_PROXY 后，pnpm check 通过，pnpm test --maxWorkers=4 共 177 文件、2355 通过、7 跳过、0 失败（/tmp/lu-desktop-all.log）。
- c8feb13 新增桌面集成测试。先在 apps/agentherd 执行 pnpm --filter @agentherd/desktop build。从仓库根执行上述命令，不配置聊天模型，验证可启动、桌宠发消息获反馈、文档创建和两次重开。未配置模型时无主管历史，首次加载向量模型可能访问网络。追加 --live 使用真实 DeepSeek Flash 和 Pi，产生费用，每次运行 1 次探针加最多 10 次模型转发，计数跨桌面重启。测试从 Electron 加载构建的主进程、真实 preload 和桌宠，以 DOM 事件点击和输入，真实 utility process、API 和 MCP，付费模式仅在宿主入口加临时请求限额。尚未验证 Finder 和安装包。
- T1/T7/T9 真实联调三次分别计 10、9、10 次请求。前两次将新续做询问误判为过期审批，复核后明确校验问题、选项、不同目标和原卡失效。最后一轮（/tmp/lugui-final.log）聊天、Pi 写入拒绝、草稿保持、旧卡重按失效均通过。两次重启本机身份、原消息与测试文档保留，任务总数仍为 1，未自动执行，临时 Git 目录干净。三个宿主退出码均为 0，herd.sock 和 mcp.sock 均清理。此轮没有在真实桌面批准写入。
- 2a208d1 修复无索引向量时仍等待查询嵌入的冷启动问题。测试中向量模型下载失败时使用关键词，未验向量检索。系统通知曾报 UNErrorDomain 1，桌宠内审批正常。系统通知、休眠、真实输入法、正式回退、生产预算仍需验证。

### 历史快照和数据位置

- 旧版分支 `feat/lulu-personal-agent`，迁移前业务代码 `6c79432`。旧数据只备份，不导入。备份 `~/lulu-v1-3ooyvuej`，已复核 SHA256SUMS、SQLite integrity_check 与表行数。快照有 lulu.db、位置文件和 SQLite 伴随文件，当时无 codex-jobs.json。不要提交备份。旧版仍在用，切换前需再做一次最新备份。
- 检查时旧版 Electron PID 79875、Python PID 79883，仍指向原 `desktop/` 和 `~/Library/Application Support/MiniHarness-Lulu/`。PID 仅供定位，不可按旧 PID 杀进程。正式 `~/.lulu-v2` 尚不存在，未切换启动器。所有新版实测使用隔离目录。不要用 `~/.agentherd`，不要把临时测试配置搬到正式目录。
- 上游树哈希已比对，均为 `f64f2a9f2ba2238fe68abd9b7d78e49cc92979e7`。本机 Node 24.22.0、实际 pnpm 11.25.0（声明为 11.18.0）。冻结锁文件安装、原版 check、build 和 fetch-agents 已通过，Pi 1.5.0 与 Codex ACP 2.5.0 已下载。原版全量测试 2343 通过、7 跳过、1 失败，首次并行下载 Electron 时动态库加载失败，单跑 pet-dock-controls 通过。本轮全量结果见上。
- 原版隔离窗口启动成功，但日志曾报 Git 缺 GIT_CONFIG_VALUE_0，文档目录初始化失败。核查 Finder 与终端启动差异，验证文档功能再关闭此项。日志位置由 /tmp/lulu-base-home 指向。下述 /tmp 日志可能随重启消失，缺失时用测试复验，不要依赖临时目录里的源码。

### 实测证据和仍有风险的地方

1. **T1 本地渠道。** 未改上游时无绑定，改后 fresh home 自动建立本机身份、connected=true，petSay 可往返。47 项 host 相关测试通过（/tmp/lu-testlocal2.log）。渠道 agent 因额度中断。dev-bridge 原先缺 setupLocal，已补，交接时重跑桌面 typecheck 通过（/tmp/lulu-hand-type.log）。还需完整重启与可选飞书路径回归。
2. **T2 与 T7 真实 DeepSeek Flash + Pi。** 临时 Git 项目里只读检查未改文件，原任务继续修改只动 add.js，独立 node test.js 通过，含配置探针共 16 次请求（/tmp/lu-live.log）。另一次显式切 observe，拒绝写入、旧卡片再次点击失效，工作区无变化，共 9 次（/tmp/lu-live-deny.log）。这是 runHost 级验证，不等于正式桌面全链路。没有验证新版 Codex 实际执行。
3. **重要缺口。** 首次本地绑定已默认 observe，显式 assist 保持不变。新建 Host 连续两次重启验证身份和模式，另测模拟可选渠道切换、重启和恢复本地身份。桌面进程联调见第三轮，真实飞书待验。model-live 在临时加法项目先断言默认 observe，仅非拒绝路径显式切 assist，脚本仅做语法检查，未重跑付费调用。不能据一次拒绝测试声称所有内置操作都拦截。模型脚本仅对实测限制 1 次配置探针加最多 29 次调用，生产没有跨主管、Pi、重试的统一 30 次硬上限。正式放行前处理或明确限制未受控的自主运行。
4. **T3 部分通过。** 本地模式已接 requireOriginalSession。进入 prompt 后出错不换模型重发，恢复不到原会话不新建。5 个测试文件共 57 项通过（/tmp/lulu-safety.log）。使用模拟 ACP 子进程退出时写计数文件，另测重启后拒绝替代会话。本轮已串成同一模拟 ACP 用例，重开磁盘数据库、拒绝替代会话后计数仍为 1。检查失败提示和启动前回退是否符合预期。
5. **P4、T9 部分通过。** 已接入噜噜渲染、独立 userData 和单实例。桌宠 73 项测试及真实 Electron 窗口配合模拟 host 的开合、拖动、双任务、审批、边缘操作通过（/tmp/lulu-pet-vitest.log、/tmp/lulu-pet-window.log）。第三轮已联调真实 host 和重启，尚需检查原素材依赖、休眠、输入法和回退。勿删旧 desktop/renderer/poses。
6. **尚无新版验收结论。** T4 并发冲突、T5 记忆重启与纠正、T6 长上下文拒绝保留、T8 文档/短提醒/订阅/笔记、T7 连接器掉线与 T9 正式回退均需补证。旧版 346 项 Python 测试和旧版演示不可当作新版结果。

### 接手后的执行顺序

> 当前优先：按 [lulu-weixin.md](lulu-weixin.md) 完成微信第 1 步简单测试和第 2 步文字对话。微信稳定后，再按以下主干顺序收尾。

1. 先核查系统通知，再核对生产请求预算，补 P5 剩余项目。保留旧入口和旧数据。

2. 下面从仓库根目录执行离线检查。先跑受影响模块，集成稳定后再跑一次完整 check/test。保留失败日志，别反复打印全部结果。

```sh
git status -sb
git diff --check
cd apps/agentherd
pnpm --filter @agentherd/desktop typecheck
pnpm exec vitest run packages/host/test/local-channel.test.ts packages/host/test/pet.test.ts packages/core/test/e2e/model.e2e.test.ts packages/core/test/e2e/persist.e2e.test.ts
pnpm --filter @agentherd/desktop build
(cd apps/desktop && pnpm exec electron test/lulu-window.cjs)
```

3. 仅在相关改动后，从仓库根按需运行 `node scripts/lulu-v2/model-live.mjs --live` 或追加 `--deny`。会产生费用。先检查脚本在新默认 observe 下如何处理允许与拒绝，禁止无界重试或对真实项目自动授权。
4. 用独立短路径、权限 700 的空白目录跑完整 T1–T9。模型配置脚本 `node scripts/lulu-v2/model-setup.mjs <空白目录>` 复用原项目已配置的 DeepSeek 凭据，只应在该目录首次启动前执行，不覆盖已有文件。不要打印密钥或复制旧聊天。确认主管与执行器都可用，再为正式 home 单独配置。
5. 通过 P6 门槛后切换启动器、演练回退、更新 README 和第三方署名。未验证能力保留旧实现，不并行运行两套定时服务。素材授权未解决前不推送含图历史。每次交接更新本节和末尾进度表。

## 一、已确认的产品决策

- 在原仓库内引入 [AgentHerd](https://github.com/zszz3/AgentHerd) 完整工程。保留 Mini Harness 的 Git 历史。旧实现可在替代路径验证后逐块删除。无须另开 GitHub Fork。
- 首版让用户双击打开噜噜，直接聊天、查看任务、处理授权、收起后继续工作。主界面是桌宠，对配置和管理复用上游窗口。无需绑定飞书，仍保留可选的飞书接入。
- 第一目标是跑通上游原生路径。如果 DeepSeek 需要额外适配，先用已配置可用的上游模型与执行器，不阻塞其它工作。不要假设有免费默认模型或已登录 Codex 就等于已配置主管。
- 旧聊天、记忆、提醒、订阅、任务、偏好仅备份。新版不导入、不索引、不恢复旧 ACP 会话，不从旧数据库推断新用户偏好。已有模型凭据与业务数据分开处理。
- 继续考虑两个可讲清的工程问题。一是长任务中断后如何查明状态、避免重复执行。二是如何让助手带着相关记忆继续工作。优先用上游已有实现，记录实际不足、修改及验证。不要把上游能力记作自研。
- 不再要求保留 Python、LangChain 或 LangGraph 在新桌宠主链路中的位置。原有代码维护 CLI 和网页工作台独立存在，本轮不整体删除。

**首个验收场景**　打开噜噜，说“帮我看看这个临时项目为什么加法测试失败，先别改”。得到带依据的回答，再说“修好它，跑一下测试”。能在桌宠处理审批、切去聊别的、回来查看结果、继续追问。独立运行测试。另开一个空白测试目录，拒绝一次写入，文件应保持原样。此场景用于验收，不得做成固定流程、关键词分支或演示专用工具。

## 二、三方评审结论与取舍

源码基线为 `zszz3/AgentHerd@7242bfa1663f64c3e7e61bad57c9da2d5f507d24`，本机缓存 `/tmp/AgentHerd`。以下路径相对上游根目录。源码评审没有证明上游在本机可用。

| 调查 | 查到的事实 | 决策 |
|---|---|---|
| 工程与交付 | 上游用 pnpm 多包工作区。桌面从相对路径启动 host，打包后路径又不同 | 保留工作区、锁文件、相对目录及打包脚本。先本地源码运行，再切换启动器 |
| 模型与渠道 | 引导可以跳过扫码，但 `packages/host/src/host.ts` 的 `restartHerd()` 在缺少 channel 时直接返回。生产工厂默认创建 FeishuChannel | 本地渠道是第一个功能改动。只隐藏引导不算完成。保留原扫码工厂 |
| 界面与数据 | 上游是 React 桌宠和图集，旧版是 23 个透明 WebP。上游历史由自己的日志构建，旧版是多会话 SQLite | 沿用上游对话、卡片和 IPC，只在形象渲染处适配。放弃数据转换方案，避免重复提醒和误恢复 |

### 复用边界

| 主责模块 | 直接沿用 | 噜噜需要补的最小部分 |
|---|---|---|
| 桌面、主进程 | `apps/desktop/src/main/{index,host-process,pet-window}.ts` | 名称、应用 ID、独立配置目录、默认打开桌宠、原启动器 |
| 消息 | `packages/host/src/{host,pet,run}.ts`、`packages/protocol/src/index.ts` | 本机用户绑定、消息引用、审批回传、引导分支 |
| 主助手 | `packages/herder/src/{herder,models,agent-models}.ts`、`packages/herder-loop` | 模型服务选择、自然中文、准确说明可用能力 |
| 工具和执行 | `packages/core/src/{tool-catalog,mcp-gateway,task-runner,tasks,task-report}.ts`、`packages/acp-client`、`packages/pi-acp` | 验证本地授权和结果投递。只对复现的问题打补丁 |
| 记忆与上下文 | `packages/herder/src/{memory,memory-jobs}.ts`、`packages/context-kernel` | 验证跨重启、纠正、遗忘和引用来源，保留实际可用的控制入口 |
| 桌宠 | `apps/desktop/src/renderer/src/pet/` | 用原有噜噜素材和动作衔接。保留上游窗口、拖动、输入、任务卡片 |

建议先阅读上游 `docs/spec/02-architecture.md`、`04-herder.md`、`05-channels.md`、`09-agent-tools.md` 和 ADR 0041、0070、0109、0110、0113、0117。重要接口以固定提交的源码为准。

## 三、实施顺序

### P0　保护旧版，建立独立的工作分支

1. 记录 `git status -sb`、`git log -5 --oneline`、当前提交和本地领先提交。确认没有其它 agent 正在同时改旧桌面。同一仓库新建 `feat/lulu-agentherd`，已存在就核对后续用。不要重写旧提交。
2. 列出旧任务是否仍在执行。活跃写操作先等结束或确认状态，不强杀。切换前正常退出旧桌宠，避免两套通知、快捷键或调度器同时运行。旧版可保持可用直到需要切换。
3. 源目录 `~/Library/Application Support/MiniHarness-Lulu/`。在仓库外按日期创建仅当前用户可读的备份目录。用 SQLite backup API 备份 `lulu.db`，处理 WAL，避免只复制主文件。单独备份存在的 `codex-jobs.json`、`position.json` 和用户自建配置，列出缺失项。不要将密钥、浏览器缓存或用户消息写入 Git、日志和测试。
4. 对副本运行 `PRAGMA integrity_check`，比较会话、消息、记忆、提醒和任务数量，校验 JSON 可解析，记录备份文件校验和。若 P0 后继续使用旧版，正式切换前补一份最新快照。保留源目录，不清空。
5. 记录旧版启动方式 `./启动噜噜.command`、`scripts/lulu-mac/噜噜.app`，回退时从基线取回启动脚本和对应代码，不能让旧版打开新库。

**完成证据**　有基线提交、仓库外备份路径、校验结果和回退步骤。检查失败不删旧入口，可并行做隔离构建。

### P1　原样引入并验证上游

建议放在 `apps/agentherd/`。以 subtree 维护来源，不做嵌套 Git 仓库。先检查 `git remote get-url origin`、上游 SHA 和目录是否存在。若本地缓存缺失，用官方地址克隆到独立临时目录。下列命令只用于首次引入，不能在已有目录上重跑。

```sh
UPSTREAM=/tmp/AgentHerd
REV=7242bfa1663f64c3e7e61bad57c9da2d5f507d24
git -C "$UPSTREAM" remote get-url origin
git -C "$UPSTREAM" rev-parse HEAD
git -C "$UPSTREAM" cat-file -e "$REV^{commit}"
git subtree add --prefix=apps/agentherd "$UPSTREAM" "$REV" --squash
git rev-parse HEAD:apps/agentherd
git -C "$UPSTREAM" rev-parse "$REV^{tree}"
```

最后两条的树哈希应相同。导入提交保持纯净。后续在项目文档记录来源、固定版本、差异清单和升级方法。升级先在缓存 fetch、审查新旧差异，再以已核实的提交执行 subtree 更新，重新跑验收。若环境缺少 subtree，可用固定提交的 git archive 导入并核对目录清单，记录方法，不混用更新策略。

```sh
cd apps/agentherd
node --version
pnpm --version
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm --filter @agentherd/desktop build
pnpm --filter @agentherd/desktop fetch-agents
export AGENTHERD_HOME="$(mktemp -d /tmp/lulu.XXXXXX)"
pnpm --filter @agentherd/desktop start
```

- Node 要求至少 22.18，pnpm 按根 package.json 锁定 11.18.0。先审核安装脚本。分开记录依赖、类型检查、测试、构建、执行器下载与启动结果。不要把缺下载或网络问题归因于产品逻辑。不要在用户现有 Electron 配置下启动未隔离的上游。首次运行前用独立 Electron profile 或先完成下条隔离补丁。
- `AGENTHERD_HOME` 隔离 host 文件、数据库和 socket，不能代替 Electron 的 `userData`。在 app ready 前设置独立 userData，核对 app ID、单实例、快捷键、托盘和通知名称。测试 home 用短路径，正式版建议 `~/.lulu-v2`，核对 `run/herd.sock`、MCP socket 长度和权限。不使用已有 `~/.agentherd`。从 Finder 与命令行进入同一正式目录，测试不指向正式目录。
- 先记录未改上游的实际启动状态，确认未绑定时能走到哪一步。验证安装不修改其他 Agent 的配置，不批量导入发现的凭据，不向用户的真实联系人发测试消息。
- 保留根 LICENSE、`packages/{context-kernel,herder-loop}/LICENSE` 及 UPSTREAM.md、来源说明和素材 NOTICE。按 context-kernel 条款在产品文档或关于页显著注明使用 [acp-kernel](https://github.com/ranxianglei/acp-kernel) 和相关 [billion-context](https://github.com/ranxianglei/billion-context)。上游桌宠素材另有非商业限制，旧噜噜素材公开分发权限也未确认。完整导入先限本机。公开前审查整个待推送历史，不能只在最新提交删图。必要时另建可发布的代码导入提交和本地素材包，保留原分支历史，勿强推。

**完成证据**　纯导入提交、树哈希、版本、构建日志、启动截图、实际数据路径或明确阻塞项。不要用上游测试数量替代噜噜验收。

### P2　无飞书的本地对话和审批

1. 沿 `apps/desktop/src/main/host-process.ts → packages/host/src/run.ts → host.ts restartHerd → PetFeed.wrap` 跟踪。用一个本地集成测试复现未绑定渠道无法处理消息。不要仅让 FirstRun 按钮可点。
2. 查当前版本是否已有可直接使用的本地 Channel。有则复用。否则仅增加一个实现 `Channel` 的本地适配器，参考 `packages/channel-fake` 的接口测试，不把测试桩作为生产通道。为本机实例持久化稳定的 channelId 和 ownerId，独立于飞书凭据，不接受任意网络来源声明自己是所有者。
3. 实现 setup/start/stop/send/update/pin，能力声明只包含真实支持项。send 返回唯一 MessageRef，同一去重键重发不重复展示。update 更新原消息。没有实现的能力不对外宣称。沿用 `pet.ts` 的 say、press、卡片状态与历史，不再写一套本地聊天数据库。
4. 在 `restartHerd` 装配阶段按 binding 选本地渠道或原有飞书渠道。保留 `setupFeishu()` 对原工厂的调用。检查所有 `config.channel`、`bound` 分支及依赖飞书 appId 的能力。不伪造飞书 token。上游单绑定模式先提供显式切换，不承诺双通道同时在线。
5. `apps/desktop/src/renderer/src/firstrun/FirstRun.tsx` 首选“仅在这台电脑使用”，可选连接飞书。重启继续使用上一次选择。未配模型时给出明确入口，不假装已就绪。确保 pet.on 按产品默认启用。
6. 先用本地假执行器验证消息往返、重复点击、过期卡片、非本人事件和重启，再用 P3 的真实模型复查。审批只能作用于当前任务当前轮。拒绝、超时、结果未知不自动授权或重新写入。

**完成证据**　全新目录不扫码能启动主管；桌宠能收发消息、显示审批和结果；重复按按钮只处理一次；关闭再打开没有重复消息。飞书路径至少通过原回归，无真实账号实测需注明。

### P3　模型、执行器与工具

- **先确认角色。** 主助手负责聊天和委派。执行器负责实际项目任务。上游 `host.ts:herderFactory → packages/herder/src/models.ts:herderFromSettings → herder.ts → herder-loop` 已有模型服务接入。优先用可用原生服务验证，先走内置 Pi。DeepSeek 若直接可用就直接选用。若模型目录、协议或账号暂不兼容，记录错误后用已有可用服务继续，不添加另一套模型循环。
- **DeepSeek。** 查看所选版本的模型列表及 `packages/cli/src/models.ts`，按账户实际支持的模型 ID 调用 `model test`，再 `model use herder`。上游示例 ID 不能视为已验证。通过上游 UI、标准输入或已有安全环境配置密钥，不在命令参数、仓库或文档中留值。不要假设旧 Python 的 .env 会被读取。实测普通回复、工具调用后的第二轮、中文长消息和停止。
- **执行。** `agent-models.ts:codexCanRun` 区分协议。内置 DeepSeek 通常交 Pi，不能直接塞给要求 Responses 接口的 Codex。Codex 作为独立路径验证，不强绑旧版硬编码模型。验证所需运行时和模型服务齐备后，再跑真实项目。测试限制在临时 Git 目录，单个自主任务保留 30 次模型请求上限，先查上游是否覆盖嵌套调用，不能证明时只做有明确停止条件的短任务并记录限制。
- **网络。** 旧版有一次真实委派成功，一次建立会话后失败且恢复返回 `-32603`。本机终端与 Finder 代理环境曾不同，这只是线索。比较两种启动路径的连通性、模型服务测试、执行器启动和恢复。只记录代理是否存在、错误分类和耗时，不复制全部环境和令牌，不把旧端口写成默认值。
- **工具。** 沿用上游 tool_search / tool_show / tool_call、MCP Gateway 和任务令牌。以一个本地只读工具和一个可拒绝的临时写工具验证。核对主助手和被委派任务可用工具范围、授权回传、过期令牌拒绝。旧版是外接 stdio MCP 客户端，网关向任务提供工具是另一方向。先列实际缺口，再决定是否保留客户端适配器。
- **边界。** 核对上游首次失败换模型的逻辑。在可能已写入、尚无回执时，不自动换执行器重发。审批并不天然覆盖执行器所有内置工具；分别测试文件读取、写入、执行命令，明确哪些由执行器约束。无法确保只读时用隔离副本，不能宣传全量逐步审批。

**完成证据**　真实聊天、真实工具、一次任务的初次委派与原会话追问。核对任务 ID、会话 ID、文件差异、独立测试结果。失败要分开记网络、登录、模型协议、执行器、审批、任务恢复。没有拿到结果只能显示未确认。

### P4　用噜噜接管上游桌宠

路径均相对 `apps/desktop/src/renderer/src/pet/`。复用 Pet.tsx、PetConversation.tsx、PetCards.tsx、pet-state.ts、pet-play.ts 和主进程 pet-window.ts。先用上游原生形象验证状态机，随后只替换形象绘制和必要的点击区域。PetPicture.tsx 用于聊天图片，别误改。

- `sprite.ts` 使用 8 列 10 行图集，单帧 192×208。旧版 `desktop/renderer/poses/animations.js` 是 23 个 192×192 透明 WebP 的清单，不能直接替换图集。给 figures.ts 增加独立的噜噜渲染分支，核对 grip-hits.ts、头像裁剪、缩放与透明区点击。只保留一份原始资源，移除旧目录前切断运行时引用。
- 复用旧 `desktop/renderer/poses.js` 的有效策略。一个待机周期保持同一造型，下一段加载完再切，过渡可从 140–195 ms 起试。短点击在当前造型轻弹，不换装。忙碌期间等审批，回来后继续之前的动作。多个任务和聊天交叠时，全部结束后再反馈一次。取消不庆祝，失败不显示成功。减少动态效果时用静态图。
- 默认收起对话。点击打开，拖动不误触，审批和追问在同一入口。优先使用上游已有的散步、互动和通知设置，避免两套定时器。对话中直接问进度、追问和取消，能从任务回复回到具体任务。不要强制用户填方法、选步骤或做重复确认。
- 区分“已排队、执行中、等待授权、已回复、独立检查通过、结果未知”。只显示有依据的状态。用户正在打字时，进度更新不抢焦点、不丢草稿。真实桌面检查折叠、拖动、睡眠唤醒、屏幕边缘、输入法和字体。对比一次完整录屏，单张截图不能证明动作流畅。

### P5　功能对照与两条工程验收线

每项填写“上游原生可用 / 小改后可用 / 暂缺 / 已决定退役”，并附命令、测试或录像。第一轮先跑最关键的案例，不做大规模刷分。

| 编号 | 操作 | 通过条件 |
|---|---|---|
| T1 本地启动 | 干净目录首次启动，两次重开，不配置飞书 | 本机身份稳定，能聊天，审批卡能回传，旧数据不出现 |
| T2 真实委派 | 临时仓库的加法例子，先只读、再修复、再追问 | 初次委派一次，状态查询不重复执行；检查 diff，独立运行测试；原任务追问能解释上轮修改 |
| T3 不确定结果 | 对临时计数文件写入一次后，在回执前断开执行器，再重启 | 文件计数保持 1。明确提示需要核实，无自动重放。无法恢复时不暗中新建任务 |
| T4 任务隔离 | 两个独立目录并行，另测同目录与父子目录；点击过期批准 | 故障互不影响，冲突写有隔离或排队；旧审批不能作用于新一轮。记录实际并发能力 |
| T5 记忆 | 在新版测试目录手工建立一条复习代号，追加 15 条干扰信息，另一段会话写文件名。重启后询问两者 | 能找回相关事实，区分来源。不把干扰项当指令。更正和忘记后，明确检查长期记忆与原聊天各自的行为 |
| T6 长上下文 | 多轮工具输出中保留一次拒绝和一条关键失败记录，继续追问 | 仍能指出失败、尊重拒绝、查看必要原文；记录实际保留机制。不能只据模型回答推断架构有效 |
| T7 权限 | 拒绝一次写入，重按同一卡片，故意让一个连接器离线 | 无未授权写入，无重复审批副作用，本地聊天仍可使用 |
| T8 日常使用 | 拖入测试 PDF 查询并定位原文；设置短提醒，折叠后触发；检查 GitHub 订阅与笔记搜索 | 记录旧能力哪些保留、哪些需要适配。临时提醒不写入正式账号。无需真实对外发消息 |
| T9 体验与切换 | 真实桌面开合、任务重叠、退出重开，再演练回退 | 无双桌宠、双提醒、残留宿主和重复任务，旧数据备份可打开 |

T3、T4、T6 可用可控的假执行器注入故障，T2 至少跑一次真实执行器。T5 用全新测试数据，不导入个人资料。记录结果时注明模型、执行器、上游版本、启动方式、是否模拟、失败点和复验方法。有问题先重现，再写最小回归，再改代码。未做成对实验时不写提升百分比。

### P6　切换、删除与回退

1. 保留一个可直接启动的新版入口，确认 Finder 不依赖终端当前目录或临时环境变量。固定正式 home。源码模式和打包模式分别记录，禁止把开发预览当安装包。原 `启动噜噜.command` 最后再切换。
2. 首次默认切换前要求 T1、T2、T3、T7、T9 有实际证据。T4–T6 和 T8 存在缺口时写清影响，保留相应旧功能的可回退代码和数据。先让用户用新版，避免早删导致无处核对。
3. 对照下表用 `git grep` 查调用者、启动器、CI、测试与打包清单。只删除无引用且已替代的代码。删除单独提交，不能把导入、改造和删除揉在一起。

| 原仓库路径 | 退役前提 |
|---|---|
| `desktop/main.cjs`、`preload.cjs`、原生 HTML | 新版桌宠、审批、任务、启动器已接管。资源已迁出，保留必要回归用例 |
| `desktop/jobs.mjs`、`codex.mjs`、`task-chat.cjs` | 新版真实委派、追问、拒绝、故障恢复已验证；确认无第二套后台执行 |
| `src/mini_harness/lulu/{brain,service,task_chat}.py` | 新版主助手、工具调用和桌面通信可用，旧启动项不再调用 |
| `catalog,documents,conversations,preferences,schedule,digest,github_public` | 逐项查 T5、T8。若上游缺必要能力，先复用对应独立模块或做窄适配，避免继续运行整个旧服务 |
| 旧 Python harness、CLI、工作台、历史实验记录 | 暂留。不能因为新桌宠不依赖就误删其他产品的代码 |

4. **回退**　先停新版 Electron、host 和执行器，核对无新任务写入。保留新版 home 以便排查。从基线或回退提交恢复旧入口，指向原用户目录。仅在原目录损坏时用备份还原到独立路径验证。恢复旧调度前查看逾期提醒，避免重复通知。禁止用全仓库硬重置覆盖用户改动。
5. **交付**　更新根 README、桌面使用说明、架构演进记录、第三方声明和启动方式。注明上游贡献、本地改造、已实测能力、已知缺口、费用与用户数据位置。上游测试和自有回归分开报告。检查 CI 不会将嵌套工程误当旧 Python 项目收集，也不要维护两套默认桌面构建。

## 四、给后续多 agent 的分工

| 负责人 | 写入范围与交付 | 合并顺序 |
|---|---|---|
| 主 agent | 分支、备份、导入、验收矩阵、启动器、最终删除和提交审查 | 先完成 P0、P1。锁文件和跨模块协议变更由主 agent 统一协调 |
| A 渠道 | host、协议边界、绑定、FirstRun、审批回传、无飞书集成测试 | P1 后开工，先交付本地消息闭环；保留原飞书工厂 |
| B 模型与执行 | 原生模型配置、Pi/ACP、MCP Gateway、权限与中断注入测试 | P1 后独立验模型和执行器。与 A 协商 host 接口，由 A 写 host.ts |
| C 桌宠与体验 | pet 目录、形象适配、交互与真实窗口测试 | P1 后先做渲染验证，A 完成后接真实状态。不要另起调度器 |

交叉审查安排为 A 检查 C 的确认卡重复点击，B 检查 A 的身份和重启，C 从用户角度复核 B 的任务失败提示。主 agent 全程核对范围、合并冲突及实际证据。若发现上游已有实现，先删计划中的重复工作。争议记录“现象、可选路径、取舍、复验结果”，不靠投票决定。

### 进度记录模板

| 阶段 | 状态 | 提交 / 证据 | 下一步 |
|---|---|---|---|
| 源码评审 | 完成 | 上游 7242bfa，旧版 6c79432；仅静态检查 | P0 |
| P0 保护旧版 | 首次完成 | 70aba1f，备份已校验 | 切换前再备份 |
| P1 引入与构建 | 已导入，基线验证完成 | e0a66ee、c1397c1，失败单测复跑通过 | 集成后全量复验 |
| P2 本地渠道 | 已提交 | f085751，observe、两次 Host 重启、模拟渠道往返通过 | 桌面重启通过，真实飞书待验 |
| P3 模型与执行 | 已提交，原 Pi 实测通过 | T2 与拒绝实测，16 + 9 次请求 | 生产预算、桌面批准写入、独立 Codex 路径 |
| P4 桌宠 | 5859c49 已提交 | c8feb13 真实窗口、host、Pi 拒绝和两次重启通过 | 系统通知、休眠、输入法、回退 |
| P5 验收 | 部分完成 | T1/T2/T3/T7/T9 有阶段证据，详见顶部 | 补齐未验项，单独报告失败 |
| P6 切换与清理 | 未开始 | 旧入口保留，新版正式目录未创建 | 满足门槛后再切换 |
| 微信第 1 步 | 已提交，待真实往返 | 3d09d0f；绑定在线、游标推进 96 字节、3 项离线测试通过 | 先做“你好→我在”与停止/重启，再做第 2 步文字对话 |

每次交接附上当前分支、最新提交、正在运行的进程、数据目录、已验证和未验证事项、下一步第一条命令。任何尚未排除的外部副作用都单独写明。不要把本计划视为已完成的产品说明。

### 2026-12-15 T5 本地记忆阶段验证

- 用户暂缓手机配合测试。微信首轮已确认，进度见 [微信方案](lulu-weixin.md)。本次未重启微信监听，未接入真实微信记忆。
- 复用 Store 和 turnMemory。向量无命中时，支持按 4 至 32 个字母、汉字或数字组成的完整笔记标签检索，例如“我的复习代号是什么？”匹配“复习代号：青松”。只处理有限问法，不保证同义词召回。
- 临时 SQLite 测试使用两个合成来源、15 条干扰笔记、两次重新打开数据库。已检查来源字段、更正后的新 ID、删除后不召回、原聊天仍保留。未验证真实双端、进程重启、模型执行或物理擦除。
- 在 apps/agentherd 运行 node_modules/.bin/vitest run packages/herder/test/lulu-recall.test.ts 可复验。主管全套默认环境两项模型代理测试失败，仅对测试进程移除大小写 HTTP_PROXY、HTTPS_PROXY、ALL_PROXY 后 373 通过、2 跳过。类型检查通过。
- 后续优先验证合成渠道间显式共享与私有笔记隔离，再做长期目标的暂停、恢复与重复提醒去重。跳过依赖手机的验收。
