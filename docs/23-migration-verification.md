# Beautiful Soup 测试迁移记录

Python 3.12 下，Beautiful Soup 4.9.3 的 Python 3 wheel 已经有正确断言。为验证迁移流程，选用 PyPI 源码包，先运行 2to3 并特意排除 asserts 规则。两个实验组使用这份预处理后的同一基线。只评估 HTML 解析模块，未改解析器逻辑。

| 方案 | test_htmlparser.py | 警告 |
|---|---|---|
| 保留旧断言 | 64 通过，2 失败 | 1 |
| DeepSeek Flash 筛选，Mini Harness 写入 | 66 通过 | 1 |
| 2to3 单独运行 asserts 规则 | 66 通过 | 1 |

失败用例为 test_entities_in_foreign_document_encoding 和 test_on_duplicate_attribute。旧方法不存在时，测试在首次调用就退出，所以两项失败涉及七处调用。模型一次选中全部七处，本地程序仅替换方法名。两组输出的两个文件分别用 diff 比较，内容一致。原有警告来自 test_error。

这个任务在有专用规则时优先使用规则。七处均需修改，没有同名干扰项，无法评估误改率。此次检验的是计划审查、按范围写入和回归结果回传。测试通过也不代表整个项目兼容 Python 3.12。

## 重跑

在安装项目 web 依赖和 pytest 的 Python 3.12 环境中操作。只对可信项目启动自动测试。下载并解压 [源码包](https://pypi.org/project/beautifulsoup4/4.9.3/#files) 后，在其上层目录运行。

```sh
python -m pip install soupsieve==2.6
python -m lib2to3 -w -n -x asserts beautifulsoup4-4.9.3/bs4
cp -R beautifulsoup4-4.9.3 control
cp -R beautifulsoup4-4.9.3 real
(cd real && python -m pytest -q bs4/tests/test_htmlparser.py)
(cd control && python -m lib2to3 -w -n -f asserts bs4/testing.py bs4/tests/test_htmlparser.py && python -m pytest -q bs4/tests/test_htmlparser.py)
mini-migrate real --db real.db --model deepseek-flash \
  --include bs4/testing.py --include bs4/tests/test_htmlparser.py \
  --verify bs4/tests/test_htmlparser.py
```

新建迁移，填入 assertEquals 和 assertEqual。要求仅更换 unittest 中 self 的旧断言。检查发送片段，确认生成计划会调用接口并产生费用。审核差异后写入。在另一个终端检查两组输出。

```sh
diff -q real/bs4/testing.py control/bs4/testing.py
diff -q real/bs4/tests/test_htmlparser.py control/bs4/tests/test_htmlparser.py
```

## 失败时

文件处理状态与测试结果分别保存。pytest 非零退出、60 秒超时或启动失败时，工作台展开诊断。输出只存末尾 6000 字节，不会自动发送模型或回滚文件。若服务在验证期间退出，沿用原参数重启并继续时会重跑测试，已完成的文件操作不再执行。测试自身可能有副作用。子进程只继承少量环境变量，禁用第三方插件自动加载，仍可访问本机文件与网络。请用独立副本和可信测试。
