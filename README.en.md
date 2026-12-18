# Lulu

A personal AI companion for macOS. Remember preferences, follow up on tasks and continue selected conversations in Weixin.

<p align="center">
  <img src="apps/agentherd/apps/desktop/src/renderer/src/pet/figures/lulu/activity-greet.webp" width="96" alt="Lulu waving hello">
  <img src="apps/agentherd/apps/desktop/src/renderer/src/pet/figures/lulu/activity-guitar.webp" width="96" alt="Lulu playing guitar">
  <img src="apps/agentherd/apps/desktop/src/renderer/src/pet/figures/lulu/activity-rose.webp" width="96" alt="Lulu with a rose">
</p>

## [Lulu v1.0.0-beta.1 · macOS source preview](https://github.com/fliu0068-cmyk/lulu/releases/tag/v1.0.0-beta.1)

Give Lulu a task in Weixin, add instructions and follow its progress. DeepSeek Flash can use Mac controls and delegate work to AgentHerd and Pi. Independent permission checks remain in place.

Use the [tagged source and README](https://github.com/fliu0068-cmyk/lulu/blob/v1.0.0-beta.1/README.en.md) for this release. The main branch retains the earlier runtime. The preview includes source and SHA-256 checksums and requires a local build.

## Main branch guide

[中文](README.md) · [Setup](docs/README.md) · [Roadmap](ROADMAP.md)

- Save reusable workflows and pick up a topic on another device.
- Work with local files and schedule daily summaries.
- Dictate in Mandarin on device. Voice chat sends transcripts to your configured model.

The root launcher still opens the previous desktop app.

### Credits

Lulu grew out of the [MiniHarness workbench](WORKBENCH.md). The desktop app builds on [AgentHerd](https://github.com/zszz3/AgentHerd) by zszz3 for its desktop pet and agent orchestration. Lulu adds Weixin conversations, personal workflows and Mandarin voice chat.

[Adapted source](apps/agentherd/) · [AgentHerd MIT license](apps/agentherd/LICENSE)
