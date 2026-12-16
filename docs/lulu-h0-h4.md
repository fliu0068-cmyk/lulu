# 噜噜第二轮 · H0–H4

## H0 代码复核

| 环节 | 本地证据 | 取舍 |
| --- | --- | --- |
| 偏好 | 旧版 src/mini_harness/lulu/preferences.py 记录五类重复反馈候选，brain.py 把记忆文字放进消息。新版 packages/herder/src/memory-jobs.ts 已有复盘和证据检查 | 保留原生复盘，补充跨端长期意图识别。一次性语气要求不覆盖长期偏好 |
| 连续性 | supervisor.mjs 的六轮历史随进程消失。ADR 0119、0122 隔离桌面和微信，lulu-shared.ts 提供版本化笔记 | 只把本人明确指定的材料和工作流结果交给双端续聊。已有共享笔记不自动提供给模型 |
| 任务 | agent-models.ts、tools.ts 已按模型和难度选执行器，但模型支持列表与安装列表可能不重合。host.ts 的 weixinStart 固定用 Pi | 优先在兼容执行器中选择。保留用户点名、仅手动执行器、微信任务预览和授权边界 |
| 技能 | 原有 catalog-tools.ts 面向已安装工具，lulu-natural.ts 面向目标草稿，均不负责复用个人文字分析步骤 | 单独提供可保存和重用的文字工作流。不给模板命令执行或外发权限 |
