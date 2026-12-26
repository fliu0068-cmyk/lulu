# Lulu · 噜噜

**A personal AI assistant on your Mac.** Find files, organize notes and pick up yesterday’s work. When you’re out, you can reach Lulu through Weixin.

**[Verify Lulu from source](docs/lulu-install.md#从源码验证)** · [Setup guide (Chinese)](docs/lulu-install.md) · [中文](README.md)

Lulu is distributed as source only. Local builds require an Apple Silicon Mac. We recommend macOS 14 or later. Keep your existing profile and run only one copy. On 1.0.4, [approving a new page can overwrite a file saved while the card was open](https://github.com/fliu0068-cmyk/lulu/issues/64). Reject the write if the name is already taken.

<p align="center">
  <img src="docs/lulu-onboarding.png" width="720" alt="Lulu welcoming you on Mac">
</p>

## Try asking

> Check whether https://github.com/facebook/react/pull/1 was merged and show the source.

> Create hello.html in a fresh folder without modifying existing projects.

Weixin and the pet share one Herder, task list and approval queue. After first contact, desktop prompts and reports may also reach your phone. Quote an approval and reply 同意 or 拒绝. Send 待审批 for a one-use fallback code. Legacy phone-only desktop automation and file-return commands have been retired.

## Collect a page in Weixin

Ask Lulu to create a new project with one named file such as `hello.html`.
Check the destination before approving the write. Quote the completion
report that offers the file and reply 直接给我文件. You can also send
取文件 and use the code beside the page you want. After an edit, use
the new report. Only matching HTML files from approved standalone tasks
in the last 24 hours qualify. Confirm receipt by opening the attachment
on your phone.

## Get started

1. Launch a local build or an existing copy of 噜噜 and select 开始设置.
2. Choose your model and enter your key. Options include DeepSeek, OpenAI, Claude, Gemini, compatible endpoints and local models. Tests and requests may incur charges.
3. Scan with your own Weixin account or choose 只用桌面 for desktop only.
4. Before leaving your Mac, choose “检查远程权限…” → “逐项检查” on the last setup screen. Follow the macOS prompts. You can repeat the checks from Lulu’s Dock menu.

Setup closes automatically. Keep Lulu running and your Mac awake and online for Weixin. Right-click Lulu in the Dock to check the connection. Your model provider may receive task text and relevant file excerpts. Never send API keys in chat.

[Feature guide](docs/README.md) · [Changelog](CHANGELOG.md) · [Development](WORKBENCH.md)

Lulu’s companion and task orchestration build on [AgentHerd](https://github.com/zszz3/AgentHerd) by zszz3. [Adapted source](apps/agentherd/) · [MIT license](apps/agentherd/LICENSE)
