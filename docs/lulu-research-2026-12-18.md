> 历史档案。调研时的源码链接固定在 f1d15db。独立主管方案已由共享 Host 取代。[架构演进](lulu-architecture.md) · [使用指南](README.md)

# Lulu 架构调研｜独立运行、多 Agent 调度与持续交付

2026-12-18 · 规划讨论材料 · 未决策、未实施

## 调研结论

产品方向是让 Lulu 成为可以使用 AgentHerd（AH）的私人助手。微信保留自然交流，电脑端保留深入管理项目的能力。用户可以交代目标、指定执行器，也可以在需要时亲自接管会话。

微信端已经接近这一方向。DeepSeek Flash 主管能直接使用工具，也能通过微信任务接口调用 Herd，无须每次再由桌面 Herder 理解一遍需求。建议保留现有架构，先解决三个问题。

1. AH 或某个执行器离线时，不依赖它的请求能否照常处理？
2. 手机上说“接着做”时，能否准确接入原项目、原执行器和原会话？
3. 执行器结束、进程重启或发送结果不明时，谁继续负责用户的原始目标？

本次调研采用三路独立检索和主线程交叉核对。优先使用项目源码、已合并 PR、开发者本人分享、工程复盘和带复现步骤的故障报告。用户报告只说明特定环境中观察到的现象，不能证明 Lulu 曾经出现的问题具有相同根因。以下本机情况均为调研时的工作区快照。

## 一、让 Lulu 独立运行

### 外部经验

