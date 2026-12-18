# Lulu · 噜噜

在微信里交代目标，让 Mac 上的 Lulu 查找资料、操作应用、跟进后台任务，把结果带回对话。

**[v1.0.0-beta.1 · macOS 源码预览版](https://github.com/fliu0068-cmyk/lulu/releases/tag/v1.0.0-beta.1)**　[安装、升级与回退](docs/lulu-beta.md) · [English](README.en.md)

<p align="center">
  <img src="apps/agentherd/apps/desktop/src/renderer/src/pet/figures/lulu/activity-greet.webp" width="96" alt="噜噜打招呼">
  <img src="apps/agentherd/apps/desktop/src/renderer/src/pet/figures/lulu/activity-guitar.webp" width="96" alt="噜噜弹吉他">
  <img src="apps/agentherd/apps/desktop/src/renderer/src/pet/figures/lulu/activity-rose.webp" width="96" alt="噜噜送玫瑰">
</p>

## 在微信里继续一件工作

> **你**　用这周的出入库记录算出每天的结余，在任务目录新建一份库存报告，写好后回读检查。
>
> **你**　再单独写一份低库存清单，标出低于 300 件的日期。
>
> **你**　这两份先留在电脑上。接着帮我看看另一个任务的进度。

这是用法示例。实测中，Lulu 将补充交回同一条 Pi 会话，执行器报告周四剩 295 件、周五剩 257 件。这个例子验证了任务续做和本地回读，手机收件需要另行确认。

## 日常使用

- **记忆与对话**　保存偏好和常用流程，按话题跨端续聊。
- **工作与陪伴**　整理文件、跟进任务，按约定时间发送简报。
- **语音**　本机中文听写，支持朗读和打断。语聊会把识别文字发送给配置的模型。

[使用指南](docs/README.md) · [路线图](ROADMAP.md) · [变更记录](CHANGELOG.md)

本次发布提供源码和校验值。首次使用请按[安装指南](docs/lulu-beta.md)构建本地预览版。根目录的 `启动噜噜.command` 仍打开旧版。

## 微信主管

在本人绑定的微信里直接描述目标。DeepSeek Flash 可以选择工具、观察 Mac 辅助功能界面并核对操作结果，也能把较长的工作交给 AgentHerd 和 Pi。待确认的任务保留进度，其他任务可继续。每个动作仍须通过独立权限校验。

- **中途补充** 可以在任务运行时追加要求。续做新建文档时，主管只按本次明确指定的文件重新核验。旧授权不会自动沿用。
- **界面操作** 需要已授权的 Lulu Computer Plus。模型可以操作应用暴露的控件，无法保证任意窗口都可读取。任务文本和必要的界面信息会发送给配置的模型。
- **后台跟进** 已登记的任务默认跟进六小时。重启后恢复未完成的观察。发送结果不明时不自动重发，微信接口受理无法证明手机已收件。
- **运行前提** macOS、Node.js 24 或更新版本、Python 3、已安装项目和微信依赖、已配置模型及桌面微信绑定。仅在受信任的本地检出中运行。不要提交本地配置、绑定库或聊天记录。

从仓库根目录管理同一个监听，切换前先检查当前进程。

```sh
cd scripts/lulu-v2/weixin-supervisor
./switch.command check       # 预检，不切换
./switch.command restart     # 从本仓库启动或更新主管，短暂中断轮询
# 仅需要回退时执行 ./switch.command original
```

首次从外部副本迁移时，将 `LULU_PREVIOUS_SUPERVISOR` 设为原监听目录的绝对路径，再预检和切换。运行日志会标出 Git 版本。切换不会重新签名原生组件。原版监听和主管内的「旧版模式」可分别回退。

[主管源码](scripts/lulu-v2/weixin-supervisor/) · [部署与验收记录](docs/lulu-weixin-release-2026-12-18.md)

## 项目来源

Lulu 从 [MiniHarness 代码维护工作台](WORKBENCH.md) 演进而来。新版沿用 [zszz3 的 AgentHerd](https://github.com/zszz3/AgentHerd) 桌宠框架和任务调度，在此基础上加入微信续聊、个人工作流和中文语聊。

[本仓库中的适配源码](apps/agentherd/) · [AgentHerd 的 MIT 许可](apps/agentherd/LICENSE)
