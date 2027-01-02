# Lulu 个人助手架构讨论

2026-12-30 · 独立预览与验收 · [现行规格](../apps/agentherd/docs/spec/10-personal-service.md) · [现行实施记录](plans/2026-12-27-feat-lulu-personal-service-plan.md) · [ADR 索引](../apps/agentherd/docs/adr/README.md)

**已确认的分工**见 [ADR 0180](../apps/agentherd/docs/adr/0180-lulu-conversation-and-initiative.md)。微信和桌宠接续同一段对话。普通问答、主动开口和明确约定的提醒各自运行，共享必要的上下文和获准能力。

**新版本采用独立 OpenClaw 档案**，见 [ADR 0181](../apps/agentherd/docs/adr/0181-lulu-openclaw-runtime.md) 和 [ADR 0182](../apps/agentherd/docs/adr/0182-lulu-initiative-and-persona.md)。Lulu 提供人格、主动性和桌宠。新入口不改动原服务。实际进度见 [Plan 027](../apps/agentherd/plans/027-lulu-openclaw.md)、[新入口规格](../apps/agentherd/docs/spec/11-lulu-openclaw.md) 和[验收场景](../apps/agentherd/docs/spec/07-delivery.md#e2e-lulu-openclaw)。

## 代码与验收入口

[启动独立预览](../apps/lulu-openclaw/README.md) · [主动性核心 #155](https://github.com/fliu0068-cmyk/lulu/pull/155) · [桌宠 #156](https://github.com/fliu0068-cmyk/lulu/pull/156) · [主机接入 #157](https://github.com/fliu0068-cmyk/lulu/pull/157)

普通对话走 OpenClaw 原生模型路径，工具按当前身份和设备状态授权。主动性只观察可信的本人原文，开场写入同一主会话。明确提醒在主机调度，到期使用已核对文本。旧入口、旧档案和已有接收器保持独立。

| 原问题 | 新入口的处理 | 仍需核实 |
| --- | --- | --- |
| 普通聊天在模型回答前被其他业务挡住 | 主模型先作答或选工具。后台提取放到本轮结束后。可选存储故障不会取消已验证的前台权限。 | 实际模型的理解和工具选择质量。 |
| 研究能搜网页，聊天却没有对应工具 | 显式装配网页读取、可选搜索和独立授权的 Mac 节点。原文核验限制来源，后台不能查本机。 | 搜索服务可达性。服务异常时不能推断没有结果。 |
| 微信能聊，主动性却未必认出本人 | 在腾讯授权完成后补齐直聊身份与平台消息 ID，分别复核输入、模型运行和完成事件。 | 真实扫码、换端接续与收件。 |
| 失败后说错结果，或重启后重复执行 | 主模型不设回退。送达不明保留编号供核对。到期提醒不再调用模型。 | 中断可能造成漏发。未知状态不自动补发。 |

## 下一步 · 把研究和开口分开

[ADR 0183](../apps/agentherd/docs/adr/0183-separate-research-from-openings.md) 已确定下一阶段的分工。[当前预览](https://github.com/fliu0068-cmyk/lulu/commit/3c723d7807ad1972544835909a17f1a84567e5f0) 仍把研究和开口放在同一轮判断中。下面是目标，尚未实现。

比如你让 Lulu 留意一篇论文。深夜出现新版本，如果你允许夜间研究，Lulu 可以核对原文，记下变化和没查清的问题，先不打扰你。早上她会重新判断这条变化是否值得说。你说已经读过、撤回了关注，或者原文又变了，就不发旧消息。约好的九点提醒照常执行。

| 要解决的问题 | 设计决定 |
| --- | --- |
| 兴趣从哪来 | 分开记录本人明确关注、多次对话中出现的线索和 Lulu 自己的好奇心。线索可以积累、淡出或被纠正，不能自动代表本人授权。 |
| 研究留下什么 | 在允许的范围和预算内保存原文版本、变化、证据、疑点和下次检查依据。首条是已读文章时继续检查后面的候选。 |
| 反思能改变什么 | 回顾哪些问题值得追查、哪些话题可以结束。Lulu 可以调整自己的表达。反思不能创建用户任务、扩大权限或恢复已经停止的关注。 |
| 谁决定开口 | 发表前单独检查近期活动、频率、撤回、原文和收件人。可以一直不发。真正开口时只写入一条主会话助手消息。 |

OpenClaw 继续负责主会话、调度、工具和渠道。参考 Muse 的分工、LIA 的开口判断。是否复用 Soul、怎样选源、如何设定研究预算和保存期限，都留到选型时比较。[后续验收场景](../apps/agentherd/docs/spec/07-delivery.md#lulu-research-and-openings) 与首版验收分开记录。

## 十项决定

| 编号 | 决定 | 具体边界 |
| --- | --- | --- |
| Q01 | 深度复用 OpenClaw | 由宿主管会话、模型、工具、记忆、调度和渠道。主模型可直接答或选工具。 |
| Q02 | 对照 Muse 和 LIA，主动性实现可替换 | 先适配 Lulu 的证据、核验和撤回逻辑，Soul 保留为候选。两者使用同一组验收场景。 |
| Q03 | 记忆和兴趣分开 | 宿主管长期事实，主动性模块管跟进依据、有效期、停止和更正。停止推荐可以保留偏好。 |
| Q04 | 共用工具体系 | 权限按请求来源和设备状态判断。读过一次本机文件不等于后台一直能读。 |
| Q05 | 支持发现更新、跟进未完话题和低频闲聊 | 来信、周期、到期分别触发。可延后或不发，提醒有独立的时间和取消路径。 |
| Q06 | 独立人格状态 | 除了共用的人格提示词，允许 Lulu 有自己的兴趣、情绪和思考。表达不能替代授权和运行事实。 |
| Q07 | 云端主会话，Mac 是桌宠和可选能力节点 | Mac 关机后微信仍应能聊。仅本地文件等能力离线，主机不可用时不另起第二套 Agent。 |
| Q08 | 模型失败如实告知 | 不自动重试或换模型。区分聊天、操作、研究和投递故障，结果未知不重发。 |
| Q09 | 全新开始 | 不导入旧档，也不删除旧数据。新旧入口不能争用同一微信绑定。 |
| Q10 | 独立 TypeScript 模块加薄插件 | 业务逻辑可单测，适配层接 OpenClaw。先共用进程，避免多部署一套服务。 |

## 实施顺序

| 阶段 | 工作与负责范围 | 完成的判断 |
| --- | --- | --- |
| 1 · 定义边界 | 本页、三份 ADR、新版规格和 Plan 027 | 旧入口仍可用，每个新行为有验收例子。 |
| 2 · 并行开发 | [#152 主动性与人格](https://github.com/fliu0068-cmyk/lulu/issues/152)、[#153 宿主和插件](https://github.com/fliu0068-cmyk/lulu/issues/153)、[#154 桌宠和 Mac](https://github.com/fliu0068-cmyk/lulu/issues/154) | 先定事件、权限和会话契约，再分别验证。插件集成依赖主动性接口。桌宠可先独立连本地网关。 |
| 3 · 联调 | 让同一个测试身份从微信入口提问，在桌宠继续，收到主动开场后回复 | 断开桌宠仍能在主机继续；开场只出现一次，回复能指回原文。撤回或来源变化时不能发。 |
| 4 · 故障测试 | 注入判断超时、工具不可用、模型失败、投递结果未知和重启 | 核对模型请求数、主会话内容、受影响操作和回执。失败原因可查，不重复执行。 |
| 5 · 交付 | 按变更范围独立审查、专项检查、仓库 CI 和合入后复查 | 分开报告模拟、本机真实宿主、真实模型、微信实收和上线状态。缺少现场条件的项目保持未验。 |

回退时先停新入口并核实唯一监听者。保留两边原始数据和结果未知的记录，避免重新发送旧任务。

## 从什么问题出发

基线为 [8c0d021](https://github.com/fliu0068-cmyk/lulu/commit/8c0d0217b46b8bab65f9131f5285bf1768aa3d3f)。以下是代码能解释的风险。某次回复究竟在哪一步失败，需要当轮证据。

| 关注点 | 现有设计与影响 | 比较新方案时看什么 |
| --- | --- | --- |
| 普通对话 | [Pi 衍生循环](../apps/agentherd/packages/personal-service/src/conversation.ts)能决定直接答或选工具。开启部分能力后，[提醒判断](https://github.com/fliu0068-cmyk/lulu/blob/8c0d021/apps/agentherd/packages/personal-service/src/run.ts#L860-L878)可能先于主回答。 | 前置判断超时，普通问题还能否回答，未明确的动作能否继续暂停。 |
| 主动性隔离 | [回复后提取](https://github.com/fliu0068-cmyk/lulu/blob/8c0d021/apps/agentherd/packages/personal-service/src/run.ts#L1080-L1108)和[研究周期](../apps/agentherd/packages/personal-service/src/proactive.ts)已经存在。[监听器](../scripts/lulu-v2/weixin/personal/listener.mjs)仍控制研究和提醒的启停，断线期间可能有未读的停止指令。 | 分开判断能否继续只读研究、能否发表和能否投递。恢复前先处理积压的指令。 |
| 工具与权限 | [聊天工具](../apps/agentherd/packages/personal-service/src/conversation-tools.ts)由 Lulu 按配置装配，范围是历史、归档和微信回复窗口。后台能检索网页，不代表聊天也能搜。归档查询也读不到未归档的 Mac 文件。 | 同一请求在前台、后台和设备离线时分别能用什么。让模型拿到真实的可用工具及失败原因。 |
| 失败与恢复 | 多种异常可进入[同一处理分支](https://github.com/fliu0068-cmyk/lulu/blob/8c0d021/apps/agentherd/packages/personal-service/src/run.ts#L1127-L1155)。[待处理状态](../apps/agentherd/packages/personal-service/src/presence.ts)还会影响开口时机。 | 分开记录模型、工具、操作和投递结果。识别哪些动作可能被新指令叫停，避免因无关错误暂停普通问答。 |

## 接管范围与取舍

**选择深度接入。** 只接模型和工具可以少改客户端，但仍要维护会话、监听和调度。中度接入还要长期维护自定义提醒和记忆服务。深度接入应当减少这些重复工作，代价是先证明原有能力能迁过去。

| 角色 | 负责范围 | 要证明的边界 |
| --- | --- | --- |
| OpenClaw | 模型和工具、主会话、微信通道、调度和投递。优先评估原生记忆、提醒及人格配置。 | 每类记录有唯一写入方，同一绑定只有一个监听者。跨端引用、取消、恢复和回执可追溯。 |
| Lulu | 定义人格提示词，提供桌宠展示、输入和接续体验。 | 运行信息由宿主提供。桌宠可以缓存和展示，避免另建事实冲突的主会话。 |
| 主动性模块 | 管理关注主题、复查来源、决定是否提出开场。 | 可单独关闭。只提交候选，由统一路径校验、入会话和投递。 |
| 必要的适配 | 仅在宿主缺失已确认行为时补齐。 | 先写出会失败的例子，再决定是否保留适配代码，避免重复建设整套服务。 |

例如，微信上问一篇论文，桌宠接着讲第二节，应能沿用原引用。隔天有新版，后台可以建议开口。用户说“先别跟了”，待发候选应失效。另约的九点提醒仍按原约定处理。

## 主动性方案对照

**首版沿用 Lulu 已有的行为约束。** 将来如改用 Soul，先比较满足同一组行为所需的改动和维护量。两套后台不能同时运行。

| 候选 | 可以沿用 | 重点核验 |
| --- | --- | --- |
| 适配现有 Lulu | [兴趣状态与证据](../apps/agentherd/packages/personal-service/src/interests.ts)、[延后复查](../apps/agentherd/packages/personal-service/src/research.ts)、[发表前重读原文](https://github.com/fliu0068-cmyk/lulu/blob/8c0d021/apps/agentherd/packages/personal-service/src/discovery.ts#L513-L559) | 把现有存储、在场状态、会话发布与宿主接通。检查长期回顾、兴趣淡出和低打扰发现还有哪些缺口。 |
| 接入 OpenClaw Soul | 兴趣发现、主动思考和现有插件入口 | [v2.6.0 的一条推送路径](https://github.com/tommyguolin/openclaw-soul/blob/v2.6.0/src/action-executor.ts#L2063-L2090)使用搜索摘要，[发送路径](https://github.com/tommyguolin/openclaw-soul/blob/v2.6.0/index.ts#L86-L113)可直接调用消息工具。需验证能否只返回候选、保留原文核验、撤回和主会话引用。另见[后续源码的兴趣雷达](https://github.com/tommyguolin/openclaw-soul/blob/5e623576fda54add0e8a7496bf23fc80fb39fb4f/src/intelligent-thought.ts#L2202-L2242)，与发行版分开评估。 |

两条路线共用以下判断标准，已有能力先做回归验证。

- 参考 [Hermes Muse](https://github.com/xiaohei-info/hermes-muse/blob/9df6d332f4c6e72d46a287d8bdc730c20c5cbb53/README.md#L48-L66) 的长期回顾。区分随口提到、持续关注、明确停止和过期。研究有结果也可以只保存，避免每次都打扰。
- 参考 [LIA ADR-358](https://github.com/jgouviergmail/LIA-Assistant/blob/a78834390fa0fe1cd2b22bcb899cf537f0694172/docs/architecture/ADR-358-Independent-Proactive-Discussions-And-Native-Delivery.md#L24-L66) 的开口判断。用户正忙就延后，缺证据就放弃。发表时只产生一条助手消息，回复能接着聊。可对照 [Nudge 的安静时间与频率限制](https://github.com/randuhmm/openclaw-nudge/blob/2f6cf54ab281ac00a14fa957b3c9ebf516169ef2/README.md#L22-L42)。
- 沿用 Lulu 的原文、证据、撤回和投递约束。一次关注重复提取只计一次。候选排队后撤回、原文变化或断线期间收到停止，都不能继续发送。渠道受理与手机实收分别记录。

**模块形态已选定。** 独立 TypeScript 业务模块负责状态，薄插件对接宿主。对话完成事件回答何时有新材料，工具目录回答可以调用什么。Skill 加定时任务缺少可靠撤回和恢复能力，完整插件会增加宿主绑定，独立服务则需额外部署和恢复协议。

**技术依赖。** 评估 [Gateway 接口](https://docs.openclaw.ai/concepts/openclaw-sdk)、[个人微信渠道](https://docs.openclaw.ai/channels/wechat)、[插件运行时](https://docs.openclaw.ai/plugins/sdk-runtime)和[持久任务](https://docs.openclaw.ai/automation/cron-jobs/how-it-works)时分别核对版本和恢复能力。现有 TypeScript 代码依赖本地 SQLite 及注入的模型、策略和工具。参考 Muse 和 LIA 的决策无需引入它们的整套运行环境。
