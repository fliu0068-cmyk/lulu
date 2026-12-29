# Lulu 个人助手架构讨论

2026-12-30 · 选型中 · [现行规格](../apps/agentherd/docs/spec/10-personal-service.md) · [现行实施记录](plans/2026-12-27-feat-lulu-personal-service-plan.md) · [ADR 索引](../apps/agentherd/docs/adr/README.md)

**已确认的分工**见 [ADR 0180](../apps/agentherd/docs/adr/0180-lulu-conversation-and-initiative.md)。微信和桌宠接续同一段对话。普通问答、主动开口和明确约定的提醒各自运行，共享必要的上下文和获准能力。

**优先评估的方案**见 [ADR 0181](../apps/agentherd/docs/adr/0181-lulu-openclaw-runtime.md)。让 OpenClaw 尽量承担通用能力，把 Lulu 的产品层缩到人格提示词和桌宠。主动性作为可替换模块单独评估。下文记录设计取舍，当前版本仍使用原服务。

## 从什么问题出发

基线为 [8c0d021](https://github.com/fliu0068-cmyk/lulu/commit/8c0d0217b46b8bab65f9131f5285bf1768aa3d3f)。以下是代码能解释的风险。某次回复究竟在哪一步失败，需要当轮证据。

| 关注点 | 现有设计与影响 | 比较新方案时看什么 |
| --- | --- | --- |
| 普通对话 | [Pi 衍生循环](../apps/agentherd/packages/personal-service/src/conversation.ts)能决定直接答或选工具。开启部分能力后，[提醒判断](https://github.com/fliu0068-cmyk/lulu/blob/8c0d021/apps/agentherd/packages/personal-service/src/run.ts#L860-L878)可能先于主回答。 | 前置判断超时，普通问题还能否回答，未明确的动作能否继续暂停。 |
| 主动性隔离 | [回复后提取](https://github.com/fliu0068-cmyk/lulu/blob/8c0d021/apps/agentherd/packages/personal-service/src/run.ts#L1080-L1108)和[研究周期](../apps/agentherd/packages/personal-service/src/proactive.ts)已经存在。[监听器](../scripts/lulu-v2/weixin/personal/listener.mjs)仍控制研究和提醒的启停，断线期间可能有未读的停止指令。 | 分开判断能否继续只读研究、能否发表和能否投递。恢复前先处理积压的指令。 |
| 工具与权限 | [聊天工具](../apps/agentherd/packages/personal-service/src/conversation-tools.ts)由 Lulu 按配置装配，范围是历史、归档和微信回复窗口。后台能检索网页，不代表聊天也能搜。归档查询也读不到未归档的 Mac 文件。 | 同一请求在前台、后台和设备离线时分别能用什么。让模型拿到真实的可用工具及失败原因。 |
| 失败与恢复 | 多种异常可进入[同一处理分支](https://github.com/fliu0068-cmyk/lulu/blob/8c0d021/apps/agentherd/packages/personal-service/src/run.ts#L1127-L1155)。[待处理状态](../apps/agentherd/packages/personal-service/src/presence.ts)还会影响开口时机。 | 分开记录模型、工具、操作和投递结果。识别哪些动作可能被新指令叫停，避免因无关错误暂停普通问答。 |

## Q01 · 谁负责什么

**首选深度接入。** 只接模型和工具可以少改客户端，但仍要维护会话、监听和调度。中度接入还要长期维护自定义提醒和记忆服务。深度接入应当减少这些重复工作，代价是先证明原有能力能迁过去。

| 角色 | 拟负责 | 要证明的边界 |
| --- | --- | --- |
| OpenClaw | 模型和工具、主会话、微信通道、调度和投递。优先评估原生记忆、提醒及人格配置。 | 每类记录有唯一写入方，同一绑定只有一个监听者。跨端引用、取消、恢复和回执可追溯。 |
| Lulu | 定义人格提示词，提供桌宠展示、输入和接续体验。 | 运行信息由宿主提供。桌宠可以缓存和展示，避免另建事实冲突的主会话。 |
| 主动性模块 | 管理关注主题、复查来源、决定是否提出开场。 | 可单独关闭。只提交候选，由统一路径校验、入会话和投递。 |
| 必要的适配 | 仅在宿主缺失已确认行为时补齐。 | 先写出会失败的例子，再决定是否保留适配代码，避免重复建设整套服务。 |

例如，微信上问一篇论文，桌宠接着讲第二节，应能沿用原引用。隔天有新版，后台可以建议开口。用户说“先别跟了”，待发候选应失效。另约的九点提醒仍按原约定处理。

## Q02 · 从哪套主动性实现起步

**两个候选均保留。** 先比较满足同一组行为要改动多少、升级时要维护多少。没有要求完整移植任何项目，也没有决定同时运行两套后台。

| 候选 | 可以沿用 | 重点核验 |
| --- | --- | --- |
| 适配现有 Lulu | [兴趣状态与证据](../apps/agentherd/packages/personal-service/src/interests.ts)、[延后复查](../apps/agentherd/packages/personal-service/src/research.ts)、[发表前重读原文](https://github.com/fliu0068-cmyk/lulu/blob/8c0d021/apps/agentherd/packages/personal-service/src/discovery.ts#L513-L559) | 把现有存储、在场状态、会话发布与宿主接通。检查长期回顾、兴趣淡出和低打扰发现还有哪些缺口。 |
| 接入 OpenClaw Soul | 兴趣发现、主动思考和现有插件入口 | [v2.6.0 的一条推送路径](https://github.com/tommyguolin/openclaw-soul/blob/v2.6.0/src/action-executor.ts#L2063-L2090)使用搜索摘要，[发送路径](https://github.com/tommyguolin/openclaw-soul/blob/v2.6.0/index.ts#L86-L113)可直接调用消息工具。需验证能否只返回候选、保留原文核验、撤回和主会话引用。另见[后续源码的兴趣雷达](https://github.com/tommyguolin/openclaw-soul/blob/5e623576fda54add0e8a7496bf23fc80fb39fb4f/src/intelligent-thought.ts#L2202-L2242)，与发行版分开评估。 |

两条路线共用以下判断标准，已有能力先做回归验证。

- 参考 [Hermes Muse](https://github.com/xiaohei-info/hermes-muse/blob/9df6d332f4c6e72d46a287d8bdc730c20c5cbb53/README.md#L48-L66) 的长期回顾。区分随口提到、持续关注、明确停止和过期。研究有结果也可以只保存，避免每次都打扰。
- 参考 [LIA ADR-358](https://github.com/jgouviergmail/LIA-Assistant/blob/a78834390fa0fe1cd2b22bcb899cf537f0694172/docs/architecture/ADR-358-Independent-Proactive-Discussions-And-Native-Delivery.md#L24-L66) 的开口判断。用户正忙就延后，缺证据就放弃。发表时只产生一条助手消息，回复能接着聊。可对照 [Nudge 的安静时间与频率限制](https://github.com/randuhmm/openclaw-nudge/blob/2f6cf54ab281ac00a14fa957b3c9ebf516169ef2/README.md#L22-L42)。
- 沿用 Lulu 的原文、证据、撤回和投递约束。一次关注重复提取只计一次。候选排队后撤回、原文变化或断线期间收到停止，都不能继续发送。渠道受理与手机实收分别记录。

**实现形态另选。** 可从 Skill 加定时任务、完整插件、独立 TypeScript 模块加薄插件、独立服务加 API 四种方式比较。优先看现成插件能否满足上述限制。自有逻辑较多时再评估独立模块。只有确需进程隔离时才承担独立服务的部署和恢复成本。对话完成事件回答何时有新材料，工具目录回答可以调用什么。

**技术依赖。** 评估 [Gateway 接口](https://docs.openclaw.ai/concepts/openclaw-sdk)、[个人微信渠道](https://docs.openclaw.ai/channels/wechat)、[插件运行时](https://docs.openclaw.ai/plugins/sdk-runtime)和[持久任务](https://docs.openclaw.ai/automation/cron-jobs/how-it-works)时分别核对版本和恢复能力。现有 TypeScript 代码依赖本地 SQLite 及注入的模型、策略和工具。参考 Muse 和 LIA 的决策无需引入它们的整套运行环境。

## 余下问题和验收依据

每次讨论两项。保留编号，结论回链对应的 ADR，实施 Plan 再按可体验的结果安排顺序。以下均为待验证场景。

| 编号 | 待定事项 | 最小对照 |
| --- | --- | --- |
| Q03 | 记忆与兴趣各由谁保存，如何处理更正和遗忘 | 明确关注后先暂停跟踪，再删除偏好。重启和重放旧消息都不能恢复已删除内容。 |
| Q04 | 前台、后台和设备各能用哪些工具 | 对比查网页、查归档、找本地 PDF 和后台查证。无权或设备离线时准确说明原因。 |
| Q05 | 哪些事情由来信、定时或到期触发 | 模拟同时到期、重复唤醒和重启。约定提醒与可选开场互不挤占。 |
| Q06 | 共用人格和运行信息如何提供 | 两端口吻一致，模型版本和失败原因只按可查证的状态回答。 |
| Q07 | 云端、Mac、微信和桌宠如何配合 | Mac 离线时仍能聊天，重连后引用、顺序与文件请求能对上。 |
| Q08 | 失败如何分开和恢复 | 分别注入判断超时、回答截断、搜索失败、渠道拒绝及提交结果未知。核对哪些工作可继续。 |
| Q09 | 历史、证据和在途操作如何迁移和回退 | 用合成数据恢复后核对撤回、原件、引用和回执，旧提醒不能重发。 |
| Q10 | 依赖、升级与运行成本 | 同输入比较首答耗时、前后台调用量、空闲资源、版本兼容和需长期维护的改动。 |

后续 Plan 应列出受影响的规格、前置依赖、验收证据和回退办法。若单一监听、停止生效或会话接续无法保证，保留当前实现。现有 Pi 方案和 Hermes Agent 加 Muse 可作对照。
