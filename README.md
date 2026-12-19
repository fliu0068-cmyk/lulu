# Lulu · 噜噜

**住在你 Mac 里的 AI 个人助手。** 帮你找文件、整理资料、跟进昨天的工作。出门在外，也能从微信交代事情。

**[下载 Lulu for Mac ↓](https://github.com/fliu0068-cmyk/lulu/releases/latest/download/Lulu-arm64.dmg)**　·　[安装指南](docs/lulu-install.md)　·　[English](README.en.md)

适用于 Apple Silicon Mac，建议 macOS 14 或更高版本。安装包未经 Apple 公证，系统可能阻止打开。

<p align="center">
  <img src="docs/lulu-onboarding.png" width="720" alt="噜噜在 Mac 上向你打招呼">
</p>

## 直接说你想做的事

> 昨天做的高斯论文汇报 PPT 放哪了？先帮我在文稿里找找。

> 帮我在下载文件夹找一下白底证件照，先别发。

> 我出门了，把刚刚找到的那份简历 PDF 发到我的微信。

> 接着昨天的答辩提纲，把最后一段改得更口语化，保留原稿。

微信找文件时可以指定桌面、文稿或下载目录。照片按本机缩略图筛选候选，仍需你确认。发送附件前请核对文件，微信回传上限为 8 MiB。

## 第一次使用

1. 打开 DMG，将「噜噜」拖入「应用程序」，启动后点「开始设置」。
2. 选择模型服务，填写模型和密钥。支持 DeepSeek、OpenAI、Claude、Gemini 等服务，也能接入兼容接口和本地模型。测试和使用可能产生费用。
3. 想在手机上使用就用本人微信扫码，也可以点「只用桌面」。
4. 离开 Mac 前，在「开始体验」点「检查远程权限…」→「逐项检查」，按系统提示授权。以后可右键点击程序坞中的噜噜复查。

设置完成后向导自动退出。使用微信时请保持 Mac 唤醒、联网并运行噜噜，右键点击程序坞图标可查看连接状态。任务内容及相关文件片段可能发送到你选择的模型服务。请勿把密钥发到聊天里。

[更多使用方法](docs/README.md) · [版本记录](CHANGELOG.md) · [开发工作台](WORKBENCH.md)

桌宠与任务调度基于 zszz3 的 [AgentHerd](https://github.com/zszz3/AgentHerd)。[适配源码](apps/agentherd/) · [MIT 许可](apps/agentherd/LICENSE)
