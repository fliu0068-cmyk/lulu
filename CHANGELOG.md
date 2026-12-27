# Changelog

## 2026-12-27 · 仅提供源码

已撤下 1.0.3 和 1.0.4 的 GitHub Release、安装包及校验文件。可通过 [v1.0.3](https://github.com/fliu0068-cmyk/lulu/tree/v1.0.3) 和 [v1.0.4](https://github.com/fliu0068-cmyk/lulu/tree/v1.0.4) 标签查阅历史源码。新用户请从[源码验证与本地构建](docs/lulu-install.md#从源码验证)开始。

## 1.0.4 · 2026-12-24

- 在微信明确要求新建独立项目和一个指定的 HTML 文件时，Pi 的首轮工具收窄到这个文件的写入和读回。写入仍需本人批准。拒绝或超时后，原请求停止，后续修改需要新的决定。
- 在有取件提示的完成报告上引用回复「直接给我文件」，即可请求该版 HTML 附件。也可单独发「取文件」，按编号选取。仅处理已核对的独立任务成果，文件变化或引用失效时停止。
- 桌宠和微信共享后续任务，支持继续修改和只读关注 PR。微信发送结果不明确时不会自动重发。新增深色首次设置向导和独立的打包文件检查。
- 仅适用于 Apple Silicon Mac。应用使用临时签名，未经 Apple 公证。已用本机 Pi 与模拟微信检查网页交付，真实账号收件和打开效果仍待验证。

## 1.0.3 · 2026-12-22

微信和桌宠共用主管、任务列表、对话与审批。支持引用决定和五分钟应急编号。移除独立微信监听、手机任务接管、旧桌面助手与专用电脑控制组件。绑定和桌面档案继续使用，旧微信历史不自动导入。详见[架构演进](docs/lulu-architecture.md)。


## Lulu 1.0.0

- [Mac 安装指南](docs/lulu-install.md)涵盖首次设置、个人微信和可选授权。
- 桌面和微信支持共用所选模型服务，增加兼容接口和本机模型设置。
- 随包提供 Computer Plus、应用和网页辅助组件、证件照候选筛选、图片文字识别和 PDF 提取。
- 微信可显式使用已有绑定。查找论文汇报等大文件时，超过回传限制仍可查看检索信息。

## [Lulu 1.0.0-beta.2](https://github.com/fliu0068-cmyk/lulu/tree/v1.0.0-beta.2) · 2026-12-18

- 默认分支和根目录启动器统一使用当前微信主管。已运行时复用监听，未完成绑定时提示配置。移除单独的旧版快捷入口。
- [安装与升级指南](docs/lulu-beta.md) 说明如何使用同一份本地桌面构建。

## Lulu 1.0.0-beta.1 · 2026-12-18

- 发布 macOS 源码预览版，附[构建、测试与回退指南](docs/lulu-beta.md)。
- 微信主管由 DeepSeek Flash 选择工具，支持界面观察、控件操作、结果复核与后台委派。
- 任务补充绑定原会话与执行轮次。续做时独立核验本轮新建文档的权限。发送结果不明时不自动重试。
- [实测范围与已知限制](docs/lulu-weixin-release-2026-12-18.md)

- MiniHarness 更名为 Lulu，保留旧版工作台、启动入口与数据目录。[路径说明](docs/paths.md)
- 新增桌面陪伴、微信话题续聊、文件操作、每日简报、语聊、费用统计和数据库备份。[功能指南](docs/README.md)

## MiniHarness 历史版本

Earlier versions correspond to the
Gate milestones documented in the archived [supervisor review](https://github.com/fliu0068-cmyk/lulu/blob/120dbdb801a0105cf4afa692d9294b12abb6a438/docs/00-supervisor-review.md).

## 0.6.0

- **P0-1 real crash evidence**: `benchmarks/bench_v06_real_sigkill.py` kills a real
  worker process with `SIGKILL` and resumes from a **new OS process** via
  `mini_harness.cli resume`; 3 scenarios (F5/F4c/F6) x 5 repeats = 15/15 PASS,
  `dup_side_effects=0`, `lost_results=0`, `orphan_processes=0`, SQLite integrity ok.
- **P0-2 positioning**: [docs/15-comparison.md](https://github.com/fliu0068-cmyk/lulu/blob/120dbdb801a0105cf4afa692d9294b12abb6a438/docs/15-comparison.md) compares Temporal / DBOS / LangGraph
  with mini-harness, states explicitly that this is not a new paradigm, and adds 12
  interview Q&A. README gains a short "why not Temporal/DBOS/LangGraph" section.
- **P0-3 engineering facade**: GitHub Actions CI (Python 3.11/3.12), version `0.6.0`
  in metadata and `mini-harness --version`, wheel/sdist build + clean-venv install
  smoke, `build`/`dist`/`egg-info` gitignored.
- LICENSE is intentionally **not** added in 0.6.0; pending user confirmation (MIT).

## 0.5.0

- README rewrite, one-command deterministic demo (`scripts/demo.py`), benchmark
  report (`docs/10`), and G4 Should hardening (S1/S2/S3/S4/S5/S6/S7/S8/C1).

## 0.4.0

- Background concurrency cap, process-group cancellation, bounded backpressure,
  and 429/529 exponential backoff with jitter and bounded retries.

## 0.3.0

- Crash-consistent resume: SQLite WAL, TX-1..TX-7 state machine, three tool-side-effect
  contracts, idempotency probes, and F1-F9 fault-injection matrix.

## 0.2.0

- Cache-stable context compaction, oversized tool-result externalization, and a
  36-turn three-way benchmark (full-history / naive-truncate / cache-stable).

## 0.1.0

- Baseline modular harness: agent loop, tool registry, hooks, deterministic mock LLM,
  Anthropic-compatible client, and `run` / `resume` / `resolve` / `stats` CLI.
