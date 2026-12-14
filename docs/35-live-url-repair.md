# DeepSeek 在两个业务文件上的维护验证

基于 2adedc1，使用 [Tornado 6.1](https://pypi.org/project/tornado/6.1/#files) 独立副本、Python 3.12.16、原生执行引擎、continuous 模式和 deepseek-flash。真实开源代码及仓库原有测试，故障由实验人为引入。运行前核对上游两模块 54 项通过。两次实验均在可信本机环境通过工作台 Service 运行，检查候选差异后独立复核。

## 一次完整的模型任务

> Tornado 的 URL 处理出现回归，转义和拼接查询参数的行为都不对。请用项目原有的两个相关测试模块复现并修复这两个问题，只改业务代码，不改测试。

在原始包中应用以下两处逆向改动可复现起点。模型没有收到这张表或原始代码对照。

| 文件 | 人为引入的实现 | 模型提交的实现 |
| --- | --- | --- |
| tornado/escape.py | quote = urllib.parse.quote | quote = urllib.parse.quote_plus if plus else urllib.parse.quote |
| tornado/httputil.py | final_query = urlencode(dict(parsed_query)) | final_query = urlencode(parsed_query) |

模型发出 9 次请求，按顺序调用 glob ×3、search、read_file ×4、pytest ×2、read_file、search、read_file ×2、edit_file ×2、pytest ×2。最后两次 pytest 工具请求表示结束编辑，实际复测由独立验收完成。没有预选文件、行号或使用预设改名规则。修改恢复了空格编码的两种模式以及同名参数的多值语义。

| 原有测试 | 故障副本 | 独立复核 |
| --- | --- | --- |
| tornado/test/escape_test.py | 10/11 | 11/11 |
| tornado/test/httputil_test.py | 41/43 | 43/43 |

确认写回实验副本后，两个模块联合运行 54 项通过，1 条警告。diff -qr 与原始解压目录无差异。首版通过，没有触发补修。

## 单独验证失败证据能否用于补修

只注入 escape.py 的故障。脚本预先生成一个错误候选，强制始终使用 quote_plus，原先的 plus=False 分支仍然不对。独立验收得到 10/11，拦截写回。手动发起补修，冻结测试范围。用户目标要求仅改业务代码，补修最多两次决策。

两次真实模型请求均包含失败版本标识。模型先阅读源码和测试，随后提交含条件判断的修改。脚本结束该轮，独立复核 11/11，停在等待确认。账面五次决策包括两次脚本设置、两次真实请求、一次脚本结束。该实验没有证明模型会主动修正自己生成的错误，也没有测量去掉历史证据后的差异。

## 结论与限制

模型负责定位和生成改法，运行时负责约束写入、保留上版差异与失败用例、按原范围重测和控制写回。样本集中于一个公开项目的两处短表达式，可能存在模型记忆。不能据此推算真实缺陷成功率或证明运行时提高了模型能力。第一项只剩一次请求，按当前至少两次请求的补修门槛，若首版失败将无法补修。后续优先测量探索阶段的重复阅读和请求分配。
