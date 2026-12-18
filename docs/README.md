# Lulu 使用与开发

## 当前入口

请按[安装与升级指南](lulu-beta.md)构建桌面端并完成微信绑定。日常使用双击根目录的 `启动噜噜.command`，由统一主管启动桌面端和微信监听。

[验收记录](lulu-weixin-release-2026-12-18.md) · [本机构建与备份](lulu-h9-h10.md)

## 功能指南

[成果自检、自动复盘与经验复用](lulu-k-review.md)

[联合分析、任务主动跟进与双端复盘](lulu-j-work.md)

[AH 能力核对与 I 系列执行记录](lulu-i-integration.md)

| 想做什么 | 说明 |
| --- | --- |
| 记住工作习惯、续聊、复用流程 | [H1+～H4+](lulu-h0-h4.md)（以增强版为准） |
| 操作工作目录、收发附件 | [H5～H6](lulu-h5-h6.md) |
| 订阅简报、开启安静陪伴 | [H7～H8](lulu-h7-h8.md) |
| 听写、语聊、设置每日预算、恢复数据库 | [H9～H10](lulu-h9-h10.md) |

## 开发

从源码准备 macOS 预览环境，使用 Node.js 24 LTS 和仓库指定的 pnpm。以下命令从仓库根目录执行，最后一步仅构建本地候选包。

```sh
(cd apps/agentherd && pnpm install --frozen-lockfile)
(cd scripts/lulu-v2/weixin && npm ci)
(cd apps/agentherd/apps/desktop && node scripts/package-mac.ts --local-preview --candidate)
```

[桌面基座](../apps/agentherd/README.zh-CN.md) · [旧工作台](../WORKBENCH.md) · [路线图](../ROADMAP.md) · [变更记录](../CHANGELOG.md)

## 历史资料

[早期档案索引](lulu-archive.md) · [迁移记录](lulu-agentherd-migration.md) · [品牌迁移前快照](lulu-status.md)

这些记录中的运行状态、分支关系、绝对路径和测试数字仅对应记录当时。当前入口和目录以本页及兼容路径文档为准。
