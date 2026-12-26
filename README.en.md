# Lulu · 噜噜

**A personal AI assistant on your Mac.** Find files, organize notes and pick up yesterday’s work. When you’re out, you can reach Lulu through Weixin.

**[Download Lulu for Mac ↓](https://github.com/fliu0068-cmyk/lulu/releases/latest/download/Lulu-arm64.dmg)** · [Setup guide (Chinese)](docs/lulu-install.md) · [中文](README.md)

For Apple Silicon Macs. macOS 14 or newer recommended. Apple has not notarized the app, so macOS may block it.

<p align="center">
  <img src="docs/lulu-onboarding.png" width="720" alt="Lulu welcoming you on Mac">
</p>

**[Release 1.0.4](https://github.com/fliu0068-cmyk/lulu/releases/tag/v1.0.4)** lets you create a standalone page, revise it and [request the HTML file in Weixin (Chinese)](docs/README.md#在微信取回网页). The size limit is 1 MiB. The 1.0.3 build at `caab665` does not support HTML pickup. [Compare versions](ROADMAP.md).

**Check the filename before approving.** If another program saves a file there while approval is pending, 1.0.4 can overwrite it. Refuse that write and choose a different name. Receipt and opening the file on a phone remain unverified.

## Try asking

> Check whether https://github.com/facebook/react/pull/1 was merged and show the source.

> Use Pi to create hello.html in a new, separate project. Center the words Hello Lulu. Leave existing projects untouched.

> Change the heading on that page to blue and leave everything else alone.

After each launch, send `任务列表` from your own Weixin account and check for a reply. Approving a write does not send an attachment. Within five minutes, quote the full report offering the page and type `直接给我文件`. If you can’t quote it, send `取文件` by itself.

Weixin and the pet share one Herder, task list and approval queue. After first contact, desktop prompts and reports may also reach your phone. Quote an approval and reply 同意 or 拒绝. Send 待审批 for a one-use fallback code. Legacy phone-only desktop automation and file-return commands have been retired.

## Get started

1. Open the DMG, drag 噜噜 to Applications, launch it and select 开始设置.
2. Choose your model and enter your key. Options include DeepSeek, OpenAI, Claude, Gemini, compatible endpoints and local models. Tests and requests may incur charges.
3. Scan with your own Weixin account or choose 只用桌面 for desktop only.
4. Before leaving your Mac, choose “检查远程权限…” → “逐项检查” on the last setup screen. Follow the macOS prompts. You can repeat the checks from Lulu’s Dock menu.

Folder checks are optional. “可用” confirms that Lulu can list a folder. Write access is checked when you try to save a file.

Setup closes automatically. Keep Lulu running and your Mac awake and online for Weixin. Right-click Lulu in the Dock to check the connection. Your model provider may receive task text and relevant file excerpts. Never send API keys in chat.

[Feature guide](docs/README.md) · [Changelog](CHANGELOG.md) · [Development](WORKBENCH.md)

Lulu’s companion and task orchestration build on [AgentHerd](https://github.com/zszz3/AgentHerd) by zszz3. [Adapted source](apps/agentherd/) · [MIT license](apps/agentherd/LICENSE)
