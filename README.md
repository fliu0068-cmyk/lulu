# Lulu · 噜噜

**住在你 Mac 里的 AI 个人助手。** 帮你查资料、写代码、跟进任务。出门在外，也能从微信交代事情。

**[下载 Lulu for Mac ↓](https://github.com/fliu0068-cmyk/lulu/releases/latest/download/Lulu-arm64.dmg)**　·　[安装指南](docs/lulu-install.md)　·　[English](README.en.md)

适用于 Apple Silicon Mac，建议 macOS 14 或更高版本。安装包未经 Apple 公证，系统可能阻止打开。

<p align="center">
  <img src="docs/lulu-onboarding.png" width="720" alt="噜噜在 Mac 上向你打招呼">
</p>

## 直接说你想做的事

> 帮我查一下这个 PR 是否合并了，给出来源链接。https://github.com/facebook/react/pull/1

> 在一个新文件夹中创建 hello.html，居中显示 Hello Lulu，不要修改已有项目。

> 任务列表

微信与桌宠共用主管、任务和审批。首次收到微信消息后，桌面输入和任务通知也可能发到本人微信。请引用对应审批消息，按卡片上的完整选项回复。无法引用时发送「待审批」获取一次性编号。旧版独立电脑控制和文件回传口令已退役。[架构演进](docs/lulu-architecture.md)

## 在微信拿到网页

发「帮我新建一个测试项目，创建 hello.html，居中显示 Hello Lulu，不要修改已有项目」。核对审批里的文件位置后同意。出现取件提示后，引用那条完成报告回复「直接给我文件」。修改后请引用新的报告。

无法引用或编号已过期时，单独发「取文件」。在开发预览版中，先对照完成报告和列表里的版本标记（如 `31D7-2C0B-6AE4`），再回复该行的 `取件 A1B2C3D4`，把示例换成实际编号。编号五分钟内有效，只能用一次。两份网页即使都叫 `hello.html` 且大小相同，也能根据版本区分。仅发版本标记不能取件。

只支持最近 24 小时独立任务中由本人批准、文件内容仍相符的 HTML。看到路径或完成报告时，文件可能还在 Mac 上。请以微信实际收到并能打开附件为准。

## 第一次使用

1. 打开 DMG，将「噜噜」拖入「应用程序」，启动后点「开始设置」。
2. 选择模型服务，填写模型和密钥。支持 DeepSeek、OpenAI、Claude、Gemini 等服务，也能接入兼容接口和本地模型。测试和使用可能产生费用。
3. 想在手机上使用就用本人微信扫码，也可以点「只用桌面」。
4. 离开 Mac 前，在「开始体验」点「检查远程权限…」→「逐项检查」，按需处理系统提示。1.0.4 的「可用」仅表示能列目录。以后可右键点击程序坞中的噜噜复查。[开发预览的试写检查](docs/lulu-install.md#离开-mac-前检查权限)需另行点选。

设置完成后向导自动退出。使用微信时请保持 Mac 唤醒、联网并运行噜噜，右键点击程序坞图标可查看连接状态。任务内容及相关文件片段可能发送到你选择的模型服务。请勿把密钥发到聊天里。

[更多使用方法](docs/README.md) · [版本记录](CHANGELOG.md) · [开发工作台](WORKBENCH.md)

桌宠与任务调度基于 zszz3 的 [AgentHerd](https://github.com/zszz3/AgentHerd)。[适配源码](apps/agentherd/) · [MIT 许可](apps/agentherd/LICENSE)
