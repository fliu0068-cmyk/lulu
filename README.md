# mini-harness

支持命令行和本地工作台的 Python 代码维护 Agent。提交维护目标后，模型自己选择工具，程序保留进度、验证修改并说明哪些测试通过了。

- **中断恢复**　SQLite 记录每次工具调用。中断后先核对文件，已生效的写入不会重复执行。遇到冲突或无法确认结果时，暂停等待人工处理。
- **日志处理**　命令失败时，如果日志长度适中、上下文预算充足，就直接给模型看全文。更长的输出保存到本地，模型可以按关键词搜索或分页读取。

## 快速开始

需要 Python 3.11 或更高版本。演示使用模拟模型，无需 API 密钥。

```bash
python3 -m venv .venv
.venv/bin/pip install -e .
.venv/bin/python scripts/demo.py
```

使用真实模型时，在本地 `.env` 设置 `ANTHROPIC_API_KEY`。使用 DeepSeek 等兼容接口时，另设 `ANTHROPIC_BASE_URL`。

```bash
.venv/bin/mini-harness run "看看这个项目怎么运行测试" \
  --model "<模型 ID>" --strategy cache-stable --db session.db --session-id demo

# 中断后继续同一会话
.venv/bin/mini-harness resume demo --db session.db
```

## 接入本地 MCP 工具（可选）

在已激活的虚拟环境中运行。示例服务从 pytest 摘要提取失败用例，真实模型调用会产生费用。

```bash
python -m pip install -e '.[mcp]'
mini-harness run "用 mcp__failed_tests 解析：FAILED tests/test_math.py::test_add - error" \
  --mcp-config examples/mcp.json --model "<模型 ID>" --session-id demo-mcp --db session.db
```

只使用可信配置。stdio 服务从配置文件所在目录启动，拥有本机进程权限。单个服务通过 tools 列出允许的工具，注册时加 mcp__ 前缀，支持文本及结构化结果。可设 timeout_s（默认 30 秒）。带数据库运行时，外部调用超时或断连后暂停等待人工判断，不自动重放。恢复时传入相同配置。工具描述与参数校验不能保证服务实现未发生变化。

## 一句话修复 Python 方法兼容性

安装 web 依赖、pytest 和目标项目测试所需依赖。配置上述模型接口，在可信项目的副本上启动。状态目录必须在项目之外，使用单个服务进程。

```sh
python -m pip install -e '.[web]' pytest
mini-migrate /path/to/project --db /path/outside/project.db --model deepseek-flash --autonomous
```

打开 http://127.0.0.1:8765/ ，输入“帮我解决日志模块在 Python 3.12 下的测试失败，其他模块保持不变”。模型在副本中自主搜索 Python 文件、运行测试和改名。独立复核比较其选择的测试模块前后的用例 ID 及结果。确认后才写回。支持停止、丢弃、查看历史和继续中断任务。无法确认的操作可能需要人工检查。

- 单仓页面统一提供规则迁移和局部编辑。仅允许有限的等价 unittest 测试别名更新，不会安装依赖。验收只覆盖所选测试。
- 会向模型发送目标、源码片段和日志，新建单仓连续任务最多 30 次请求，旧任务保留原额度，命令行没有货币限额。请先清理敏感信息。排除部分隐藏文件、密钥文件和链接会影响运行环境。
- 副本本身不隔离系统。未启用受限执行时，pytest 可访问网络和本机文件。只用可信、无需外部副作用的项目。多文件应用逐个替换，不保证整批原子性。丢弃副本后本地记录和账本仍可能保留代码片段。
- 状态保存在 `<db>.jobs`。原手动工作台去掉 `--autonomous` 即可使用。[Tornado 实际记录](docs/27-first-autonomous-task.md) · [两次真实迁移与轮次耗尽后的复核](docs/30-live-review.md)

### 单仓连续维护

直接输入目标即可。每轮最多六次源码变更，可跨文件。通用编辑要求先阅读当前版本，旧片段唯一匹配，每次最多 80 行，新文本最多 8 KiB。页面展示原始失败、已修改文件、历次记录和复测范围。关闭网页后需保持服务运行。

- **授权受限测试并开始**。支持的 macOS 环境通过预检后可用。允许在受限子进程内执行原版和候选，普通用例失败最多自动补修两次。最终写回仍需确认。
- **授权并开始**。没有受限环境或明确选择无隔离新任务时，先在本机运行可信原版测试。查看整批差异后再决定是否允许本机执行候选代码。补修也由用户触发。

可在工具轮次之间暂停，重启服务后从历史任务继续。下载的维护报告含代码差异，分享前请检查敏感信息。[双文件复核记录](docs/34-maintenance-delivery.md)

单仓连续任务的所有版本共享 30 次模型请求，暂停和补修不重置。已有候选时按剩余补修次数预留请求。[真实模型对照记录](docs/36-live-read-budget.md) 只处理可信代码。受限进程有系统与 Python 依赖读取权限，不是虚拟机。[连续任务与执行边界](docs/33-continuous-maintenance.md)

