# Lulu · 噜噜

住在 Mac 桌面上的个人 AI 助手。记住你的偏好，跟进任务，也能在微信里接着聊。

<p align="center">
  <img src="apps/agentherd/apps/desktop/src/renderer/src/pet/figures/lulu/activity-greet.webp" width="96" alt="噜噜打招呼">
  <img src="apps/agentherd/apps/desktop/src/renderer/src/pet/figures/lulu/activity-guitar.webp" width="96" alt="噜噜弹吉他">
  <img src="apps/agentherd/apps/desktop/src/renderer/src/pet/figures/lulu/activity-rose.webp" width="96" alt="噜噜送玫瑰">
</p>

[快速开始](docs/README.md) · [开发路线](ROADMAP.md) · [English](README.en.md)

- **记忆与对话**　保存偏好和常用流程，按话题跨端续聊。
- **工作与陪伴**　整理文件、跟进任务，按约定时间发送简报。
- **语音**　本机中文听写，支持朗读和打断。语聊会把识别文字发送给配置的模型。

**预览阶段** · 正在准备 `v1.0.0-beta.1`。根目录的 `启动噜噜.command` 仍打开旧版，避免影响已有用户。

### 项目来源

Lulu 从 [MiniHarness 代码维护工作台](WORKBENCH.md) 演进而来。新版沿用 [zszz3 的 AgentHerd](https://github.com/zszz3/AgentHerd) 桌宠框架和任务调度，在此基础上加入微信续聊、个人工作流和中文语聊。

[本仓库中的适配源码](apps/agentherd/) · [AgentHerd 的 MIT 许可](apps/agentherd/LICENSE)
