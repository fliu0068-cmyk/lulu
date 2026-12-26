# Lulu · 噜噜

**住在你 Mac 里的 AI 个人助手。** 帮你查资料、写代码、跟进任务。出门在外，也能从微信交代事情。

**[下载 Lulu for Mac ↓](https://github.com/fliu0068-cmyk/lulu/releases/latest/download/Lulu-arm64.dmg)**　·　[安装指南](docs/lulu-install.md)　·　[English](README.en.md)

适用于 Apple Silicon Mac，建议 macOS 14 或更高版本。安装包未经 Apple 公证，系统可能阻止打开。

<p align="center">
  <img src="docs/lulu-onboarding.png" width="720" alt="噜噜在 Mac 上向你打招呼">
</p>

**[1.0.4 正式版](https://github.com/fliu0068-cmyk/lulu/releases/tag/v1.0.4)**　可以在微信新建独立网页，接着修改，再[按需取回 HTML 原件](docs/README.md#在微信取回网页)（最大 1 MiB）。从 `caab665` 构建的 1.0.3 不支持网页取件。[查看版本差异](ROADMAP.md)

**批准前请核对文件名。** 等待审批时如果已有其他程序保存了同名文件，1.0.4 可能覆盖它。请拒绝这次写入，换名再试。真实手机收件与打开仍待验证。

## 直接说你想做的事

> 帮我查一下这个 PR 是否合并了，给出来源链接。https://github.com/facebook/react/pull/1

> 新建一个独立测试项目，用 Pi 创建 hello.html，页面中央显示 Hello Lulu，不要修改已有项目。

> 把刚才网页的标题改成蓝色，其他内容保持不变。

每次启动后，先在本人微信发「任务列表」确认收发。批准写入不会自动发送附件。收到取件提示后，五分钟内完整引用报告回复「直接给我文件」。无法引用时单独发「取文件」。

微信与桌宠共用主管、任务和审批。首次收到微信消息后，桌面输入和任务通知也可能发到本人微信。请引用对应审批消息回复「同意」或「拒绝」。无法引用时发送「待审批」获取一次性编号。旧版独立电脑控制和文件回传口令已退役。[架构演进](docs/lulu-architecture.md)

## 第一次使用

检查文件夹是可选步骤。「可用」只表示能列出目录，写入要在实际操作时确认。

1. 打开 DMG，将「噜噜」拖入「应用程序」，启动后点「开始设置」。
2. 选择模型服务，填写模型和密钥。支持 DeepSeek、OpenAI、Claude、Gemini 等服务，也能接入兼容接口和本地模型。测试和使用可能产生费用。
3. 想在手机上使用就用本人微信扫码，也可以点「只用桌面」。
4. 离开 Mac 前，在「开始体验」点「检查远程权限…」→「逐项检查」，按系统提示授权。以后可右键点击程序坞中的噜噜复查。

设置完成后向导自动退出。使用微信时请保持 Mac 唤醒、联网并运行噜噜，右键点击程序坞图标可查看连接状态。任务内容及相关文件片段可能发送到你选择的模型服务。请勿把密钥发到聊天里。

[更多使用方法](docs/README.md) · [版本记录](CHANGELOG.md) · [开发工作台](WORKBENCH.md)

桌宠与任务调度基于 zszz3 的 [AgentHerd](https://github.com/zszz3/AgentHerd)。[适配源码](apps/agentherd/) · [MIT 许可](apps/agentherd/LICENSE)
