# 局部修复交付记录

## P1 · 冻结旧工具无法表达的需求

本地 pycodestyle 2.5.0 源码，Python 3.12.16。需求为“修复 Python 3.12 下检查器 API 在异常输入上的定位和计数回归，保留正常输入行为”。不把测试文件、参考解法或隐藏输入传给模型。

- pycodestyle.py SHA-256 为 be36c0a1b41687a5a0bebb00bb85ed184ef6d62b6341ab0576a39f0c3e96c0d6。
- testsuite/test_api.py SHA-256 为 ed909fbd857977ddf642e7588f3718d12755a475cbb906306ba44fe6286e50e0。
- 禁用 pytest 插件自动加载，执行 python -B -m pytest -p no:cacheprovider -q testsuite/test_api.py。12/15 通过。失败为 test_check_nullbytes、test_styleguide_continuation_line_outdented 和 test_styleguide_unmatched_triple_quotes。
- 原测试要求空字节触发 SyntaxError 时首个诊断位于 1:2，实测 1:1，并多报 TokenError。调整异常位置和诊断计数需要改表达式或条件，超出方法改名及 collections 变换范围。不通过修改测试适配环境。补充输入为合法的两行赋值，要求零诊断。
- 本例用于界定能力缺口，不宣称已修复。未使用真实模型。
