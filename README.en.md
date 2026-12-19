# Lulu · 噜噜

**A personal AI assistant on your Mac.** Find files, organize notes and pick up yesterday’s work. When you’re out, you can reach Lulu through Weixin.

**[Download Lulu for Mac ↓](https://github.com/fliu0068-cmyk/lulu/releases/latest/download/Lulu-arm64.dmg)** · [Setup guide (Chinese)](docs/lulu-install.md) · [中文](README.md)

For Apple Silicon Macs. macOS 14 or newer recommended. Apple has not notarized the app, so macOS may block it.

<p align="center">
  <img src="docs/lulu-onboarding.png" width="720" alt="Lulu welcoming you on Mac">
</p>

## Try asking

> Can you find yesterday’s Gaussian splatting presentation in Documents?

> Look for a white-background ID photo in Downloads. Just show me the candidates.

> Send the résumé PDF we just found to my Weixin.

> Make the last paragraph of yesterday’s presentation notes more conversational. Keep the original.

Weixin file searches cover Desktop, Documents and Downloads. Photo matching uses local thumbnails. Check the candidates yourself before sharing. The attachment limit is 8 MiB.

## Get started

1. Open the DMG, drag 噜噜 to Applications, launch it and select 开始设置.
2. Choose your model and enter your key. Options include DeepSeek, OpenAI, Claude, Gemini, compatible endpoints and local models. Tests and requests may incur charges.
3. Scan with your own Weixin account or choose 只用桌面 for desktop only.
4. Click Lulu to chat. Grant macOS Accessibility access when you want Lulu to interact with apps.

Keep your Mac awake and online with the setup window open when using Weixin. Your model provider may receive task text and relevant file excerpts. Never send API keys in chat.

[Feature guide](docs/README.md) · [Changelog](CHANGELOG.md) · [Development](WORKBENCH.md)

Lulu’s companion and task orchestration build on [AgentHerd](https://github.com/zszz3/AgentHerd) by zszz3. [Adapted source](apps/agentherd/) · [MIT license](apps/agentherd/LICENSE)
