# Lulu

A personal AI companion for macOS. Remember preferences, follow up on tasks and continue selected conversations in Weixin.

<p align="center">
  <img src="apps/agentherd/apps/desktop/src/renderer/src/pet/figures/lulu/activity-greet.webp" width="96" alt="Lulu waving hello">
  <img src="apps/agentherd/apps/desktop/src/renderer/src/pet/figures/lulu/activity-guitar.webp" width="96" alt="Lulu playing guitar">
  <img src="apps/agentherd/apps/desktop/src/renderer/src/pet/figures/lulu/activity-rose.webp" width="96" alt="Lulu with a rose">
</p>

[中文](README.md) · [Setup](docs/README.md) · [Roadmap](ROADMAP.md)

- Save reusable workflows and pick up a topic on another device.
- Work with local files and schedule daily summaries.
- Dictate in Mandarin on device. Voice chat sends transcripts to your configured model.

## [v1.0.0-beta.1 · macOS source preview](https://github.com/fliu0068-cmyk/lulu/releases/tag/v1.0.0-beta.1)

Ask Lulu for a report in Weixin, add a request while the task runs, then check another task. DeepSeek Flash selects tools and can delegate longer work to AgentHerd and Pi. Follow-ups can return to the same task. New document permissions are checked for the current turn. A pending approval can wait while other work continues.

[Build, test and roll back](docs/lulu-beta.md) · [Validation notes](docs/lulu-weixin-release-2026-12-18.md) (Chinese)

The release includes source and checksums. The root launcher still opens the previous app. Start with macOS, Node.js 24, pnpm, Python 3 and Xcode command line tools. Run the Weixin tests from the repository root after installing dependencies.

```sh
(cd apps/agentherd && pnpm install --frozen-lockfile)
(cd scripts/lulu-v2/weixin && npm ci)
(cd scripts/lulu-v2/weixin-supervisor && node --test *.test.mjs ../weixin/*.test.mjs)
```

Task text and relevant interface data may reach the configured model. Computer Use depends on Accessibility permissions and the controls each app exposes. A locked screen can prevent observation. A Weixin API receipt alone cannot confirm delivery to your phone.

### Credits

Lulu grew out of the [MiniHarness workbench](WORKBENCH.md). The desktop app builds on [AgentHerd](https://github.com/zszz3/AgentHerd) by zszz3 for its desktop pet and agent orchestration. Lulu adds Weixin conversations, personal workflows and Mandarin voice chat.

[Adapted source](apps/agentherd/) · [AgentHerd MIT license](apps/agentherd/LICENSE)
