<h1 align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/lulu-cover.en-still.webp">
    <img src="docs/images/lulu-cover.en.webp" width="100%" alt="Lulu for macOS, blinking below the chat window">
  </picture>
</h1>

<p align="center">
  <strong>Your AI companion on Mac</strong><br>
  Start a task at your desk and review changes on the go with Weixin.
</p>

<p align="center">
  <a href="#get-started"><strong>Get started</strong></a> · <a href="#collect-a-page-in-weixin">Get HTML</a> · <a href="#discovery">Discovery</a> · <a href="#lulu-in-motion">Lulu in motion</a> · <a href="README.md">中文</a>
</p>

<table>
  <tr>
    <td align="center" width="33%">
      <picture>
        <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/lulu-read.webp">
        <img src="desktop/renderer/poses/activity-read-24414.webp" height="88" alt="Lulu reading">
      </picture><br>
      <strong>Follow a PR</strong><br>
      <sub>Check the source</sub>
    </td>
    <td align="center" width="33%">
      <picture>
        <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/lulu-wait.webp">
        <img src="apps/agentherd/apps/desktop/src/renderer/src/pet/figures/lulu/resting-12024.webp" height="88" alt="Lulu sitting patiently">
      </picture><br>
      <strong>Edit a page</strong><br>
      <sub>Review each write</sub>
    </td>
    <td align="center" width="33%">
      <picture>
        <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/lulu-rose.webp">
        <img src="apps/agentherd/apps/desktop/src/renderer/src/pet/figures/lulu/activity-rose.webp" height="88" alt="Lulu offering a rose">
      </picture><br>
      <strong>Get the file</strong><br>
      <sub>Request the HTML</sub>
    </td>
  </tr>
</table>

