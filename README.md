# Lulu · 噜噜

**在微信里交代工作，回到 Mac 继续。** 噜噜可以帮你找文件、整理资料、跟进任务。你也可以只在桌面上和它聊天。

<p align="center">
  <img src="apps/agentherd/apps/desktop/src/renderer/src/pet/figures/lulu/activity-greet.webp" width="96" alt="噜噜打招呼">
  <img src="apps/agentherd/apps/desktop/src/renderer/src/pet/figures/lulu/activity-guitar.webp" width="96" alt="噜噜弹吉他">
  <img src="apps/agentherd/apps/desktop/src/renderer/src/pet/figures/lulu/activity-rose.webp" width="96" alt="噜噜送玫瑰">
</p>

[安装试用版](docs/lulu-install.md) · [看看怎么用](#用一分钟试试噜噜) · [功能指南](docs/README.md) · [English](README.en.md)

## 第一次使用

当前试用版面向 **Apple Silicon Mac**。在「关于本机」中查看芯片，名称以 Apple M 开头即可确认芯片类型。请准备一个 DeepSeek API Key。测试连接和后续使用都可能产生费用。

- **[下载 v1.0.0-beta.3 预发布版 DMG](https://github.com/fliu0068-cmyk/lulu/releases/download/v1.0.0-beta.3/Lulu-Trial-arm64.dmg)** · [SHA-256 校验文件](https://github.com/fliu0068-cmyk/lulu/releases/download/v1.0.0-beta.3/Lulu-Trial-arm64.dmg.sha256)　打开 DMG，按[安装指南](docs/lulu-install.md)启动应用。镜像尚未经 Apple 公证，请仅使用来源可信的副本。
- **从本仓库源码开始**　按[构建准备说明](docs/lulu-install.md)装好依赖，双击根目录的 `安装噜噜.command`，在本机生成试用镜像。
- **下载的是 [v1.0.0-beta.2](https://github.com/fliu0068-cmyk/lulu/releases/tag/v1.0.0-beta.2)**　这是已发布的旧版源码，使用[旧版安装与升级说明](docs/lulu-beta.md)。

<p align="center">
  <img src="docs/lulu-onboarding.png" width="760" alt="噜噜首次使用向导的欢迎页">
</p>

| 向导 | 你要做什么 |
| --- | --- |
| 1 · 认识噜噜 | 打开试用版，点击「开始设置」。 |
| 2 · 连接模型 | 在 Mac 上输入 API Key，测试 DeepSeek Flash 连接。请勿把密钥发到聊天里。 |
| 3 · 连接微信 | 用本人微信扫码，按提示确认关联。只用桌面可以跳过。 |
| 4 · 开始体验 | 用下面的示例试第一件事。选择了微信时，先从手机发一句话，确认能收到回复。 |

## 用一分钟试试噜噜

在桌面或已连接的微信里，分两次发送下面的内容。用这组样例就能试，不需要上传自己的文件。

> **你**　周一有 500 件库存，周二发出 120 件，周三收到 80 件。帮我按天列出结余。
>
> **你**　把少于 400 件的日期单独标出来。

你可以自己核对结果。三天的结余依次是 **500、380、460 件**，只有周二低于 400 件。想试电脑任务，可以再请噜噜把表格写入工作目录中的新文档，回读并告诉你保存位置。

## 还能让噜噜做什么？

| 想做的事 | 可以这样说 |
| --- | --- |
| 找回文件 | “在我允许访问的目录里找一下上周的报价单，先列出文件名。” |
| 继续任务 | “给刚才的报告补一份低库存清单，另存为新文件。” |
| 查看进度 | “刚才的任务做到哪一步了？有没有等我确认的事？” |
| 记住偏好 | “以后给我汇报时，先说结论，再列数据。” |
| 了解费用 | 在微信里问“今天花了多少钱？”费用统计只涵盖已记录的用量。 |

部分能力需要额外组件、执行器或授权。查看[功能指南](docs/README.md)了解附件、语音和定时简报。

## 数据、权限和交付

- 微信处理电脑任务时，请让 Mac 保持唤醒、联网，保持相关服务运行。绑定记录只说明本机保存过账号，在线状态要看实际收发。
- 模型服务可能收到任务文字、相关文件内容、语音转写和必要的界面信息。首次体验请使用无敏感信息的样例。
- 预发布版的微信入口禁用了 Computer Plus 图形界面操作。检测到旧版微信数据库时，请选择「只用桌面」。
- 发送附件前请核对文件与接收人。微信接口受理后，仍需在手机上确认收到并能打开。[查看以往验证范围](docs/lulu-weixin-release-2026-12-18.md)

## 开发与来源

[桌面端](apps/agentherd/apps/desktop/) · [微信连接](scripts/lulu-v2/weixin/) · [微信主管](scripts/lulu-v2/weixin-supervisor/) · [路线图](ROADMAP.md) · [变更记录](CHANGELOG.md)

噜噜从 [MiniHarness 代码维护工作台](WORKBENCH.md) 演进而来。桌宠和任务调度基于 zszz3 的 [AgentHerd](https://github.com/zszz3/AgentHerd)，在此基础上加入微信续聊、个人工作流和中文语聊。[适配源码](apps/agentherd/) · [AgentHerd MIT 许可](apps/agentherd/LICENSE)
