<h1 align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/lulu-cover-still.webp">
    <img src="docs/images/lulu-cover.webp" width="100%" alt="Lulu · macOS，噜噜在对话框下眨眼">
  </picture>
</h1>

<p align="center">
  <strong>住在 Mac 上的 AI 桌宠</strong><br>
  在桌面交代任务，出门用微信看进度、确认改动。
</p>

<p align="center">
  <a href="#第一次使用"><strong>开始使用</strong></a> · <a href="#在微信取回网页">微信取件</a> · <a href="#主动发现">主动发现</a> · <a href="#噜噜的日常">噜噜的日常</a> · <a href="README.en.md">English</a>
</p>

<table>
  <tr>
    <td align="center" width="33%">
      <picture>
        <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/lulu-read.webp">
        <img src="desktop/renderer/poses/activity-read-24414.webp" height="88" alt="噜噜捧着一本书">
      </picture><br>
      <strong>查进度</strong><br>
      <sub>查看 PR 动态</sub>
    </td>
    <td align="center" width="33%">
      <picture>
        <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/lulu-wait.webp">
        <img src="apps/agentherd/apps/desktop/src/renderer/src/pet/figures/lulu/resting-12024.webp" height="88" alt="噜噜坐着等你确认">
      </picture><br>
      <strong>改网页</strong><br>
      <sub>写入前等你确认</sub>
    </td>
    <td align="center" width="33%">
      <picture>
        <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/lulu-rose.webp">
        <img src="apps/agentherd/apps/desktop/src/renderer/src/pet/figures/lulu/activity-rose.webp" height="88" alt="噜噜戴着墨镜送花">
      </picture><br>
      <strong>取文件</strong><br>
      <sub>取回 HTML 原件</sub>
    </td>
  </tr>
</table>

