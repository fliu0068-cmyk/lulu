# mini-harness

[![CI](https://github.com/fliu0068-cmyk/mini-harness/actions/workflows/ci.yml/badge.svg)](https://github.com/fliu0068-cmyk/mini-harness/actions/workflows/ci.yml)

[噜噜桌面助手](desktop/README.md) 是这个仓库的新实验入口，支持拖入 PDF 问答、搜索旧对话、记偏好、设重复提醒和订阅 GitHub 新项目。下方介绍原有的代码维护工作台。

## 噜噜第二代迁移（进行中）

噜噜正在从旧版 Python/Electron 实现迁移到 AgentHerd 基座。正式入口尚未切换，旧版仍可使用。已确认保留的范围：

- 在原仓库继续演进，保留 mini-harness 的 Git 历史，不另建 fork。
- 噜噜桌面入口与桌宠交互、中文体验、现有 DeepSeek 模型配置；新的主链路不再依赖 Python、LangChain 或 LangGraph。
- 无需绑定飞书的本机使用方式；飞书继续作为可选渠道。
- 原有代码维护 CLI 和网页工作台继续独立存在，本轮不删除。
- 切换前的旧版入口、旧版数据备份和回退路径。
- 旧聊天、记忆、提醒、订阅、任务和偏好只备份，不导入新版；新版从空白数据开始。

迁移中的能力通过验收后才更新到本页；当前可用功能见 [desktop/README.md](desktop/README.md)。

一个用 Python 编写的代码维护 Agent，提供命令行和本地网页工作台。你描述需求，模型在项目副本中查找和修改已有源码。工作台展示改动和测试结果，确认后才写回原项目。

> 让前后端的分页规则保持一致。每页条数小于 1 时用默认值 20，大于 100 时取 100。

## 工作台能做什么

- **跨文件编辑**　支持 Python、Java、JavaScript、TypeScript、Vue 等源码。模型自行选择要读和修改的文件。
- **中断后继续**　用 SQLite 记录工具调用。恢复时先核对文件，跳过已生效的修改，结果不明时暂停并提醒你检查。
- **管理上下文**　长日志可以搜索和分页读取。文件变更后，旧的阅读记录不能再用于编辑，旧版本的试跑结果也不能证明新版本通过。
- **复核修改**　在干净副本中重建改动，用 pytest 对比修改前后的测试结果。可以查看逐行差异，下载维护报告。

## 快速开始

需要 Python 3.11 或更高版本。以下命令适用于 macOS 和 Linux，在仓库根目录运行。

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -e '.[web]' pytest
```

### 离线演示

```bash
python scripts/demo.py
```

演示使用模拟模型展示中断恢复和长对话处理，无需 API 密钥。

### 启动工作台

以 DeepSeek 为例，在仓库根目录创建 `.env`，填入自己的密钥。不要提交这个文件。

```dotenv
ANTHROPIC_API_KEY=你的密钥
ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic
```

把 `/path/to/project` 换成目标项目路径。请在同一虚拟环境中安装目标项目的测试依赖，并将任务数据保存在目标项目之外。

```bash
mini-migrate /path/to/project --db ./maintenance.db --model deepseek-flash --autonomous
```

打开 [本地工作台](http://127.0.0.1:8765/)，输入需求并开始任务。任务记录保存在 `./maintenance.db.jobs/`。中断后用相同命令重启，从历史任务中继续。

### 让任务停下来问你

新建单项目任务时可用下面的命令启动。模型遇到缺失的需求时可以提问。看到问题后可以关闭服务，用相同命令重启，在历史任务里回答并继续。原生模式和旧任务保持原来的行为。

```bash
python -m pip install -e '.[web,graph]' pytest
mini-migrate /path/to/project --db ./maintenance.db --model deepseek-flash --autonomous --engine graph --adapter langchain
```

等待期间请保持原项目不变。回答会保存在本地并发给模型。[查看重启续答示例](docs/39-resumable-clarification.md)

### 工作进程崩溃后自动继续

在 macOS 或 Linux 上，给上面的 Graph 命令加上 `--always-on`，新建任务时勾选「服务重启后自动继续本任务」。保持终端运行即可关闭网页。

工作进程异常退出后，工作台会尝试重启。只有原项目、副本和工具记录核对通过才会续跑。等待回答、主动暂停和写回中断的任务仍需人工处理。每个任务最多自动恢复两次，共用原来的 30 次请求额度。[恢复条件与限制](docs/40-always-on.md)

### 追问、改需求和下载

单项目任务结束后，可以在原对话里继续问。选择「仅讨论」只获取解释。在 Graph 协作模式下，可以要求再改一版。工作台保留旧版，并参考先前的差异，从当前项目重新生成候选。各版本共享 30 次模型请求，请核对新版本是否保留了之前的要求。

点击「查看修改」可切换单栏和并排视图。「下载变更包」会导出修改后的文件、Git 补丁和 Markdown 报告。下载不会写回项目。[查看设计与验证](docs/42-conversation.md)

### 规划和排队

- **先制定计划**。Graph 单项目任务可勾选。开始时和收到新回答后，模型先记录下一步。工作台保留历次调整。规划也会消耗请求额度，简单任务可以不勾选。
- **启动时间**。开启 `--always-on` 后可选择空闲时启动或延时排队。等待回答时其他任务可以先跑。队列最多容纳 10 个待执行任务，排队期间项目有变化会停止该任务。

[查看运行条件与两次模型试跑](docs/41-planning-and-scheduling.md)

## 验证范围与限制

| 情况 | 工作台如何处理 |
| --- | --- |
| 项目有 Python 测试 | 模型选择相关测试。支持受限执行的 macOS 环境可在授权后边改边试，其他环境运行修改后的代码前需单独确认。 |
| 项目没有测试，或修改涉及其他语言 | 标记为「未验证」，查看差异并单独确认后才能写回。 |
| 复核失败或工具执行结果不明 | 暂停写回，等待修正或人工核对。 |

自动验证目前只支持 pytest。检测到 Python 测试却一项都没运行时，工作台会阻止 Python 修改写回。工作台不新建或删除源码文件，不开放任意终端命令。多文件写回逐个进行，中断时可能只写入一部分。

**只处理可信项目。** 未启用受限执行时，测试代码可访问本机文件和网络。任务描述、部分源码和日志会发给模型，请先清理敏感信息。新建单项目任务最多请求模型 30 次，调用可能产生费用。

## 实验记录

在 more-itertools 的副本中人为引入两处错误后，调整前的两次任务都没修完，调整后两次都通过了 557 项测试。调整参考了同一项目的失败记录，样本很小。另一次 Tornado 实验中，所选的 54 项测试全部通过，额外检查仍发现 URL 路径被错误转义。

[跨语言编辑示例](docs/38-flexible-maintenance.md) · [more-itertools 对照](docs/37-more-itertools.md) · [Tornado 对照](docs/36-live-read-budget.md) · [中断恢复测试](docs/18-recovery-evidence.md)

## 开发与测试

```bash
python -m pip install -e '.[dev,web,mcp,graph]'
python -m pytest -q
```

默认使用内置执行引擎。可选用 LangGraph 执行任务，或通过 LangChain 接入模型。命令行支持接入本地 MCP 工具。

[执行引擎设计](docs/28-runtime-extraction.md) · [多项目迁移](docs/29-batch-maintenance.md) · [更新日志](CHANGELOG.md)

## 许可证

本仓库暂未提供开源许可证。
