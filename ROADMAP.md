# Lulu 路线图

[正式版用法](docs/README.md) · [任务与验收计划](docs/lulu-native-next-plan.md) · [变更记录](CHANGELOG.md)

## 哪个版本能做什么

复测前先核对应用版本或源码提交号。下表分别列出历史版本、主线快照和开发分支。

| 版本 | 已交付 | 仍需区分 |
| --- | --- | --- |
| [1.0.3](https://github.com/fliu0068-cmyk/lulu/releases/tag/v1.0.3) 与 [main · caab665](https://github.com/fliu0068-cmyk/lulu/tree/caab66524b9c83158436f3c3f7c69a1d39d4567e) | 1.0.3 起，个人微信和桌宠共用主管、任务和审批。主线另合入 [#17](https://github.com/fliu0068-cmyk/lulu/pull/17) 深色向导与文件夹检查 | 这一主线快照仍构建为 1.0.3，不能用它复验网页取件 |
| [1.0.4 · 04b982b](https://github.com/fliu0068-cmyk/lulu/releases/tag/v1.0.4) | 已发布。区分新建与已有项目，支持 Pi 独立网页、本人按需取件、原任务续改和只读 PR 关注 | 比 `caab665` 多 [4 个提交](https://github.com/fliu0068-cmyk/lulu/compare/caab66524b9c83158436f3c3f7c69a1d39d4567e...04b982b87e4a6992c4287c1545bf7fd9b735399f)。[#22](https://github.com/fliu0068-cmyk/lulu/pull/22) 记录发布后的源码补录与复核进度 |
| 开放的产品草稿 | 单次文件授权、项目许可、受限测试、权限复查和补发摘要取件已有分支实现 | 仅有分支与本机联测证据，不随 1.0.4 提供。见[授权任务书](docs/plans/2026-12-24-1224-feat-lulu-task-project-permissions-plan.md)与[取件记录](docs/lulu-results-exploration.md) |

## 桌宠待机动作

[待机动作扩充计划](docs/plans/2026-12-27-0256-feat-lulu-resting-poses-plan.md)记录了两段全身站姿的本机验收。普通构建仍为 38 段动作、4 段常驻待机。自备合规素材的本地预览可增加一段或两段。候选原片未随仓库提供，分发许可尚未核实。

## 主动发现

[#98](https://github.com/fliu0068-cmyk/lulu/issues/98) 覆盖[桌面本地审阅](docs/lulu-install.md#主动发现)，先核实公开项目更新，验证选题、分拣、暂停、去重和档案隔离。真实模型效果与[桌面场景](apps/agentherd/docs/spec/07-delivery.md#e2e-lulu-local-discovery)分别验收。[#101](https://github.com/fliu0068-cmyk/lulu/issues/101) 加入求职与科研，按[岗位和论文场景](apps/agentherd/docs/spec/07-delivery.md#lulu-opportunity-check)核实限定来源与关联。[#103](https://github.com/fliu0068-cmyk/lulu/issues/103) 增加[院校公告与本人提供的原文](apps/agentherd/docs/spec/07-delivery.md#lulu-academic-check)，处理课业回执与导师安排变更。[#105](https://github.com/fliu0068-cmyk/lulu/issues/105) 加入[桌宠主动对话、摘要和按编号接续](apps/agentherd/docs/spec/07-delivery.md#lulu-discovery-conversation)。微信同步需另行开启，手机实收单独验收。1.0.4 不含此功能。

[#107 跨端验收](https://github.com/fliu0068-cmyk/lulu/issues/107) 记录了[五类来源的实测、失败样例和回退方法](docs/lulu-weixin-acceptance.md#主动发现与接续)。已在隔离桌面走过岗位摘要和课程追问。微信通过模拟收发验证，手机接收和引用仍未验收。

[#109 单岗位离线演示](docs/lulu-install.md#离线演示一个实习岗位) 先在桌宠里来回聊三轮。岗位核实后，等对话空闲至少十分钟才开口。用同一个模拟岗位对照输入未发、继续聊天和地点不符，追问能对上原文。普通档案和微信不启用这条例外。真实模型、公开岗位与实际等待周期仍需单独验证。

## 还缺哪些证据

| 场景 | 已有依据 | 下一步与限制 |
| --- | --- | --- |
| 微信和桌宠接着办 | [#18 的任务书](docs/plans/2026-12-23-2059-feat-lulu-follow-up-plan.md)区分重要提醒、普通进度和原任务回复。并发场景已有 [#63](https://github.com/fliu0068-cmyk/lulu/pull/63) 模拟回归 | 核对手机看到的消息和实际接续的任务。真实设备验收仍与 [#20 附件](https://github.com/fliu0068-cmyk/lulu/issues/20) 分开 |
| 网页创建与取回 | [#64](https://github.com/fliu0068-cmyk/lulu/issues/64) 已在发布版源码复现同名覆盖。[#65](https://github.com/fliu0068-cmyk/lulu/pull/65) 在配对两端增加排他创建 | 草稿需在最终基线上重验冲突、拒绝和另批续改。手机收到、打开、版本相符分别记录 |
| Mac 权限与任务审批 | 正式版只查能否列目录。单次文件、项目许可与执行测试各有不同前提 | [U8 验收](docs/plans/2026-12-24-1224-feat-lulu-task-project-permissions-plan.md#u8-安装与真机验收)仍缺系统隐私设置撤权、真实应用可见标题和本人手机证据 |
| 微信显示在线却无回复 | [#27](https://github.com/fliu0068-cmyk/lulu/pull/27) 处理轮询停止后的旧状态，[#30](https://github.com/fliu0068-cmyk/lulu/pull/30) 处理向量推理后的退出异常 | 两项均为草稿。[#25](https://github.com/fliu0068-cmyk/lulu/issues/25) 的系统日志显示 Dock 先请求退出，约 0.29 秒后辅助进程才异常。谁或什么操作触发了请求仍未确认 |
| 发布与回退 | [发布检查 #23](https://github.com/fliu0068-cmyk/lulu/pull/23) 已合入 [`900f090`](https://github.com/fliu0068-cmyk/lulu/commit/900f0902eef26df895c1fa8ce6cb4bcd41823c7c)。[Host 依赖修复 #28](https://github.com/fliu0068-cmyk/lulu/pull/28) 仍是独立草稿 | #23 合入前未查到符合清单的人工复核记录。#22 也不能补作 1.0.4 发布前评审。后续产品草稿需按实际主线重比差异和复验，[打包与回退](docs/lulu-architecture.md#打包与回退)另核 |

## 历史路线图

以下为早期目标。独立微信主管、旧电脑控制和文件回传命令已在 1.0.3 退役。[演进记录](docs/lulu-architecture.md)

### Lulu 1.0.0

- [Mac 安装指南](docs/lulu-install.md)涵盖首次设置、个人微信和可选授权。
- 桌面和微信支持共用所选模型服务，增加兼容接口和本机模型设置。
- 随包提供 Computer Plus、应用和网页辅助组件、证件照候选筛选、图片文字识别和 PDF 提取。
- 微信可显式使用已有绑定。查找论文汇报等大文件时，超过回传限制仍可查看检索信息。

### v1.0.0-beta.2 · 源码预览版

[阶段发布](https://github.com/fliu0068-cmyk/lulu/tree/v1.0.0-beta.2) 包含桌面陪伴、微信主管、原任务续做和独立权限校验。[验收记录](docs/lulu-weixin-release-2026-12-18.md)

### 当时的后续设想

- 在同一任务频繁更新进度、另一任务等待确认时，核对补充能否准确接回原会话。
- 从真实手机发起请求，分别核对文件生成、微信受理和手机收件。
- 验证解锁后的多页控件操作、语音权限和播放，复核并发创建文件时的覆盖风险。
- 发布桌面安装包前核对第三方许可、签名、公证、安装前备份和失败回滚。

[使用指南](docs/README.md) · [变更记录](CHANGELOG.md)
