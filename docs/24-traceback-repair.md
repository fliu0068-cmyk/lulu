# 迁移后的误改修复

## 为什么不整批回滚

示例 orders.py 和 dispatch.py 各有一个日志对象和一个业务对象。把四处 warn 全改成 warning 后，日志调用有效，业务调用抛出 AttributeError。整批恢复会把两处正确迁移也撤掉。

## 实验

在 examples/semantic_demo 的独立副本上，用固定选择器故意选中四个调用，注入一次过度迁移。只有后续的修复判断使用真实 DeepSeek Flash。通过浏览器审查发送内容、生成修复计划并确认写入。

| 步骤 | 结果 |
|---|---|
| 故障注入后运行 test_domain.py | test_order 和 test_dispatch 失败 |
| 用回溯行与原写入位置求交集 | orders.py 和 dispatch.py 各第 8 行 |
| 一次模型请求 | 建议恢复 validator.warn 和 notifier.warn |
| 确认写入并自动复测 | 2 项通过 |
| 另用 pytest -q -W error::DeprecationWarning 验证 | 2 项通过 |

两个第 7 行的日志调用仍为 warning。本例按回溯行直接撤销也能得到相同结果。不能由此推断模型比规则更准，也没有验证任意代码修复。

## 约束与复现

- 只对显式指定 --include 和 --verify 的模型计划开放。只取 pytest 退出码 1、日志有 AttributeError、回溯指向已写入位置的候选。仅按常见测试路径和指定测试文件排除测试，操作人应只将业务源码加入 --include。
- 用写入后哈希核对文件。同行多次改名按前序替换长度换算 UTF-8 字节位置。模型仅返回编号、是否撤销和理由，程序重新定位 AST 调用并生成反向差异。
- 发送前展示日志末尾、迁移目标和候选片段，可能含敏感信息。请求前在 SQLite 用父任务唯一键占用一次机会。网络错误、服务中断或解析失败也不会自动重发。
- 修复计划独立保存，确认后沿用原执行器和测试目标。再次失败转人工。对已确认的写入，恢复机制与普通迁移共用。
- 离线运行 `python -m pytest -q tests/test_workbench.py -k traceback_repair` 可验证同一行的两个调用、人工改动、重启后执行、模型输出错误以及次数上限。此测试用固定选择器模拟模型，无 API 费用。