**只提供源码**　[验证源码](docs/lulu-install.md#从源码验证) · [在 Mac 上构建](docs/lulu-install.md#从源码构建) · [已有安装](docs/lulu-install.md#使用已有安装)

请在 Apple Silicon Mac 上自行构建，建议使用 macOS 14 或更新版本。主线构建也可能显示 1.0.4，比较功能时请核对 `git rev-parse HEAD`。

**独立源码预览**　[在 OpenClaw 上运行 Lulu](apps/lulu-openclaw/README.md) · [连接桌宠与授权目录](apps/lulu-pet/README.md)。使用全新档案，保留旧入口。微信收件和 Mac 真关机仍待现场验证。

## 直接说你想做的事

- **查一个 PR**　“帮我查一下 [React #1](https://github.com/facebook/react/pull/1) 合并了吗？附上来源。”
- **新建网页**　“新建一个独立测试项目，用 Pi 创建 hello.html，页面中央显示 Hello Lulu，不要修改已有项目。”
- **接着改**　“把刚才网页的标题改成蓝色，其他内容别动。”

配对后，桌宠和你的微信共用对话、任务和审批。想改哪一页，就引用哪一份完成报告。**新建和续改网页要分别批准。**

> [!WARNING]
> 历史版 1.0.4 [可能覆盖审批期间出现的同名文件](https://github.com/fliu0068-cmyk/lulu/issues/64)。创建新网页前请核对目录和文件名。如果已有同名文件，拒绝写入，换个名字再试。

## 第一次使用

1. **打开噜噜。** 启动本地构建或已有应用，首次使用点「开始设置」。保留个人档案，一次只运行一个版本。
2. **连接模型。** 选择 DeepSeek、OpenAI 等服务，填入模型 ID 和密钥，点「测试并保存」。也可用[本地兼容接口](docs/lulu-install.md#连接模型)。做网页需要支持工具调用的模型。
3. **选择聊天方式。** 选「只用桌面」可用独立档案。要用微信，请用本人微信扫码，点「关联并启动微信与桌宠」。每次启动后先发 `任务列表` 确认收发。
4. **保持在线。** 使用微信时，请让 Mac 保持唤醒、联网并运行噜噜。可从程序坞[检查文件夹权限](docs/lulu-install.md#离开-mac-前检查权限)。历史版 1.0.4 的「可用」只表示能列目录。

模型测试和使用可能计费。任务内容及相关文件片段可能传给所选模型服务。首次收到本人微信消息后，新的桌面输入、审批和报告也可能同步到微信。请勿在聊天中发送密钥。

<details>
<summary><strong>查看首次设置界面和构建要求</strong></summary>

准备 Xcode 命令行工具、arm64 Node.js 24、npm 和 pnpm 11.18.0。在干净的源码目录运行 `zsh 安装噜噜.command`，生成 `dist/Lulu-arm64.dmg`。首次构建需要联网。本地构建未经 Apple 公证。

<p align="center">
  <img src="docs/lulu-onboarding.png" width="620" alt="首次设置向导依次介绍噜噜、连接模型、连接微信并开始体验">
</p>

</details>

## 在微信取回网页

用上面的 `hello.html` 试一次。**批准写入只会把文件保存到 Mac。要收到附件，还要主动取件。**

1. **审批。** 核对任务目录和文件名，完整引用审批消息，用文字回复卡片上的选项，如 `同意` 或 `拒绝`。
2. **续改。** 想换标题颜色，就引用完成报告说明改动，再审批一次。无需修改可直接取件。
3. **取件。** 完成报告出现取件提示后，**5 分钟内**完整引用这份报告，用文字回复 `直接给我文件`。改过网页就引用最新报告。
4. **核对。** 在手机上打开附件，检查标题和颜色。发送结果不明时先查看微信，避免重复取件。真实手机收件和打开仍待验证。

只可取回已完成的 Pi 独立任务根目录下的 HTML 原件，单个最大 **1 MiB**。写入须由本人在最近 **24 小时**内批准，之后文件内容未变。已有项目中的文件不在范围内。1.0.3 不支持网页取件。

<details>
<summary><strong>不能引用、编号过期，或有两份同名网页？</strong></summary>

- **审批**时发 `待审批`，核对操作，再按提示回复选项和一次性编号。
- **取件**时单独发 `取文件`，核对任务和文件，再按该行回复，例如 `取件 A1B2C3D4`。请换成实际编号。审批码和取件码均为一次性，5 分钟内有效，不能混用。
- 用**主线源码**时，若网页先在桌面完成，可在微信发 `任务列表` 查看补发摘要。能核对原件时才会出现取件提示。同名网页可对照报告和列表中的版本标记，标记本身不能取件。

旧版电脑控制和按路径回传文件的口令已停用。[取件条件与失败提示](docs/README.md#在微信取回网页) · [排查微信连接](docs/README.md#个人微信原生通道)

</details>

## 主动发现

**主线源码可用，默认关闭。** 旧版 1.0.4 不支持主动发现。

假如你最近聊过推理性能，噜噜可以查一条相关的项目更新，告诉你原文怎么说、为什么值得看、还有什么没确认。它也能核对部分岗位、论文和你提供的课程通知。

在「设置 → 主动发现」开启后，点「检查一次」。噜噜会把相关对话、记忆和来信的脱敏片段交给所选模型，可能计费。结果先留在「本地记录」。桌宠提醒和微信同步需要分别开启。噜噜不会替你投递简历或联系他人。

<details>
<summary><strong>看一条发现如何追溯到原文</strong></summary>

<p align="center">
  <img src="docs/images/lulu-local-discovery.png" width="760" alt="主动发现中的 vLLM 示例，列出原文摘录、尚未确认的条件、选题依据和查看原文入口">
</p>

有多条提醒时，点「引用发现」再问「原文在哪？」处理完可标为「已解决」，也可以暂停这个来源。[来源范围、提醒和关闭方法](docs/lulu-install.md#主动发现)

</details>

## 噜噜的日常

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/lulu-hello.webp">
    <img src="apps/agentherd/apps/desktop/src/renderer/src/pet/figures/lulu/activity-greet.webp" width="20%" alt="举手招呼">
  </picture>
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/lulu-guitar.webp">
    <img src="apps/agentherd/apps/desktop/src/renderer/src/pet/figures/lulu/activity-guitar.webp" width="20%" alt="蓝发弹琴">
  </picture>
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/lulu-panda.webp">
    <img src="desktop/renderer/poses/resting-11829.webp" width="20%" alt="熊猫装">
  </picture>
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/lulu-nightcap.webp">
    <img src="desktop/renderer/poses/resting-24430.webp" width="20%" alt="戴上睡帽">
  </picture>
</p>

---

[使用指南](docs/README.md) · [版本记录](CHANGELOG.md) · [路线图](ROADMAP.md) · [架构演进](docs/lulu-architecture.md) · [开发工作台](WORKBENCH.md)

桌宠与任务调度基于 zszz3 的 [AgentHerd](https://github.com/zszz3/AgentHerd)。[适配源码](apps/agentherd/) · [AgentHerd 的 MIT 许可](apps/agentherd/LICENSE) · [动作素材来源](docs/lulu-assets/batch-03.json) · [早期动作清单](desktop/renderer/poses/manifest.json)
