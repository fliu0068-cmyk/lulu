# 在 Tornado 6.1 上试用逐处审查

## 本次目标

在 Python 3.12 下让 Tornado 日志模块的原版测试恢复通过。只改 tornado/test/log_test.py，保留断言参数，不动其他测试模块。来自历史发行版的真实兼容性问题，没有人为添加故障，也没有声称当前上游仍有此问题。

## 过程

1. 从 [PyPI Tornado 6.1](https://pypi.org/project/tornado/6.1/#files) 下载源码包，SHA-256 为 `33c6e81d7bd55b468d2e793517c909b139960b6c790a60b7991b9b6b76fb9791`。在临时目录直接解压。该副本未预处理。
2. 运行原版日志模块，15 项通过、4 项失败。异常为 AttributeError，测试类没有 assertRegexpMatches。第 115 行的测试由两个类执行，另两处在 151、171 行。
3. Chrome 中填入 assertRegexpMatches → assertRegex，目标为「升级 unittest 的旧断言，其他对象的同名方法保持原样。」本地扫描得到 6 处，分布在 httpclient_test.py、log_test.py、options_test.py。未通过 --include 预先缩小范围。
4. 检查待发送片段，调用一次 DeepSeek Flash。它建议修改 6 处，这符合 API 升级目标。将范围限制到日志模块是本次人工审查决定。通过两次文件级「全部保留」排除另外两个模块。另取消再勾回一处检查计数联动。预览只剩一个文件的三处替换。
5. 浏览器确认写入并复测，19 项通过。将原包内 238 个普通文件与工作区中对应文件逐个比对，仅日志测试文件有差异。三处都只改了方法名。其他模块没有在正式回归范围内，不能推断整个 Tornado 项目已适配 Python 3.12。

## 如何复跑

在装有本项目 web 依赖、pytest 的 Python 3.12 环境中，使用干净副本。只对可信代码启用自动测试。

```sh
tar -xzf tornado-6.1.tgz
(cd tornado-6.1 && PYTEST_DISABLE_PLUGIN_AUTOLOAD=1 python -B -m pytest -p no:cacheprovider -q --tb=short tornado/test/log_test.py)
mini-migrate tornado-6.1 --db trial.db --verify tornado/test/log_test.py --model deepseek-flash
```

也可省略 --model 手动选中日志模块。模型判断和人工选择分别验证，后者不依赖付费请求。确认后重复上述测试命令即可复测。

## 体验评估

旧版已生成的整批计划只能全部写入或放弃，缩小范围需要另建计划、改启动参数或调整提示后重试。新版页面中能直接改选，保留其他结果，复核最终 Diff。确认前会重新扫描，指纹不一致时拒绝写入。首次修复与原任务在同一历史条目内展示，另用故障样例验证了合并差异。

这是作者的脚本化浏览器走查，未测真人完成率和节省时间。小范围任务可直接全选一个文件，模型可选。当前未提交的选择仅存于页面，刷新会丢失。项目路径和测试范围仍在启动时设置。超过 200 个候选需缩小范围，模型一次最多 16 处，每批需单独确认。
