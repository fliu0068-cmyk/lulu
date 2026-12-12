# 用 7 个商品校验模块演示中断恢复

这个小仓库用已弃用的 `logging.warn` 报告商品数据问题，包括库别名、参数化消息和多行调用。迁移规则只改函数名。测试检查原有日志级别和格式化后的内容。全程离线，无需模型密钥。

在主仓库根目录、已激活的 Python 3.11 或 3.12 虚拟环境中执行以下命令。使用临时副本，保留原始样例以便反复练习。

```sh
python -m pip install -e '.[web,dev]'
demo=$(mktemp -d)
cp -R examples/migration_demo/workspace "$demo/catalog-demo"
echo "$demo"
(cd "$demo/catalog-demo" && python -m pytest -q -W error::DeprecationWarning)
```

最后一条命令预期出现 7 个失败，因为它将弃用警告视为错误。在同一终端继续启动工作台。

```sh
mini-migrate "$demo/catalog-demo" --db "$demo/migration.db"
```

1. 打开 <http://127.0.0.1:8765/>，生成计划，检查 7 个文件的差异。
2. 执行迁移。页面显示写入完成后，用 Ctrl+C 停止服务。
3. 在同一终端运行下面的命令，预期 7 项通过。写入完成本身不代表测试通过。

```sh
(cd "$demo/catalog-demo" && python -m pytest -q -W error::DeprecationWarning)
```

## 观察外部修改冲突

使用一份新的临时副本。页面生成计划后、确认执行前，在编辑器里给临时副本的 `catalog/shipping.py` 添加一行注释并保存。执行时应在第 6 个文件停下，保留注释，第 7 个文件仍未修改。选择跳过后可处理第 7 个文件。跳过不等于修复，重新运行测试时仍有 1 个弃用警告需要手动处理。

## 精确复现 SIGKILL

在主仓库根目录运行下列测试。它们只结束自己创建的子进程，使用独立临时目录，不需要手动寻找进程号。仅适用于 POSIX。

```sh
python -m pytest -q tests/test_migration_crash.py
```

两个用例都在第 5 个文件替换成功、执行结果尚未提交时强制结束进程。正常恢复时，前 5 个文件的 inode 和修改时间应不变，所有调用各登记一次，7 项回归通过。另一个用例在重启前更改第 6 个文件，检查第 6、7 个调用的尝试次数均为 0，再验证人工跳过后可继续。
