# mini-harness

一个在本机运行的代码维护 Agent。用一句话描述需求，它会在项目副本里查找和修改已有源码。你看过差异并确认后，才会写回原项目。

例如「让前后端的分页大小规则保持一致，小于 1 用默认值 20，大于 100 取 100。」

单项目工作台可以编辑 Python、Java、JavaScript、TypeScript、Vue 等已有源码。暂不支持新建文件、安装依赖或任意终端命令。

**自动测试仅支持 pytest。** 已授权的受限环境允许模型边改边试。其他环境中，运行修改后的代码需要单独确认。没有可用测试或涉及其他语言时，工作台会标明「未验证」，需要再次确认才能写回。已知测试失败不能跳过。

## 主要做了两件事

- **中断后继续。** 工作台记录工具调用和执行进度。比如文件写完后进程崩溃，恢复时会先核对文件内容。已生效的修改会跳过，结果无法确认时停下来让你处理。
- **让模型少读重复内容。** 长日志可以搜索或分页查看。重复读取同一页时，工作台先提示内容没变，需要时仍可重读。文件改过后，旧的阅读记录不能再用来修改它。

## 实际效果和不足

此前用 DeepSeek Flash 在 more-itertools 8.14.0 的副本里做过一次对照。我们人为引入两处错误，保留原有测试。改进前两次都没修完，其中一次用完了 30 次请求。改进后两次分别用了 6 次和 5 次请求，都通过了全部 557 项测试。

这次调整参考了同一项目的失败记录，样本很小。还没有和只提供基本工具的 Agent 做系统对照，无法判断这些改动在其他项目上能带来多大提升。

- 模型可能漏选测试或修改无关代码。一次 Tornado 实验中，所选的 54 项测试全部通过，但额外检查发现 URL 路径里的斜杠被错误转义了。
- 工作台不会自动安装项目依赖。多文件写回会逐个替换文件，中途出错时可能只写入一部分。

[跨语言编辑示例与限制](docs/38-flexible-maintenance.md) · [more-itertools 实验](docs/37-more-itertools.md) · [Tornado 实验](docs/36-live-read-budget.md) · [中断恢复测试](docs/18-recovery-evidence.md)

## 启动工作台

需要 Python 3.11 或更高版本。在本仓库目录运行以下命令，并在同一虚拟环境里安装目标项目的测试依赖。

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -e '.[web]' pytest
```

以 DeepSeek 为例，在本仓库的 `.env` 中配置接口，不要提交密钥。

```dotenv
ANTHROPIC_API_KEY=你的密钥
ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic
```

**只用于可信项目。** 任务描述、部分源码和日志会发给模型，调用可能产生费用。新建单项目任务最多请求模型 30 次，补修也计入其中。未启用受限测试时，测试代码可以访问本机文件和网络。

将下方路径换成目标项目的路径，数据库放在目标项目之外。

```bash
mini-migrate /path/to/project --db ./maintenance.db --model deepseek-flash --autonomous
```

打开 [本地工作台](http://127.0.0.1:8765/)，输入任务。重启后使用相同命令，从历史任务里继续。

想离线看看中断恢复和长对话处理过程，可以运行 `python scripts/demo.py`。这个演示使用模拟模型。

[工作台使用限制](docs/33-continuous-maintenance.md) · [多项目迁移](docs/29-batch-maintenance.md) · [离线迁移示例](examples/migration_demo/README.md)

本仓库暂未提供开源许可证。
