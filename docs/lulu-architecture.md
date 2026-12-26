# 噜噜架构演进 · 从独立微信助手到共享主管

原生通道决策 · 2026-12-22 · 1.0.3 · [PR #16](https://github.com/fliu0068-cmyk/lulu/pull/16) · [ADR 0135](../apps/agentherd/docs/adr/0135-retire-phone-runtime.md)

## 促成这次变更的使用场景

手机上交代的任务要在 Mac 上继续，桌宠也要能回答手机上刚说过的事。旧版微信单独维护对话、任务映射和回复策略，主管能力、审批与历史需要分别接线。每增加一种专用口令，都多出一条需要同步的路径。

| 阶段 | 当时的选择 | 何时改变 |
| --- | --- | --- |
| 早期桌面助手 | Python 服务和独立 Electron 窗口管理技能与对话 | 接入 AgentHerd 后，任务调度和主管已可共用 |
| 1.0.2 及更早的微信实验 | 单独监听，调用手机主管或通过本机 RPC 接管桌面任务 | 两端需要共享上下文，手工映射任务和第二套记忆增加歧义 |
| 原生预览 4dc6609 | Host 持有微信 Channel，复用 Herder 和 PetFeed | 真机完成暗号续聊、PR 查询、三次引用审批并生成独立 HTML。打包脚本仍复制旧代码，根启动脚本还指向旧主管 |
| 1.0.3 | 撤下独立运行时、旧 RPC、旧启动器和过期按钮。安装包逐个列出允许进入的通道模块 | 后续功能由主管与任务系统实现，微信负责收发和身份校验 |

## 微信与桌宠怎样共用一项任务

1. 设置向导选择档案，绑定本人微信。已绑定账号沿用原来的记录和游标。
2. Host 独占轮询，校验身份、时效、引用和重复消息。原生通道转交桌宠使用的同一套会话。工具进度使用腾讯 SDK 类型 11、12。
3. 主管使用已有工具或创建任务。手机和桌面操作同一审批项。微信只接受对应引用或有效的一次性编号。
4. 手机首次来信后，新桌面输入可能随回复发送到本人微信。首次联系前的输入不会倒发。只用桌面时保留独立的本地档案。

### 开发分支的语音决定

[ADR 0153](../apps/agentherd/docs/adr/0153-lulu-spoken-decisions.md) 只改变当前审批的回答方式。Host 内的微信适配器先查本人、消息时间、引用及当前卡片，收到可核对编号后才允许匹配。改版和切换话题会使原来的直接回答失效。选择范围与实际执行仍由同一套审批入口处理。转写不等于声纹验证。真实消息字段与识别准确性待真机验证。

### 开发分支的单窗截图

[单窗决定](../apps/agentherd/docs/adr/0157-lulu-single-window.md)沿用同一个 Host、主管与微信通道。主管能提出本人本轮提过的应用。窗口列表、窗口标识、确认结果和 PNG 由私密路径处理，不传给模型。Mac 组件用应用签名、进程启动时间、辅助功能窗口与合成器窗口编号核对原目标。单窗选择和确认共用微信已有的审批与语音焦点。图片不进入文件取件、恢复队列、共享历史或日志。查看可见会话名的能力保持独立。

### 开发分支的出站顺序

一条微信通道只有一个消息发送者。上传文件与发送附件分开。已经开始的分片保持连续，下一组优先处理需要本人回答的内容，再照顾报告、附件和工具提示。每条消息单独返回回执。轮换规则、延迟代价和回退条件见 [ADR 0158](../apps/agentherd/docs/adr/0158-lulu-weixin-priority.md)。

每轮按任务单独保留调用记录。开始时为终态留位，轮次结束后释放去重记录。即使网络阻塞，尚未写完的进度也有上限。详见 [ADR 0159](../apps/agentherd/docs/adr/0159-lulu-tool-pairs.md)。

### 开发分支的网页标题改稿

[ADR 0154](../apps/agentherd/docs/adr/0154-lulu-heading-revision.md) 将标题改稿限定在同一配对、同一任务、同一个已核实版本。Core 通过 parse5 读取主标题在源码中的位置，保留其余字节，独立校验替换范围和摘要。Pi 只在这次指令开放标题工具，审批后在同一文件描述符上核对、写入和读回。磁盘故障或并发写入可能留下部分结果，核对失败时不承诺回滚，也不提供新版。

## 删除的边界

旧脚本、私人话题同步、微信任务接管、界面辅助程序、固定文件回传和旧桌面应用退出发行包。保留形象与署名、绑定校验、历史记录保护、通用 Pi 进程恢复及独立的 MiniHarness 工作台。旧数据库原地保留，不导入旧对话，不执行旧任务。Git 历史保留设计依据，旧指南仅供查阅。

## 正式版如何确认任务和文件

以下链接固定到 [v1.0.4](https://github.com/fliu0068-cmyk/lulu/tree/v1.0.4)。历史提交 `caab665` 尚无这批实现。Lulu 使用仓库内的 [AgentHerd 适配版](../apps/agentherd/)，个人微信由 [Host](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/apps/agentherd/packages/host/src/run.ts) 加载仓库外层的[原生通道](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/scripts/lulu-v2/weixin/native-channel.mjs)。未配对的桌面档案、飞书以及上游 AgentHerd 各有自己的入口和验收范围。独立的 [MiniHarness 工作台](../WORKBENCH.md)不参与这条链路。

| 决策 | 实现和约束 | 从哪里验证 |
| --- | --- | --- |
| [0136 · 按请求返回网页](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/apps/agentherd/docs/adr/0136-lulu-weixin-page-pickup.md) | [Herder](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/apps/agentherd/packages/herder/src/tools.ts)识别目标。只有从微信发起、无图片、明确要求一个新独立网页的 Pi 首轮才有单文件提示。[Host](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/apps/agentherd/packages/host/src/weixin-pages.ts)核对批准记录、完成的写入及当前字节，通道在本人请求后上传 | [创建、续改与拒绝](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/scripts/lulu-v2/weixin/page-journey.test.mjs)。[排他创建夹具](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/scripts/lulu-v2/weixin/checked-page.test.mjs)只在测试中注册，[#64](https://github.com/fliu0068-cmyk/lulu/issues/64) 说明普通写入仍有冲突风险 |
| [0137 · 桌面与微信分别记回执](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/apps/agentherd/docs/adr/0137-lulu-follow-up.md) | [Core 跟进记录](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/apps/agentherd/packages/core/src/follow-up.ts)合并同一对象的变化，首次联系后先处理本人输入，再核对待补发摘要。普通工具进度不补发，结果未知不重发 | [Host 启动和订阅](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/apps/agentherd/packages/host/test/follow-up.test.ts)及[双端续办](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/apps/agentherd/docs/spec/07-delivery.md#e2e-lulu-follow-up) |
| [0138 · 拒绝结束本次请求](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/apps/agentherd/docs/adr/0138-lulu-owner-request.md) | [请求状态](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/apps/agentherd/packages/core/src/request-lifecycle.ts)与任务寿命分离。拒绝、过期或换绑先关闭本次请求，再答复执行器。之后的独立指令重新判断 | [迟批、重试与新请求](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/apps/agentherd/packages/core/test/e2e/request-stop.e2e.test.ts)。取消时的额外模型调用另见 [#40](https://github.com/fliu0068-cmyk/lulu/pull/40) |

## 打包与回退

- [源码入口](../安装噜噜.command)负责安装构建依赖、准备执行器和制作镜像。[启动入口](../启动噜噜.command)只寻找已安装且带原生通道的应用。两者都不启动旧版独立微信主管。
- 对比[主线快照](https://github.com/fliu0068-cmyk/lulu/blob/caab66524b9c83158436f3c3f7c69a1d39d4567e/scripts/lulu-v2/setup/package.sh)与[发布版脚本](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/scripts/lulu-v2/setup/package.sh)。1.0.4 隔离 Host 源文件，校验版本、签名和包内资源，运行[发布测试](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/scripts/lulu-v2/setup/release.test.mjs)。应用采用临时签名，未经 Apple 公证。常规源码测试会跳过需要签名候选包的检查。
- 冻结安装依赖后，[1.0.4 的部署步骤](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.4/apps/agentherd/apps/desktop/scripts/package-mac.ts)仍使用 `pnpm deploy --legacy`，可能重新解析版本。[#26](https://github.com/fliu0068-cmyk/lulu/issues/26) 记录了偏差。[#28](https://github.com/fliu0068-cmyk/lulu/pull/28) 在草稿中校验清单、共享锁及离线缺包，尚不能据此称发布包可复现。
- [#33](https://github.com/fliu0068-cmyk/lulu/pull/33) 的项目许可引入数据库版本 23，1.0.4 无法直接打开这种数据库。[#46](https://github.com/fliu0068-cmyk/lulu/pull/46) 修复重复升级丢失最近回退副本的问题。预览验收使用隔离档案，验证升级、回退、写入后再升级。退回旧程序不会撤回已执行的文件操作。
- [#23](https://github.com/fliu0068-cmyk/lulu/pull/23) 已合入 `900f090`。根目录的 [CI](../.github/workflows/ci.yml) 验证 Python 工作台，[Lulu 工作流](../.github/workflows/lulu.yml) 核对发布规则和 Mac 应用。托管 Mac 按设置跳过时，需按[发布清单](lulu-release.md)分别保留 PR 与主线提交的本机验证记录。手机收件另验。

## 可重复验证

按[验收记录](lulu-weixin-acceptance.md)选择对应版本的测试。需要复验 1.0.4 时在独立副本检出该标签。主线的共享会话测试、旧预览的真机审批、签名候选包和手机收件分别留证。
