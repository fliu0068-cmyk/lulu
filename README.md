# mini-harness

用 Python 写的命令行 Coding Agent。模型决定下一步做什么，mini-harness 在本地读写文件、执行命令并保存进度。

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