- [Home Assistant 集成故障处理](https://contributors.home-assistant.io/core/integrations/setup-failures/) 将临时离线、凭据失效、配置错误分开。对应处理是退避重试、重新认证、停止无效重试并说明配置问题。
- [Slack 工程团队的任务队列复盘](https://slack.engineering/scaling-slacks-job-queue/) 介绍了失败任务的独立重试和最终失败记录。单个任务反复失败时，应避免让它长期占用正常任务的执行资源。
- [Codex 可选工具认证故障报告](https://github.com/openai/codex/issues/43417) 描述可选服务异常影响会话恢复的现象。[工具初始化源码](https://github.com/openai/codex/blob/main/codex-rs/codex-mcp/src/mcp/mod.rs#L170-L174) 中可见共享等待预算。两份材料分别提供故障案例和设计参考，未确认两者存在修复关系。

### Lulu 现状与取舍

[微信监听入口](https://github.com/fliu0068-cmyk/lulu/blob/f1d15db42d04a6c7767c9d297b31cc7ae8cfa346/scripts/lulu-v2/weixin-supervisor/listener.mjs#L37) 启动时会连接桌面环境。[就绪检查](https://github.com/fliu0068-cmyk/lulu/blob/f1d15db42d04a6c7767c9d297b31cc7ae8cfa346/scripts/lulu-v2/weixin/preview.mjs#L18) 要求 AH 本机通道已绑定、已连接，处于观察或辅助模式，并存在 Pi 配置。运行中已有部分降级能力。[任务快照](https://github.com/fliu0068-cmyk/lulu/blob/f1d15db42d04a6c7767c9d297b31cc7ae8cfa346/scripts/lulu-v2/weixin-supervisor/p2.mjs#L166) 等待约 2.4 秒后可以标记任务服务离线，[受影响的任务工具](https://github.com/fliu0068-cmyk/lulu/blob/f1d15db42d04a6c7767c9d297b31cc7ae8cfa346/scripts/lulu-v2/weixin-supervisor/p2.mjs#L760) 随之受限。

建议区分身份与能力。本人绑定和独立权限检查仍须有效。AH、Pi、Codex、Computer Use、网页读取和文件工具分别报告可用、暂时离线、未登录或缺少权限。模型依据本轮真实状态选择工具，不沿用旧对话里的故障判断。不能因 AH 离线就绕过授权。

等待审批只暂停相关任务。执行器崩溃时先尝试恢复原会话，连续失败时保存现场并退出当前焦点。其他独立任务继续。保留[同一或嵌套工作目录的并发保护](https://github.com/fliu0068-cmyk/lulu/blob/f1d15db42d04a6c7767c9d297b31cc7ae8cfa346/apps/agentherd/packages/core/src/task-runner.ts#L98)，避免两个任务同时修改同一份文件。单机可优先复用 SQLite，无需引入 Kafka。

**讨论用验收场景**：AH 启动失败时，已验证身份的用户仍能聊天、找文件或使用可用的电脑工具。项目 A 等待审批时，独立任务 B 可以完成。身份失效时，相关电脑操作必须停止。

## 二、调度多个 Agent 与跨端接管

### 外部经验

- [Takopi 会话路由设计](https://takopi.dev/explanation/routing-and-sessions/) 按执行器保存会话恢复信息，同一会话串行、不同会话可并行。[已合并 PR #172](https://github.com/banteg/takopi/pull/172) 处理工作目录变化后误用旧会话的问题。
- [CCBot 作者在 Hacker News 的分享](https://news.ycombinator.com/item?id=46923706) 和[项目实现](https://github.com/six-ddc/ccbot) 展示 Telegram 话题与 tmux 窗口、Claude Code 会话的绑定。电脑和手机接入同一运行进程，避免丢失上下文。Lulu 可借鉴会话连续性，优先复用 AH 接口，不直接开放终端按键转发。
- [Happy #932](https://github.com/slopus/happy/issues/932) 与 [#496](https://github.com/slopus/happy/issues/496) 记录跨设备切换与恢复的用户故障报告。[Codex 聊天桥接项目 #94](https://github.com/pwrdrvr/openclaw-codex-app-server/issues/94) 还出现过状态显示已绑定、普通消息却未到达原线程的情况。转接验收需要验证下一条实际消息的去向。

### Lulu 现状与取舍

[微信创建任务](https://github.com/fliu0068-cmyk/lulu/blob/f1d15db42d04a6c7767c9d297b31cc7ae8cfa346/apps/agentherd/packages/host/src/host.ts#L1991) 的可选执行器受 Pi 默认模型兼容性限制。调研时 AH 库中 42 条任务记录全部使用 Pi，包含开发验收，不能据此推断日常需求分布或其他执行器的质量。[续做接口](https://github.com/fliu0068-cmyk/lulu/blob/f1d15db42d04a6c7767c9d297b31cc7ae8cfa346/apps/agentherd/packages/host/src/host.ts#L1941) 会检查任务版本、工作目录、执行器和待审批事项。微信现有[“直连”入口](https://github.com/fliu0068-cmyk/lulu/blob/f1d15db42d04a6c7767c9d297b31cc7ae8cfa346/scripts/lulu-v2/weixin-supervisor/p2.mjs#L1800) 与 [AH Relay](https://github.com/fliu0068-cmyk/lulu/blob/f1d15db42d04a6c7767c9d297b31cc7ae8cfa346/apps/agentherd/packages/core/src/relay.ts) 的指定任务转接不同。

建议保留三种使用方式。

| 使用方式 | 谁负责下一步 |
| --- | --- |
| 自主委派 | Lulu 根据目标、执行器可用性、已有会话、成本和授权选择执行器，负责跟进 |
| 指定委派 | 用户指定 Codex 等执行器，Lulu 负责管理。不可用时说明原因，不静默换成 Pi |
| 直接转接 | 消息进入用户指定的 Agent 会话，保留身份、权限和后台任务管理，退出后回到 Lulu |

跨端接管需区分三种结果：接入运行中的原会话、恢复已停止的原会话、根据摘要新开会话。最后一种会损失上下文，需明确告知用户。恢复失败时保留原绑定。

内部校验绑定用户、AH 任务 ID、执行器、原始会话 ID、工作目录和授权范围。微信单一窗口不能照搬 Telegram 话题，其他任务的通知也不应抢走当前转接焦点。跨端访问建议先按任务授权，保留现有隔离。

**讨论用验收场景**：电脑打开 A，微信接入 A，任务 B 同时发来通知，下一条补充仍进入 A，回电脑后可以核对同一会话。另测目录变更、会话失效和同一任务并发输入。

## 三、持续跟进与真实交付

### 外部经验

- [Temporal 开发者论坛故障复盘](https://community.temporal.io/t/spooky-stories-tales-from-the-temporal-trenches-part-2/15381) 讨论长时间执行、心跳和恢复。进度记录可能落后于实际操作。重启后先查现场，读取可以重试，发送和提交要先对账。
- [Justin Young 的长任务工程实验](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents) 记录过早宣布完成、恢复后不了解已有问题等现象。保留进度和版本信息，从用户实际操作路径验证结果，同时注意验证工具自身的盲区。
- [腾讯微信插件 #343](https://github.com/Tencent/openclaw-weixin/issues/343) 与 [#310](https://github.com/Tencent/openclaw-weixin/issues/310) 报告过请求成功、没有消息编号、手机未收到的情况。[微信协议](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol_zh_CN.md) 说明媒体与说明文字分开发送，各自有 client_id。不能由此推断重复提交一定不会重复投递。
- [腾讯插件维护者在 #185 的回复](https://github.com/Tencent/openclaw-weixin/issues/185) 曾说明用户发消息后有 24 小时回复窗口。具体运行版本需再核实，不能承诺长期任务一定能主动推送到手机。

### Lulu 现状与取舍

[跟进记录](https://github.com/fliu0068-cmyk/lulu/blob/f1d15db42d04a6c7767c9d297b31cc7ae8cfa346/scripts/lulu-v2/weixin-supervisor/followup.mjs#L3) 已持久化任务与版本。重启后，提交中或发送中的记录标为 unknown。待跟进记录超过 6 小时过期，旧记录保留约 7 天。这里的时间约束针对跟进记录，不能当作用户目标已经取消。[后台复核](https://github.com/fliu0068-cmyk/lulu/blob/f1d15db42d04a6c7767c9d297b31cc7ae8cfa346/scripts/lulu-v2/weixin-supervisor/p2.mjs#L2193) 会回查任务状态和报告。[微信发送处理](https://github.com/fliu0068-cmyk/lulu/blob/f1d15db42d04a6c7767c9d297b31cc7ae8cfa346/scripts/lulu-v2/weixin/bridge.mjs#L259) 已区分接口受理与手机送达未知。

建议分别保存用户目标、执行器任务、已核验产物和通信回执。执行器完成后，Lulu 仍负责核对原始委托。模型依据目标决定需要哪些证据，程序保证证据可追溯。无需为每种需求编排固定步骤，也无需为每次操作额外调用审核模型。

| 恢复时看到的状态 | 建议处理 |
| --- | --- |
| 尚未执行 | 核对授权和现场后继续 |
| 已执行且证据充分 | 复用已有结果，不重复操作 |
| 明确失败 | 判断失败原因、能否重试及剩余预算 |
| 发送或提交结果未知 | 先查原文件和回执，不盲目重发敏感附件 |
| 等待用户决定 | 保留现场，不阻塞独立任务 |

**讨论用验收场景**：用户要在微信收到一份整理好的 Excel。执行器生成后，核对文件可读性和关键内容，分别追踪附件与说明文本。若提交后进程重启，恢复时不得虚报已送达或盲目重发。用户反馈没收到时，核对原文件、接收对象与有效授权，从交付环节继续。

## 四、建议的职责划分

| 组件 | 负责内容 |
| --- | --- |
| Lulu | 保存原始委托，选择工具或执行器，跟进、验证、向用户解释结果 |
| 微信、桌面、飞书 | 各自维护交互焦点和通信状态，按需要呈现简报、详情或卡片 |
| AH / Herd | 专业任务生命周期、执行会话、并发隔离、Relay |
| Pi、Codex、Claude Code 等 | 在实际可用和授权范围内执行专业工作 |
| 独立权限系统 | 校验身份、任务范围和具体动作，转接时仍然有效 |

保留当前微信自然交流体验。日常请求不强制建 AH 任务，不强制多 Agent 协作，不为微信复刻飞书卡片。暂不替换原版 Herder，不重写 Herd，不为单机部署引入重量级队列和工作流平台。

## 五、详细规划前仍需讨论的四个决定

下列倾向来自调研建议，尚未得到用户确认。

| 问题 | A | B | C | 调研倾向 |
| --- | --- | --- | --- | --- |
| 失败后自主到什么程度 | 汇报并等待 | 原授权内调查、恢复、尝试替代方法 | 可换执行器或模型直至预算上限 | B，特定任务可另授 C |
| 微信能接管哪些任务 | 仅微信创建的任务 | 已明确授权的电脑任务 | 本人微信默认管理全部 AH 任务，敏感操作仍校验 | 初期 B，比较 C 的便利与风险 |
| 多 Agent 调度 | 默认 Pi，按需指定 | Lulu 据能力、成本、可用性选择 | 自主拆分任务并行调度 | B，保留 C，先衡量实际收益 |
| 两端关系 | 桌面 AH 与微信 Lulu 分立 | 共享能力和长期记忆，独立即时会话 | 共享同一段即时对话 | B |

后续规划应以真实任务检查故障隔离、原会话命中、用户目标完成、人工干预、耗时、费用及交付证据。原始测试背景见[微信验收要求](lulu-weixin-acceptance.md)和[发布验收记录](lulu-weixin-release-2026-12-18.md)。