**Source only**　[Verify](docs/lulu-install.md#从源码验证) · [Build on Mac](docs/lulu-install.md#从源码构建) · [Setup](docs/lulu-install.md#使用已有安装)

Build Lulu on an Apple Silicon Mac. We recommend macOS 14 or later. Builds from `main` may still display 1.0.4. Check the revision with `git rev-parse HEAD`.

**Optional source preview**　[Run Lulu on OpenClaw](apps/lulu-openclaw/README.md) · [Connect the pet and authorize a folder](apps/lulu-pet/README.md). The preview uses a fresh profile. Phone receipt and Mac power-off continuity still require field checks.

## Try asking

- **Check a PR**　“Was [React #1](https://github.com/facebook/react/pull/1) merged? Link to the source.”
- **Make a page**　“Create a new, separate project. Use Pi to make hello.html with Hello Lulu centered on the page. Leave existing projects untouched.”
- **Revise it**　“Change the heading on that page to blue. Keep everything else as it is.”

Lulu and your paired Weixin account share the same conversation, tasks and approvals. Quote the completion report for the page you want to revise. **Creating the page and editing it require separate approvals.**

> [!WARNING]
> In older installations of v1.0.4, approving a new page [can overwrite a file saved while the request was pending](https://github.com/fliu0068-cmyk/lulu/issues/64). Check the folder and filename. If the name is taken, reject the write and choose another name.

## Get started

1. **Open Lulu.** Launch a local build or your existing copy of 噜噜. Select 开始设置 on first launch. Keep your profile and run only one copy at a time.
2. **Connect a model.** Choose a provider such as DeepSeek or OpenAI, enter the model ID and key, then select 测试并保存. [Compatible local endpoints](docs/lulu-install.md#连接模型) also work. Creating a page requires a model that supports tool calling.
3. **Choose where to chat.** Select 只用桌面 for a separate desktop-only profile. For Weixin, scan with your own account and select 关联并启动微信与桌宠. After each launch, send `任务列表` in Weixin and wait for a reply.
4. **Stay connected.** Weixin needs your Mac awake, online and running Lulu. You can [check folder access](docs/lulu-install.md#离开-mac-前检查权限) from the Dock. In older installations of v1.0.4, 可用 only confirms that Lulu can list a folder.

Model tests and requests may cost money. Your provider may receive task text and relevant file excerpts. After your first Weixin message, new desktop prompts, approvals and reports may also appear on your phone. Never send API keys in chat.

<details>
<summary><strong>Build requirements and setup screen</strong></summary>

Install Xcode Command Line Tools, arm64 Node.js 24, npm and pnpm 11.18.0. In a clean checkout, run `zsh 安装噜噜.command` to create `dist/Lulu-arm64.dmg`. The first build needs network access. Local builds are not notarized by Apple.

<p align="center">
  <img src="docs/lulu-onboarding.png" width="620" alt="The setup wizard introduces Lulu, connects a model and offers Weixin pairing">
</p>

</details>

## Collect a page in Weixin

Try the `hello.html` example above. **Approving a write saves the file on your Mac. Ask for the attachment separately.** Use the Chinese commands below as written.

1. **Review.** Check the task folder and filename. Quote the entire approval message and type an exact option from the card, such as `同意` (approve) or `拒绝` (reject).
2. **Revise if needed.** Quote the completion report, request the new heading color and review the next approval.
3. **Request the file.** Within **5 minutes**, quote the full report offering the file and type `直接给我文件`. After an edit, use the latest report.
4. **Check your phone.** Open the attachment and check the heading and color. If delivery is uncertain, check Weixin before trying again. Receipt and opening on a real phone remain unverified.

Only unchanged HTML files in the root of a completed, standalone Pi task qualify. You must have approved the write in the last **24 hours**. The limit is **1 MiB** per file. Files from existing projects are excluded. Version 1.0.3 has no HTML pickup.

<details>
<summary><strong>Troubleshooting quotes, expired codes and duplicate filenames</strong></summary>

- **For approval**, send `待审批`. Check the action, then reply with the option and one-time code shown.
- **For pickup**, send `取文件` by itself. Check the task and file, then reply as shown, for example `取件 A1B2C3D4`. Substitute the actual code. The two kinds of codes expire after 5 minutes and are not interchangeable.
- **On `main`**, if a page finished on your desktop before your first Weixin message, send `任务列表`. The summary offers pickup only if Lulu can verify the original file. Match the version in the report to the one in the list. A version label alone cannot retrieve a file.

The old desktop-control and file-by-path commands have been retired. [Pickup rules](docs/README.md#在微信取回网页) · [Weixin troubleshooting](docs/README.md#个人微信原生通道)

</details>

## Discovery

**Off by default on `main`.** Older installations of v1.0.4 do not include Discovery.

If you’ve been discussing inference performance, Lulu can check a relevant release, show the source and explain what still needs testing. It can also review selected job listings, research papers and course notices you share.

Open 设置 → 主动发现, enable the feature and select 检查一次. Your model receives redacted excerpts from relevant conversations, memories and incoming messages. Charges may apply. Results appear in 本地记录. Desktop reminders and Weixin sync each have their own opt-in. Lulu won’t apply for jobs or contact anyone for you.

<details>
<summary><strong>Trace a discovery back to its source</strong></summary>

<p align="center">
  <img src="docs/images/lulu-local-discovery.png" width="760" alt="A vLLM discovery showing a source excerpt, open questions, why it was selected and a link to the original">
</p>

If several reminders appear, select 引用发现 on the one you mean and ask “Where’s the original?” Mark it 已解决 when you’re done, or pause that source. [Sources, reminders and controls](docs/lulu-install.md#主动发现)

</details>

## Lulu in motion

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/lulu-hello.webp">
    <img src="apps/agentherd/apps/desktop/src/renderer/src/pet/figures/lulu/activity-greet.webp" width="20%" alt="Hello">
  </picture>
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/lulu-guitar.webp">
    <img src="apps/agentherd/apps/desktop/src/renderer/src/pet/figures/lulu/activity-guitar.webp" width="20%" alt="Guitar">
  </picture>
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/lulu-panda.webp">
    <img src="desktop/renderer/poses/resting-11829.webp" width="20%" alt="Panda suit">
  </picture>
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/lulu-nightcap.webp">
    <img src="desktop/renderer/poses/resting-24430.webp" width="20%" alt="Nightcap">
  </picture>
</p>

---

[User guide (中文)](docs/README.md) · [Changelog](CHANGELOG.md) · [Roadmap](ROADMAP.md) · [Architecture](docs/lulu-architecture.md) · [Developer workbench](WORKBENCH.md)

Lulu’s desktop companion and task orchestration build on [AgentHerd](https://github.com/zszz3/AgentHerd) by zszz3. [Adapted source](apps/agentherd/) · [AgentHerd MIT license](apps/agentherd/LICENSE) · [Animation sources](docs/lulu-assets/batch-03.json) · [Earlier clips](desktop/renderer/poses/manifest.json)
