# Lulu · 噜噜

**Start a task in Weixin and pick it up on your Mac.** Lulu helps you find files, organize information and follow up on work. You can also chat with the desktop companion without connecting Weixin.

<p align="center">
  <img src="apps/agentherd/apps/desktop/src/renderer/src/pet/figures/lulu/activity-greet.webp" width="96" alt="Lulu waving hello">
  <img src="apps/agentherd/apps/desktop/src/renderer/src/pet/figures/lulu/activity-guitar.webp" width="96" alt="Lulu playing guitar">
  <img src="apps/agentherd/apps/desktop/src/renderer/src/pet/figures/lulu/activity-rose.webp" width="96" alt="Lulu with a rose">
</p>

[Installation guide (Chinese)](docs/lulu-install.md) · [Try an example](#try-lulu-in-a-minute) · [Feature guide (Chinese)](docs/README.md) · [中文](README.md)

## First steps

This preview targets **Apple Silicon Macs**. Check **About This Mac** for an Apple M-series chip. Have a DeepSeek API key ready. Both the connection test and subsequent requests may incur charges.

- **[Download the v1.0.0-beta.3 prerelease DMG](https://github.com/fliu0068-cmyk/lulu/releases/download/v1.0.0-beta.3/Lulu-Trial-arm64.dmg)** · [SHA-256 checksum](https://github.com/fliu0068-cmyk/lulu/releases/download/v1.0.0-beta.3/Lulu-Trial-arm64.dmg.sha256). Open the DMG and follow the [installation guide](docs/lulu-install.md). Apple has not notarized the image. Use only a copy you trust.
- **Building from this source tree?** Install the [build prerequisites](docs/lulu-install.md), then double-click `安装噜噜.command` in the repository root to build the preview image locally.
- **Downloaded [v1.0.0-beta.2](https://github.com/fliu0068-cmyk/lulu/releases/tag/v1.0.0-beta.2)?** This earlier source release has [separate setup and upgrade instructions](docs/lulu-beta.md).

<p align="center">
  <img src="docs/lulu-onboarding.png" width="760" alt="Welcome screen in the Lulu setup wizard">
</p>

| Setup screen | What to do |
| --- | --- |
| 1 · Meet Lulu | Open the preview and select “开始设置” to begin. |
| 2 · Connect a model | Enter your API key on your Mac and test DeepSeek Flash. Keep the key out of chat. |
| 3 · Connect Weixin | Scan the QR code with your own account and confirm the link. Skip this step for desktop-only use. |
| 4 · Get started | Try the example below. If you connected Weixin, send a message from your phone and check for a reply. |

## Try Lulu in a minute

Send these two messages separately on your desktop or in a connected Weixin chat. No file upload is needed.

> **You**　I had 500 items in stock on Monday. I shipped 120 on Tuesday and received 80 on Wednesday. Make a table showing the closing stock each day.
>
> **You**　Highlight the days with fewer than 400 items.

Check the result against **500, 380 and 460 items**. Only Tuesday should be highlighted. To try a computer task, ask Lulu to save the table in a new document in the working folder, read it back and tell you where it was saved.

## What else can I try?

| Goal | Example |
| --- | --- |
| Find a file | “Look for last week's quotes in the folders I've allowed. Show me the filenames first.” |
| Continue a task | “Add a low-stock list to the report we just made. Save it as a separate file.” |
| Check progress | “How far along is the task? Is anything waiting for my approval?” |
| Save a preference | “Start my reports with the conclusion, then show the figures.” |
| Review costs | Ask “今天花了多少钱？” in Weixin for today's recorded spending. Some usage may be unreported. |

Some features require extra components, agents or permissions. The [feature guide](docs/README.md) covers attachments, voice and scheduled briefings.

## Data, permissions and delivery

- To use your Mac from Weixin, keep it awake and online with the relevant services running. A saved account link alone cannot verify connectivity.
- Your model provider may receive task text, relevant file contents, speech transcripts and necessary interface details. Start with non-sensitive sample data.
- The prerelease disables Computer Plus GUI actions through Weixin. If an older Weixin database is detected, choose desktop-only mode (只用桌面).
- Check the file and recipient before sending. After Weixin accepts an attachment, verify that it arrived and opens on your phone. [Earlier validation notes (Chinese)](docs/lulu-weixin-release-2026-12-18.md)

## Development and credits

[Desktop](apps/agentherd/apps/desktop/) · [Weixin connection](scripts/lulu-v2/weixin/) · [Weixin supervisor](scripts/lulu-v2/weixin-supervisor/) · [Roadmap](ROADMAP.md) · [Changelog](CHANGELOG.md)

Lulu grew out of the [MiniHarness workbench](WORKBENCH.md). Its desktop companion and task orchestration build on [AgentHerd](https://github.com/zszz3/AgentHerd) by zszz3. Lulu adds Weixin conversations, personal workflows and Mandarin voice chat. [Adapted source](apps/agentherd/) · [AgentHerd MIT license](apps/agentherd/LICENSE)
