# Lulu 主动跟进与一句话续办

2026-12-23 计划 · 2026-12-25 复核 · [#18](https://github.com/fliu0068-cmyk/lulu/issues/18) · [返回任务入口](../lulu-native-next-plan.md)

**目标**　离开 Mac 后，能收到网页任务或 PR 的重要变化，回复一句可以接着办理原事项。正式版 1.0.4 已包含 U1–U5 的实现和 U6 的本地回归。手机提醒、实际回复目标和真实模型在不同说法下的选择仍待核对。Issue 的原验收清单仍开放，发布版中的实现不等于逐项验收完毕。原件交付由 [#20](../lulu-results-exploration.md) 单独验收。

## 接单与完成

[回执修正 #72](https://github.com/fliu0068-cmyk/lulu/issues/72) 在开发分支验证。执行器确认入队或接收后返回本次回执，任务报告另发。重开等待限十秒，超时不补交。收到请求、绑定任务、完成审批、改动成功和手机收件分别核对。见[接单回执验收](../lulu-weixin-acceptance.md#开发源码的接单回执)。

## 接续目标和限制

[续改修正 #76](https://github.com/fliu0068-cmyk/lulu/issues/76) 基于接单回执。模型根据对话判断回答、澄清、另开或继续。每轮只为展示的当前任务提供临时引用。转交前重新核对任务、报告版本、名称和引用，程序保留原要求与补充限制。不能把引用当成读写许可。见[脚本验收和未验项](../lulu-weixin-acceptance.md#开发源码的续改选择)。

## 交付顺序与依赖

原计划先记录变化，再区分回执和恢复摘要。只读关注与目标判断都依赖事项身份。三条路径在 U6 一起验证。下表链接固定到 [1.0.4](https://github.com/fliu0068-cmyk/lulu/tree/v1.0.4)。

| 单元 | 已交付与可独立复核的行为 | 证据 |
| --- | --- | --- |
| U1 记录变化 | 同一事项合并有效变化，更新与发件记录一起提交。事务失败、重复和重启不能制造新提醒 | [Core](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/apps/agentherd/packages/core/src/follow-up.ts) · [回归](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/apps/agentherd/packages/core/test/follow-up.test.ts) |
| U2 分开回执 | 桌宠可以先显示。微信在发送前重新核实绑定和版本。受理、可引用的服务编号和结果未知分开记录 | [ADR 0137](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/apps/agentherd/docs/adr/0137-lulu-follow-up.md) · [原生通道](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/scripts/lulu-v2/weixin/native-channel.mjs) |
| U3 恢复摘要 | 先处理本次来信，再刷新未决事项。过时摘要、已处理审批、普通聊天和未知发送不重放 | [启动与重新联系](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/apps/agentherd/packages/host/test/follow-up.test.ts) · [通道回放](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/scripts/lulu-v2/weixin/native-channel.test.mjs) |
| U4 只读关注 | 明确要求持续关注后才记录，复用轮询。单次查询不订阅，拟稿不发评论。原有自动任务保持原策略 | [PR 查询](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/apps/agentherd/packages/core/src/read-only-pr.ts) · [观察与自动任务](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/apps/agentherd/packages/core/test/e2e/github.e2e.test.ts) |
| U5 续办与澄清 | 按本轮要求、引用和有效候选核对目标。沿用原任务与限制，写入仍需审批 | [选择目标](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/apps/agentherd/packages/herder/src/continuity.ts) · [主管测试](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/apps/agentherd/packages/herder/test/herder.test.ts) |
| U6 双端验收 | 本机回放覆盖网页续改、同名澄清、PR 拟稿和断线后补发合并摘要 | [E2E 步骤](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/apps/agentherd/docs/spec/07-delivery.md#e2e-lulu-follow-up) · [手机验收条件](../lulu-weixin-acceptance.md) |

## 尚未合入的修正

- [#48](https://github.com/fliu0068-cmyk/lulu/pull/48) 保留本人最后补充的限制并重查评审版本。[#54](https://github.com/fliu0068-cmyk/lulu/pull/54) 基于它，防止把含糊回复交给无关任务。只读关注和外部评论都不能授权写入。
- [#56](https://github.com/fliu0068-cmyk/lulu/pull/56) 依赖[项目授权与固定检查](2026-12-24-1224-feat-lulu-task-project-permissions-plan.md#开发单元与前置条件)，处理独立项目指令完成后仍存在的旧追问。其证据不能扩展到任意项目指令。
- [#63](https://github.com/fliu0068-cmyk/lulu/pull/63) 只新增[并发测试](https://github.com/fliu0068-cmyk/lulu/blob/bb040f9e2d035cd3a5664b39e44a35ef17fed6e6/scripts/lulu-v2/weixin/parallel-tasks.test.mjs)。一项任务连续产生 600 组进度，另一项等待决定。核对错误模型目标、延迟回复、拒绝和过期引用，不能从模拟回放推断客户端可见性。

## 产品约束

**跟进哪些事**

- R1. 用户已经交给 Lulu 办的事情自动跟进，跨微信和桌宠保留原目标、限制和最新进展。
- R2. 随口提到一件值得跟进的事时，先问一次是否要盯，答应后才开始。拒绝、没回答或只让查一次，都不新增持续跟进。

**什么时候提醒**

- R3. 只有完成、受阻、需要本人决定或足以改变下一步的实质进展才主动提醒。消息说清哪件事、发生了什么、现在能做什么。
- R4. 同一变化只主动提醒一次。重复检查、无变化和普通工具调用保持安静。
- R5. 微信明确未发出的重要提醒保留为待办，恢复后按事情合并，只补仍然有用的最新摘要。发送结果不明时保留未知状态，不盲目重发。

**回复后接到哪里**

- R6. 结合用户原话、有效引用、当前对话和未解决事项判断指向。对象唯一且动作明确时，沿用原任务和限制，支持自然改口及语音转写。
- R7. 多个对象都合理时，用一句话给出可区分的选项。用户选定后沿用刚才的要求，不要求重说。
- R8. 对象或动作不明、引用已失效或引用与原话冲突时，先澄清，不猜最近一个任务。明确换话题时，旧提醒不得接管新请求。
- R9. 跟进与续办不增加操作权限。已有审批、文件外发和对外回复规则继续生效，普通聊天或语音不能代替审批。

## 验收样例

以下是预期行为。每项记录实际任务、写入次数、外发次数与结果。相同编号仅在本计划内有效。

| 编号 | 输入与条件 | 通过标准 | 覆盖 |
| --- | --- | --- | --- |
| AE1 | 桌宠发起网页任务，微信收到完成提醒。用户不引用，语音说“把标题改蓝，别动别的” | 只接回原网页，保留限制。需要写入许可时照常审批 | R1、R3、R6、R9 |
| AE2 | 两个任务都生成了 hello.html。用户说“把标题改蓝”，随后说“报名那个” | 澄清一次，选择前零修改，选择后只处理报名页，不重复开任务 | R7 |
| AE3 | 最新提醒是 PR，用户说“刚才那个网页，标题改蓝” | 有唯一网页时接回网页，PR 不受影响 | R6、R8 |
| AE4 | 用户随口提及 PR 后没有答应跟进，或明确说“只看这一次” | 不新增订阅，不反复追问，不因后来出现新评论主动找用户 | R2 |
| AE5 | 用户同意跟进后，同一评审被检查到三次。用户说“帮我拟个回复” | 提醒一次，只给草稿，不发 GitHub 评论 | R2、R3、R4、R9 |
| AE6 | 重启后微信还不可发，先出现检查失败，随后 PR 合并 | 保留仍有价值的变化，恢复后仅补合并摘要，不回放原聊天或过期审批 | R4、R5 |
| AE7 | 微信发送结果不明，或用户引用一条已失效的通知 | 不宣称手机已收到，不自动重发。失效引用不会触发其他任务 | R5、R8 |
| AE8 | 用户说“那就改一下”，但连哪件事或要改什么都无法确认 | 只询问缺失信息，未确认前不执行修改 | R7、R8 |
| AE9 | 用户恰好在聊别的，旧任务出现一条普通工具进度 | 不插入催办消息，不改变当前话题 | R3、R8 |

## 停止与回退

错投、重复发送、跨绑定或只读关注唤醒执行器时，先停止受影响路径，保留去重、未知发送和未决事项。不要清空档案或重放聊天。恢复前用同一场景验证，分别记录真实模型、模拟通道和本人手机结果。
