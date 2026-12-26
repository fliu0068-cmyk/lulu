# Lulu · 噜噜

**住在你 Mac 里的 AI 个人助手。** 帮你查资料、写代码、跟进任务。出门在外，也能从微信交代事情。

**[从源码验证 Lulu](docs/lulu-install.md#从源码验证)**　·　[设置指南](docs/lulu-install.md)　·　[English](README.en.md)

Lulu 只提供源码。本地构建需要 Apple Silicon Mac，建议使用 macOS 14 或更高版本。已有安装请保留个人档案，只运行一个版本。1.0.4 [可能覆盖审批期间新出现的同名文件](https://github.com/fliu0068-cmyk/lulu/issues/64)。发现重名请拒绝写入。

<p align="center">
  <img src="docs/lulu-onboarding.png" width="720" alt="噜噜在 Mac 上向你打招呼">
</p>

## 直接说你想做的事

> 帮我查一下这个 PR 是否合并了，给出来源链接。https://github.com/facebook/react/pull/1

> 在一个新文件夹中创建 hello.html，居中显示 Hello Lulu，不要修改已有项目。

> 任务列表

微信与桌宠共用主管、任务和审批。首次收到微信消息后，桌面输入和任务通知也可能发到本人微信。请引用对应审批消息回复「同意」或「拒绝」。无法引用时发送「待审批」获取一次性编号。旧版独立电脑控制和文件回传口令已退役。[架构演进](docs/lulu-architecture.md)

## 在微信拿到网页

发「帮我新建一个测试项目，创建 hello.html，居中显示 Hello Lulu，不要修改已有项目」。核对审批里的文件位置后同意。出现取件提示后，引用那条完成报告回复「直接给我文件」。也可以单独发「取文件」，用列表里的编号选择。修改后请引用新的报告。

只支持最近 24 小时独立任务中由本人批准、文件内容仍相符的 HTML。看到路径或完成报告时，文件可能还在 Mac 上。请以微信实际收到并能打开附件为准。

## 第一次使用

1. 打开本地构建或已有的「噜噜」，首次使用点「开始设置」。
2. 选择模型服务，填写模型和密钥。支持 DeepSeek、OpenAI、Claude、Gemini 等服务，也能接入兼容接口和本地模型。测试和使用可能产生费用。
3. 想在手机上使用就用本人微信扫码，也可以点「只用桌面」。
4. 离开 Mac 前，在「开始体验」点「检查远程权限…」→「逐项检查」，按系统提示授权。以后可右键点击程序坞中的噜噜复查。

设置完成后向导自动退出。使用微信时请保持 Mac 唤醒、联网并运行噜噜，右键点击程序坞图标可查看连接状态。任务内容及相关文件片段可能发送到你选择的模型服务。请勿把密钥发到聊天里。

[更多使用方法](docs/README.md) · [版本记录](CHANGELOG.md) · [开发工作台](WORKBENCH.md)

桌宠与任务调度基于 zszz3 的 [AgentHerd](https://github.com/zszz3/AgentHerd)。[适配源码](apps/agentherd/) · [MIT 许可](apps/agentherd/LICENSE)