### 多项目迁移

给启动命令追加 `--repo /path/to/another-project --workers 2`，再输入一句目标，例如“迁移到 Pydantic V2，保持序列化结果不变”。支持 2 到 8 个互不包含的可信项目。每个项目独立复测、单独确认写回，每个项目最多 10 次模型请求。所有项目共用当前 Python 环境。

明确指定 Pydantic V2 时，复测将 V2 弃用警告按错误处理。支持部分方法改名，不会改版本声明或安装包。工具结果未知时，页面允许将该调用记为失败，只有 pytest 可以手动授权重跑。[执行边界与离线验证](docs/29-batch-maintenance.md)

### 可选的执行引擎

安装 `python -m pip install -e '.[web,graph]' pytest`。在上述自主模式命令后加 `--engine graph` 可使用 LangGraph，加 `--adapter langchain` 可使用 LangChain 的 ChatAnthropic 适配器。两项可独立选择，默认均为 native。恢复旧任务需使用原版本和配置。图引擎仍在验证中。[设计取舍和已知限制](docs/28-runtime-extraction.md)

## 本地批量迁移工作台

[7 个文件的演示与回归测试](examples/migration_demo/README.md) · [架构、取舍与验收](docs/21-migration-workbench.md)

在临时副本中预览 Python 的 `logging.warn` → `logging.warning` 差异，确认后逐文件执行。遇到外部修改时暂停，浏览器重连只补进度。默认全程离线。

```sh
python -m pip install -e '.[web]'
demo=$(mktemp -d)
cp -R examples/migration_demo/workspace "$demo/catalog-demo"
mini-migrate "$demo/catalog-demo" --db "$demo/migration.db"
```

浏览器打开 http://127.0.0.1:8765/ 。重启时沿用原目录和数据库，只启动一个本地服务。

### 同名方法筛选

当日志对象和业务对象都有 `warn()` 时，可以让模型逐处判断。先配置兼容接口的 `ANTHROPIC_API_KEY` 和 `ANTHROPIC_BASE_URL`，再在副本上启动。

```sh
demo=$(mktemp -d)
cp -R examples/semantic_demo "$demo/orders"
mini-migrate "$demo/orders" --db "$demo/orders.db" --model deepseek-flash
```

输入原方法 warn、新方法 warning，填写「只改 logging 日志对象」。先点「本地扫描」。直接引用 logging 的明确调用默认勾选，其余可按文件、逐处选择或请模型判断。扫描上限 200 处，点「预览」核对最终差异后再写入。

[真实试用记录 · Tornado 6.1 的 3 处断言升级](docs/25-tornado-review.md)

调用模型会将目标、方法名、相对路径、位置和附近代码交给模型，可能产生费用。一次最多 16 处调用，命令行服务没有累计费用限制。请先检查片段，妥善保管含差异和判断理由的本地数据库。

模型只建议调用位置。程序在本地生成差异，确认写入后才修改文件。恢复时沿用已保存的计划。仅支持 Python 方法调用改名，不改参数、定义或导入。上下文有限，仍需人工核对。

本次合成样例中，离线规则只识别直接的模块调用，匹配 0 处。DeepSeek 一次选中两个日志调用，保留两个业务调用。用下面的命令在副本中分别验证写入前后，结果从 2 项失败变为 2 项通过。这只能说明该样例可行。

```sh
(cd "$demo/orders" && python -m pytest -q -W error::DeprecationWarning)
```

### 写入后自动回归

启动时加 `--verify tests` 可在文件处理结束后运行 pytest，失败时页面展开末尾日志。需先安装 pytest。仅对可信代码启用，测试在本机工作目录执行。用可重复的 `--include path/to/file.py` 限定迁移文件。默认不运行测试。

[Beautiful Soup 断言迁移与规则对照](docs/23-migration-verification.md)

## 实验记录

在 3 份 pytest 失败日志的两轮对照中，DeepSeek 都找到了全部失败用例及对应报错。相比只看首尾预览，按预算展示全文让请求总数从 23 次降至 6 次。

[日志诊断对照](docs/20-command-output-budget.md) · [中断恢复测试](docs/18-recovery-evidence.md) · [开发档案](https://github.com/fliu0068-cmyk/mini-harness-docs)

本仓库暂未提供开源许可证。

### 回归失败后修复误改

模型迁移时同时指定 `--include` 和 `--verify`。若 pytest 失败，可在工作台预览修复请求。请检查其中的日志、路径与代码，确认后才会发送给模型。修复差异需要单独确认写入，随后再次运行相同的测试。

只支持撤销原计划在报错行改过的方法名。每个失败任务最多请求一次，失败也占用次数。[实验与限制](docs/24-traceback-repair.md)
